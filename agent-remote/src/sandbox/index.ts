import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  getAvailableBackends,
  getPlatformSupport,
  policy,
  run as mxcRun,
  spawn as mxcSpawn,
  type AvailableBackend,
  type ContainerRequest,
  type Containment,
  type ContainmentBackend,
  type ExecutionResult,
  type FilesystemPolicy,
  type MxcProcess,
  type NetworkPolicy,
  type PlatformSupport,
} from "@microsoft/mxc-sdk/v1";
import { prepareMxcLaunch } from "./mxc.ts";
import type { AgentPlacement } from "../contracts/index.ts";
import { startAntiLanProxy, type AntiLanProxyServer } from "../network/anti-lan-proxy.ts";
import { getForbiddenEgressCidrs } from "../network/ip-guard.ts";
import {
  ensureKoffiAddonExtracted,
  ensureNativeAssetsExtracted,
} from "../runtime/native-assets.ts";
import { killProcessTree } from "../tools/workspace-path.ts";

export type SandboxNetworkMode = "none" | "public-only";

export class SandboxPlacementError extends Error {
  readonly code = "SANDBOX_PLACEMENT_FORBIDDEN";

  constructor(message: string) {
    super(message);
    this.name = "SandboxPlacementError";
  }
}

export class SandboxCapabilityError extends Error {
  readonly code = "SANDBOX_CAPABILITY_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "SandboxCapabilityError";
  }
}

/**
 * Enforces the hard placement invariant:
 * - `"inside"` sandbox is ONLY allowed when a static API key is configured.
 * - Subscription-authenticated agents MUST ALWAYS run `"outside"` the sandbox.
 */
export function assertPlacementAllowed(params: {
  placement: AgentPlacement;
  hasStaticApiKey: boolean;
  sandboxAvailable?: boolean;
}): void {
  if (params.placement === "inside" && !params.hasStaticApiKey) {
    throw new SandboxPlacementError(
      'Agent placement "inside" requires a configured static API key. Subscription-authenticated agents must run "outside" the sandbox.',
    );
  }
  if (params.placement === "inside" && params.sandboxAvailable === false) {
    throw new SandboxCapabilityError(
      'Agent placement "inside" is unavailable because no usable sandbox backend is available on this host.',
    );
  }
}

import {
  checkLinuxBubblewrapExecution,
  isHostSandboxAvailable,
  resetSandboxProbeCacheForTests,
  setCachedHostSandboxAvailable,
} from "./host-check.ts";

export { isHostSandboxAvailable, resetSandboxProbeCacheForTests };

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  support: PlatformSupport;
  backends: AvailableBackend[];
  canEnforceNoneNetwork: boolean;
  canEnforcePublicOnlyNetwork: boolean;
  publicOnlyUnavailableReason: string | null;
}

/**
 * Reconciles `getPlatformSupport()` with native FFI `getAvailableBackends()`.
 * In single-file `$bunfs` binaries, MXC's JS `bwrap-probe-worker.js` worker lookup
 * can fail even though native `libmxc_ffi` (`getAvailableBackends()`) succeeds and
 * reports live backends and their capabilities/warnings.
 */
function reconcilePlatformSupportWithBackends(
  support: PlatformSupport,
  backends: readonly AvailableBackend[],
  platform: NodeJS.Platform,
): PlatformSupport {
  if (support.isSupported && support.availableMethods.length > 0) {
    return support;
  }

  const concreteBackends = backends.filter(
    (entry): entry is AvailableBackend & { backend: ContainmentBackend } =>
      entry.backend !== "unknown",
  );
  if (concreteBackends.length === 0) {
    return support;
  }

  const availableMethods = Array.from(new Set(concreteBackends.map((entry) => entry.backend)));
  const reconciled: PlatformSupport = {
    ...support,
    isSupported: true,
    reason: "",
    availableMethods,
  };

  if (platform === "linux") {
    const bw = concreteBackends.find((entry) => entry.backend === "bubblewrap");
    if (bw) {
      reconciled.bubblewrapNetwork = {
        proxyEnforcement: bw.capabilities.includes("proxyEnforcement")
          ? "supported"
          : "unsupported",
        warnings: [...bw.warnings],
      };
    }
  }

  return reconciled;
}

