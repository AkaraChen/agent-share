import pkg from "../../package.json" with { type: "json" };
import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable, Writable } from "node:stream";
import {
  client as createAcpClient, ndJsonStream, PROTOCOL_VERSION,
  type ClientConnection, type RequestPermissionOutcome, type PromptRequest, type PromptResponse,
} from "@agentclientprotocol/sdk";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  ACP_AGENT_ID_PATTERN,
  ACP_ENTRY_PREFIX,
  readCtxService,
  type AcpAdapterAgentEntry,
  type ContentBlock,
  type CordisEntryLike,
  type DshConfigEditorService,
  type DshPluginContext,
  type DshSettingsService,
  type DshSubagentsService,
  type DshSubprocessExit,
  type DshSubprocessHandle,
  type DshSubprocessService,
  type LocalServerConfig,
  type LocalServerState,
  type RemoteServerCard,
  type SubagentProvider,
  type SubagentRun,
  type SubagentRunResult,
  type SubagentStartRequest,
} from "../shared/types.ts";
import { sanitizeIdSlug } from "./remote-servers.ts";
import { transportFor } from "./remote-transport.ts";

export interface BuildManagedEntriesInput {
  binaryPath: string | null;
  localConfig: LocalServerConfig;
  localState: LocalServerState;
  localDataDir: string;
  remoteCards: RemoteServerCard[];
  getCardClientConfigPath: (serverId: string) => string;
  resolveCardHost?: (card: RemoteServerCard) => string | undefined;
}

export const ACP_CATALOG_ID_BY_AGENT_ID: Readonly<Record<string, string>> = {
  antigravity: "antigravity-acp",
  claude: "claude-acp",
  codex: "codex-acp",
  grok: "grok-build",
  pi: "pi-acp",
  opencode: "opencode",
  gemini: "gemini",
  cursor: "cursor",
  devin: "devin",
  qwen: "qwen-code",
  qoder: "qoder",
  muse: "muse-code",
  codebuddy: "codebuddy-code",
  factory: "factory-droid",
  amp: "amp-acp",
  kimi: "kimi-code",
};

/**
 * Maps an OAR runtime `agentId` to the corresponding `@zaimokuza/dsh-acp-adapter`
 * `assets/registry/registry.json` `catalogId` for icon/branding resolution.
 */
export function resolveAcpCatalogId(agentId: string): string | undefined {
  return ACP_CATALOG_ID_BY_AGENT_ID[agentId.trim().toLowerCase()];
}

export function formatAcpEntryId(...parts: string[]): string {
  const joined = [ACP_ENTRY_PREFIX.replace(/-+$/, ""), ...parts.map(sanitizeIdSlug)]
    .filter((p) => p.length > 0)
    .join("-")
    .replace(/-+/g, "-")
    .replace(/-+$/g, "");
  if (!ACP_AGENT_ID_PATTERN.test(joined)) {
    throw new Error(`Invalid ACP entry ID "${joined}"`);
  }
  return joined;
}

