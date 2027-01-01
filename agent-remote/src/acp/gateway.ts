import { dshRoutes, type DshRoute } from "../engine/dsh-mcp.ts";
import { startLocalMcpRouter } from "../engine/mcp-bridge.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable, type Duplex } from "node:stream";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import {
  agent as createAcpAgentApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentConnection,
  type AgentContext,
  type AvailableCommand,
  type ContentBlock,
  type PermissionOption,
  type QuotaPool,
  type SessionConfigSelectOptions,
  type StopReason,
  type ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import {
  defaultRuntimes,
  installedSessionCapabilities,
  UnsupportedOptionError,
  type AvailableInstallation,
  type ModelEntry,
  type Runtime,
  type Session as OarSession,
  type TokenTotals,
} from "@botiverse/oar";
import type { ServedMcpTools } from "@botiverse/oar/mcp";
import { approvalOf, promptAndWait, userQuestionOf } from "@botiverse/oar/observe";
import { eq } from "drizzle-orm";
import type { AllowedModels } from "../contracts/index.ts";
import {
  computeEffectiveAgents,
  probeHostAgents,
  type AgentProbeFn,
} from "../agents/index.ts";
import {
  resolveHostStaticApiKeyForAgent,
  type HostApiKeyResolverFn,
} from "../credentials/index.ts";
import { disabledForMember } from "../db/members.ts";
import { user as userTable, type AppDatabase } from "../db/index.ts";
import {
  getServerSettingsRaw,
  parseAllowedModels,
} from "../db/settings.ts";
import {
  buildOarSessionOptions,
  createSandboxedExecutableWrapper,
  isDestructiveWorkspaceTool,
  startClientMcpBridge,
  startHostUnixRelay,
  translateAccountUsageToQuotaPools,
  translateOarEventToAcpUpdates,
  translateOarTokenTotalsToAcpUsage,
  type ClientMcpBridge,
  type HostUnixRelay,
  type OpenReverseTunnelStreamFn,
  type ParsedAcpExecCommand,
} from "../engine/index.ts";
import {
  issueSessionProxyToken,
  revokeSessionProxyToken,
  type SessionProxyTokenStore,
} from "../proxy/index.ts";
import {
  assertPlacementAllowed,
  isHostSandboxAvailable,
  probeSandboxCapabilities,
} from "../sandbox/index.ts";
import {
  serveWorkspaceMcp,
  type AuthorizeToolCallFn,
  type ExecuteBashFn,
} from "../tools/index.ts";
import { assertSafeClientWorkspaceCwd } from "../tools/workspace-path.ts";
import {
  buildAcpFormElicitationRequest,
  mapAcpElicitationResponseToOarAnswer,
  mapOarCommandsToAcp,
  resolveClientTerminalCwd,
} from "./capabilities.ts";
import {
  MODEL_CONFIG_ID,
  REASONING_EFFORT_CONFIG_ID,
  WORKSPACE_TOOLS_CONFIG_ID,
  buildSessionConfigOptions,
  discoverRuntimeModelsWithStatus,
  resolveEffectiveOarModelAndEffort,
  type ModelCatalogDiscoveryResult,
  type ModelCatalogDiscoveryStatus,
} from "./model-catalog.ts";
import { forkHistory, withForkHistory } from "./fork-history.ts";
import type { AcpSessionManager, SessionLease } from "./session-manager.ts";
import {
  appendAcpSessionEvent,
  copyAcpSessionEvents,
  createAcpSession,
  deleteUserAcpSession,
  getAcpSessionEvents,
  getNextSessionEventSeq,
  getUserAcpSession,
  hasAcpSessionHistory,
  listUserAcpSessions,
  updateAcpSession,
  type StoredAcpSessionRow,
} from "./store.ts";

export interface AuthenticatedSshUser {
  id: string;
  username: string;
  name: string;
  role: string;
  disabledAgents: string[];
}

export type AcpChannelTransport =
  | Duplex
  | {
      readable: Readable;
      writable: Writable;
    };

export interface AcpGatewayOptions {
  channel: AcpChannelTransport;
  db: AppDatabase;
  /** All channels of the same server must share the same session manager. */
  sessionManager: AcpSessionManager;
  user: AuthenticatedSshUser;
  execCommand: ParsedAcpExecCommand;
  dataDir: string;
  /** When set, runs in local direct-stdio mode (in-process host MCP for `--tools client` instead of SSH reverse tunnel). */
  localMode?: {
    ephemeral?: boolean;
    allowHome?: boolean;
    disabledTools?: ReadonlySet<string>;
  };
  /**
   * Opt-in gate for routing `Bash` through ACP client `terminal/*` RPCs when
   * the client advertises `clientCapabilities.terminal: true`. Disabled by
   * default so clients like DSH do not render Bash calls as background jobs.
   */
  enableClientTerminal?: boolean;
  /** Additional host paths explicitly denied inside sandboxes (e.g. server SQLite DB directory). */
  extraDeniedPaths?: readonly string[];
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
  openReverseStream?: OpenReverseTunnelStreamFn;
  /**
   * False when connected from a legacy `agent-remote connect` SSH client (`<= v0.2.2`,
   * default `ssh2js*` ident) whose `observeAcpFrame` did not register `dshteam_*`
   * MCP routes on `session/resume`. Defaults to `true`.
   */
  clientSupportsResumeDshMcp?: boolean;
  forwardBindAddr?: string;
  proxyServerPort?: number;
  proxyTokenStore?: SessionProxyTokenStore;
  onCleanupComplete?: () => void;
}

interface ActiveManagedSession {
  readonly sessionId: string;
  readonly lease: SessionLease;
  readonly cwd: string;
  selectedTools: "client" | "sandbox";
  workspaceRoot: string;
  effectiveInstallation: AvailableInstallation;
  mcpEndpoint?: { url: string; token: string };
  extraEnv?: Record<string, string | null>;
  oarSession: OarSession | null;
  oarDirty: boolean;
  pendingResumeNativeSessionId?: string;
  unsubscribeEvents: () => void;
  unsubscribeRawEvents: () => void;
  authorizeToolCall: AuthorizeToolCallFn;
  clientMcpBridge?: ClientMcpBridge;
  sandboxMcpServer?: ServedMcpTools;
  proxyRelay?: HostUnixRelay;
  mcpRelay?: HostUnixRelay;
  proxySocketPath?: string;
  proxyProvider?: string;
  proxyToken?: string;
  sessionTempDir?: string;
  hostControlDir?: string;
  clientStubDir?: string;
  catalog: readonly ModelEntry[];
  catalogStatus: ModelCatalogDiscoveryStatus;
  selectedModel?: string;
  selectedEffort?: string;
  hasCompletedTurn: boolean;
  latestTurnTokens: TokenTotals | null;
  allowedAlwaysTools: Set<string>;
  activeTurnAbort: AbortController | null;
  pendingUpdates: Promise<void>;
  disposed: boolean;
}

function isValidSelectOptionValue(
  options: SessionConfigSelectOptions,
  value: string,
): boolean {
  for (const item of options) {
    if ("options" in item && Array.isArray(item.options)) {
      if (item.options.some((opt) => opt.value === value)) {
        return true;
      }
    } else if ("value" in item && item.value === value) {
      return true;
    }
  }
  return false;
}

const PROMPT_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const MAX_PROMPT_IMAGES = 20;
const MAX_PROMPT_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT_TOTAL_IMAGE_BYTES = 50 * 1024 * 1024;

interface ExtractedPromptImage {
  readonly data: string;
  readonly mediaType: string;
  readonly ext: string;
}

function normalizeImageMediaType(raw: string): string {
  const base = raw.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return base === "image/jpg" ? "image/jpeg" : base;
}

function extractPromptBlocks(
  blocks: readonly ContentBlock[],
  options: { supportsImages: boolean; agentId: string; placement: string },
): {
  text: string;
  images: ExtractedPromptImage[];
} {
  const parts: string[] = [];
  const images: ExtractedPromptImage[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "resource" && "text" in block.resource) {
      parts.push(block.resource.text);
    } else if (block.type === "resource_link") {
      parts.push(block.uri);
    } else if (block.type === "image") {
      if (!options.supportsImages) {
        throw RequestError.invalidParams(
          `Agent "${options.agentId}" does not support image prompts in placement "${options.placement}".`,
        );
      }
      const mediaType = normalizeImageMediaType(block.mimeType ?? "");
      const ext = PROMPT_IMAGE_EXTENSIONS[mediaType];
      if (!ext) {
        throw RequestError.invalidParams(
          `Unsupported image MIME type "${block.mimeType}". Supported types: image/png, image/jpeg, image/gif, image/webp.`,
        );
      }
      if (typeof block.data !== "string" || block.data.trim().length === 0) {
        throw RequestError.invalidParams("Image prompt block must contain base64 data.");
      }
      images.push({ data: block.data, mediaType, ext });
    }
  }
  return { text: parts.join("\n"), images };
}

interface DecodedPromptImage {
  bytes: Buffer;
  mediaType: string;
  ext: string;
}

function decodePromptImages(
  images: readonly ExtractedPromptImage[],
): DecodedPromptImage[] {
  if (images.length === 0) return [];
  if (images.length > MAX_PROMPT_IMAGES) {
    throw RequestError.invalidParams(
      `Too many images in a single prompt (${images.length}; max ${MAX_PROMPT_IMAGES}).`,
    );
  }

  const decoded: DecodedPromptImage[] = [];
  let totalBytes = 0;
  for (const img of images) {
    const compact = img.data.replace(/\s+/g, "");
    if (
      compact.length === 0 ||
      compact.length % 4 === 1 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)
    ) {
      throw RequestError.invalidParams("Image prompt block contains invalid base64 data.");
    }
    const estimatedBytes = Math.floor((compact.length * 3) / 4);
    if (estimatedBytes > MAX_PROMPT_IMAGE_BYTES + 3) {
      throw RequestError.invalidParams(
        `Image exceeds maximum allowed size (${MAX_PROMPT_IMAGE_BYTES} bytes).`,
      );
    }
    const bytes = Buffer.from(compact, "base64");
    if (bytes.byteLength === 0) {
      throw RequestError.invalidParams("Image prompt block decoded to empty data.");
    }
    if (bytes.byteLength > MAX_PROMPT_IMAGE_BYTES) {
      throw RequestError.invalidParams(
        `Image exceeds maximum allowed size (${MAX_PROMPT_IMAGE_BYTES} bytes).`,
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_PROMPT_TOTAL_IMAGE_BYTES) {
      throw RequestError.invalidParams(
        `Total image payload exceeds maximum allowed size (${MAX_PROMPT_TOTAL_IMAGE_BYTES} bytes).`,
      );
    }
    decoded.push({ bytes, mediaType: img.mediaType, ext: img.ext });
  }

  return decoded;
}

