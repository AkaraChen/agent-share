import * as fs from "node:fs";
import { spawnWithExtendedOptions } from "@microsoft/mxc-sdk/v1";
import {
  ensureKoffiAddonExtracted,
  ensureNativeAssetsExtracted,
} from "../runtime/native-assets.ts";
import { buildSandboxRelayInvocation } from "./sandbox-relay.ts";
import {
  buildSandboxContainerRequest,
  resolveSafeReadonlyExecutablePaths,
  type SandboxNetworkMode,
} from "../sandbox/index.ts";

export interface SandboxExecConfig {
  workspaceRoot: string;
  workingDirectory?: string;
  sessionTempDir: string;
  networkMode: SandboxNetworkMode;
  proxyUrl?: string;
  extraEnv?: Record<string, string>;
  extraReadonlyPaths?: string[];
  extraDeniedPaths?: string[];
  timeoutMs?: number;
  /** Either a raw shell command string, or `relaySpecPath` + `realCommand` (combined with CLI trailing args). */
  command?: string;
  relaySpecPath?: string;
  realCommand?: string;
}

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * Hidden internal subcommand handler (`agent-remote __sandbox-exec --config <path> [-- <args...>]`).
 * Executes the configured command inside `@microsoft/mxc-sdk/v1` via
 * `spawnWithExtendedOptions(..., { stdio: "inherit" })`, preserving full
 * `buildSandboxFilesystemPolicy` (including `deniedPaths`) and clean signal teardown.
 */
export async function runHiddenSandboxExec(argv: readonly string[]): Promise<number> {
  ensureNativeAssetsExtracted();
  await ensureKoffiAddonExtracted();

  let configPath: string | undefined;
  let trailingArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      trailingArgs = argv.slice(i + 1);
      break;
    }
    if (token === "--config" && i + 1 < argv.length) {
      configPath = argv[i + 1];
      i += 1;
    }
  }

  if (!configPath) {
    process.stderr.write("[agent-remote __sandbox-exec] Missing --config <path>\n");
    return 2;
  }

  const rawConfig = fs.readFileSync(configPath, "utf8");
  const config = JSON.parse(rawConfig) as SandboxExecConfig;

  let command: string;
  const extraEnv = config.extraEnv;
  const extraReadonly = new Set<string>(config.extraReadonlyPaths ?? []);

  if (config.command) {
    command = config.command;
  } else if (config.relaySpecPath && config.realCommand) {
    const relayInvocation = buildSandboxRelayInvocation(config.relaySpecPath, [
      config.realCommand,
      ...trailingArgs,
    ]);
    for (const roPath of relayInvocation.extraReadonlyPaths) {
      extraReadonly.add(roPath);
    }
    for (const roPath of resolveSafeReadonlyExecutablePaths(config.realCommand)) {
      extraReadonly.add(roPath);
    }
    const fullArgv = [relayInvocation.command, ...relayInvocation.args];
    command = fullArgv.map(shellQuote).join(" ");
  } else {
    process.stderr.write(
      "[agent-remote __sandbox-exec] Config must specify either `command` or `relaySpecPath`+`realCommand`\n",
    );
    return 2;
  }

  const request = buildSandboxContainerRequest({
    command,
    workspaceRoot: config.workspaceRoot,
    workingDirectory: config.workingDirectory ?? config.workspaceRoot,
    sessionTempDir: config.sessionTempDir,
    networkMode: config.networkMode ?? "none",
    proxyUrl: config.proxyUrl,
    timeoutMs: config.timeoutMs,
    extraEnv,
    extraReadonlyPaths: Array.from(extraReadonly),
    extraDeniedPaths: config.extraDeniedPaths,
  });

  const proc = await spawnWithExtendedOptions(request, { stdio: "inherit" });

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    try {
      proc.kill();
    } catch {
      // Ignore if already exited
    }
    try {
      proc.dispose();
    } catch {
      // Ignore double dispose
    }
  };

  const onSignal = () => {
    cleanup();
    process.exit(143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const waitResult = await proc.wait();
    return waitResult.timedOut ? 124 : waitResult.exitCode;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (!disposed) {
      disposed = true;
      try {
        proc.dispose();
      } catch {
        // Ignore
      }
    }
  }
}