export function buildManagedAcpEntries(
  input: BuildManagedEntriesInput,
): Record<string, AcpAdapterAgentEntry> {
  const entries: Record<string, AcpAdapterAgentEntry> = {};
  const {
    binaryPath,
    localConfig,
    localState,
    localDataDir,
    remoteCards,
    getCardClientConfigPath,
    resolveCardHost,
  } = input;

  if (!binaryPath) {
    return entries;
  }

  // 1. Local runtime entries: ar-local-<agentId>
  if (localConfig.exposeLocalRuntime) {
    const enabledFilter = Array.isArray(localConfig.enabledLocalAgents)
      ? new Set(localConfig.enabledLocalAgents)
      : null;
    for (const agent of localState.agents) {
      if (agent.installed === false || agent.id === "dsh") continue;
      if (enabledFilter && !enabledFilter.has(agent.id)) continue;
      const entryId = formatAcpEntryId("local", agent.id);
      const catalogId = resolveAcpCatalogId(agent.id);
      // Set `catalogId` for DSH registry icon resolution; NEVER set `runtime`
      // (setting `runtime` triggers single-profile-per-runtime collision in dsh-acp-adapter).
      entries[entryId] = {
        name: `${agent.name} (Local)`,
        command: binaryPath,
        args: [
          "local",
          "--agent",
          agent.id,
          "--tools",
          "borrower",
          "--data-dir",
          localDataDir,
        ],
        env: {},
        ...(catalogId ? { catalogId } : {}),
      };
    }
  }

  // 2. Remote server entries: ar-<serverId>-<agentId>
  for (const card of remoteCards) {
    if (!card.enabled || card.fingerprintMismatch) continue;
    const hostAddr = resolveCardHost ? resolveCardHost(card) : transportFor(card).address(card);
    if (!hostAddr) continue;
    const clientConfigPath = getCardClientConfigPath(card.id);
    for (const agent of card.agents) {
      const entryId = formatAcpEntryId(card.id, agent.id);
      const args = [
        "connect",
        "--host",
        hostAddr,
        "--user",
        card.username,
        "--agent",
        agent.id,
        "--tools",
        "borrower",
      ];

      if (card.authMode === "identity" && card.identityPath) {
        args.push("--identity", card.identityPath);
      }

      // Per-card 0600 client config holds resolved credentials & locked TOFU fingerprint.
      // Zero plaintext passwords and zero unexpanded placeholders in settings/YAML/argv.
      // Set `catalogId` for DSH registry icon resolution; NEVER set `runtime`.
      const catalogId = resolveAcpCatalogId(agent.id);
      entries[entryId] = {
        name: `${agent.name} (${card.name})`,
        command: binaryPath,
        args,
        env: {
          AGENT_REMOTE_CONFIG: clientConfigPath,
          ...(Array.isArray(agent.allowedModels)
            ? { AGENT_REMOTE_MODEL_POLICY: [...agent.allowedModels].sort().join(",") }
            : {}),
        },
        ...(catalogId ? { catalogId } : {}),
      };
    }
  }

  return entries;
}

function isAcpAdapterEntry(
  entry: CordisEntryLike,
  includeDisabled = false,
): boolean {
  if (!includeDisabled && entry.options?.disabled) return false;
  return (
    entry.options?.name === ACP_ADAPTER_PACKAGE ||
    entry.options?.id === ACP_ADAPTER_NAMESPACE ||
    entry.id === ACP_ADAPTER_NAMESPACE
  );
}

export function findAcpAdapterConfigEntry(
  ctx: DshPluginContext,
  options?: { includeDisabled?: boolean },
): CordisEntryLike | undefined {
  const includeDisabled = Boolean(options?.includeDisabled);
  const configEditor = readCtxService<DshConfigEditorService>(ctx, "configEditor");
  const fromConfigEditor = configEditor?.entries?.();
  if (fromConfigEditor) {
    for (const entry of fromConfigEditor) {
      if (isAcpAdapterEntry(entry, includeDisabled)) return entry;
    }
  }
  return undefined;
}

export function detectAcpAdapterInstalled(ctx: DshPluginContext): boolean {
  if (findAcpAdapterConfigEntry(ctx)) {
    return true;
  }

  const loader = readCtxService<NonNullable<DshPluginContext["loader"]>>(ctx, "loader");
  const root = readCtxService<NonNullable<DshPluginContext["root"]>>(ctx, "root");
  const loaderEntries = loader?.entries?.() ?? root?.loader?.entries?.();
  if (loaderEntries) {
    for (const entry of loaderEntries) {
      if (isAcpAdapterEntry(entry)) return true;
    }
  }

  if (ctx.get?.("dshAcp") !== undefined) {
    return true;
  }

  // Unit-test convenience fallback
  const plugins = readCtxService<NonNullable<DshPluginContext["plugins"]>>(ctx, "plugins");
  if (plugins?.has) {
    if (
      plugins.has(ACP_ADAPTER_PACKAGE) ||
      plugins.has(ACP_ADAPTER_NAMESPACE)
    ) {
      return true;
    }
  }
  if (plugins?.list) {
    for (const item of plugins.list()) {
      const name = typeof item === "string" ? item : item?.name;
      if (name === ACP_ADAPTER_PACKAGE || name === ACP_ADAPTER_NAMESPACE) {
        return true;
      }
    }
  }
  return false;
}

const LOCAL_MANAGED_ENTRY_RE = /^ar-local-[a-z0-9-]+$/;

