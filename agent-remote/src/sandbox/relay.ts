import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { ExecutionResult } from "@microsoft/mxc-sdk/v1";
import { buildSandboxProxyEnv } from "../proxy/index.ts";
import { getNativeCacheDir } from "../runtime/native-assets.ts";
import { buildSelfCliInvocation } from "../runtime/self-cli.ts";
import {
  assertHostControlDirIsolated,
  createIsolatedHostControlDir,
  isBroadHostDirectory,
  resolveSafeReadonlyExecutablePaths,
  runInSandbox,
  spawnInSandbox,
  type SandboxExecutionOptions,
  type SpawnedSandboxProcess,
} from "./index.ts";
import { EMBEDDED_SANDBOX_RELAY } from "./embedded-sandbox-relay.gen.ts";
import type { SandboxExecConfig } from "./exec-runner.ts";

export interface SandboxRelaySpecFile {
  proxySocketPath: string;
  mcpSocketPath: string | null;
  mcpPort: number;
  mcpPath: string;
  mcpToken: string | null;
  envTemplate: Record<string, string>;
  placeholder: string;
}

let cachedSandboxRelayPath: string | null = null;

function extractRelayBinaryIfNeeded(sourcePath: string): string {
  const bytes = fs.readFileSync(sourcePath);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const ext = process.platform === "win32" ? ".exe" : "";
  const targetPath = path.join(getNativeCacheDir(), `sandbox-relay-${hash}${ext}`);
  try {
    const existing = fs.statSync(targetPath);
    if (existing.isFile() && existing.size === bytes.byteLength) {
      return targetPath;
    }
  } catch {
    // Target does not exist yet
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, bytes, { mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o755);
  }
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

/**
 * Ensures the standalone Rust `sandbox-relay` helper binary is available on disk:
 * - In compiled single-file binaries: extracts the embedded binary once to the native cache dir.
 * - In dev/test runs: uses `native/sandbox-relay/target/release/sandbox-relay` (building on demand if absent).
 */
export function ensureSandboxRelayBinary(): string {
  if (cachedSandboxRelayPath && fs.existsSync(cachedSandboxRelayPath)) {
    return cachedSandboxRelayPath;
  }
  if (EMBEDDED_SANDBOX_RELAY) {
    cachedSandboxRelayPath = extractRelayBinaryIfNeeded(EMBEDDED_SANDBOX_RELAY);
    return cachedSandboxRelayPath;
  }
  const crateDir = path.resolve(import.meta.dir, "../../native/sandbox-relay");
  const binName = process.platform === "win32" ? "sandbox-relay.exe" : "sandbox-relay";
  const releaseBin = path.join(crateDir, "target", "release", binName);
  if (!fs.existsSync(releaseBin)) {
    const proc = spawnSync(
      "cargo",
      ["build", "--release", "--manifest-path", path.join(crateDir, "Cargo.toml")],
      { cwd: crateDir, stdio: "inherit" },
    );
    if (proc.status !== 0 || !fs.existsSync(releaseBin)) {
      throw new Error(
        `Failed to build native/sandbox-relay Rust helper (exit=${proc.status ?? "null"})`,
      );
    }
  }
  cachedSandboxRelayPath = releaseBin;
  return releaseBin;
}

export interface HostUnixRelay {
  readonly socketPath: string;
  close(): Promise<void>;
}

/**
 * Starts a host-side Unix domain socket server at `socketPath` that forwards
 * each incoming connection to `targetHost:targetPort`. Used to bridge ONLY
 * explicitly authorized host endpoints (StaticApiKeyProxy and session MCP
 * bridge) into an MXC `bubblewrap` (`networkMode: "none"`) sandbox via
 * `sessionTempDir`, with zero LAN or host loopback exposure.
 */
export async function startHostUnixRelay(options: {
  socketPath: string;
  targetHost?: string;
  targetPort: number;
}): Promise<HostUnixRelay> {
  const targetHost = options.targetHost ?? "127.0.0.1";
  const sockets = new Set<net.Socket>();

  try {
    fs.unlinkSync(options.socketPath);
  } catch {
    // Ignore if socket does not exist yet
  }

  const server = net.createServer((clientSocket) => {
    sockets.add(clientSocket);
    const upstreamSocket = net.connect({
      host: targetHost,
      port: options.targetPort,
    });
    sockets.add(upstreamSocket);

    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    clientSocket.once("error", cleanup);
    clientSocket.once("close", cleanup);
    upstreamSocket.once("error", cleanup);
    upstreamSocket.once("close", cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.off("error", reject);
      try {
        fs.chmodSync(options.socketPath, 0o600);
      } catch {
        // Best-effort permission tightening
      }
      resolve();
    });
  });

  return {
    socketPath: options.socketPath,
    async close() {
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        fs.unlinkSync(options.socketPath);
      } catch {
        // Ignore if already removed
      }
    },
  };
}