function writePromptImages(
  managed: ActiveManagedSession,
  decoded: readonly DecodedPromptImage[],
): Array<{ path: string; mediaType: string }> {
  if (decoded.length === 0) return [];

  if (!managed.sessionTempDir) {
    managed.sessionTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-remote-sess-"),
    );
    if (process.platform !== "win32") {
      fs.chmodSync(managed.sessionTempDir, 0o700);
    }
  }

  const imagesDir = path.join(managed.sessionTempDir, "prompt-images");
  fs.mkdirSync(imagesDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(imagesDir, 0o700);
  }

  const turnToken = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const materialized: Array<{ path: string; mediaType: string }> = [];
  try {
    for (let i = 0; i < decoded.length; i++) {
      const item = decoded[i]!;
      const filePath = path.join(imagesDir, `${turnToken}-${i}${item.ext}`);
      fs.writeFileSync(filePath, item.bytes, { mode: 0o600 });
      if (process.platform !== "win32") {
        fs.chmodSync(filePath, 0o600);
      }
      materialized.push({ path: filePath, mediaType: item.mediaType });
    }
  } catch (err) {
    for (const item of materialized) {
      fs.rmSync(item.path, { force: true });
    }
    throw err;
  }

  return materialized;
}

function toolKindForName(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (lower === "read") return "read";
  if (lower === "write" || lower === "edit") return "edit";
  if (lower === "bash") return "execute";
  if (lower === "glob" || lower === "grep") return "search";
  return "other";
}

function buildDefaultPermissionOptions(dsh: boolean): PermissionOption[] {
  const options: PermissionOption[] = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ];
  return dsh ? options.filter(option => option.kind !== "allow_always") : options;
}

function deriveSessionTitle(promptText: string): string {
  const trimmed = promptText.trim().replace(/\s+/g, " ");
  if (trimmed.length <= 80) return trimmed;
  return `${trimmed.slice(0, 77)}...`;
}

/**
 * Validates that the requested agent is permitted for the authenticated user and
 * that the requested placement satisfies the hard static-API-key invariant.
 */
export async function validateAcpExecAdmission(options: {
  db: AppDatabase;
  user: AuthenticatedSshUser;
  execCommand: ParsedAcpExecCommand;
  runtimes?: readonly Runtime[];
  probeAgents?: AgentProbeFn;
  resolveHostApiKey?: HostApiKeyResolverFn;
}): Promise<{
  runtime: Runtime;
  installation: AvailableInstallation;
  hasStaticApiKey: boolean;
}> {
  const runtimeList = options.runtimes ?? defaultRuntimes.list();
  const probeFn =
    options.probeAgents ?? (() => probeHostAgents({ runtimes: runtimeList }));
  const resolveHostApiKey = options.resolveHostApiKey ?? resolveHostStaticApiKeyForAgent;

  const probed = await probeFn();
  const settings = getServerSettingsRaw(options.db);

  // Reload live user state from DB so ban / disabledAgents changes take effect immediately.
  const freshUser = options.db
    .select({ banned: userTable.banned, disabledAgents: userTable.disabledAgents, allowedAgents: userTable.allowedAgents })
    .from(userTable)
    .where(eq(userTable.id, options.user.id))
    .get();
  if (!freshUser || freshUser.banned) {
    throw new Error(`User "${options.user.username}" is banned or no longer exists.`);
  }
  const effectiveUserDisabled = disabledForMember(freshUser, probed);

  const effective = computeEffectiveAgents(
    probed,
    settings,
    effectiveUserDisabled,
    resolveHostApiKey,
  );
  const allowedAgent = effective.find((a) => a.id === options.execCommand.agentId);
  if (!allowedAgent) {
    throw new Error(
      `Agent "${options.execCommand.agentId}" is not available or disabled for user "${options.user.username}".`,
    );
  }

  const hasStaticApiKey = resolveHostApiKey(options.execCommand.agentId) !== null;
  assertPlacementAllowed({
    placement: options.execCommand.placement,
    hasStaticApiKey,
    sandboxAvailable: isHostSandboxAvailable(),
  });

  const runtime = runtimeList.find((rt) => rt.id === options.execCommand.agentId);
  if (!runtime || !runtime.installation) {
    throw new Error(`Runtime "${options.execCommand.agentId}" is not registered on this server.`);
  }

  const snap = await runtime.installation({ timeoutMs: 5000 });
  if (snap.kind !== "available") {
    throw new Error(`Runtime "${options.execCommand.agentId}" is not installed on this server.`);
  }

  return {
    runtime,
    installation: snap,
    hasStaticApiKey,
  };
}

/**
 * Runs a standard ACP v1 server over an SSH `exec` channel using
 * `@agentclientprotocol/sdk` (`agent()` + `ndJsonStream`) backed by `@botiverse/oar`.
 */