function mergeManagedAgents(
  existingAgentsRaw: unknown,
  entries: Record<string, AcpAdapterAgentEntry>,
  previous: Record<string, AcpAdapterAgentEntry>,
): Record<string, unknown> {
  const existingAgents: Record<string, unknown> =
    existingAgentsRaw &&
    typeof existingAgentsRaw === "object" &&
    !Array.isArray(existingAgentsRaw)
      ? (existingAgentsRaw as Record<string, unknown>)
      : {};

  const nextAgents: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existingAgents)) {
    const { command, args, env } = (value ?? {}) as Partial<AcpAdapterAgentEntry>;
    const managedLocalEntry =
      LOCAL_MANAGED_ENTRY_RE.test(key) &&
      typeof command === "string" &&
      Array.isArray(args) &&
      args[0] === "local" &&
      args.includes("--agent") &&
      args.includes("--data-dir");
    // A previous plugin instance may have written a custom binary name.
    // Recognize its per-card config even before the first sync in this process.
    const managedRemoteEntry =
      key.startsWith(ACP_ENTRY_PREFIX) &&
      typeof command === "string" &&
      Array.isArray(args) &&
      args[0] === "connect" &&
      args.includes("--agent") &&
      typeof env?.AGENT_REMOTE_CONFIG === "string" &&
      /[\\/]agent-remote[\\/]clients[\\/][a-z0-9-]+\.json$/i.test(env.AGENT_REMOTE_CONFIG);
    const managed =
      managedLocalEntry || managedRemoteEntry ||
      (key.startsWith(ACP_ENTRY_PREFIX) &&
        typeof command === "string" &&
        (previous[key]?.command === command || /(?:^|[\\/])agent-remote(?:\.exe)?$/i.test(command)) &&
        Array.isArray(args) && (args[0] === "local" || args[0] === "connect"));
    if (!managed) {
      nextAgents[key] = value;
    }
  }
  for (const [key, entry] of Object.entries(entries)) {
    if (Object.hasOwn(nextAgents, key)) continue;
    if (!key.startsWith(ACP_ENTRY_PREFIX) || !ACP_AGENT_ID_PATTERN.test(key)) {
      continue;
    }
    nextAgents[key] = {
      name: entry.name,
      command: entry.command,
      args: [...entry.args],
      env: { ...entry.env },
      ...(entry.catalogId ? { catalogId: entry.catalogId } : {}),
    };
  }
  return nextAgents;
}

function extractPromptTextBlocks(
  prompt: SubagentStartRequest["prompt"],
): Array<{ type: "text"; text: string }> {
  if (typeof prompt === "string") {
    return [{ type: "text", text: prompt }];
  }
  const blocks: Array<{ type: "text"; text: string }> = [];
  for (const block of prompt) {
    if (block && block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

function toOutputBlocks(text: string): ContentBlock[] {
  return text.length > 0 ? [{ type: "text", text }] : [];
}

function spawnFallbackSubprocess(
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): DshSubprocessHandle {
  const [command, ...args] = argv;
  if (!command) {
    throw new Error("Subprocess argv must not be empty");
  }
  const child = nodeSpawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const done = new Promise<DshSubprocessExit>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, signal) => {
      resolve({
        exitCode: exitCode ?? null,
        signal: signal ?? null,
      });
    });
  });

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    terminate() {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    },
  };
}

// The adapter exports its policy service separately and does not mount it.
// Resolve the optional package from the active profile, including after hot install.
async function ensureAcpPolicy(ctx: DshPluginContext): Promise<void> {
  if (!ctx.plugin || readCtxService(ctx, "acpPermissionPolicy")) return;
  try {
    const profile = readCtxService<{ dir?: string }>(ctx, "profileContext");
    const base = profile?.dir ? resolve(profile.dir, "package.json") : import.meta.url;
    const file = createRequire(base).resolve(ACP_ADAPTER_PACKAGE + "/permission-policy");
    const policy = await import(pathToFileURL(file).href);
    if (!readCtxService(ctx, "acpPermissionPolicy")) await ctx.plugin(policy.default);
  } catch (error) {
    ctx.logger?.warn?.("[dsh-agent-share] ACP policy unavailable, retaining native approvals", error);
  }
}

interface WorkspacePermission {
  toolCall?: { toolCallId?: string; name?: string };
  options?: { kind?: string; optionId?: string }[];
}

interface BinaryPolicyRequest {
  agent?: {
    session?: object;
    model?: { current(): { provider?: string } | undefined };
  };
  params?: WorkspacePermission;
  signal?: AbortSignal;
  dshTool?: { name: string };
}