export function probeSandboxCapabilities(): SandboxCapabilities {
  ensureNativeAssetsExtracted();
  const rawSupport = getPlatformSupport();
  let backends = getAvailableBackends();
  const platform = process.platform;
  let support = reconcilePlatformSupportWithBackends(rawSupport, backends, platform);

  if (platform === "linux" && support.availableMethods.includes("bubblewrap")) {
    const bwrapExec = checkLinuxBubblewrapExecution();
    if (!bwrapExec.ok) {
      const remaining = support.availableMethods.filter((method) => method !== "bubblewrap");
      backends = backends.filter((entry) => entry.backend !== "bubblewrap");
      support = {
        ...support,
        isSupported: remaining.length > 0,
        reason: remaining.length > 0 ? support.reason : bwrapExec.reason,
        availableMethods: remaining,
        unavailableReasons: {
          ...support.unavailableReasons,
          bubblewrap: bwrapExec.reason,
        },
      };
    }
  }

  // The v1 process request targets ProcessContainer. Other Windows backends
  // (WSLC/Hyperlight) cannot run this request even when installed.
  const canEnforceNoneNetwork = support.isSupported && (platform === "win32"
    ? support.availableMethods.includes("processcontainer")
    : support.availableMethods.length > 0);
  setCachedHostSandboxAvailable(canEnforceNoneNetwork);

  let canEnforcePublicOnlyNetwork = false;
  let publicOnlyUnavailableReason: string | null = null;

  if (!support.isSupported || support.availableMethods.length === 0) {
    publicOnlyUnavailableReason =
      support.reason || "No supported MXC sandbox backend is available on this host.";
  } else if (platform === "linux") {
    const bwNet = support.bubblewrapNetwork;
    if (bwNet?.proxyEnforcement === "supported") {
      canEnforcePublicOnlyNetwork = true;
    } else {
      const details = bwNet?.warnings?.join("; ") || "slirp4netns / private network namespace unavailable";
      publicOnlyUnavailableReason = `Linux bubblewrap cannot enforce "public-only" network isolation on this host: ${details}`;
    }
  } else if (platform === "win32") {
    canEnforcePublicOnlyNetwork = support.availableMethods.includes("processcontainer");
    if (!canEnforcePublicOnlyNetwork) {
      publicOnlyUnavailableReason =
        "Windows processcontainer backend is required for public-only network enforcement.";
    }
  } else if (platform === "darwin") {
    canEnforcePublicOnlyNetwork = support.availableMethods.includes("seatbelt");
    if (!canEnforcePublicOnlyNetwork) {
      publicOnlyUnavailableReason =
        "macOS seatbelt backend is required for public-only network enforcement.";
    }
  } else {
    publicOnlyUnavailableReason = `Unsupported platform for public-only network enforcement: ${platform}`;
  }

  return {
    platform,
    support,
    backends,
    canEnforceNoneNetwork,
    canEnforcePublicOnlyNetwork,
    publicOnlyUnavailableReason,
  };
}

const SYSTEM_READONLY_CANDIDATES_POSIX = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc/resolv.conf",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
];

export const DEFAULT_SENSITIVE_HOME_SUBDIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config",
  ".claude",
  ".claude.json",
  ".claude.json.api",
  ".claude-oauth-credentials.json",
  ".codex",
  ".amp",
  ".eta",
  ".gemini",
  ".grok",
  ".kimi",
  ".qwen",
  ".cursor",
  ".local/share/opencode",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".docker",
  ".kube",
  ".pki",
] as const;

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return trailing.length > 0
        ? path.join(realAncestor, ...trailing.reverse())
        : realAncestor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isSameOrAncestorPath(ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : `${ancestor}${path.sep}`;
  return descendant.startsWith(prefix);
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrAncestorPath(a, b) || isSameOrAncestorPath(b, a);
}