export async function serveAcpOverChannel(
  options: AcpGatewayOptions,
): Promise<{ connection: AgentConnection; dispose: () => Promise<void> }> {
  const resolveHostApiKey = options.resolveHostApiKey ?? resolveHostStaticApiKeyForAgent;
  const admission = await validateAcpExecAdmission({
    db: options.db,
    user: options.user,
    execCommand: options.execCommand,
    runtimes: options.runtimes,
    probeAgents: options.probeAgents,
    resolveHostApiKey,
  });

  const managedSessions = new Map<string, ActiveManagedSession>();
  const connectionLeases = new Map<string, SessionLease>();
  const { sessionManager } = options;
  let connectionClosed = false;
  let isDshClient = false;
  let clientSupportsTerminal = false;
  let clientSupportsFormElicitation = false;
  let cachedAvailableCommands: AvailableCommand[] | null = null;
  let pendingCommandsRead: Promise<AvailableCommand[]> | null = null;

  const readAvailableCommands = async (cwd: string): Promise<AvailableCommand[]> => {
    if (cachedAvailableCommands !== null) {
      return cachedAvailableCommands;
    }
    const reader = admission.runtime.commands;
    if (typeof reader !== "function") {
      cachedAvailableCommands = [];
      return cachedAvailableCommands;
    }
    if (!pendingCommandsRead) {
      pendingCommandsRead = (async () => {
        try {
          const result = await reader(admission.installation, {
            cwd,
            timeoutMs: 5_000,
          });
          if (result.kind === "ok") {
            cachedAvailableCommands = mapOarCommandsToAcp(result.items);
          } else {
            cachedAvailableCommands = [];
          }
        } catch {
          cachedAvailableCommands = [];
        }
        return cachedAvailableCommands;
      })();
    }
    return pendingCommandsRead;
  };

  const notifyAvailableCommands = (
    managed: ActiveManagedSession,
    client: AgentContext,
  ): void => {
    void (async () => {
      const availableCommands = await readAvailableCommands(managed.workspaceRoot);
      if (availableCommands.length === 0 || managed.disposed || connectionClosed) {
        return;
      }
      await client
        .notify("session/update", {
          sessionId: managed.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands,
          },
        })
        .catch(() => {});
    })();
  };

  const QUOTA_CACHE_TTL_MS = 30_000;
  let cachedQuotaPools: { pools: QuotaPool[]; fetchedAt: number } | null = null;
  const readQuotaPools = async (forceRefresh = false): Promise<QuotaPool[]> => {
    if (typeof admission.runtime.accountUsage !== "function") {
      return [];
    }
    if (
      !forceRefresh &&
      cachedQuotaPools &&
      Date.now() - cachedQuotaPools.fetchedAt < QUOTA_CACHE_TTL_MS
    ) {
      return cachedQuotaPools.pools;
    }
    try {
      const snapshot = await admission.runtime.accountUsage(admission.installation, {
        timeoutMs: 10_000,
        limitResetDetails: false,
      });
      const pools = translateAccountUsageToQuotaPools(options.execCommand.agentId, snapshot);
      cachedQuotaPools = { pools, fetchedAt: Date.now() };
      return pools;
    } catch (err) {
      return [
        {
          poolId: options.execCommand.agentId,
          label: options.execCommand.agentId,
          state: "unavailable",
          meters: [],
          _meta: {
            kind: "error",
            reason: err instanceof Error ? err.message : String(err),
          },
        },
      ];
    }
  };

  const canUseClientTools =
    Boolean(options.localMode) ||
    (options.execCommand.mcpPort !== undefined &&
      Boolean(options.execCommand.mcpToken) &&
      Boolean(options.openReverseStream));
  const canUseSandboxTools = probeSandboxCapabilities().canEnforceNoneNetwork;
  const supportsWorkspaceToolsSwitch = canUseClientTools && canUseSandboxTools;
  const buildToolsConfig = (currentTools: "client" | "sandbox") => ({
    supported: !isDshClient && supportsWorkspaceToolsSwitch,
    currentTools,
  });

  function requireDshWorkspace(tools: string | null | undefined) {
    if (isDshClient && (tools ?? options.execCommand.tools) !== "client") {
      throw RequestError.invalidParams(
        "DSH uses the local workspace. Start a new local workspace session to continue.",
      );
    }
  }

  const revokeToken = (token: string) => {
    if (options.proxyTokenStore) {
      options.proxyTokenStore.revoke(token);
    } else {
      revokeSessionProxyToken(token);
    }
  };

  const issueToken = (input: {
    agentId: string;
    provider: string;
    upstreamBaseUrl: string;
    apiKey: string;
  }) => {
    if (options.proxyTokenStore) {
      return options.proxyTokenStore.issue(input);
    }
    return issueSessionProxyToken(input);
  };

  const openSession = async <T>(
    sessionId: string,
    prepare: (lease: SessionLease) => Promise<T>,
  ): Promise<T> => {
    if (connectionClosed) throw RequestError.invalidParams("Connection closed.");
    return sessionManager.claim(
      sessionId,
      `Session "${sessionId}" is currently busy on another connection.`,
      prepare,
      connectionLeases,
    );
  };

  const stopManagedSession = async (managed: ActiveManagedSession): Promise<void> => {
    if (managed.disposed) return;
    managed.disposed = true;
    managedSessions.delete(managed.sessionId);

    managed.activeTurnAbort?.abort();
    managed.activeTurnAbort = null;
    managed.unsubscribeEvents();
    managed.unsubscribeRawEvents();

    managed.clientMcpBridge?.abortInFlight();

    const activeOar = managed.oarSession;
    managed.oarSession = null;
    if (activeOar) {
      try {
        await activeOar.abort().catch(() => {});
        await activeOar.dispose().catch(() => {});
      } catch {
        // Best-effort OAR disposal
      }
    }
  };

  const safeRmDir = (dir?: string): void => {
    if (!dir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup so one directory failure never skips remaining dirs.
    }
  };

  const disposeSessionResources = async (managed: ActiveManagedSession): Promise<void> => {
    if (managed.clientMcpBridge) {
      await managed.clientMcpBridge.close().catch(() => {});
      managed.clientMcpBridge = undefined;
    }
    if (managed.sandboxMcpServer) {
      await managed.sandboxMcpServer.close().catch(() => {});
      managed.sandboxMcpServer = undefined;
    }
    if (managed.mcpRelay) {
      await managed.mcpRelay.close().catch(() => {});
      managed.mcpRelay = undefined;
    }
    if (managed.proxyRelay) {
      await managed.proxyRelay.close().catch(() => {});
      managed.proxyRelay = undefined;
    }

    if (managed.proxyToken) {
      revokeToken(managed.proxyToken);
      managed.proxyToken = undefined;
    }

    const sessionTempDir = managed.sessionTempDir;
    managed.sessionTempDir = undefined;
    safeRmDir(sessionTempDir);

    const hostControlDir = managed.hostControlDir;
    managed.hostControlDir = undefined;
    safeRmDir(hostControlDir);

    const clientStubDir = managed.clientStubDir;
    managed.clientStubDir = undefined;
    safeRmDir(clientStubDir);
  };

  let disposeAllPromise: Promise<void> | null = null;
  const disposeAll = async (): Promise<void> => {
    if (disposeAllPromise) return disposeAllPromise;
    connectionClosed = true;
    disposeAllPromise = (async () => {
      await Promise.allSettled(Array.from(connectionLeases.values(), (lease) => lease.evict()));
      options.onCleanupComplete?.();
    })();
    return disposeAllPromise;
  };

  let warnedAboutHistory = false;
  const persistAndSendUpdate = (
    managed: ActiveManagedSession,
    client: AgentContext,
    update: SessionUpdate,
  ): void => {
    if (managed.disposed || connectionClosed || !managed.lease.isCurrent()) return;
    try {
      appendAcpSessionEvent(options.db, {
        sessionId: managed.sessionId,
        update,
      });
    } catch {
      // Keep streaming, but do not silently lose history or log message content.
      if (!warnedAboutHistory) {
        warnedAboutHistory = true;
        console.warn("[agent-remote] Failed to save an ACP event. Session history may be incomplete.");
      }
    }
    managed.pendingUpdates = managed.pendingUpdates
      .then(() =>
        client.notify("session/update", {
          sessionId: managed.sessionId,
          update,
        }),
      )
      .catch(() => {});
  };

  const buildToolAuthorizer = (
    sessionId: string,
    allowedAlwaysTools: Set<string>,
    client: AgentContext,
  ): AuthorizeToolCallFn => {
    return async (req) => {
      if (req.readOnly || !isDestructiveWorkspaceTool(req.toolName)) {
        return { allowed: true };
      }
      if (!isDshClient && allowedAlwaysTools.has(req.toolName)) {
        return { allowed: true };
      }
      if (req.signal.aborted || connectionClosed) {
        return { allowed: false, reason: "Session cancelled or disconnected" };
      }

      const toolCallId = `perm_${crypto.randomUUID()}`;
      const response = await client.request("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId,
          title: `Allow ${req.toolName}?`,
          name: req.toolName,
          kind: toolKindForName(req.toolName),
          status: "pending",
          rawInput: req.input,
        },
        options: buildDefaultPermissionOptions(isDshClient),
      });

      if (response.outcome.outcome === "cancelled") {
        return { allowed: false, reason: "Permission request cancelled by user" };
      }

      const selected = response.outcome.optionId;
      if (!isDshClient && selected === "allow_always") {
        allowedAlwaysTools.add(req.toolName);
        return { allowed: true };
      }
      if (selected === "allow_once") {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: `Tool "${req.toolName}" was rejected by user`,
      };
    };
  };

  const attachOarSessionListeners = (
    managed: ActiveManagedSession,
    oarSession: OarSession,
    client: AgentContext,
  ): void => {
    managed.unsubscribeEvents = oarSession.events((event) => {
      if (event.kind === "usage") {
        const reported = event.usage.tokens ?? event.usage.total;
        if (reported) {
          managed.latestTurnTokens = reported;
        }
      }
      const updates = translateOarEventToAcpUpdates(event);
      for (const update of updates) {
        persistAndSendUpdate(managed, client, update);
      }
    });

    // Route native OAR `userQuestions: "host"` & `approvals: "host"` toApp requests.
    managed.unsubscribeRawEvents = oarSession.rawEvents((record) => {
      if (
        record.kind !== "request" ||
        record.direction !== "toApp" ||
        record.body.kind !== "native"
      ) {
        return;
      }

      if (oarSession.answerQuestion && clientSupportsFormElicitation) {
        const questionPrompt = userQuestionOf(record.body.type, record.body.native);
        if (questionPrompt) {
          void (async () => {
            try {
              const elicitationReq = buildAcpFormElicitationRequest(
                managed.sessionId,
                questionPrompt,
              );
              const res = await client.request("elicitation/create", elicitationReq);
              const answer = mapAcpElicitationResponseToOarAnswer(questionPrompt, res);
              await oarSession.answerQuestion?.(record.id, answer);
            } catch {
              await oarSession
                .answerQuestion?.(record.id, {
                  kind: "declined",
                  reason: "Question elicitation failed",
                })
                .catch(() => {});
            }
          })();
          return;
        }
      }

      if (oarSession.answerApproval) {
        const prompt = approvalOf(record.body.type, record.body.native);
        if (!prompt) return;

        let lease: DshRoute | undefined;
        if (record.body.type === "mcpServer/elicitation/request") {
          // A matching name alone does not establish a current DSH lease.
          const { serverName } = record.body.native as { serverName: string };
          const routes = managed.clientMcpBridge?.dshRoutes;
          lease = routes && [...routes.values()].find(route => route.name === serverName);
          if (!isDshClient || !lease) {
            void oarSession.answerApproval(record.id, { kind: "reject" }).catch(() => {});
            return;
          }
        }

        void (async () => {
          try {
            const acpOptions: PermissionOption[] =
              prompt.options.length > 0
                ? prompt.options.map((opt) => ({
                    optionId: opt.optionId,
                    name: opt.label ?? opt.optionId,
                    kind:
                      opt.kind === "allow_once" ||
                      opt.kind === "allow_always" ||
                      opt.kind === "reject_once" ||
                      opt.kind === "reject_always"
                        ? opt.kind
                        : "allow_once",
                  }))
                : buildDefaultPermissionOptions(isDshClient);

            const res = await client.request("session/request_permission", {
              sessionId: managed.sessionId,
              toolCall: {
                toolCallId: prompt.action.toolCallId ?? record.id,
                title: prompt.action.title ?? prompt.action.toolName ?? "Approval required",
                name: prompt.action.toolName ?? null,
                kind: toolKindForName(prompt.action.toolName ?? ""),
                status: "pending",
                rawInput: prompt.action.input,
              },
              options: acpOptions,
            });

            // A session/load can replace the lease while the permission dialog is open.
            if (lease && managed.clientMcpBridge?.dshRoutes.get(lease.route) !== lease) {
              await oarSession.answerApproval?.(record.id, { kind: "reject" });
            } else if (res.outcome.outcome === "cancelled") {
              await oarSession.answerApproval?.(record.id, { kind: "cancel" });
            } else {
              const chosen = res.outcome.optionId;
              const matched = prompt.options.find((o) => o.optionId === chosen);
              if (matched) {
                await oarSession.answerApproval?.(record.id, {
                  kind: "option",
                  optionId: matched.optionId,
                });
              } else if (!prompt.options.length && (chosen === "allow_once" || (!isDshClient && chosen === "allow_always"))) {
                await oarSession.answerApproval?.(record.id, { kind: "allow_once" });
              } else {
                await oarSession.answerApproval?.(record.id, {
                  kind: "reject",
                  reason: "Rejected by user",
                });
              }
            }
          } catch {
            await oarSession.answerApproval?.(record.id, { kind: "cancel" }).catch(() => {});
          }
        })();
      }
    });
  };

  const validateLocalClientCwd = (
    sessionCwd: string,
    tools: "client" | "sandbox" = options.execCommand.tools,
  ): string => {
    const targetCwd = path.resolve(sessionCwd);
    if (!options.localMode || tools !== "client") {
      return targetCwd;
    }
    try {
      assertSafeClientWorkspaceCwd(targetCwd, options.localMode.allowHome);
    } catch (err) {
      throw RequestError.invalidParams(
        err instanceof Error ? err.message : String(err),
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(targetCwd);
    } catch {
      throw RequestError.invalidParams(
        `Workspace directory does not exist: "${targetCwd}"`,
      );
    }
    if (!stat.isDirectory()) {
      throw RequestError.invalidParams(
        `Workspace path is not a directory: "${targetCwd}"`,
      );
    }
    return targetCwd;
  };

  const discoverModelsForCwd = async (
    sessionCwd: string,
    tools: "client" | "sandbox" = options.execCommand.tools,
  ): Promise<ModelCatalogDiscoveryResult> => {
    let listingCwd: string;
    if (options.localMode && tools === "client") {
      listingCwd = validateLocalClientCwd(sessionCwd, tools);
    } else {
      listingCwd = options.dataDir;
    }
    return discoverRuntimeModelsWithStatus({
      runtime: admission.runtime,
      installation: admission.installation,
      agentId: options.execCommand.agentId,
      placement: options.execCommand.placement,
      cwd: listingCwd,
      dataDir: options.dataDir,
      useDiskCache: Boolean(options.localMode),
    });
  };

  const installedCaps = installedSessionCapabilities(
    admission.runtime,
    admission.installation,
  );

  // Keep the unfiltered catalog per session. A member can gain or lose models
  // on an open channel, and the runtime cache is shared across members.
  function memberModels(
    catalog: readonly ModelEntry[],
    catalogStatus: ModelCatalogDiscoveryStatus = "ok",
  ): readonly ModelEntry[] {
    const { agentId } = options.execCommand;
    const user = options.db.select({
      banned: userTable.banned,
      disabledAgents: userTable.disabledAgents,
      allowedAgents: userTable.allowedAgents,
      externalSource: userTable.externalSource,
      allowedModels: userTable.allowedModels,
    }).from(userTable).where(eq(userTable.id, options.user.id)).get();
    if (!user || user.banned || disabledForMember(user, [{ id: agentId }]).includes(agentId) ||
        (!options.localMode && getServerSettingsRaw(options.db).globalDisabledAgents.includes(agentId))) {
      throw RequestError.invalidParams("Agent access revoked.");
    }
    let allowedByAgent: AllowedModels;
    try {
      allowedByAgent = parseAllowedModels(user.allowedModels);
    } catch {
      throw RequestError.internalError("Invalid model configuration for this member.");
    }
    const ids = allowedByAgent[agentId];
    if (!Array.isArray(ids)) return catalog;
    if (
      installedCaps.refusedSessionOptions &&
      "model" in installedCaps.refusedSessionOptions &&
      installedCaps.refusedSessionOptions.model
    ) {
      throw RequestError.invalidParams("This agent cannot enforce a specific model.");
    }
    if (catalogStatus === "failed") {
      throw RequestError.invalidParams("Unable to verify permitted models right now. Please retry.");
    }
    if (catalogStatus === "unsupported" && !user.externalSource) return catalog;
    const allowed = new Set(ids);
    const models = catalog.filter((model) => allowed.has(model.id));
    if (!models.length) {
      // Never use an unverifiable default for restricted external members.
      throw RequestError.invalidParams("No permitted models are available for this agent.");
    }
    return models;
  }

  function refreshMemberConfig(managed: ActiveManagedSession, client?: AgentContext) {
    const built = buildSessionConfigOptions({
      usableModels: memberModels(managed.catalog, managed.catalogStatus),
      preferredModel: managed.selectedModel,
      preferredEffort: managed.selectedEffort,
      toolsConfig: buildToolsConfig(managed.selectedTools),
    });
    if (managed.selectedModel !== built.selectedModel || managed.selectedEffort !== built.selectedEffort) {
      managed.selectedModel = built.selectedModel;
      managed.selectedEffort = built.selectedEffort;
      managed.oarDirty = true;
      updateAcpSession(options.db, managed.sessionId, {
        model: built.selectedModel ?? null,
        effort: built.selectedEffort ?? null,
      });
      if (client && built.configOptions && !managed.disposed) {
        const nextConfigOptions = built.configOptions;
        managed.pendingUpdates = managed.pendingUpdates
          .then(() =>
            client.notify("session/update", {
              sessionId: managed.sessionId,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: nextConfigOptions,
              },
            }),
          )
          .catch(() => {});
      }
    }
    return built;
  }

  const isEffortOpenError = (err: unknown): boolean => {
    if (err && typeof err === "object" && "option" in err && err.option === "effort") {
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return /\beffort\b/i.test(msg);
  };

  const openOarSessionWithFallbacks = async (params: {
    managed: ActiveManagedSession;
    model?: string;
    effort?: string;
    resumeNativeSessionId?: string;
  }): Promise<OarSession> => {
    const { managed, model, effort, resumeNativeSessionId } = params;
    const baseOpts = {
      cwd: managed.workspaceRoot,
      runtime: admission.runtime,
      installation: managed.effectiveInstallation,
      mcpEndpoint: managed.mcpEndpoint,
      dshRoutes: [...(managed.clientMcpBridge?.dshRoutes.values() ?? [])],
      tokenFileDir: managed.sessionTempDir,
      env: managed.extraEnv,
      model,
      enableUserQuestions: clientSupportsFormElicitation,
    };

    const tryOpen = (opts: { resume?: string; effort?: string }) =>
      admission.runtime.session(
        managed.effectiveInstallation,
        buildOarSessionOptions({
          ...baseOpts,
          ...(opts.resume ? { resumeNativeSessionId: opts.resume } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
        }),
      );

    try {
      return await tryOpen({ resume: resumeNativeSessionId, effort });
    } catch (firstErr) {
      if (resumeNativeSessionId) {
        // If failure looks like an effort refusal on a valid resume, preserve resume
        // and drop effort first; otherwise try a fresh session preserving effort first.
        if (effort && isEffortOpenError(firstErr)) {
          try {
            return await tryOpen({ resume: resumeNativeSessionId });
          } catch {
            return await tryOpen({});
          }
        }
        try {
          return await tryOpen({ effort });
        } catch (freshErr) {
          if (effort) {
            return await tryOpen({});
          }
          throw freshErr;
        }
      }
      if (effort) {
        return await tryOpen({});
      }
      throw firstErr;
    }
  };

  const ensureLiveOarSession = async (
    managed: ActiveManagedSession,
    client: AgentContext,
  ): Promise<OarSession> => {
    if (managed.oarSession !== null && !managed.oarDirty) {
      return managed.oarSession;
    }

    const oldSession = managed.oarSession;
    const oldNativeId = oldSession?.id;
    if (oldSession) {
      managed.unsubscribeEvents();
      managed.unsubscribeRawEvents();
      managed.unsubscribeEvents = () => {};
      managed.unsubscribeRawEvents = () => {};
      managed.oarSession = null;
      await oldSession.dispose().catch(() => {});
    }

    const effective = resolveEffectiveOarModelAndEffort({
      usableModels: managed.catalog,
      selectedModel: managed.selectedModel,
      selectedEffort: managed.selectedEffort,
    });

    const resumeNativeSessionId = managed.hasCompletedTurn
      ? (oldNativeId ?? managed.pendingResumeNativeSessionId)
      : managed.pendingResumeNativeSessionId;

    managed.lease.assertCurrent("Session closed.");

    const nextOarSession = await openOarSessionWithFallbacks({
      managed,
      model: effective.model,
      effort: effective.effort,
      resumeNativeSessionId,
    });

    if (!managed.lease.isCurrent() || connectionClosed) {
      await nextOarSession.abort().catch(() => {});
      await nextOarSession.dispose().catch(() => {});
      throw RequestError.invalidParams("Session closed during runtime initialization.");
    }

    managed.oarSession = nextOarSession;
    // A concurrent load may already have applied a new permission set.
    managed.oarDirty = managed.selectedModel !== effective.model;
    managed.pendingResumeNativeSessionId = undefined;
    attachOarSessionListeners(managed, nextOarSession, client);

    updateAcpSession(options.db, managed.sessionId, {
      nativeSessionId: nextOarSession.id,
    });

    return nextOarSession;
  };

  const buildTerminalBashExecutor = (
    sessionId: string,
    sessionCwd: string,
    client: AgentContext,
  ): ExecuteBashFn | undefined => {
    if (!clientSupportsTerminal) {
      return undefined;
    }
    return async (req) => {
      if (req.signal.aborted || connectionClosed) {
        return { text: "aborted: true", isError: true };
      }
      const cwd = resolveClientTerminalCwd(sessionCwd, req.cwd);
      let terminalId: string;
      try {
        const created = await client.request("terminal/create", {
          sessionId,
          command: req.command,
          cwd,
          outputByteLimit: 128 * 1024,
        });
        terminalId = created.terminalId;
      } catch {
        // Fall back seamlessly to regular MCP Bash if client rejects terminal/create.
        return null;
      }

      const toolCallId = `term_${crypto.randomUUID()}`;
      await client
        .notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: req.command,
            name: "Bash",
            kind: "execute",
            status: "in_progress",
            content: [{ type: "terminal", terminalId }],
          },
        })
        .catch(() => {});

      let timedOut = false;
      let aborted = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      const killTerminal = () => {
        void client.request("terminal/kill", { sessionId, terminalId }).catch(() => {});
      };

      const onAbort = () => {
        aborted = true;
        killTerminal();
      };
      req.signal.addEventListener("abort", onAbort, { once: true });

      try {
        const waitPromise = client.request("terminal/wait_for_exit", {
          sessionId,
          terminalId,
        });
        const exitResult = await new Promise<{
          exitCode?: number | null;
          signal?: string | null;
        }>((resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            killTerminal();
          }, req.timeoutMs);
          waitPromise.then(resolve, reject);
        });

        let outputText = "";
        let truncated = false;
        try {
          const outputRes = await client.request("terminal/output", {
            sessionId,
            terminalId,
          });
          outputText = outputRes.output;
          truncated = Boolean(outputRes.truncated);
        } catch {
          // Best-effort output read
        }

        const exitCode = exitResult.exitCode ?? null;
        const ok = exitCode === 0 && !timedOut && !aborted;

        await client
          .notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: ok ? "completed" : "failed",
              content: [{ type: "terminal", terminalId }],
            },
          })
          .catch(() => {});

        const formatted = [
          `exitCode: ${exitCode ?? "null"}`,
          exitResult.signal ? `signal: ${exitResult.signal}` : null,
          timedOut ? "timedOut: true" : null,
          aborted ? "aborted: true" : null,
          truncated ? "truncated: true" : null,
          outputText ? `output:\n${outputText}` : null,
        ]
          .filter(Boolean)
          .join("\n");

        return { text: formatted, isError: !ok };
      } catch (err) {
        await client
          .notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "failed",
              content: [{ type: "terminal", terminalId }],
            },
          })
          .catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        return { text: `terminal execution failed: ${msg}`, isError: true };
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        req.signal.removeEventListener("abort", onAbort);
        await client.request("terminal/release", { sessionId, terminalId }).catch(() => {});
      }
    };
  };

  const startToolsBackend = async (params: {
    sessionId: string;
    sessionCwd: string;
    tools: "client" | "sandbox";
    sessionTempDir?: string;
    extraDeniedPaths?: readonly string[];
    authorizeToolCall: AuthorizeToolCallFn;
    executeBash?: ExecuteBashFn;
    existingClientStubDir?: string;
  }): Promise<{
    workspaceRoot: string;
    clientStubDir?: string;
    clientMcpBridge?: ClientMcpBridge;
    sandboxMcpServer?: ServedMcpTools;
    mcpEndpoint?: { url: string; token: string };
    mcpPortForRelay?: number;
  }> => {
    let workspaceRoot: string;
    let clientStubDir = params.existingClientStubDir;
    let clientMcpBridge: ClientMcpBridge | undefined;
    let sandboxMcpServer: ServedMcpTools | undefined;
    let mcpEndpoint: { url: string; token: string } | undefined;
    let mcpPortForRelay: number | undefined;

    if (params.tools === "client") {
      if (options.localMode) {
        workspaceRoot = validateLocalClientCwd(params.sessionCwd, "client");
        sandboxMcpServer = await serveWorkspaceMcp({
          workspaceRoot,
          bashMode: "host",
          disabledTools: options.localMode.disabledTools,
          authorizeToolCall: params.authorizeToolCall,
          executeBash: params.executeBash,
        });
        const localAuthHeader = sandboxMcpServer.server.headers?.Authorization ?? "";
        const localToken = localAuthHeader.replace(/^Bearer\s+/i, "");
        mcpEndpoint = {
          url: sandboxMcpServer.server.url,
          token: localToken,
        };
        const localUrlPort = new URL(sandboxMcpServer.server.url).port;
        mcpPortForRelay = localUrlPort ? Number(localUrlPort) : undefined;
        if (isDshClient && mcpPortForRelay) {
          clientMcpBridge = await startLocalMcpRouter(mcpPortForRelay, localToken);
          mcpEndpoint = { url: clientMcpBridge.url, token: clientMcpBridge.token };
          mcpPortForRelay = clientMcpBridge.port;
        }
      } else {
        // NEVER pass the client's remote filesystem path as the server-side OAR cwd:
        // cross-machine paths don't exist on the server (ENOENT) and colliding paths
        // would expose host owner directories to outside-sandbox agents.
        clientStubDir =
          clientStubDir ??
          path.resolve(
            options.dataDir,
            "client-stubs",
            options.user.id,
            params.sessionId,
          );
        fs.mkdirSync(clientStubDir, { recursive: true, mode: 0o700 });
        workspaceRoot = clientStubDir;

        if (
          options.execCommand.mcpPort !== undefined &&
          options.execCommand.mcpToken &&
          options.openReverseStream
        ) {
          clientMcpBridge = await startClientMcpBridge({
            forwardBindAddr: options.forwardBindAddr ?? "127.0.0.1",
            forwardBindPort: options.execCommand.mcpPort,
            clientMcpToken: options.execCommand.mcpToken,
            openReverseStream: options.openReverseStream,
            authorizeToolCall: params.authorizeToolCall,
            executeBash: params.executeBash,
          });
          mcpEndpoint = {
            url: clientMcpBridge.url,
            token: clientMcpBridge.token,
          };
          mcpPortForRelay = clientMcpBridge.port;
        }
      }
    } else {
      // Tool = sandbox
      workspaceRoot = options.localMode
        ? path.resolve(options.dataDir, "local-workspaces", params.sessionId)
        : path.resolve(
            options.dataDir,
            "workspaces",
            options.user.id,
            params.sessionId,
          );
      fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
      sandboxMcpServer = await serveWorkspaceMcp({
        workspaceRoot,
        bashMode: "sandbox",
        sandbox: {
          networkMode: "none",
          sessionTempDir: params.sessionTempDir,
          extraDeniedPaths: params.extraDeniedPaths ?? options.extraDeniedPaths,
        },
        authorizeToolCall: params.authorizeToolCall,
      });
      const sandboxAuthHeader = sandboxMcpServer.server.headers?.Authorization ?? "";
      const sandboxToken = sandboxAuthHeader.replace(/^Bearer\s+/i, "");
      mcpEndpoint = {
        url: sandboxMcpServer.server.url,
        token: sandboxToken,
      };
      const sandboxUrlPort = new URL(sandboxMcpServer.server.url).port;
      mcpPortForRelay = sandboxUrlPort ? Number(sandboxUrlPort) : undefined;
    }

    return {
      workspaceRoot,
      clientStubDir,
      clientMcpBridge,
      sandboxMcpServer,
      mcpEndpoint,
      mcpPortForRelay,
    };
  };

  const configureInsideToolsRelay = async (params: {
    sessionTempDir: string;
    hostControlDir?: string;
    workspaceRoot: string;
    proxySocketPath: string;
    proxyToken: string;
    proxyProvider: string;
    mcpPortForRelay?: number;
    mcpEndpoint?: { url: string; token: string };
  }): Promise<{
    mcpRelay?: HostUnixRelay;
    effectiveInstallation: AvailableInstallation;
    extraEnv?: Record<string, string | null>;
  }> => {
    let mcpSocketPath: string | undefined;
    let mcpRelay: HostUnixRelay | undefined;
    if (params.mcpPortForRelay !== undefined) {
      mcpSocketPath = path.join(params.sessionTempDir, "mcp.sock");
      mcpRelay = await startHostUnixRelay({
        socketPath: mcpSocketPath,
        targetPort: params.mcpPortForRelay,
      });
    }

    try {
      const relaySpec = {
        proxySocketPath: params.proxySocketPath,
        proxySessionToken: params.proxyToken,
        agentId: options.execCommand.agentId,
        provider: params.proxyProvider,
        ...(mcpSocketPath ? { mcpSocketPath } : {}),
        ...(params.mcpPortForRelay !== undefined ? { mcpPort: params.mcpPortForRelay } : {}),
        ...(params.mcpEndpoint ? { mcpToken: params.mcpEndpoint.token } : {}),
      };

      if (admission.installation.via === "executable") {
        if (!params.hostControlDir) {
          throw new Error("Missing hostControlDir for inside sandbox executable wrapper.");
        }
        const wrapperPath = createSandboxedExecutableWrapper({
          sessionTempDir: params.sessionTempDir,
          controlDir: params.hostControlDir,
          workspaceRoot: params.workspaceRoot,
          realCommand: admission.installation.command,
          spec: relaySpec,
          extraDeniedPaths: options.extraDeniedPaths,
        });
        return {
          mcpRelay,
          effectiveInstallation: {
            ...admission.installation,
            command: wrapperPath,
          },
        };
      }

      // Bundled / in-process runtime: expose ONLY the UDS relay & ar_sess_* token
      // (never the real API key) so the runtime runs its child inside MXC bubblewrap.
      return {
        mcpRelay,
        effectiveInstallation: admission.installation,
        extraEnv: {
          AGENT_REMOTE_PLACEMENT: "inside",
          AGENT_REMOTE_SANDBOX_TEMP_DIR: params.sessionTempDir,
          AGENT_REMOTE_WORKSPACE_ROOT: params.workspaceRoot,
          AGENT_REMOTE_PROXY_SOCKET: params.proxySocketPath,
          AGENT_REMOTE_PROXY_TOKEN: params.proxyToken,
          AGENT_REMOTE_PROXY_PROVIDER: params.proxyProvider,
          ...(mcpSocketPath ? { AGENT_REMOTE_MCP_SOCKET: mcpSocketPath } : {}),
          ...(params.mcpPortForRelay !== undefined
            ? { AGENT_REMOTE_MCP_PORT: String(params.mcpPortForRelay) }
            : {}),
          ...(params.mcpEndpoint ? { AGENT_REMOTE_MCP_TOKEN: params.mcpEndpoint.token } : {}),
        },
      };
    } catch (err) {
      if (mcpRelay) await mcpRelay.close().catch(() => {});
      throw err;
    }
  };

  function syncDshServers(managed: ActiveManagedSession, servers: unknown) {
    const routes = managed.clientMcpBridge?.dshRoutes;
    if (!isDshClient || !routes || servers === undefined) return;
    const next = dshRoutes(servers);
    if (routes.size === next.length && next.every(item => routes.get(item.route)?.name === item.name)) return;
    routes.clear();
    for (const target of next) routes.set(target.route, target);
    // Runtime MCP options are fixed at open. Reopen on the next prompt.
    managed.oarDirty = true;
  }

  const prepareManagedSession = async (params: {
    sessionId: string;
    lease: SessionLease;
    sessionCwd: string;
    selectedTools: "client" | "sandbox";
    client: AgentContext;
    resumeNativeSessionId?: string;
    catalog: readonly ModelEntry[];
    catalogStatus: ModelCatalogDiscoveryStatus;
    selectedModel?: string;
    selectedEffort?: string;
    hasCompletedTurn: boolean;
  }): Promise<ActiveManagedSession> => {
    const allowedAlwaysTools = new Set<string>();
    const authorizeToolCall = buildToolAuthorizer(
      params.sessionId,
      allowedAlwaysTools,
      params.client,
    );

    let proxyRelay: HostUnixRelay | undefined;
    let mcpRelay: HostUnixRelay | undefined;
    let proxySocketPath: string | undefined;
    let proxyProvider: string | undefined;
    let clientMcpBridge: ClientMcpBridge | undefined;
    let sandboxMcpServer: ServedMcpTools | undefined;
    let sessionTempDir: string | undefined;
    let hostControlDir: string | undefined;
    let proxyToken: string | undefined;

    const needsTempDir =
      params.selectedTools === "sandbox" ||
      options.execCommand.placement === "inside" ||
      (params.selectedTools === "client" &&
        (Boolean(options.localMode) ||
          (options.execCommand.mcpPort !== undefined &&
            Boolean(options.execCommand.mcpToken) &&
            Boolean(options.openReverseStream))));

    let workspaceRoot: string;
    let clientStubDir: string | undefined;
    let mcpEndpoint: { url: string; token: string } | undefined;
    let mcpPortForRelay: number | undefined;

    try {
      if (needsTempDir) {
        sessionTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-remote-sess-"));
        if (process.platform !== "win32") {
          fs.chmodSync(sessionTempDir, 0o700);
        }
      }
      if (options.execCommand.placement === "inside" && admission.installation.via === "executable") {
        hostControlDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-remote-ctrl-"));
        if (process.platform !== "win32") {
          fs.chmodSync(hostControlDir, 0o700);
        }
      }

      const sandboxExtraDeniedPaths = hostControlDir
        ? [...(options.extraDeniedPaths ?? []), hostControlDir]
        : options.extraDeniedPaths;

      const executeBash = buildTerminalBashExecutor(
        params.sessionId,
        params.sessionCwd,
        params.client,
      );
      const backend = await startToolsBackend({
        sessionId: params.sessionId,
        sessionCwd: params.sessionCwd,
        tools: params.selectedTools,
        sessionTempDir,
        extraDeniedPaths: sandboxExtraDeniedPaths,
        authorizeToolCall,
        executeBash,
      });
      workspaceRoot = backend.workspaceRoot;
      clientStubDir = backend.clientStubDir;
      clientMcpBridge = backend.clientMcpBridge;
      sandboxMcpServer = backend.sandboxMcpServer;
      mcpEndpoint = backend.mcpEndpoint;
      mcpPortForRelay = backend.mcpPortForRelay;

      let effectiveInstallation: AvailableInstallation = admission.installation;
      let extraEnv: Record<string, string | null> | undefined;

      if (options.execCommand.placement === "inside") {
        const hostResolved = resolveHostApiKey(options.execCommand.agentId);
        if (!hostResolved || !hostResolved.apiKey.trim()) {
          throw new Error(
            `Static API key is required for agent "${options.execCommand.agentId}" when placement="inside".`,
          );
        }
        if (!options.proxyServerPort) {
          throw new Error("StaticApiKeyProxy server port is not configured on this server.");
        }
        if (!sessionTempDir) {
          throw new Error("Missing sessionTempDir for inside sandbox placement.");
        }

        proxyProvider = hostResolved.provider;
        const upstreamBaseUrl = hostResolved.upstreamBaseUrl;

        const issued = issueToken({
          agentId: options.execCommand.agentId,
          provider: proxyProvider,
          upstreamBaseUrl,
          apiKey: hostResolved.apiKey,
        });
        proxyToken = issued.token;

        proxySocketPath = path.join(sessionTempDir, "proxy.sock");
        proxyRelay = await startHostUnixRelay({
          socketPath: proxySocketPath,
          targetPort: options.proxyServerPort,
        });

        const insideCfg = await configureInsideToolsRelay({
          sessionTempDir,
          hostControlDir,
          workspaceRoot,
          proxySocketPath,
          proxyToken,
          proxyProvider,
          mcpPortForRelay,
          mcpEndpoint,
        });
        mcpRelay = insideCfg.mcpRelay;
        effectiveInstallation = insideCfg.effectiveInstallation;
        extraEnv = insideCfg.extraEnv;
      }

      const managed: ActiveManagedSession = {
        sessionId: params.sessionId,
        lease: params.lease,
        cwd: params.sessionCwd,
        selectedTools: params.selectedTools,
        workspaceRoot,
        effectiveInstallation,
        mcpEndpoint,
        extraEnv,
        oarSession: null,
        oarDirty: true,
        pendingResumeNativeSessionId: params.resumeNativeSessionId,
        unsubscribeEvents: () => {},
        unsubscribeRawEvents: () => {},
        authorizeToolCall,
        clientMcpBridge,
        sandboxMcpServer,
        proxyRelay,
        mcpRelay,
        proxySocketPath,
        proxyProvider,
        proxyToken,
        sessionTempDir,
        hostControlDir,
        clientStubDir,
        catalog: params.catalog,
        catalogStatus: params.catalogStatus,
        selectedModel: params.selectedModel,
        selectedEffort: params.selectedEffort,
        hasCompletedTurn: params.hasCompletedTurn,
        latestTurnTokens: null,
        allowedAlwaysTools,
        activeTurnAbort: null,
        pendingUpdates: Promise.resolve(),
        disposed: false,
      };

      if (connectionClosed || !params.lease.isCurrent()) {
        throw RequestError.invalidParams("Connection closed.");
      }

      params.lease.setHooks({
        stop: () => stopManagedSession(managed),
        dispose: () => disposeSessionResources(managed),
      });
      managedSessions.set(params.sessionId, managed);
      return managed;
    } catch (err) {
      if (clientMcpBridge) await clientMcpBridge.close().catch(() => {});
      if (sandboxMcpServer) await sandboxMcpServer.close().catch(() => {});
      if (mcpRelay) await mcpRelay.close().catch(() => {});
      if (proxyRelay) await proxyRelay.close().catch(() => {});
      if (proxyToken) revokeToken(proxyToken);
      safeRmDir(sessionTempDir);
      safeRmDir(hostControlDir);
      safeRmDir(clientStubDir);
      throw err;
    }
  };

  const supportsNativeFork = !installedCaps.refusedSessionOptions?.fork;
  const supportsImagePrompt =
    options.execCommand.placement === "outside" && installedCaps.images !== false;

  const acpApp = createAcpAgentApp({ name: "agent-remote" })
    .onRequest("initialize", async ({ params }) => {
      // A binary choice lets the DSH adapter forward each decision to native approval.
      const name = params.clientInfo?.name;
      isDshClient = name === "@zaimokuza/dsh-acp-adapter" || name === "dsh-agent-share";
      clientSupportsTerminal = Boolean(
        options.enableClientTerminal && params.clientCapabilities?.terminal,
      );
      clientSupportsFormElicitation = Boolean(params.clientCapabilities?.elicitation?.form);
      const canRestore = !options.localMode?.ephemeral;
      const advertiseSessionResume =
        !isDshClient ||
        Boolean(options.localMode) ||
        !canUseClientTools ||
        options.clientSupportsResumeDshMcp !== false;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: canRestore,
          promptCapabilities: {
            embeddedContext: true,
            ...(supportsImagePrompt ? { image: true } : {}),
          },
          mcpCapabilities: {
            http: true,
          },
          sessionCapabilities: {
            list: {},
            fork: {},
            ...(canRestore && advertiseSessionResume ? { resume: {} } : {}),
            close: {},
            delete: {},
            title: {},
          },
          ...(typeof admission.runtime.accountUsage === "function" ? { quota: {} } : {}),
        },
        agentInfo: {
          name: "agent-remote",
          version: "0.3.0-dev.0",
        },
      };
    })
    .onRequest("quota/status", async () => ({ pools: await readQuotaPools() }))
    .onRequest("session/new", async ({ params, client }) => {
      const sessionId = crypto.randomUUID();
      const sessionCwd = params.cwd || options.execCommand.cwd || process.cwd();
      requireDshWorkspace(options.execCommand.tools);
      const initialTools: "client" | "sandbox" = options.execCommand.tools;

      // Validate local workspace cwd BEFORE listModels or DB writes so unsafe
      // paths ($HOME, /) never invoke runtime.listModels or leave dirty rows.
      if (options.localMode && initialTools === "client") {
        validateLocalClientCwd(sessionCwd, initialTools);
      }

      const { models: catalog, status: catalogStatus } = await discoverModelsForCwd(
        sessionCwd,
        initialTools,
      );
      if (connectionClosed) throw RequestError.invalidParams("Connection closed.");
      const builtConfig = buildSessionConfigOptions({
        usableModels: memberModels(catalog, catalogStatus),
        toolsConfig: buildToolsConfig(initialTools),
      });

      createAcpSession(options.db, {
        id: sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
        cwd: sessionCwd,
        placement: options.execCommand.placement,
        model: builtConfig.selectedModel ?? null,
        effort: builtConfig.selectedEffort ?? null,
        toolsLocation: initialTools,
      });

      return openSession(sessionId, async (lease) => {
        try {
          const managed = await prepareManagedSession({
            sessionId,
            lease,
            sessionCwd,
            selectedTools: initialTools,
            client,
            catalog,
            catalogStatus,
            selectedModel: builtConfig.selectedModel,
            selectedEffort: builtConfig.selectedEffort,
            hasCompletedTurn: false,
          });
          lease.assertCurrent();
          syncDshServers(managed, params.mcpServers);
          notifyAvailableCommands(managed, client);

          return {
            sessionId,
            ...(builtConfig.configOptions ? { configOptions: builtConfig.configOptions } : {}),
          };
        } catch (error) {
          if (lease.isCurrent()) updateAcpSession(options.db, sessionId, { status: "error" });
          throw error;
        }
      });
    })
    .onRequest("session/fork", async ({ params, client }) => {
      // DSH can also request a historical Codex message via metadata.
      const jetbrains = params._meta?.jetbrains as { air?: { fork?: unknown } } | undefined;
      if (params.cursorId != null || jetbrains?.air?.fork != null) {
        throw RequestError.invalidParams("Only whole-session forks are available.");
      }
      const source = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!source) throw RequestError.resourceNotFound(params.sessionId);
      requireDshWorkspace(source.toolsLocation);

      return await sessionManager.withIdleSession(
        source.id,
        "fork",
        "Fork requires an idle session with saved native context.",
        async () => {
          const freshSource = getUserAcpSession(options.db, {
            sessionId: source.id,
            userId: options.user.id,
            agentId: options.execCommand.agentId,
          });
          if (!freshSource) throw RequestError.resourceNotFound(params.sessionId);
          requireDshWorkspace(freshSource.toolsLocation);
          const nativeId = freshSource.nativeSessionId;
          const nativeFork = supportsNativeFork && freshSource.pendingForkSeq === null;
          if (nativeFork && !nativeId) {
            throw RequestError.invalidParams("Fork requires an idle session with saved native context.");
          }
          const sessionCwd = params.cwd || freshSource.cwd;
          const selectedTools =
            freshSource.toolsLocation === "client" || freshSource.toolsLocation === "sandbox"
              ? freshSource.toolsLocation
              : options.execCommand.tools;
          if (options.localMode && selectedTools === "client") {
            validateLocalClientCwd(sessionCwd, selectedTools);
          }
          const initialNextSeq = getNextSessionEventSeq(options.db, freshSource.id);
          const { models: catalog, status: catalogStatus } = await discoverModelsForCwd(
            sessionCwd,
            selectedTools,
          );
          const config = buildSessionConfigOptions({
            usableModels: memberModels(catalog, catalogStatus),
            preferredModel: freshSource.model,
            preferredEffort: freshSource.effort,
            toolsConfig: buildToolsConfig(selectedTools),
          });
          const sessionId = crypto.randomUUID();
          return openSession(sessionId, async (lease) => {
            const managed = await prepareManagedSession({
              sessionId,
              lease,
              sessionCwd,
              selectedTools,
              client,
              catalog,
              catalogStatus,
              selectedModel: config.selectedModel,
              selectedEffort: config.selectedEffort,
              hasCompletedTurn: true,
            });
            lease.assertCurrent();
            syncDshServers(managed, params.mcpServers);
            let child: OarSession | undefined;
            if (nativeFork && nativeId) {
              // Never retry a failed fork as a resume: it would bind the parent to the child.
              const effective = resolveEffectiveOarModelAndEffort({
                usableModels: catalog,
                selectedModel: config.selectedModel,
                selectedEffort: config.selectedEffort,
              });
              try {
                child = await admission.runtime.session(managed.effectiveInstallation, {
                  ...buildOarSessionOptions({
                    cwd: managed.workspaceRoot,
                    runtime: admission.runtime,
                    installation: managed.effectiveInstallation,
                    mcpEndpoint: managed.mcpEndpoint,
                    dshRoutes: [...(managed.clientMcpBridge?.dshRoutes.values() ?? [])],
                    tokenFileDir: managed.sessionTempDir,
                    env: managed.extraEnv,
                    model: effective.model,
                    effort: effective.effort,
                    resumeNativeSessionId: nativeId,
                    enableUserQuestions: clientSupportsFormElicitation,
                  }),
                  fork: {},
                });
              } catch (error) {
                // Some ACP agents advertise capabilities only after the subprocess starts.
                if (!(error instanceof UnsupportedOptionError && error.option === "fork")) throw error;
              }
            }
            if (managed.disposed || connectionClosed || !lease.isCurrent()) {
              await child?.dispose();
              throw RequestError.invalidParams("Connection closed during fork.");
            }
            if (child) {
              if (!child.id || child.id === nativeId) {
                await child.dispose();
                throw RequestError.invalidParams("Runtime did not create an independent session.");
              }
              managed.oarSession = child;
              managed.oarDirty = false;
              attachOarSessionListeners(managed, child, client);
            } else {
              // Text forks open lazily like session/new. The stored cutoff survives
              // reconnects and excludes the child's own prompts on retries.
              if (!forkHistory(getAcpSessionEvents(options.db, freshSource.id))) {
                throw RequestError.invalidParams("A text fork requires a saved assistant response.");
              }
              managed.hasCompletedTurn = false;
            }
            options.db.transaction((tx) => {
              if (getNextSessionEventSeq(tx, freshSource.id) !== initialNextSeq) {
                throw RequestError.invalidParams("Source changed during fork.");
              }
              createAcpSession(tx, {
                id: sessionId,
                userId: freshSource.userId,
                agentId: freshSource.agentId,
                cwd: sessionCwd,
                placement: options.execCommand.placement,
                model: config.selectedModel,
                effort: config.selectedEffort,
                toolsLocation: selectedTools,
                nativeSessionId: child?.id,
                pendingForkSeq: child ? null : initialNextSeq,
                title: child
                  ? freshSource.title
                  : "[文本分叉] " + (freshSource.title ?? "").replace(/^\[文本分叉\] /, ""),
              });
              copyAcpSessionEvents(tx, freshSource.id, sessionId, { excludeUsageUpdates: !child });
            });
            notifyAvailableCommands(managed, client);
            return {
              sessionId,
              configOptions: config.configOptions,
              _meta: { "agent-share/forkMode": child ? "native" : "text" },
            };
          });
        },
      );
    })
    .onRequest("session/set_config_option", async ({ params, client }) => {
      const managed = managedSessions.get(params.sessionId);
      if (!managed || managed.disposed || !managed.lease.isCurrent()) {
        throw RequestError.invalidParams(
          `Unknown or inactive session "${params.sessionId}".`,
        );
      }
      if (managed.activeTurnAbort !== null) {
        throw RequestError.invalidParams(
          "Cannot change session configuration while a turn is running.",
        );
      }

      return await managed.lease.runBusy(async () => {
        const currentBuilt = refreshMemberConfig(managed);
        const targetOption = currentBuilt.configOptions?.find(
          (opt) => opt.id === params.configId,
        );
        if (!targetOption || targetOption.type !== "select") {
          throw RequestError.invalidParams(
            `Unknown configId "${params.configId}".`,
          );
        }
        if (
          typeof params.value !== "string" ||
          !isValidSelectOptionValue(targetOption.options, params.value)
        ) {
          throw RequestError.invalidParams(
            `Invalid value "${String(params.value)}" for configId "${params.configId}".`,
          );
        }

        if (params.configId === WORKSPACE_TOOLS_CONFIG_ID) {
          const nextTools = params.value as "client" | "sandbox";
          if (nextTools !== managed.selectedTools) {
            // Validate local workspace cwd BEFORE tearing down the active tools backend.
            if (nextTools === "client" && options.localMode) {
              validateLocalClientCwd(managed.cwd, "client");
            }

            // Cleanly dispose any existing OAR session and never reuse nativeSessionId
            // across workspace boundary switches.
            if (managed.oarSession) {
              managed.unsubscribeEvents();
              managed.unsubscribeRawEvents();
              managed.unsubscribeEvents = () => {};
              managed.unsubscribeRawEvents = () => {};
              const oldOar = managed.oarSession;
              managed.oarSession = null;
              await oldOar.abort().catch(() => {});
              await oldOar.dispose().catch(() => {});
            }
            managed.lease.assertCurrent("Session closed.");
            managed.pendingResumeNativeSessionId = undefined;
            managed.oarDirty = true;

            // Cleanly tear down previous tools MCP server/bridge and inside MCP relay.
            if (managed.clientMcpBridge) {
              managed.clientMcpBridge.abortInFlight();
              await managed.clientMcpBridge.close().catch(() => {});
              managed.clientMcpBridge = undefined;
            }
            if (managed.sandboxMcpServer) {
              await managed.sandboxMcpServer.close().catch(() => {});
              managed.sandboxMcpServer = undefined;
            }
            if (managed.mcpRelay) {
              await managed.mcpRelay.close().catch(() => {});
              managed.mcpRelay = undefined;
            }
            managed.lease.assertCurrent("Session closed.");

            if (!managed.sessionTempDir) {
              managed.sessionTempDir = fs.mkdtempSync(
                path.join(os.tmpdir(), "agent-remote-sess-"),
              );
              if (process.platform !== "win32") {
                fs.chmodSync(managed.sessionTempDir, 0o700);
              }
            }

            const nextBackend = await startToolsBackend({
              sessionId: managed.sessionId,
              sessionCwd: managed.cwd,
              tools: nextTools,
              sessionTempDir: managed.sessionTempDir,
              extraDeniedPaths: managed.hostControlDir
                ? [...(options.extraDeniedPaths ?? []), managed.hostControlDir]
                : options.extraDeniedPaths,
              authorizeToolCall: managed.authorizeToolCall,
              executeBash: buildTerminalBashExecutor(
                managed.sessionId,
                managed.cwd,
                client,
              ),
              existingClientStubDir: managed.clientStubDir,
            });

            let nextEffectiveInstallation: AvailableInstallation = admission.installation;
            let nextExtraEnv: Record<string, string | null> | undefined;
            let nextMcpRelay: HostUnixRelay | undefined;

            try {
              if (!managed.lease.isCurrent() || connectionClosed) {
                throw RequestError.invalidParams("Session closed.");
              }
              if (options.execCommand.placement === "inside") {
                if (
                  !managed.sessionTempDir ||
                  !managed.proxySocketPath ||
                  !managed.proxyToken ||
                  !managed.proxyProvider
                ) {
                  throw new Error("Missing inside sandbox relay context for workspace switch.");
                }
                const insideCfg = await configureInsideToolsRelay({
                  sessionTempDir: managed.sessionTempDir,
                  hostControlDir: managed.hostControlDir,
                  workspaceRoot: nextBackend.workspaceRoot,
                  proxySocketPath: managed.proxySocketPath,
                  proxyToken: managed.proxyToken,
                  proxyProvider: managed.proxyProvider,
                  mcpPortForRelay: nextBackend.mcpPortForRelay,
                  mcpEndpoint: nextBackend.mcpEndpoint,
                });
                nextMcpRelay = insideCfg.mcpRelay;
                nextEffectiveInstallation = insideCfg.effectiveInstallation;
                nextExtraEnv = insideCfg.extraEnv;
              }
              if (!managed.lease.isCurrent() || connectionClosed) {
                throw RequestError.invalidParams("Session closed.");
              }
            } catch (err) {
              await nextBackend.clientMcpBridge?.close().catch(() => {});
              await nextBackend.sandboxMcpServer?.close().catch(() => {});
              await nextMcpRelay?.close().catch(() => {});
              throw err;
            }

            managed.selectedTools = nextTools;
            managed.workspaceRoot = nextBackend.workspaceRoot;
            managed.clientStubDir = nextBackend.clientStubDir;
            managed.clientMcpBridge = nextBackend.clientMcpBridge;
            managed.sandboxMcpServer = nextBackend.sandboxMcpServer;
            managed.mcpEndpoint = nextBackend.mcpEndpoint;
            managed.mcpRelay = nextMcpRelay;
            managed.effectiveInstallation = nextEffectiveInstallation;
            managed.extraEnv = nextExtraEnv;
            managed.oarDirty = true;

            updateAcpSession(options.db, managed.sessionId, {
              toolsLocation: nextTools,
              nativeSessionId: null,
            });
          }

          const updatedBuilt = refreshMemberConfig(managed);
          return {
            configOptions: updatedBuilt.configOptions ?? [],
          };
        }

        const nextModel =
          params.configId === MODEL_CONFIG_ID ? params.value : managed.selectedModel;
        const nextEffort =
          params.configId === REASONING_EFFORT_CONFIG_ID
            ? params.value
            : managed.selectedEffort;

        const prevEffective = resolveEffectiveOarModelAndEffort({
          usableModels: managed.catalog,
          selectedModel: managed.selectedModel,
          selectedEffort: managed.selectedEffort,
        });
        const nextEffective = resolveEffectiveOarModelAndEffort({
          usableModels: managed.catalog,
          selectedModel: nextModel,
          selectedEffort: nextEffort,
        });

        managed.selectedModel = nextModel;
        managed.selectedEffort = nextEffort;

        if (managed.oarSession === null) {
          managed.oarDirty = true;
        } else if (
          prevEffective.model !== nextEffective.model ||
          prevEffective.effort !== nextEffective.effort
        ) {
          if (!managed.oarDirty && typeof managed.oarSession.configure === "function") {
            // A failed or pending switch must never leave the old model reusable.
            const configuring = managed.oarSession;
            managed.oarDirty = true;
            const outcome = await managed.oarSession.configure({
              ...(nextEffective.model !== undefined ? { model: nextEffective.model } : {}),
              effort: nextEffective.effort ?? null,
            });
            managed.lease.assertCurrent("Session closed.");
            if (managed.oarSession === configuring && managed.selectedModel === nextModel) {
              managed.oarDirty = outcome.kind !== "accepted";
            }
          } else {
            // Defer subprocess reopen until next session/prompt so consecutive
            // model + reasoning_effort changes coalesce into a single reopen.
            managed.oarDirty = true;
          }
        }

        managed.lease.assertCurrent("Session closed.");
        updateAcpSession(options.db, managed.sessionId, {
          model: nextModel ?? null,
          effort: nextEffort ?? null,
          ...(managed.oarSession ? { nativeSessionId: managed.oarSession.id } : {}),
        });

        const updatedBuilt = refreshMemberConfig(managed);

        return {
          configOptions: updatedBuilt.configOptions ?? [],
        };
      }, `Session "${params.sessionId}" is currently busy.`);
    })
    .onRequest("session/prompt", async ({ params, signal, client }) => {
      const managed = managedSessions.get(params.sessionId);
      if (!managed || managed.disposed || !managed.lease.isCurrent()) {
        const row = getUserAcpSession(options.db, {
          sessionId: params.sessionId,
          userId: options.user.id,
          agentId: options.execCommand.agentId,
        });
        if (!row) {
          throw RequestError.resourceNotFound(params.sessionId);
        }
        throw RequestError.invalidParams(
          `Session "${params.sessionId}" is not loaded on this connection. Call session/load first.`,
        );
      }

      if (managed.activeTurnAbort) throw RequestError.invalidParams("Session already has an active turn.");

      return await managed.lease.runBusy(async () => {
        if (signal.aborted) return { stopReason: "cancelled" as const };
        refreshMemberConfig(managed, client);
        const { text: promptText, images: rawPromptImages } = extractPromptBlocks(
          params.prompt,
          {
            supportsImages: supportsImagePrompt,
            agentId: options.execCommand.agentId,
            placement: options.execCommand.placement,
          },
        );
        if (!promptText && rawPromptImages.length === 0) {
          throw RequestError.invalidParams("Prompt must contain at least one text or image block.");
        }

        const row = getUserAcpSession(options.db, {
          sessionId: managed.sessionId, userId: options.user.id, agentId: options.execCommand.agentId,
        });
        if (!row) throw RequestError.resourceNotFound(managed.sessionId);
        const history = row.pendingForkSeq === null ? undefined
          : forkHistory(getAcpSessionEvents(options.db, row.id, row.pendingForkSeq));
        if (row.pendingForkSeq !== null && !history) throw RequestError.invalidParams("Fork history is unavailable.");

        const decodedImages = decodePromptImages(rawPromptImages);

        const turnAbort = new AbortController();
        managed.activeTurnAbort = turnAbort;
        const onReqAbort = () => turnAbort.abort();
        signal.addEventListener("abort", onReqAbort, { once: true });

        try {
          managed.latestTurnTokens = null;
          const liveOarSession = await ensureLiveOarSession(managed, client);
          managed.lease.assertCurrent("Session closed.");
          // promptAndWait submits input before observing abort. A cancel during
          // startup must not write history, materialize images, or send the turn.
          if (turnAbort.signal.aborted) return { stopReason: "cancelled" as const };
          // A slow runtime open may overlap an admin revocation.
          refreshMemberConfig(managed, client);
          if (managed.oarDirty) throw RequestError.invalidParams("Model access changed. Retry the prompt.");
          if (decodedImages.length > 0 && !liveOarSession.capabilities.images) {
            throw RequestError.invalidParams(
              `Agent "${options.execCommand.agentId}" does not support image prompts in placement "${options.execCommand.placement}".`,
            );
          }

          const promptImages = writePromptImages(managed, decodedImages);
          const historyText =
            promptText ||
            (promptImages.length === 1 ? "[Image]" : `[${promptImages.length} images]`);

          // Persist user message chunk in acpSessionEvents (not re-sent as agent output,
          // only stored for session/load history replay).
          managed.lease.assertCurrent("Session closed.");
          appendAcpSessionEvent(options.db, {
            sessionId: managed.sessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: {
                type: "text",
                text: historyText,
              },
            },
          });

          const promptInput = history
            ? withForkHistory(history, promptText || historyText)
            : promptText;
          const run = await promptAndWait(liveOarSession, promptInput, {
            signal: turnAbort.signal,
            ...(promptImages.length > 0 ? { images: promptImages } : {}),
          });

          await managed.pendingUpdates;
          if (
            promptImages.length > 0 &&
            run.kind === "rejected" &&
            run.code === "unsupported"
          ) {
            for (const item of promptImages) {
              fs.rmSync(item.path, { force: true });
            }
            throw RequestError.invalidParams(
              run.reason ||
                `Agent "${options.execCommand.agentId}" does not support image prompts in placement "${options.execCommand.placement}".`,
            );
          }
          managed.lease.assertCurrent("Session closed.");
          managed.hasCompletedTurn = true;

          const existingRow = getUserAcpSession(options.db, {
            sessionId: managed.sessionId,
            userId: options.user.id,
            agentId: options.execCommand.agentId,
          });
          const autoTitle = !existingRow?.title ? deriveSessionTitle(historyText) : undefined;
          updateAcpSession(options.db, managed.sessionId, {
            nativeSessionId: liveOarSession.id,
            ...(history && run.kind === "ended" && run.outcome.kind === "completed" ? { pendingForkSeq: null } : {}),
            ...(autoTitle ? { title: autoTitle } : {}),
          });
          if (autoTitle) {
            await client
              .notify("session/update", {
                sessionId: managed.sessionId,
                update: {
                  sessionUpdate: "session_info_update",
                  title: autoTitle,
                  updatedAt: new Date().toISOString(),
                },
              })
              .catch(() => {});
          }

          if (
            run.kind === "ended" &&
            run.outcome.kind === "failed" &&
            run.outcome.failure === "quota"
          ) {
            if (typeof admission.runtime.accountUsage === "function") {
              cachedQuotaPools = null;
              await client
                .notify("quota/status_update", { pools: await readQuotaPools(true) })
                .catch(() => {});
            }
            throw new RequestError(
              -32003,
              run.outcome.reason || "Quota exceeded",
              {
                poolId: options.execCommand.agentId,
                ...(run.outcome.resetsAt ? { resetsAt: run.outcome.resetsAt } : {}),
                ...(run.outcome.rateLimitType
                  ? { rateLimitType: run.outcome.rateLimitType }
                  : {}),
              },
            );
          }

          let stopReason: StopReason = "end_turn";
          if (run.kind === "interrupted") {
            stopReason = "cancelled";
          } else if (run.kind === "rejected") {
            stopReason = "refusal";
          } else if (run.kind === "ended") {
            if (run.outcome.kind === "aborted") {
              stopReason = "cancelled";
            } else if (run.outcome.kind === "failed") {
              stopReason = "refusal";
            }
          }

          let rawTokens: TokenTotals | null = managed.latestTurnTokens;
          if (!rawTokens && typeof liveOarSession.usage === "function") {
            try {
              const usageRes = await liveOarSession.usage();
              if (usageRes.value.total) {
                rawTokens = usageRes.value.total;
              }
            } catch {
              // Best-effort usage read; never fail a completed turn.
            }
          }
          const usage = rawTokens ? translateOarTokenTotalsToAcpUsage(rawTokens) : undefined;

          return { stopReason, ...(usage ? { usage } : {}) };
        } finally {
          signal.removeEventListener("abort", onReqAbort);
          if (managed.activeTurnAbort === turnAbort) {
            managed.activeTurnAbort = null;
          }
        }
      }, `Session "${params.sessionId}" is currently busy.`);
    })
    .onNotification("session/cancel", async ({ params }) => {
      const managed = managedSessions.get(params.sessionId);
      if (!managed || managed.disposed) return;
      managed.activeTurnAbort?.abort();
      managed.clientMcpBridge?.abortInFlight();
      await managed.oarSession?.abort().catch(() => {});
    })
    .onRequest("session/list", async ({ params }) => {
      const sessions = listUserAcpSessions(options.db, {
        userId: options.user.id,
        agentId: options.execCommand.agentId,
        cwd: params.cwd ?? undefined,
      });
      return { sessions };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const row = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!row) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      requireDshWorkspace(row.toolsLocation);

      const restored = await restoreManagedSession(
        row,
        { cwd: params.cwd, mcpServers: params.mcpServers },
        client,
        { replayHistory: true },
      );
      return restored.configOptions ? { configOptions: restored.configOptions } : {};
    })
    .onRequest("session/resume", async ({ params, client }) => {
      const row = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!row) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      requireDshWorkspace(row.toolsLocation);

      const restored = await restoreManagedSession(
        row,
        { cwd: params.cwd, mcpServers: params.mcpServers },
        client,
        { replayHistory: false },
      );
      return restored.configOptions ? { configOptions: restored.configOptions } : {};
    })
    .onRequest("session/close", async ({ params }) => {
      const row = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!row) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      // Includes an in-progress restore even before the runtime is attached.
      await connectionLeases.get(row.id)?.evict();
      return {};
    })
    .onRequest("session/delete", async ({ params }) => {
      const row = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!row) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      await sessionManager.withIdleSession(
        row.id,
        "delete",
        `Session "${row.id}" is currently busy.`,
        async () => {
          deleteUserAcpSession(options.db, {
            sessionId: row.id,
            userId: options.user.id,
            agentId: options.execCommand.agentId,
          });
          const stubDir = path.resolve(
            options.dataDir,
            "client-stubs",
            options.user.id,
            row.id,
          );
          fs.rmSync(stubDir, { recursive: true, force: true });
        },
      );
      return {};
    })
    .onRequest("session/set_title", async ({ params, client }) => {
      const row = getUserAcpSession(options.db, {
        sessionId: params.sessionId,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!row) {
        throw RequestError.resourceNotFound(params.sessionId);
      }
      const normalized = deriveSessionTitle(params.title);
      if (!normalized) {
        throw RequestError.invalidParams("Session title cannot be empty.");
      }
      updateAcpSession(options.db, row.id, { title: normalized });
      await client
        .notify("session/update", {
          sessionId: row.id,
          update: {
            sessionUpdate: "session_info_update",
            title: normalized,
            updatedAt: new Date().toISOString(),
          },
        })
        .catch(() => {});
      return { title: normalized };
    });

  async function replaySessionHistory(
    sessionId: string,
    client: AgentContext,
    isStillValid: () => boolean,
  ): Promise<SessionUpdate[]> {
    const historyUpdates = getAcpSessionEvents(options.db, sessionId);
    let lastUsageUpdateIdx = -1;
    for (let i = historyUpdates.length - 1; i >= 0; i--) {
      if (historyUpdates[i]?.sessionUpdate === "usage_update") {
        lastUsageUpdateIdx = i;
        break;
      }
    }
    for (let i = 0; i < historyUpdates.length; i++) {
      if (!isStillValid()) {
        throw RequestError.invalidParams("Session closed.");
      }
      const update = historyUpdates[i]!;
      if (update.sessionUpdate === "usage_update" && i !== lastUsageUpdateIdx) {
        continue;
      }
      await client.notify("session/update", {
        sessionId,
        update,
      });
    }
    if (!isStillValid()) {
      throw RequestError.invalidParams("Session closed.");
    }
    return historyUpdates;
  }

  async function restoreManagedSession(
    row: StoredAcpSessionRow,
    params: { cwd?: string; mcpServers?: unknown },
    client: AgentContext,
    opts: { replayHistory: boolean },
  ): Promise<{
    managed: ActiveManagedSession;
    configOptions: ReturnType<typeof buildSessionConfigOptions>["configOptions"];
  }> {
    const existing = managedSessions.get(row.id);
    if (existing && !existing.disposed && existing.lease.isCurrent()) {
      return await existing.lease.runBusy(async () => {
        if (opts.replayHistory) {
          await replaySessionHistory(row.id, client, () => existing.lease.isCurrent() && !connectionClosed);
        }
        existing.lease.assertCurrent("Session closed.");
        const configOptions = refreshMemberConfig(existing).configOptions;
        syncDshServers(existing, params.mcpServers);
        notifyAvailableCommands(existing, client);
        return { managed: existing, configOptions };
      }, `Session "${row.id}" is currently busy.`);
    }

    return openSession(row.id, async (lease) => {
      const freshRow = getUserAcpSession(options.db, {
        sessionId: row.id,
        userId: options.user.id,
        agentId: options.execCommand.agentId,
      });
      if (!freshRow) {
        throw RequestError.resourceNotFound(row.id);
      }
      requireDshWorkspace(freshRow.toolsLocation);

      const historyUpdates = opts.replayHistory
        ? await replaySessionHistory(freshRow.id, client, () => lease.isCurrent() && !connectionClosed)
        : undefined;
      const hasCompletedTurn = freshRow.pendingForkSeq === null && (historyUpdates
        ? historyUpdates.some((u) => u.sessionUpdate !== "usage_update")
        : hasAcpSessionHistory(options.db, freshRow.id));

      const sessionCwd = params.cwd || freshRow.cwd;
      const restoredTools: "client" | "sandbox" =
        freshRow.toolsLocation === "sandbox" || freshRow.toolsLocation === "client"
          ? freshRow.toolsLocation
          : options.execCommand.tools;
      if (options.localMode && restoredTools === "client") {
        validateLocalClientCwd(sessionCwd, restoredTools);
      }
      const { models: catalog, status: catalogStatus } = await discoverModelsForCwd(
        sessionCwd,
        restoredTools,
      );
      lease.assertCurrent("Session closed.");
      const builtConfig = buildSessionConfigOptions({
        usableModels: memberModels(catalog, catalogStatus),
        preferredModel: freshRow.model,
        preferredEffort: freshRow.effort,
        toolsConfig: buildToolsConfig(restoredTools),
      });
      const managed = await prepareManagedSession({
        sessionId: freshRow.id,
        lease,
        sessionCwd,
        selectedTools: restoredTools,
        client,
        resumeNativeSessionId: freshRow.nativeSessionId ?? undefined,
        catalog,
        catalogStatus,
        selectedModel: builtConfig.selectedModel,
        selectedEffort: builtConfig.selectedEffort,
        hasCompletedTurn,
      });
      lease.assertCurrent();
      if (builtConfig.selectedModel && freshRow.model !== builtConfig.selectedModel) {
        updateAcpSession(options.db, freshRow.id, {
          model: builtConfig.selectedModel,
          effort: builtConfig.selectedEffort ?? null,
        });
      }
      syncDshServers(managed, params.mcpServers);
      notifyAvailableCommands(managed, client);
      return { managed, configOptions: builtConfig.configOptions };
    });
  }

  const isSplitTransport =
    "readable" in options.channel &&
    "writable" in options.channel &&
    !(options.channel instanceof Readable);
  const readableStream: Readable = isSplitTransport
    ? (options.channel as { readable: Readable; writable: Writable }).readable
    : (options.channel as Duplex);
  const writableStream: Writable = isSplitTransport
    ? (options.channel as { readable: Readable; writable: Writable }).writable
    : (options.channel as Duplex);

  const webWritable = Writable.toWeb(writableStream) as unknown as WritableStream<Uint8Array>;
  const webReadable = Readable.toWeb(readableStream) as unknown as ReadableStream<Uint8Array>;
  const acpStream = ndJsonStream(webWritable, webReadable);
  const connection = acpApp.connect(acpStream);

  void connection.closed.then(() => disposeAll());
  readableStream.once("close", () => {
    void disposeAll();
  });
  readableStream.once("error", () => {
    void disposeAll();
  });
  if (isSplitTransport) {
    writableStream.once("close", () => {
      void disposeAll();
    });
    writableStream.once("error", () => {
      void disposeAll();
    });
  }

  return {
    connection,
    dispose: disposeAll,
  };
}