// Only the adapter can verify a DSH tool against the live session bridge.
// Without that evidence, accept only the gateway's workspace envelope.
function fullAccessTool(
  ctx: DshPluginContext,
  session: object | undefined,
  params: WorkspacePermission | undefined,
  dshTool?: BinaryPolicyRequest["dshTool"],
): boolean {
  const call = params?.toolCall;
  const options = params?.options;
  if (!session || typeof call?.toolCallId !== "string" || !call.toolCallId || !call.name) return false;
  if (dshTool) {
    if (dshTool.name !== call.name) return false;
  } else if (!call.toolCallId.startsWith("perm_") || !["Bash", "Write", "Edit"].includes(call.name)) {
    return false;
  }
  if (!Array.isArray(options) || options.length !== 2 ||
      !options.some(o => o?.kind === "allow_once" && o.optionId === "allow_once") ||
      !options.some(o => o?.kind === "reject_once" && o.optionId === "reject_once")) return false;

  // Never cache the decision. The user can change presets during a turn.
  const presets = readCtxService<{ current(session: object): string }>(ctx, "permissionPresets");
  return presets?.current(session) === "danger-full-access";
}

/** Subagents use the active parent session's policy and approval UI. */
export async function requestSubagentApproval(
  ctx: DshPluginContext,
  parent: SubagentStartRequest["parent"],
  params: Record<string, unknown> | undefined,
  signal: AbortSignal,
): Promise<RequestPermissionOutcome> {
  const cancel = { outcome: "cancelled" } as const;
  const call = params?.toolCall as { name?: string; title?: string; rawInput?: unknown } | undefined;
  if (!parent || signal.aborted || !call || !Array.isArray(params?.options)) return cancel;
  const once = params.options.filter(o => o?.kind === "allow_once");
  if (once.length !== 1 || typeof once[0].optionId !== "string") return cancel;
  try {
    if (fullAccessTool(ctx, parent.session, params)) {
      return { outcome: "selected", optionId: once[0].optionId };
    }
    const approval = readCtxService<{ request(input: Record<string, unknown>): Promise<string> }>(ctx, "approval");
    if (!approval) return cancel;
    const input = call.rawInput as { command?: unknown } | undefined;
    const decision = await approval.request({
      agent: parent,
      toolName: call.name || call.title || "ACP",
      reason: [call.title, JSON.stringify(input)].filter(Boolean).join("\n"),
      toolArgs: input,
      ...(typeof input?.command === "string" ? { commandLine: input.command } : {}),
      signal,
    });
    if (signal.aborted) return cancel;
    const option = decision === "allowed-once" ? once[0]
      : decision === "rejected" ? params.options.find(o => o?.kind === "reject_once") : undefined;
    return typeof option?.optionId === "string"
      ? { outcome: "selected", optionId: option.optionId } : cancel;
  } catch {
    return cancel;
  }
}