function getEffectiveHomeDirs(): string[] {
  const dirs = new Set<string>();
  const envHome = process.env.HOME?.trim();
  if (envHome) {
    dirs.add(path.resolve(envHome));
  }
  const osHome = os.homedir();
  if (osHome) {
    dirs.add(path.resolve(osHome));
  }
  return Array.from(dirs);
}

/**
 * Returns true if `candidate` is a broad host directory that must never be
 * mounted read-only into an `inside` sandbox (`$HOME`, `/`, `os.tmpdir()`,
 * or any ancestor directory of `$HOME`).
 */
export function isBroadHostDirectory(candidate: string): boolean {
  if (!candidate) return true;
  const resolved = path.resolve(candidate);
  const real = safeRealpath(resolved);
  const root = path.parse(resolved).root;
  const realRoot = path.parse(real).root;

  if (resolved === root || real === realRoot) {
    return true;
  }

  const tmpResolved = path.resolve(os.tmpdir());
  const tmpReal = safeRealpath(tmpResolved);
  if (
    resolved === tmpResolved ||
    real === tmpResolved ||
    resolved === tmpReal ||
    real === tmpReal
  ) {
    return true;
  }

  for (const homeResolved of getEffectiveHomeDirs()) {
    const homeReal = safeRealpath(homeResolved);
    if (
      isSameOrAncestorPath(resolved, homeResolved) ||
      isSameOrAncestorPath(real, homeResolved) ||
      isSameOrAncestorPath(resolved, homeReal) ||
      isSameOrAncestorPath(real, homeReal)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Ensures `controlDir` is not a broad host directory and does not overlap
 * (directly or via symlinks) any sandbox-writable root, then creates it `0o700`.
 */
export function assertHostControlDirIsolated(
  controlDir: string,
  forbiddenRoots: readonly string[],
): string {
  const resolvedControl = path.resolve(controlDir);
  if (isBroadHostDirectory(resolvedControl)) {
    throw new Error(
      `Host sandbox controlDir "${resolvedControl}" must not be a broad host directory.`,
    );
  }
  const realControl = canonicalizePath(resolvedControl);
  for (const root of forbiddenRoots) {
    const resolvedRoot = path.resolve(root);
    const realRoot = canonicalizePath(resolvedRoot);
    if (pathsOverlap(resolvedControl, resolvedRoot) || pathsOverlap(realControl, realRoot)) {
      throw new Error(
        `Host sandbox controlDir "${resolvedControl}" must not overlap sandbox-writable path "${resolvedRoot}".`,
      );
    }
  }
  fs.mkdirSync(resolvedControl, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(resolvedControl, 0o700);
  }
  return resolvedControl;
}

/**
 * Creates a `0o700` host-only control directory under `os.tmpdir()` and verifies
 * it cannot fall inside any sandbox-writable root (e.g. when `workspaceRoot` or
 * `sessionTempDir` is or encloses `os.tmpdir()`).
 */
export function createIsolatedHostControlDir(
  prefix: string,
  forbiddenRoots: readonly string[],
): string {
  const resolvedTmp = path.resolve(os.tmpdir());
  const realTmp = canonicalizePath(resolvedTmp);
  for (const root of forbiddenRoots) {
    const resolvedRoot = path.resolve(root);
    const realRoot = canonicalizePath(resolvedRoot);
    if (
      isSameOrAncestorPath(resolvedRoot, resolvedTmp) ||
      isSameOrAncestorPath(realRoot, realTmp)
    ) {
      throw new Error(
        `Host sandbox control directory under "${resolvedTmp}" would overlap sandbox-writable path "${resolvedRoot}".`,
      );
    }
  }
  const dir = fs.mkdtempSync(path.join(resolvedTmp, prefix));
  try {
    return assertHostControlDirIsolated(dir, forbiddenRoots);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Resolves safe read-only mount path(s) for an executable or file argument.
 * When the parent directory is a broad host directory (`$HOME`, `/`,
 * `os.tmpdir()`, or an ancestor of `$HOME`), mounts ONLY the file itself
 * (and its `realpathSync` target when not a broad directory).
 */
export function resolveSafeReadonlyExecutablePaths(targetPath: string): string[] {
  if (!targetPath || !path.isAbsolute(targetPath)) {
    return [];
  }
  const resolved = path.resolve(targetPath);
  try {
    if (!fs.existsSync(resolved)) {
      return [];
    }
  } catch {
    return [];
  }

  const results = new Set<string>();
  const parentDir = path.dirname(resolved);
  if (!isBroadHostDirectory(parentDir)) {
    results.add(parentDir);
  } else if (!isBroadHostDirectory(resolved)) {
    results.add(resolved);
  }

  const realTarget = safeRealpath(resolved);
  if (realTarget !== resolved && !isBroadHostDirectory(realTarget)) {
    const realParent = path.dirname(realTarget);
    if (!isBroadHostDirectory(realParent)) {
      results.add(realParent);
    } else {
      results.add(realTarget);
    }
  }

  return Array.from(results);
}

function dedupeExistingPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of paths) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    try {
      if (fs.existsSync(resolved)) {
        seen.add(resolved);
        result.push(resolved);
      }
    } catch {
      // Ignore unreadable paths
    }
  }
  return result;
}

export interface BuildSandboxFilesystemPolicyOptions {
  workspaceRoot: string;
  sessionTempDir: string;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
}

export function buildSandboxFilesystemPolicy(
  options: BuildSandboxFilesystemPolicyOptions,
): FilesystemPolicy {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const sessionTempDir = path.resolve(options.sessionTempDir);

  const readwritePaths = Array.from(new Set([workspaceRoot, sessionTempDir]));
  const readwriteSet = new Set(readwritePaths);

  const defaultDeniedCandidates = getEffectiveHomeDirs().flatMap((homeDir) =>
    DEFAULT_SENSITIVE_HOME_SUBDIRS.map((sub) => path.join(homeDir, sub)),
  );
  const deniedPaths = dedupeExistingPaths([
    ...defaultDeniedCandidates,
    ...(options.extraDeniedPaths ?? []),
  ]).filter((p) => !readwriteSet.has(p));
  const deniedSet = new Set(deniedPaths);

  const toolsPolicy = policy.filesystem.getAvailableToolsPolicy();
  const safeToolsReadonly = toolsPolicy.readonlyPaths.filter(
    (p) => !isBroadHostDirectory(p),
  );
  const safeExtraReadonly = (options.extraReadonlyPaths ?? []).filter(
    (p) => !isBroadHostDirectory(p),
  );
  const systemCandidates =
    process.platform === "win32" ? [] : SYSTEM_READONLY_CANDIDATES_POSIX;

  const readonlyPaths = dedupeExistingPaths([
    ...safeToolsReadonly,
    ...systemCandidates,
    ...safeExtraReadonly,
  ]).filter((p) => !readwriteSet.has(p) && !deniedSet.has(p));

  return {
    readwritePaths,
    readonlyPaths,
    deniedPaths,
    clearPolicyOnExit: true,
  };
}

export interface BuildSandboxNetworkPolicyOptions {
  mode: SandboxNetworkMode;
  platform?: NodeJS.Platform;
  support?: PlatformSupport;
  /** Anti-LAN proxy URL used for Seatbelt or proxy-enforced backends. */
  proxyUrl?: string;
}

/**
 * Constructs a fail-closed MXC V1 `NetworkPolicy`.
 * Throws `SandboxCapabilityError` if the host cannot enforce `"public-only"`
 * without silently degrading to shared host networking.
 */
export function buildSandboxNetworkPolicy(
  options: BuildSandboxNetworkPolicyOptions,
): NetworkPolicy {
  if (options.mode === "none") {
    return {
      egress: { default: "deny" },
      ingress: { default: "deny", hostLoopback: "deny" },
    };
  }

  const platform = options.platform ?? process.platform;
  const support = options.support ?? probeSandboxCapabilities().support;

  if (!support.isSupported || support.availableMethods.length === 0) {
    throw new SandboxCapabilityError(
      support.reason || 'Cannot enforce "public-only" network policy: no supported sandbox backend.',
    );
  }

  if (platform === "linux") {
    if (support.bubblewrapNetwork?.proxyEnforcement !== "supported") {
      const reasons =
        support.bubblewrapNetwork?.warnings?.join("; ") ||
        "slirp4netns / unprivileged network namespace enforcement is unavailable";
      throw new SandboxCapabilityError(
        `Fail-closed: Linux host cannot enforce "public-only" network isolation (${reasons}).`,
      );
    }

    const forbiddenCidrs = getForbiddenEgressCidrs();
    return {
      egress: {
        default: "allow",
        deny: [
          {
            to: forbiddenCidrs.map((cidr) => ({ cidr })),
          },
        ],
      },
      ingress: { default: "deny", hostLoopback: "deny" },
      ...(options.proxyUrl ? { runtimeConfig: { networkProxy: options.proxyUrl } } : {}),
    };
  }

  if (platform === "win32") {
    if (!support.availableMethods.includes("processcontainer")) {
      throw new SandboxCapabilityError(
        'Fail-closed: Windows processcontainer backend is unavailable for "public-only" policy.',
      );
    }
    const forbiddenCidrs = getForbiddenEgressCidrs();
    return {
      egress: {
        default: "allow",
        deny: [
          {
            to: forbiddenCidrs.map((cidr) => ({ cidr })),
          },
        ],
      },
      ingress: { default: "deny", hostLoopback: "deny" },
    };
  }

  if (platform === "darwin") {
    if (!support.availableMethods.includes("seatbelt")) {
      throw new SandboxCapabilityError(
        'Fail-closed: macOS seatbelt backend is unavailable for "public-only" policy.',
      );
    }
    if (!options.proxyUrl) {
      throw new SandboxCapabilityError(
        'Fail-closed: macOS seatbelt "public-only" mode requires an anti-LAN proxyUrl.',
      );
    }
    return {
      egress: { default: "deny" },
      ingress: { default: "deny", hostLoopback: "deny" },
      runtimeConfig: { networkProxy: options.proxyUrl },
    };
  }

  throw new SandboxCapabilityError(
    `Fail-closed: unsupported platform "${platform}" for "public-only" network enforcement.`,
  );
}

export function buildSandboxEnvironment(options: {
  sessionTempDir: string;
  extraEnv?: Record<string, string>;
}): Record<string, string> {
  const safePath =
    process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return {
    PATH: safePath,
    HOME: path.resolve(options.sessionTempDir),
    TMPDIR: path.resolve(options.sessionTempDir),
    LANG: process.env.LANG ?? "C.UTF-8",
    TERM: process.env.TERM ?? "xterm-256color",
    ...options.extraEnv,
  };
}

export interface SandboxExecutionOptions {
  command: string;
  workspaceRoot: string;
  workingDirectory?: string;
  sessionTempDir?: string;
  networkMode?: SandboxNetworkMode;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: readonly string[];
  extraDeniedPaths?: readonly string[];
  containment?: Containment;
  signal?: AbortSignal;
  /** Optional platform support override (primarily for tests). */
  platformSupport?: PlatformSupport;
  /** Optional explicit proxy URL (otherwise started automatically when needed). */
  proxyUrl?: string;
}

export function buildSandboxContainerRequest(
  options: SandboxExecutionOptions & { sessionTempDir: string },
): ContainerRequest {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const workingDirectory = options.workingDirectory
    ? path.resolve(options.workingDirectory)
    : workspaceRoot;

  const filesystem = buildSandboxFilesystemPolicy({
    workspaceRoot,
    sessionTempDir: options.sessionTempDir,
    extraReadonlyPaths: options.extraReadonlyPaths,
    extraDeniedPaths: options.extraDeniedPaths,
  });

  const network = buildSandboxNetworkPolicy({
    mode: options.networkMode ?? "none",
    support: options.platformSupport,
    proxyUrl: options.proxyUrl,
  });

  const environment = buildSandboxEnvironment({
    sessionTempDir: options.sessionTempDir,
    extraEnv: options.extraEnv,
  });

  return {
    command: options.command,
    workingDirectory,
    filesystem,
    network,
    environment,
    inheritDefaultEnvironment: false,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.containment ? { containment: options.containment } : { containment: { type: "process" } }),
  };
}

export interface SpawnedSandboxProcess {
  readonly process: MxcProcess;
  readonly sessionTempDir: string;
  wait(): Promise<{ exitCode: number; timedOut: boolean }>;
  kill(): void;
  dispose(): Promise<void>;
}

/**
 * Spawns a command inside an MXC sandbox with `AbortSignal` cancellation and
 * deterministic cleanup (`dispose()`).
 */
export async function spawnInSandbox(
  options: SandboxExecutionOptions,
): Promise<SpawnedSandboxProcess> {
  ensureNativeAssetsExtracted();
  await ensureKoffiAddonExtracted();

  const createdTempDir = !options.sessionTempDir;
  const sessionTempDir =
    options.sessionTempDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "agent-remote-sandbox-"));
  fs.mkdirSync(sessionTempDir, { recursive: true, mode: 0o700 });

  let managedProxy: AntiLanProxyServer | null = null;
  let proxyUrl = options.proxyUrl;

  try {
    const networkMode = options.networkMode ?? "none";
    if (networkMode === "public-only" && process.platform === "darwin" && !proxyUrl) {
      managedProxy = await startAntiLanProxy();
      proxyUrl = managedProxy.url;
    }

    const request = buildSandboxContainerRequest({
      ...options,
      sessionTempDir,
      proxyUrl,
    });

    if (options.signal?.aborted) {
      throw new Error("Sandbox execution aborted before launch.");
    }

    const child = await mxcSpawn(request);

    let disposed = false;
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // Ignore if already exited
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      options.signal?.removeEventListener("abort", onAbort);
      try {
        child.dispose();
      } catch {
        // Ignore double-dispose
      }
      if (managedProxy) {
        await managedProxy.close().catch(() => {});
        managedProxy = null;
      }
      if (createdTempDir) {
        fs.rmSync(sessionTempDir, { recursive: true, force: true });
      }
    };

    return {
      process: child,
      sessionTempDir,
      wait: () => child.wait(),
      kill: () => child.kill(),
      dispose,
    };
  } catch (err) {
    if (managedProxy) {
      await managedProxy.close().catch(() => {});
    }
    if (createdTempDir) {
      fs.rmSync(sessionTempDir, { recursive: true, force: true });
    }
    throw err;
  }
}

