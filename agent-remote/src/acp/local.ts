import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentConnection } from "@agentclientprotocol/sdk/unstable";
import type { Runtime } from "@botiverse/oar";
import { computeAgentPlacement, preferredAgentPlacement, type AgentProbeFn } from "../agents/index.ts";
import type { AgentPlacement } from "../contracts/index.ts";
import { resolveHostStaticApiKeyForAgent, type HostApiKeyResolverFn } from "../credentials/index.ts";
import { openDatabase, user as userTable } from "../db/index.ts";
import type { ToolsLocation } from "../engine/command.ts";
import {
  createSessionProxyTokenStore,
  createStaticApiKeyProxyApp,
} from "../proxy/index.ts";
import { probeSandboxCapabilities } from "../sandbox/index.ts";
import { assertSafeClientWorkspaceCwd } from "../tools/workspace-path.ts";
import {
  serveAcpOverChannel,
  type AcpChannelTransport,
  type AuthenticatedSshUser,
} from "./gateway.ts";
import { AcpSessionManager } from "./session-manager.ts";

export interface LocalAcpOptions {
  agentId: string;
  placement?: AgentPlacement | "auto";
  tools?: ToolsLocation;
  disabledTools?: ReadonlySet<string>;
  /** Explicit CLI `--cwd`. When omitted, `$HOME`/`/` validation is deferred to `session/new` / `session/load`. */
  cwd?: string;
  allowHome?: boolean;
  dataDir?: string;
  extraDeniedPaths?: readonly string[];
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
  /** Test-only hook to allow StaticApiKeyProxy to forward to a local mock upstream. */
  allowInternalUpstreamForTests?: boolean;
  onCleanupComplete?: () => void;
}

export interface LocalAcpSessionHandle {
  readonly connection: AgentConnection;
  readonly proxyPort?: number;
  close(): Promise<void>;
}

const LOCAL_USER: AuthenticatedSshUser = {
  id: "local",
  username: "local",
  name: "Local User",
  role: "admin",
  disabledAgents: [],
};

// A probe and a conversation can cold-start together. Serialize only startup
// using a separate SQLite lock, since Drizzle runs its own migration transaction.
// Closing the handle (including on process exit) releases the reservation.
function openLocalDatabase(historyDir?: string) {
  if (!historyDir) return openDatabase(":memory:");
  fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const lock = new Database(path.join(historyDir, "init.lock"), { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
    return openDatabase(path.join(historyDir, "local.db"));
  } finally {
    lock.close();
  }
}

/** Direct stdio ACP. Only an explicit data directory opts in to durable history. */
export async function startLocalAcpSession(
  options: LocalAcpOptions & { channel: AcpChannelTransport },
): Promise<LocalAcpSessionHandle> {
  const tools: ToolsLocation = options.tools ?? "client";

  // If `--cwd` was explicitly provided on the CLI in client tools mode, fail fast
  // before entering ACP handshake. When omitted, defer to `session/new` / `session/load`
  // so `initialize`-only health probes succeed even from `$HOME` or `/`.
  if (tools === "client" && options.cwd !== undefined) {
    assertSafeClientWorkspaceCwd(options.cwd, options.allowHome);
  }

  // Resolve once, before proxy setup. Admission rechecks the selected mode
  // and a failure to start an isolated session never retries on the host.
  let placement = options.placement ?? "outside";
  if (placement === "auto") {
    const key = options.resolveHostApiKey
      ? options.resolveHostApiKey(options.agentId)
      : resolveHostStaticApiKeyForAgent(options.agentId, { strict: true });
    const available = key !== null && probeSandboxCapabilities().canEnforceNoneNetwork;
    placement = preferredAgentPlacement(options.agentId, computeAgentPlacement(key !== null, available));
  }

  const configuredDir = options.dataDir ?? process.env.AGENT_REMOTE_DATA_DIR;
  const dataDir = path.resolve(configuredDir || path.join(os.tmpdir(), "agent-remote-local"));
  const historyDir = configuredDir ? path.join(dataDir, "local-acp") : undefined;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(dataDir, 0o700);
  }

  const dbCtx = openLocalDatabase(historyDir);
  let proxyServer: ReturnType<typeof Bun.serve> | undefined;
  let proxyTokenStore: ReturnType<typeof createSessionProxyTokenStore> | undefined;

  let closed = false;
  const closeInfra = () => {
    if (closed) return;
    closed = true;
    try {
      proxyServer?.stop();
    } catch {
      // Ignore
    }
    try {
      dbCtx.close();
    } catch {
      // Ignore
    }
  };

  try {
    const now = new Date();
    dbCtx.db
      .insert(userTable)
      .values({
        id: LOCAL_USER.id,
        name: LOCAL_USER.name,
        email: "local@agent-remote.local",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
        username: LOCAL_USER.username,
        displayUsername: LOCAL_USER.username,
        role: LOCAL_USER.role,
        banned: false,
        disabledAgents: "[]",
      })
      .onConflictDoNothing({ target: userTable.id })
      .run();

    if (placement === "inside") {
      proxyTokenStore = createSessionProxyTokenStore();
      const proxyApp = createStaticApiKeyProxyApp({
        store: proxyTokenStore,
        allowInternalUpstreamForTests: options.allowInternalUpstreamForTests,
      });
      proxyServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: proxyApp.fetch,
      });
    }

    const gateway = await serveAcpOverChannel({
      channel: options.channel,
      sessionManager: new AcpSessionManager(),
      db: dbCtx.db,
      user: LOCAL_USER,
      execCommand: {
        agentId: options.agentId,
        placement,
        tools,
        ...(options.cwd !== undefined ? { cwd: path.resolve(options.cwd) } : {}),
      },
      dataDir,
      localMode: {
        ephemeral: !historyDir,
        allowHome: Boolean(options.allowHome),
        disabledTools: options.disabledTools,
      },
      extraDeniedPaths: historyDir
        ? [...(options.extraDeniedPaths ?? []), historyDir]
        : options.extraDeniedPaths,
      runtimes: options.runtimes,
      probeAgents: options.probeAgents,
      resolveHostApiKey: options.resolveHostApiKey,
      proxyServerPort: proxyServer?.port,
      proxyTokenStore,
      onCleanupComplete: () => {
        closeInfra();
        options.onCleanupComplete?.();
      },
    });

    return {
      connection: gateway.connection,
      proxyPort: proxyServer?.port,
      async close() {
        await gateway.dispose();
        closeInfra();
      },
    };
  } catch (err) {
    closeInfra();
    throw err;
  }
}

/**
 * Runs `agent-remote local` directly over `process.stdin` / `process.stdout`
 * speaking standard ACP v1 NDJSON with zero stdout pollution.
 */
export async function runLocalAcpStdio(options: LocalAcpOptions): Promise<number> {
  const session = await startLocalAcpSession({
    ...options,
    channel: {
      readable: process.stdin,
      writable: process.stdout,
    },
  });

  const onSignal = () => {
    void session.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await session.connection.closed;
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await session.close();
  }
}