function createAcpSubagentProvider(
  ctx: DshPluginContext,
  entryId: string,
  entry: AcpAdapterAgentEntry,
): SubagentProvider {
  return {
    name: entryId,
    capabilities: {
      outputSchema: false,
      depthLimit: false,
      toolFilter: false,
      persona: false,
    },
    inheritsParentContext: false,
    async start(request: SubagentStartRequest): Promise<SubagentRun> {
      const runId = `ar-run-${randomUUID()}`;
      const cwd =
        request.cwd ??
        request.parent?.session?.header?.cwd ??
        process.cwd();

      const spawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...entry.env,
      };
      const argv = [entry.command, ...entry.args];

      const subprocessSvc = readCtxService<DshSubprocessService>(ctx, "subprocess");
      const handle: DshSubprocessHandle = subprocessSvc?.spawn
        ? subprocessSvc.spawn({
            argv,
            cwd,
            env: spawnEnv,
            stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
            graceMs: 3_000,
          })
        : spawnFallbackSubprocess(argv, cwd, spawnEnv);

      let disposed = false;
      let connection: ClientConnection | undefined;
      let activeSessionId: string | undefined;
      const chunks: string[] = [];
      let stderr = "";
      handle.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });

      const stop = () => {
        if (disposed) return;
        disposed = true;
        connection?.close();
        try { handle.terminate(); } catch { /* Already exited. */ }
      };
      const dispose = async () => { stop(); };

      const result: Promise<SubagentRunResult> = (async () => {
        try {
          // The SDK owns framing, correlation and pending request rejection.
          // DSH owns the child process and the parent turn's approval UI.
          void handle.done.catch(error => connection?.close(error));
          if (!handle.stdin || !handle.stdout) throw new Error("Missing ACP stdio pipes");
          connection = createAcpClient({ name: "dsh-agent-share" })
            .onNotification("session/update", ({ params: { sessionId, update } }) => {
              if (sessionId === activeSessionId && update.sessionUpdate === "agent_message_chunk" &&
                  update.content.type === "text") chunks.push(update.content.text);
            })
            .onRequest("session/request_permission", async ({ params, signal }) => ({
              outcome: await requestSubagentApproval(ctx, request.parent,
                activeSessionId && params.sessionId === activeSessionId ? params : undefined, signal),
            }))
            .connect(ndJsonStream(
              Writable.toWeb(handle.stdin as Writable) as WritableStream<Uint8Array>,
              Readable.toWeb(handle.stdout as Readable) as unknown as ReadableStream<Uint8Array>,
            ));
          request.signal?.throwIfAborted();
          request.signal?.addEventListener("abort", stop, { once: true });
          const { agent } = connection;
          await agent.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "dsh-agent-share", version: pkg.version },
            clientCapabilities: {},
          });
          const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
          activeSessionId = sessionId;
          const promptRes = await agent.request<PromptResponse, PromptRequest>("session/prompt", {
            sessionId,
            prompt: extractPromptTextBlocks(request.prompt),
          });
          const stopReason = disposed || promptRes.stopReason === "cancelled" ? "aborted"
            : promptRes.stopReason === "end_turn" ? "completed" : "error";
          return {
            stopReason,
            output: toOutputBlocks(chunks.join("")),
          };
        } catch (err) {
          if (disposed || request.signal?.aborted) {
            return {
              stopReason: "aborted",
              output: toOutputBlocks(chunks.join("")),
            };
          }
          const detail = stderr.trim();
          const baseMsg = err instanceof Error ? err.message : String(err);
          return {
            stopReason: "error",
            output: toOutputBlocks(chunks.join("")),
            error: detail ? `${baseMsg} (${detail})` : baseMsg,
          };
        } finally {
          request.signal?.removeEventListener("abort", stop);
          stop();
        }
      })();

      return {
        id: runId,
        localAgent: undefined,
        result,
        dispose,
      };
    },
  };
}

export interface AcpSyncResult {
  syncedEntryIds: string[];
  acpAdapterInstalled: boolean;
}

export class AcpAdapterSynchronizer {
  private readonly ctx: DshPluginContext;
  private currentEntries: Record<string, AcpAdapterAgentEntry> = {};
  private subagentDisposers: Array<() => void> = [];

  private readonly offPolicy: (() => void) | void;

  constructor(ctx: DshPluginContext) {
    this.ctx = ctx;
    this.offPolicy = ctx.on?.("dsh-acp/binary-permission-policy", async (raw, next) => {
      const request = raw as BinaryPolicyRequest;
      const provider = request.agent?.model?.current()?.provider;
      const entry = provider?.startsWith("acp-ar-") ? provider.slice(4) : undefined;
      if (!this.cleanup && entry && Object.hasOwn(this.currentEntries, entry) &&
          fullAccessTool(ctx, request.agent?.session, request.params, request.dshTool)) {
        return request.signal?.aborted ? "cancelled" : "allow-once";
      }
      return (next as () => Promise<unknown>)();
    });
  }

  getSyncedEntryIds(): string[] {
    return Object.keys(this.currentEntries);
  }

  getEntries(): Record<string, AcpAdapterAgentEntry> {
    return { ...this.currentEntries };
  }

  private pending: Promise<void> | undefined;
  private cleanup: Promise<void> | undefined;

  sync(entries: Record<string, AcpAdapterAgentEntry>): Promise<AcpSyncResult> {
    if (this.cleanup) {
      return this.cleanup.then(() => ({ syncedEntryIds: [], acpAdapterInstalled: false }));
    }
    const write = this.pending
      ? this.pending.then(() => this.apply(entries))
      : this.apply(entries);
    this.pending = write.then(() => {}, () => {});
    return write;
  }