export interface InsideSandboxRelayBridgeSpec {
  /** Unix socket path inside `sessionTempDir` pointing to the host StaticApiKeyProxy. */
  proxySocketPath: string;
  /** Short-lived `ar_sess_*` token for the StaticApiKeyProxy. */
  proxySessionToken: string;
  /** Agent ID for `buildSandboxProxyEnv`. */
  agentId: string;
  /** Provider name for `buildSandboxProxyEnv`. */
  provider: string;
  /** Optional Unix socket path inside `sessionTempDir` pointing to the host MCP bridge. */
  mcpSocketPath?: string;
  /**
   * Loopback port to bind inside the isolated sandbox network namespace for `mcpRelay`.
   * Must match the host MCP bridge port in OAR's `mcpServers` URL so real CLIs
   * connecting to `http://127.0.0.1:<mcpPort>/mcp` hit the relay 1:1.
   */
  mcpPort?: number;
  /** Optional MCP path (default `/mcp`). */
  mcpPath?: string;
  /** Optional MCP bearer token. */
  mcpToken?: string;
}

/**
 * Writes the JSON relay specification for the standalone Rust `sandbox-relay`
 * helper binary (which runs inside the sandbox's private network namespace
 * without mounting the host `agent-remote` binary).
 */
export function writeSandboxRelaySpec(params: {
  controlDir: string;
  spec: InsideSandboxRelayBridgeSpec;
}): string {
  const specPath = path.join(params.controlDir, "sandbox-relay-spec.json");

  const PLACEHOLDER = "__SANDBOX_PROXY_BASE__";
  const envTemplate = buildSandboxProxyEnv({
    agentId: params.spec.agentId,
    provider: params.spec.provider,
    proxyBaseUrl: PLACEHOLDER,
    sessionToken: params.spec.proxySessionToken,
  });

  const payload: SandboxRelaySpecFile = {
    proxySocketPath: params.spec.proxySocketPath,
    mcpSocketPath: params.spec.mcpSocketPath ?? null,
    mcpPort: params.spec.mcpPort ?? 0,
    mcpPath: params.spec.mcpPath ?? "/mcp",
    mcpToken: params.spec.mcpToken ?? null,
    envTemplate,
    placeholder: PLACEHOLDER,
  };

  fs.writeFileSync(specPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return specPath;
}

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * Builds the in-sandbox command invocation for the standalone Rust `sandbox-relay`
 * helper binary, mounting only that tiny helper and the spec file read-only
 * inside the sandbox (never mounting the full `agent-remote` binary, host
 * control directory, or using `BUN_BE_BUN=1`).
 */
export function buildSandboxRelayInvocation(
  specPath: string,
  targetArgv: readonly string[],
): { command: string; args: string[]; extraReadonlyPaths: string[] } {
  const relayBin = ensureSandboxRelayBinary();
  const extraReadonlyPaths = new Set<string>(resolveSafeReadonlyExecutablePaths(relayBin));
  const resolvedSpecPath = path.resolve(specPath);
  if (!isBroadHostDirectory(resolvedSpecPath)) {
    extraReadonlyPaths.add(resolvedSpecPath);
  }
  return {
    command: relayBin,
    args: ["--spec", resolvedSpecPath, "--", ...targetArgv],
    extraReadonlyPaths: Array.from(extraReadonlyPaths),
  };
}

interface RelayCommandOptions {
  workspaceRoot: string;
  sessionTempDir: string;
  spec: InsideSandboxRelayBridgeSpec;
  targetArgv: readonly string[];
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

// Both invocation styles share one host-only spec and the same read-only mounts.
// A spawned child retains its spec until disposal, a one-shot command until exit.
function prepareRelayCommand(options: RelayCommandOptions) {
  const { workspaceRoot, sessionTempDir, spec, targetArgv } = options;
  const controlDir = createIsolatedHostControlDir("agent-remote-relay-", [
    workspaceRoot, sessionTempDir,
  ]);
  const dispose = () => fs.rmSync(controlDir, { recursive: true, force: true });
  try {
    const specPath = writeSandboxRelaySpec({ controlDir, spec });
    const relay = buildSandboxRelayInvocation(specPath, targetArgv);
    const readonly = new Set([...relay.extraReadonlyPaths, ...(options.extraReadonlyPaths ?? [])]);
    for (const arg of targetArgv) {
      for (const roPath of resolveSafeReadonlyExecutablePaths(arg)) readonly.add(roPath);
    }
    const request: SandboxExecutionOptions = {
      command: [relay.command, ...relay.args].map(shellQuote).join(" "),
      workspaceRoot,
      workingDirectory: workspaceRoot,
      sessionTempDir,
      networkMode: "none",
      extraEnv: options.extraEnv,
      extraReadonlyPaths: [...readonly],
      extraDeniedPaths: options.extraDeniedPaths,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    };
    return { request, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function spawnCommandInsideSandboxWithRelays(
  options: RelayCommandOptions,
): Promise<SpawnedSandboxProcess> {
  const relay = prepareRelayCommand(options);
  try {
    const proc = await spawnInSandbox(relay.request);
    return {
      ...proc,
      async dispose() {
        try {
          await proc.dispose();
        } finally {
          relay.dispose();
        }
      },
    };
  } catch (error) {
    relay.dispose();
    throw error;
  }
}

export async function runCommandInsideSandboxWithRelays(
  options: RelayCommandOptions,
): Promise<ExecutionResult> {
  const relay = prepareRelayCommand(options);
  try {
    return await runInSandbox(relay.request);
  } finally {
    relay.dispose();
  }
}

/**
 * Generates an executable wrapper script inside a host-only `controlDir`
 * (never mounted read-write into the sandbox) for an `ExecutableInstallation`
 * runtime when `placement === "inside"`.
 *
 * Delegates 100% to `@microsoft/mxc-sdk/v1` (`spawnWithExtendedOptions(..., { stdio: "inherit" })`)
 * via `agent-remote`'s hidden `__sandbox-exec` subcommand — preserving full
 * `buildSandboxFilesystemPolicy` (`deniedPaths` including `~/.ssh`, `~/.aws`,
 * `~/.gnupg`, `~/.config`, and `extraDeniedPaths` such as the server DB dir)
 * across platforms with zero hand-rolled `bwrap` invocations.
 */
export function createSandboxedExecutableWrapper(options: {
  sessionTempDir: string;
  controlDir: string;
  workspaceRoot: string;
  realCommand: string;
  spec: InsideSandboxRelayBridgeSpec;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
}): string {
  const controlDir = assertHostControlDirIsolated(options.controlDir, [
    options.sessionTempDir,
    options.workspaceRoot,
  ]);
  const relaySpecPath = writeSandboxRelaySpec({
    controlDir,
    spec: options.spec,
  });

  const configPath = path.join(controlDir, "sandbox-exec-config.json");
  const wrapperPath = path.join(controlDir, "sandboxed-agent-wrapper.sh");
  const config: SandboxExecConfig = {
    workspaceRoot: path.resolve(options.workspaceRoot),
    workingDirectory: path.resolve(options.workspaceRoot),
    sessionTempDir: path.resolve(options.sessionTempDir),
    networkMode: "none",
    relaySpecPath,
    realCommand: options.realCommand,
    ...(options.extraReadonlyPaths && options.extraReadonlyPaths.length > 0
      ? { extraReadonlyPaths: [...options.extraReadonlyPaths] }
      : {}),
    extraDeniedPaths: [
      ...(options.extraDeniedPaths ?? []),
      configPath,
      wrapperPath,
    ],
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  const selfInvocation = buildSelfCliInvocation("__sandbox-exec", [
    "--config",
    configPath,
    "--",
  ]);
  const execLine = [selfInvocation.command, ...selfInvocation.args]
    .map(shellQuote)
    .join(" ");

  const script = `#!/bin/sh
set -e
exec ${execLine} "$@"
`;

  fs.writeFileSync(wrapperPath, script, { mode: 0o700 });
  return wrapperPath;
}