/**
 * Runs a command to completion inside an MXC sandbox and captures stdout/stderr/exitCode.
 * For cancellable calls Bun owns the pipes to the native MXC executor.
 * Without cancellation the SDK captures the output in process.
 */
export async function runInSandbox(options: SandboxExecutionOptions): Promise<ExecutionResult> {
  ensureNativeAssetsExtracted();
  await ensureKoffiAddonExtracted();

  if (options.signal?.aborted) {
    throw new Error("Sandbox execution aborted before launch.");
  }

  const createdTempDir = !options.sessionTempDir;
  const sessionTempDir =
    options.sessionTempDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "agent-remote-sandbox-"));
  fs.mkdirSync(sessionTempDir, { recursive: true, mode: 0o700 });

  let managedProxy: AntiLanProxyServer | null = null;
  let hostConfigDir: string | undefined;
  let proxyUrl = options.proxyUrl;

  try {
    const networkMode = options.networkMode ?? "none";
    if (networkMode === "public-only" && process.platform === "darwin" && !proxyUrl) {
      managedProxy = await startAntiLanProxy();
      proxyUrl = managedProxy.url;
    }

    if (!options.signal) {
      return await mxcRun(buildSandboxContainerRequest({ ...options, sessionTempDir, proxyUrl }));
    }
    // MXC's native stdio handles expect Node streams. Use the same policy with
    // normal child_process pipes under Bun and keep the config host-only.
    hostConfigDir = createIsolatedHostControlDir("agent-remote-exec-", [
      options.workspaceRoot,
      sessionTempDir,
    ]);
    const invocation = prepareMxcLaunch(hostConfigDir, buildSandboxContainerRequest({
      ...options,
      sessionTempDir,
      proxyUrl,
      // Leave MXC a backstop if the parent is lost. The parent reports an
      // ordinary deadline as exit 124 before MXC returns a generic failure.
      timeoutMs: options.timeoutMs && options.timeoutMs > 0
        ? options.timeoutMs + 1000 : options.timeoutMs,
      extraDeniedPaths: [...(options.extraDeniedPaths ?? []), hostConfigDir],
    }));
    if (options.signal.aborted) throw new Error("Sandbox execution aborted before launch.");
    const isPosix = process.platform !== "win32";
    const child = spawnChild(invocation.command, invocation.args, {
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let aborted = false;
    let timedOut = false;
    let fallbackKillTimer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      // Seatbelt children can outlive the MXC launcher. Collect and stop
      // the tree while the parent still exists, before it can orphan them.
      if (process.platform !== "linux" && child.pid !== undefined) {
        void killProcessTree(child.pid, "SIGKILL");
      } else {
        try {
          child.kill("SIGTERM"); // let Bubblewrap tear down its namespace
        } catch {
          // Already exited.
        }
      }

      // Bound the wait if the executor did not exit gracefully.
      fallbackKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.pid !== undefined) {
          void killProcessTree(child.pid, "SIGKILL").finally(() => {
            if (isPosix && child.pid !== undefined) {
              try {
                process.kill(-child.pid, "SIGKILL");
              } catch {
                // Process group already exited
              }
            }
          });
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 150);
      fallbackKillTimer.unref?.();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    // MXC's CLI reports its own timeouts as a generic backend failure. Own the
    // deadline here too, so a tool timeout stays distinct from a normal exit.
    const deadline = options.timeoutMs && options.timeoutMs > 0
      ? setTimeout(() => {
          if (aborted || child.exitCode !== null || child.signalCode !== null) return;
          timedOut = true;
          onAbort();
        }, options.timeoutMs)
      : undefined;
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      let settled = false;
      const done = (code: number | null) => {
        if (settled) return;
        settled = true;
        resolve(code);
      };
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      // When aborted, resolve on `exit` without waiting indefinitely for any orphaned
      // descendant to close inherited stdout/stderr pipes.
      child.once("exit", (code) => {
        if (aborted) {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done(code);
        }
      });
      child.once("close", (code) => done(code));
    }).finally(() => {
      clearTimeout(deadline);
      if (fallbackKillTimer !== null) {
        clearTimeout(fallbackKillTimer);
        fallbackKillTimer = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    });

    if (aborted && !timedOut) {
      throw new Error("Sandbox execution aborted.");
    }

    return {
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
      exitCode: timedOut ? 124 : exitCode ?? 1,
      timedOut,
      warnings: [],
    };
  } finally {
    if (managedProxy) {
      await managedProxy.close().catch(() => {});
    }
    if (hostConfigDir) {
      fs.rmSync(hostConfigDir, { recursive: true, force: true });
    }
    if (createdTempDir) {
      fs.rmSync(sessionTempDir, { recursive: true, force: true });
    }
  }
}