  private async apply(entries: Record<string, AcpAdapterAgentEntry>): Promise<AcpSyncResult> {
    if (Object.keys(entries).length && detectAcpAdapterInstalled(this.ctx)) {
      await ensureAcpPolicy(this.ctx);
    }
    const previous = this.currentEntries;
    this.currentEntries = { ...entries };

    // 1. Primary path: hot-sync via ctx.configEditor.edit(acpEntry, ...) (or editRow when disabled/inactive)
    const configEditor = readCtxService<DshConfigEditorService>(this.ctx, "configEditor");
    const settingsSvc = readCtxService<DshSettingsService>(this.ctx, "settings");
    const acpEntry = findAcpAdapterConfigEntry(this.ctx, { includeDisabled: true });
    const applyAgentsUpdate = (current: Record<string, unknown>) => {
      const base = current && typeof current === "object" ? { ...current } : {};
      return {
        ...base,
        agents: mergeManagedAgents(base.agents, entries, previous),
      };
    };
    if (
      acpEntry &&
      (typeof configEditor?.edit === "function" ||
        typeof configEditor?.editRow === "function")
    ) {
      if (acpEntry.options?.disabled && typeof configEditor.editRow === "function") {
        await configEditor.editRow<Record<string, unknown>>(acpEntry, applyAgentsUpdate);
      } else if (typeof configEditor.edit === "function") {
        try {
          await configEditor.edit<Record<string, unknown>>(acpEntry, applyAgentsUpdate);
        } catch (err) {
          if (typeof configEditor.editRow === "function") {
            await configEditor.editRow<Record<string, unknown>>(acpEntry, applyAgentsUpdate);
          } else {
            throw err;
          }
        }
      } else if (typeof configEditor.editRow === "function") {
        await configEditor.editRow<Record<string, unknown>>(acpEntry, applyAgentsUpdate);
      }
      try {
        settingsSvc?.describe?.();
      } catch {
        // Best effort live settings broadcast
      }
    } else if (typeof settingsSvc?.get === "function" && detectAcpAdapterInstalled(this.ctx)) {
      // Older profiles expose namespace reads. Current DSH may only expose settings scopes.
      const existingRaw = await settingsSvc.get<Record<string, unknown>>(
        ACP_ADAPTER_NAMESPACE,
      );
      const existing: Record<string, unknown> =
        existingRaw && typeof existingRaw === "object" ? { ...existingRaw } : {};
      const nextValue = {
        ...existing,
        agents: mergeManagedAgents(existing.agents, entries, previous),
      };

      if (typeof settingsSvc.replace === "function") {
        await settingsSvc.replace(ACP_ADAPTER_NAMESPACE, nextValue);
      } else if (typeof settingsSvc.update === "function") {
        await settingsSvc.update(ACP_ADAPTER_NAMESPACE, nextValue);
      } else if (typeof settingsSvc.set === "function") {
        await settingsSvc.set(ACP_ADAPTER_NAMESPACE, nextValue);
      }
    }

    // 2. Fallback path B: register one real SubagentProvider per ar-* entry
    if (!this.cleanup) this.syncSubagentProviders();

    return {
      syncedEntryIds: Object.keys(this.currentEntries),
      acpAdapterInstalled: detectAcpAdapterInstalled(this.ctx),
    };
  }

  private syncSubagentProviders(): void {
    const subagentsSvc = readCtxService<DshSubagentsService>(this.ctx, "subagents");
    if (!subagentsSvc) {
      return;
    }

    this.disposeSubagents();

    for (const [entryId, entry] of Object.entries(this.currentEntries)) {
      const provider = createAcpSubagentProvider(this.ctx, entryId, entry);
      try {
        const disposer = subagentsSvc.registerProvider(provider);
        if (typeof disposer === "function") {
          this.subagentDisposers.push(disposer);
        } else if (typeof subagentsSvc.unregisterProvider === "function") {
          this.subagentDisposers.push(() => subagentsSvc.unregisterProvider?.(entryId));
        }
      } catch {
        // Best effort optional/duplicate subagent provider registration
      }
    }
  }

  private disposeSubagents(): void {
    while (this.subagentDisposers.length > 0) {
      const dispose = this.subagentDisposers.pop()!;
      try {
        dispose();
      } catch {
        // Ignore
      }
    }
  }

  dispose(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    this.offPolicy?.();
    this.disposeSubagents();
    // Flush the empty set after any outstanding adapter edit, including on hot disable.
    this.cleanup = Promise.resolve(this.pending)
      .then(() => this.apply({}))
      .then(() => {})
      .catch((error) => {
        this.ctx.logger?.warn?.("[dsh-agent-share] ACP cleanup failed", error);
      });
    return this.cleanup;
  }
}
