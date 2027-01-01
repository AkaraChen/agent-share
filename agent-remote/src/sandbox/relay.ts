import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { ExecutionResult } from "@microsoft/mxc-sdk/v1";
import { buildSandboxProxyEnv } from "../proxy/index.ts";
import { getNativeCacheDir } from "../runtime/native-assets.ts";
import { registerExecutableLauncher } from "@botiverse/oar";
import { prepareMxcLaunch } from "./mxc.ts";
import {
  assertHostControlDirIsolated,
  buildSandboxContainerRequest,
  createIsolatedHostControlDir,
  resolveSafeReadonlyExecutablePaths,
  runInSandbox,
  spawnInSandbox,
  type SandboxExecutionOptions,
  type SpawnedSandboxProcess,
} from "./index.ts";
import { EMBEDDED_SANDBOX_RELAY } from "./embedded-sandbox-relay.gen.ts";

interface SandboxRelaySpecFile {
  argv: readonly string[];
  proxySocketPath: string;
  seatbeltProxyUrl?: string;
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
 * - In dev/test runs: uses `native/sandbox-relay/target/release/sandbox-relay` (incrementally built on first use).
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
  {
    const proc = spawnSync(
      "cargo",
      ["build", "--release", "--locked", "--manifest-path", path.join(crateDir, "Cargo.toml")],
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
  /** Single session-scoped host endpoint for Seatbelt. */
  seatbeltProxyUrl?: string;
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
function writeSandboxRelaySpec(params: {
  argv: readonly string[];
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
    argv: params.argv,
    proxySocketPath: params.spec.proxySocketPath,
    seatbeltProxyUrl: params.spec.seatbeltProxyUrl,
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

// Only these two host-generated paths enter the MXC command line. The Agent's
// arguments are data in the read-only spec, never interpolated into a shell.
function quotePath(value: string) {
  if (process.platform === "win32") {
    if (/["%!?\r\n]/.test(value)) throw new Error("Unsupported MXC executable path");
    return `"${value}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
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
function prepareRelayCommand(options: RelayCommandOptions, parent?: string) {
  const { workspaceRoot, sessionTempDir, spec, targetArgv } = options;
  const controlDir = parent
    ? fs.mkdtempSync(path.join(parent, "launch-"))
    : createIsolatedHostControlDir("agent-remote-relay-", [workspaceRoot, sessionTempDir]);
  const dispose = () => fs.rmSync(controlDir, { recursive: true, force: true });
  try {
    const specPath = writeSandboxRelaySpec({ controlDir, spec, argv: targetArgv });
    const relay = ensureSandboxRelayBinary();
    // A trusted direct invocation can include script paths. Dynamic OAR
    // arguments (model names, MCP flags, etc.) must never grant file access.
    const executablePaths = parent ? targetArgv.slice(0, 1) : targetArgv;
    const request: SandboxExecutionOptions & { sessionTempDir: string } = {
      command: `${quotePath(relay)} --spec ${quotePath(specPath)}`,
      workspaceRoot,
      sessionTempDir,
      networkMode: "none",
      extraEnv: options.extraEnv,
      extraReadonlyPaths: [
        ...resolveSafeReadonlyExecutablePaths(relay),
        specPath,
        ...executablePaths.flatMap(resolveSafeReadonlyExecutablePaths),
        ...(options.extraReadonlyPaths ?? []),
      ],
      extraDeniedPaths: options.extraDeniedPaths,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    };
    return { request, controlDir, dispose };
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
 * OAR knows the final argv (including resume/model/MCP flags) at spawn time.
 * Bind an unexecutable directory as a unique, revocable launch handle. Stale
 * handles and adapters bypassing OAR's launcher can never run the host Agent.
 */
export function bindSandboxedExecutable(options: {
  sessionTempDir: string;
  controlDir: string;
  workspaceRoot: string;
  realCommand: string;
  spec: InsideSandboxRelayBridgeSpec;
  extraDeniedPaths?: readonly string[];
}) {
  const { controlDir, workspaceRoot, sessionTempDir } = options;
  const roots = [sessionTempDir, workspaceRoot];
  const parent = assertHostControlDirIsolated(controlDir, roots);
  const command = fs.mkdtempSync(path.join(parent, "agent-"));
  const unregister = registerExecutableLauncher(command, (args) => {
    assertHostControlDirIsolated(command, roots);
    const launch = prepareRelayCommand({
      ...options,
      targetArgv: [options.realCommand, ...args],
    }, command);
    try {
      const request = buildSandboxContainerRequest(launch.request);
      const networkProxy = options.spec.seatbeltProxyUrl;
      if (networkProxy) {
        request.network = { ...request.network, runtimeConfig: { networkProxy } };
      }
      return {
        ...prepareMxcLaunch(launch.controlDir, request),
        dispose() {
          // The session retries cleanup when the binding is released. An exit
          // observer must not prevent OAR from notifying other listeners.
          try { launch.dispose(); } catch { /* still in use */ }
        },
      };
    } catch (error) {
      launch.dispose();
      throw error;
    }
  });
  return {
    command,
    dispose() {
      unregister();
      fs.rmSync(command, { recursive: true, force: true });
    },
  };
}
