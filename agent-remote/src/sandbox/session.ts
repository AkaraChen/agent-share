import * as fs from "node:fs";
import * as path from "node:path";
import type { AvailableInstallation } from "@botiverse/oar";
import type { HostApiKeyResolverFn } from "../credentials/index.ts";
import {
  issueSessionProxyToken,
  revokeSessionProxyToken,
  type SessionProxyTokenStore,
} from "../proxy/index.ts";
import { startSeatbeltRelay } from "./seatbelt.ts";
import { assertHostControlDirIsolated, createIsolatedHostControlDir } from "./index.ts";
import {
  bindSandboxedExecutable,
  startHostUnixRelay,
  type HostUnixRelay,
} from "./relay.ts";

interface SandboxSessionOptions {
  agentId: string;
  installation: AvailableInstallation;
  /** Borrowed from the ACP session. Also used for its non-sandbox data. */
  sessionTempDir: string;
  extraDeniedPaths?: readonly string[];
  resolveHostApiKey: HostApiKeyResolverFn;
  proxyServerPort?: number;
  proxyTokenStore?: SessionProxyTokenStore;
}

interface Workspace {
  workspaceRoot: string;
  mcpEndpoint?: { url: string; token: string };
}

interface SandboxLaunch {
  mcpEndpoint?: Workspace["mcpEndpoint"];
  effectiveInstallation: AvailableInstallation;
  extraEnv?: Record<string, string | null>;
}

export type SandboxSession = Awaited<ReturnType<typeof createSandboxSession>>;

/** Own all host resources for an inside Agent. Only the MCP relay changes with the workspace. */
export async function createSandboxSession(options: SandboxSessionOptions) {
  const { agentId, installation, sessionTempDir, extraDeniedPaths, proxyServerPort } = options;
  const credentials = options.resolveHostApiKey(agentId);
  if (!credentials?.apiKey.trim()) {
    throw new Error(`Static API key is required for agent "${agentId}" when placement="inside".`);
  }
  if (!proxyServerPort) {
    throw new Error("StaticApiKeyProxy server port is not configured on this server.");
  }

  const resources = new AsyncDisposableStack();
  const dispose = () => resources.disposeAsync();
  let controlDir: string | undefined;
  let executable: ReturnType<typeof bindSandboxedExecutable> | undefined;
  let mcpRelay: HostUnixRelay | undefined;
  let seatbelt: ReturnType<typeof startSeatbeltRelay> | undefined;

  // The actual workspace is known only after the tools backend has selected it.
  // Recheck the new root before exposing it to tools on every switch.
  function controlDirFor(workspaceRoot: string): string {
    if (resources.disposed) throw new Error("Sandbox session closed.");
    const roots = [sessionTempDir, workspaceRoot];
    if (controlDir) return assertHostControlDirIsolated(controlDir, roots);
    const dir = createIsolatedHostControlDir("agent-remote-ctrl-", roots);
    resources.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
    controlDir = dir;
    return dir;
  }

  function toolPolicy(workspaceRoot: string) {
    return {
      networkMode: "none" as const,
      sessionTempDir,
      extraDeniedPaths: installation.via === "executable"
        ? [...(extraDeniedPaths ?? []), controlDirFor(workspaceRoot)]
        : extraDeniedPaths,
    };
  }

  async function releaseWorkspace() {
    const current = mcpRelay;
    mcpRelay = undefined;
    const listener = seatbelt;
    seatbelt = undefined;
    const previous = executable;
    executable = undefined;
    try {
      previous?.dispose();
    } finally {
      await listener?.close();
      await current?.close();
    }
  }

  try {
    const { provider, upstreamBaseUrl, apiKey } = credentials;
    const store = options.proxyTokenStore ?? {
      issue: issueSessionProxyToken,
      revoke: revokeSessionProxyToken,
    };
    const { token } = store.issue({ agentId, provider, upstreamBaseUrl, apiKey });
    resources.defer(() => { store.revoke(token); });

    const proxySocketPath = path.join(sessionTempDir, "proxy.sock");
    const useSeatbelt = process.platform === "darwin" && installation.via === "executable";
    if (!useSeatbelt) {
      const proxy = await startHostUnixRelay({ socketPath: proxySocketPath, targetPort: proxyServerPort });
      resources.defer(() => proxy.close());
    }
    resources.defer(releaseWorkspace);

    // The session lease serializes workspace changes and drains callers before disposal.
    async function bindWorkspace({ workspaceRoot, mcpEndpoint }: Workspace): Promise<SandboxLaunch> {
      if (resources.disposed) throw new Error("Sandbox session closed.");
      if (executable || mcpRelay) throw new Error("Previous workspace is still bound.");
      const mcpPort = mcpEndpoint && Number(new URL(mcpEndpoint.url).port);
      if (useSeatbelt) {
        seatbelt = startSeatbeltRelay({ apiPort: proxyServerPort!, token, mcp: mcpEndpoint });
      } else if (mcpPort) {
        mcpRelay = await startHostUnixRelay({
          socketPath: path.join(sessionTempDir, "mcp.sock"),
          targetPort: mcpPort,
        });
      }
      try {
        if (installation.via === "executable") {
          executable = bindSandboxedExecutable({
            sessionTempDir,
            controlDir: controlDirFor(workspaceRoot),
            workspaceRoot,
            realCommand: installation.command,
            extraDeniedPaths,
            spec: {
              proxySocketPath, proxySessionToken: token, agentId, provider,
              seatbeltProxyUrl: seatbelt?.url,
              mcpSocketPath: mcpRelay?.socketPath, mcpPort, mcpToken: mcpEndpoint?.token,
            },
          });
          return {
            effectiveInstallation: { ...installation, command: executable.command },
            mcpEndpoint: seatbelt?.mcpEndpoint,
          };
        }
        // Bundled runtimes start their own child. Never pass the host key to it.
        return {
          effectiveInstallation: installation,
          extraEnv: {
            AGENT_REMOTE_PLACEMENT: "inside",
            AGENT_REMOTE_SANDBOX_TEMP_DIR: sessionTempDir,
            AGENT_REMOTE_WORKSPACE_ROOT: workspaceRoot,
            AGENT_REMOTE_PROXY_SOCKET: proxySocketPath,
            AGENT_REMOTE_PROXY_TOKEN: token,
            AGENT_REMOTE_PROXY_PROVIDER: provider,
            ...(mcpRelay ? { AGENT_REMOTE_MCP_SOCKET: mcpRelay.socketPath } : {}),
            ...(mcpPort ? { AGENT_REMOTE_MCP_PORT: String(mcpPort) } : {}),
            ...(mcpEndpoint ? { AGENT_REMOTE_MCP_TOKEN: mcpEndpoint.token } : {}),
          },
        };
      } catch (error) {
        await releaseWorkspace().catch(() => {});
        throw error;
      }
    }

    return { toolPolicy, bindWorkspace, releaseWorkspace, dispose };
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
}
