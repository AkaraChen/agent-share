import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import {
  client, ndJsonStream, PROTOCOL_VERSION,
  type AgentCapabilities, type ClientConnection, type SessionNotification,
  type NewSessionRequest, type ForkSessionResponse, type ForkSessionRequest,
} from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  DEFAULT_LOCAL_SERVER_CONFIG,
  PLUGIN_ID,
  buildManagedAcpEntries,
  createAgentRemotePlugin,
  type AcpAdapterAgentEntry,
  type CordisEntryLike,
  type DshPluginContext,
  type SubagentProvider,
} from "../src/index.ts";
import { LocalServerManager } from "../src/host/local-server.ts";

const COMPILED_BIN = path.resolve(
  import.meta.dirname,
  "../../agent-remote/dist/agent-remote",
);

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Deterministic fake `claude` CLI executable on PATH speaking Claude Code's
 * stream-json protocol so `agent-remote local` and `agent-remote connect`
 * complete real stdio ACP v1 end-to-end without external LLM network calls.
 */
function createFakeClaudeBin(dir: string): string {
  const scriptPath = path.join(dir, "claude");
  const script = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("2.1.320 (Claude Code)");
  process.exit(0);
}

function readFlag(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const activeModel = readFlag("--model") ?? "sonnet";
const activeEffort = readFlag("--effort") ?? null;

const readline = await import("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const resumed = args.find(arg => arg.startsWith("--resume="))?.slice("--resume=".length);
const sessionId = args.find(arg => arg.startsWith("--session-id="))?.slice("--session-id=".length)
  ?? resumed ?? crypto.randomUUID();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let initSent = false;
function ensureInit() {
  if (initSent) return;
  initSent = true;
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    cwd: process.cwd(),
    tools: [],
    mcp_servers: [],
    model: activeModel,
    permissionMode: "default",
  });
}

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    continue;
  }

  if (msg.type === "control_request") {
    const subtype = msg.request?.subtype;
    if (subtype === "list_models") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            models: [
              {
                value: "sonnet",
                displayName: "Claude Sonnet",
                resolvedModel: "claude-sonnet-4-6",
                supportedEffortLevels: ["low", "medium", "high"],
              },
              {
                value: "opus",
                displayName: "Claude Opus",
                resolvedModel: "claude-opus-4-6",
                supportedEffortLevels: ["low", "medium", "high", "max"],
              },
              {
                value: "haiku",
                displayName: "Claude Haiku",
                resolvedModel: "claude-haiku-4-5",
              },
            ],
          },
        },
      });
      continue;
    }
    if (subtype === "get_status") {
      send({ type: "control_response", response: {
        subtype: "success", request_id: msg.request_id,
        response: { sections: [{ rows: [{ label: "Session ID", value: sessionId }] }] },
      } });
      continue;
    }
    if (subtype === "get_settings") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            applied: {
              model: activeModel,
              effort: activeEffort,
            },
          },
        },
      });
      continue;
    }
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {},
      },
    });
    // The turn begins on user input, never during the resume handshake.
    continue;
  }

  if (msg.type === "user") {
    ensureInit();
    const content = msg.message?.content;
    let promptText = "";
    if (typeof content === "string") {
      promptText = content;
    } else if (Array.isArray(content)) {
      promptText = content
        .filter((c) => c && c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("");
    }
    const suffix = promptText.startsWith("echo-config:")
      ? "[model=" + activeModel + ",effort=" + (activeEffort ?? "none") + "]"
      : "";
    let reply = "dsh-acp-ok:" + promptText + suffix;
    if (promptText.startsWith("identity:")) {
      reply = JSON.stringify({ sessionId, resumed, fork: args.includes("--fork-session") });
    } else if (promptText.startsWith("inspect:")) {
      reply = JSON.stringify({
        canReadHost: await Bun.file(promptText.slice(8)).text().then(() => true, () => false),
        sessionKey: process.env.ANTHROPIC_API_KEY?.startsWith("ar_sess_") ?? false,
      });
    }
    send({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: "msg_test_1",
        type: "message",
        role: "assistant",
        model: activeModel,
        content: [{ type: "text", text: reply }],
        stop_reason: "end_turn",
      },
    });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: reply,
      duration_ms: 1,
      num_turns: 1,
    });
  }
}
`;
  fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

interface EntrySession {
  agent: ClientConnection["agent"];
  updates: SessionNotification[];
  capabilities: AgentCapabilities;
}

async function withEntry<T>(
  entry: AcpAdapterAgentEntry,
  extraPathDir: string | undefined,
  run: (session: EntrySession) => Promise<T>,
): Promise<T> {
  const child = spawn(entry.command, entry.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      // Pass the raw, persisted entry without any env placeholder expansion.
      ...entry.env,
      ...(extraPathDir
        ? { PATH: `${extraPathDir}${path.delimiter}${process.env.PATH ?? ""}` }
        : {}),
    },
  });
  const errors: string[] = [];
  child.stderr.on("data", chunk => errors.push(chunk.toString()));
  const exited = once(child, "exit");
  const updates: SessionNotification[] = [];
  const { agent } = client({ name: "dsh-agent-share" })
    .onNotification("session/update", ({ params }) => { updates.push(params); })
    .onRequest("session/request_permission", async () => ({
      outcome: { outcome: "selected" as const, optionId: "allow_once" },
    }))
    .connect(ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    ));
  try {
    const init = await agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "@zaimokuza/dsh-acp-adapter", version: "0.4.0-rc.2.6" },
      clientCapabilities: {},
    });
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
    return await run({ agent, updates, capabilities: init.agentCapabilities ?? {} });
  } catch (error) {
    if (errors.length) console.error(errors.join(""));
    throw error;
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
}

function messages(updates: SessionNotification[], id: string, role: "user" | "agent") {
  return updates.flatMap(({ sessionId, update }) =>
    sessionId === id &&
    (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "user_message_chunk") &&
    update.sessionUpdate === `${role}_message_chunk` && update.content.type === "text"
      ? [update.content.text] : [],
  ).join("");
}

async function prompt(session: EntrySession, sessionId: string, text: string) {
  const start = session.updates.length;
  const result = await session.agent.request("session/prompt", {
    sessionId, prompt: [{ type: "text", text }],
  });
  expect(result.stopReason).toBe("end_turn");
  return messages(session.updates.slice(start), sessionId, "agent");
}

async function runRawEntryAcpRoundTrip(
  entry: AcpAdapterAgentEntry,
  workspaceDir: string,
  promptText: string,
  extraPathDir?: string,
  configUpdates?: ReadonlyArray<{ configId: string; value: string }>,
) {
  return withEntry(entry, extraPathDir, async (session) => {
    const { sessionId, configOptions } = await session.agent.request("session/new", {
      cwd: workspaceDir, mcpServers: [],
    });
    expect(sessionId.length).toBeGreaterThan(0);
    let finalConfigOptions = configOptions;
    for (const update of configUpdates ?? []) {
      const result = await session.agent.request("session/set_config_option", { sessionId, ...update });
      finalConfigOptions = result.configOptions;
    }
    return {
      text: await prompt(session, sessionId, promptText),
      initialConfigOptions: configOptions,
      finalConfigOptions,
    };
  });
}

// Each block below starts a new compiled process and waits for it to exit.
// Verify the native id too: replay followed by a fresh agent is not a continuation.
async function verifyRestart(entry: AcpAdapterAgentEntry, cwd: string, binDir?: string) {
  const workspace: NewSessionRequest = { cwd, mcpServers: [] };
  const { sessionId, nativeId } = await withEntry(entry, binDir, async session => {
    expect(session.capabilities.loadSession).toBe(true);
    expect(session.capabilities.sessionCapabilities?.resume).toBeDefined();
    const { sessionId } = await session.agent.request("session/new", workspace);
    const first = JSON.parse(await prompt(session, sessionId, "identity:first"));
    expect(first.sessionId).toBeTruthy();
    expect(first.resumed).toBeUndefined();
    return { sessionId, nativeId: first.sessionId };
  });
  const target = { ...workspace, sessionId };
  await withEntry(entry, binDir, async session => {
    await session.agent.request("session/load", target);
    const list = await session.agent.request("session/list", { cwd });
    expect(list.sessions.map(s => s.sessionId)).toContain(sessionId);
    expect(messages(session.updates, sessionId, "user")).toBe("identity:first");
    expect(JSON.parse(messages(session.updates, sessionId, "agent")).sessionId).toBe(nativeId);
    const second = JSON.parse(await prompt(session, sessionId, "identity:second"));
    expect(second).toEqual({ sessionId: nativeId, resumed: nativeId, fork: false });
  });
  await withEntry(entry, binDir, async session => {
    await session.agent.request("session/resume", target);
    expect(messages(session.updates, sessionId, "user")).toBe("");
    expect(messages(session.updates, sessionId, "agent")).toBe("");
    const fork = await session.agent.request<ForkSessionResponse, ForkSessionRequest>("session/fork", target);
    expect(fork.sessionId).not.toBe(sessionId);
    const branch = JSON.parse(await prompt(session, fork.sessionId, "identity:fork"));
    expect(branch.sessionId).not.toBe(nativeId);
    expect(branch).toMatchObject({ resumed: nativeId, fork: true });
  });
}

// The compiled runtime reads credentials at startup. Keep every gateway,
// local entry and subagent independent of the developer's Claude settings.
const envKeys = ["HOME", "PATH", "ANTHROPIC_API_KEY", "CLAUDE_API_KEY", "AGENT_REMOTE_DATA_DIR"] as const;
let savedEnv: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  process.env.HOME = createTempDir("ar-stdio-home-");
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLAUDE_API_KEY;
  delete process.env.AGENT_REMOTE_DATA_DIR;
  process.env.PATH = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
});

afterEach(() => {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Synced ACP entry & SubagentProvider stdio E2E", () => {
  it("checks restore capabilities and isolates concurrent local cold starts", async () => {
    const dataDir = createTempDir("acp-local-cold-");
    const bin = createTempDir("acp-local-cli-");
    createFakeClaudeBin(bin);
    const entry = {
      name: "Claude", command: COMPILED_BIN,
      args: ["local", "--agent", "claude", "--tools", "borrower"], env: {},
    };
    await withEntry(entry, bin, async ({ capabilities }) => {
      expect(capabilities.loadSession).toBe(false);
      expect(capabilities.sessionCapabilities?.resume).toBeUndefined();
    });

    const byArg = { ...entry, args: [...entry.args, "--data-dir", dataDir] };
    const byEnv = { ...entry, env: { AGENT_REMOTE_DATA_DIR: dataDir } };
    const cwd = createTempDir("acp-local-cwd-");
    const ids = await Promise.all([byArg, byEnv, byArg].map(item =>
      withEntry(item, bin, async ({ agent, capabilities }) => {
        expect(capabilities.loadSession).toBe(true);
        const result = await agent.request("session/new", { cwd, mcpServers: [] });
        return result.sessionId;
      }),
    ));
    const db = path.join(dataDir, "local-acp", "local.db");
    expect(fs.statSync(db).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(dataDir, "server.db"))).toBe(false);
    await withEntry(byEnv, bin, async ({ agent }) => {
      const { sessions } = await agent.request("session/list", { cwd });
      expect(sessions.map(s => s.sessionId).sort()).toEqual([...ids].sort());
    });
    const isolated = { ...entry, args: [...entry.args, "--data-dir", createTempDir("acp-other-")] };
    await withEntry(isolated, bin, async ({ agent }) => {
      const { sessions } = await agent.request("session/list", { cwd });
      expect(sessions).toHaveLength(0);
      await expect(agent.request("session/load", {
        sessionId: ids[0]!, cwd, mcpServers: [],
      })).rejects.toMatchObject({ code: -32002 });
    });
  }, 60_000);

  it("restores and forks the synced local entry after restart and executes SubagentProvider.start()", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-acp-stdio-home-");
    const fakeBinDir = createTempDir("dsh-acp-fake-bin-");
    const workspaceDir = createTempDir("dsh-acp-workspace-");
    createFakeClaudeBin(fakeBinDir);

    const acpEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: { id: ACP_ADAPTER_NAMESPACE, name: ACP_ADAPTER_PACKAGE, config: {} },
    };
    const ownEntry: CordisEntryLike = {
      id: PLUGIN_ID,
      options: { id: PLUGIN_ID, name: PLUGIN_ID, config: {} },
    };
    const subagentProviders = new Map<string, SubagentProvider>();

    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      fiber: { entry: ownEntry },
      configEditor: {
        entries: () => [ownEntry, acpEntry],
        edit<T = Record<string, unknown>>(entry: CordisEntryLike, updater: (c: T) => T) {
          entry.options.config = structuredClone(
            updater(structuredClone((entry.options.config ?? {}) as T)),
          ) as Record<string, unknown>;
        },
      },
      subagents: {
        registerProvider(provider) {
          subagentProviders.set(provider.name, provider);
          return () => subagentProviders.delete(provider.name);
        },
      },
      subprocess: {
        spawn(spec) {
          expect(Array.isArray(spec.argv)).toBe(true);
          expect(spec.stdio).toEqual({
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(spec.graceMs).toBe(3_000);
          const [cmd, ...args] = spec.argv;
          const child = spawn(cmd!, args, {
            cwd: spec.cwd,
            env: {
              ...spec.env,
              HOME: process.env.HOME,
              PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
            },
            stdio: ["pipe", "pipe", "pipe"],
          });
          const done = new Promise<{ exitCode: number | null; signal: string | null }>(
            (resolve, reject) => {
              child.once("error", reject);
              child.once("exit", (exitCode, signal) => {
                resolve({ exitCode: exitCode ?? null, signal: signal ?? null });
              });
            },
          );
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
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: true,
        },
      },
      autoStart: false,
    });

    try {
      await plugin.binaryManager.ensureBinary();
      const entries = buildManagedAcpEntries({
        binaryPath: COMPILED_BIN,
        localConfig: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: true,
        },
        localState: {
          status: "stopped",
          pid: null,
          webUrl: null,
          sshAddress: null,
          sshFingerprint: null,
          initialAdminPassword: null,
          error: null,
          agents: [
            {
              id: "claude",
              name: "Claude Code",
              installed: true,
              via: "executable",
              version: "2.0.0",
            },
          ],
        },
        localDataDir: plugin.localServerManager.getDataDir(),
        remoteCards: [],
        getCardClientConfigPath: (id) =>
          plugin.remoteServersManager.getCardClientConfigPath(id),
      });

      await plugin.acpSync.sync(entries);

      const syncedAcp = acpEntry.options.config as {
        agents: Record<string, AcpAdapterAgentEntry>;
      };
      const entry = syncedAcp.agents["ar-local-claude"]!;
      expect(entry).toBeDefined();
      expect(entry.catalogId).toBe("claude-acp");
      expect("runtime" in entry).toBe(false);

      // 1. Direct stdio ACP v1 using the local provider entry
      const localRoundTrip = await runRawEntryAcpRoundTrip(
        entry,
        workspaceDir,
        "hello-dsh-local",
        fakeBinDir,
      );
      expect(localRoundTrip.text).toContain("dsh-acp-ok:hello-dsh-local");
      expect(localRoundTrip.initialConfigOptions).toBeDefined();
      expect(localRoundTrip.initialConfigOptions?.map((o) => o.id)).toEqual([
        "model",
        "reasoning_effort",
      ]);

      await verifyRestart(entry, workspaceDir, fakeBinDir);

      // 2. Real SubagentProvider.start() end-to-end with ContentBlock[] prompt & output
      const provider = subagentProviders.get("ar-local-claude")!;
      expect(provider).toBeDefined();
      const run = await provider.start({
        prompt: [{ type: "text", text: "hello-dsh-subagent" }],
        parent: { session: { header: { cwd: workspaceDir } } },
      });
      expect(run.localAgent).toBeUndefined();
      const runResult = await run.result;
      expect(runResult.stopReason).toBe("completed");
      expect(runResult.output).toEqual([
        { type: "text", text: "dsh-acp-ok:hello-dsh-subagent" },
      ]);
    } finally {
      await plugin.dispose();
    }
  }, 60_000);

  it("restores and forks the raw synced remote entry across real SSH reconnects", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const serverHome = createTempDir("dsh-remote-acp-srv-");
    const pluginHome = createTempDir("dsh-remote-acp-home-");
    const fakeBinDir = createTempDir("dsh-remote-acp-fake-bin-");
    const workspaceDir = createTempDir("dsh-remote-acp-ws-");
    createFakeClaudeBin(fakeBinDir);

    const sshPort = await getFreePort();
    const webPort = await getFreePort();

    // Start real compiled `agent-remote serve` with fake `claude` on PATH
    process.env.PATH = `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`;

    const remoteServer = new LocalServerManager({
      dshHome: serverHome,
      ensureBinary: async () => COMPILED_BIN,
      config: {
        enabled: true,
        baseIp: "127.0.0.1",
        sshPort,
        webPort,
        exposeLocalRuntime: false,
      },
    });

    const acpEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: { id: ACP_ADAPTER_NAMESPACE, name: ACP_ADAPTER_PACKAGE, config: {} },
    };
    const ownEntry: CordisEntryLike = {
      id: PLUGIN_ID,
      options: { id: PLUGIN_ID, name: PLUGIN_ID, config: {} },
    };
    const credentialsStore = new Map<string, string>();

    const ctx: DshPluginContext = {
      dshHomePath: () => pluginHome,
      fiber: { entry: ownEntry },
      configEditor: {
        entries: () => [ownEntry, acpEntry],
        edit<T = Record<string, unknown>>(entry: CordisEntryLike, updater: (c: T) => T) {
          entry.options.config = structuredClone(
            updater(structuredClone((entry.options.config ?? {}) as T)),
          ) as Record<string, unknown>;
        },
      },
      credentials: {
        async resolve(ref) {
          const val = credentialsStore.get(ref);
          return val !== undefined ? { value: val, source: "vault" } : undefined;
        },
        async set(ref, val) {
          credentialsStore.set(ref, val);
        },
        async unset(ref) {
          credentialsStore.delete(ref);
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: false,
          baseIp: "127.0.0.1",
          sshPort: 2222,
          webPort: 3000,
          exposeLocalRuntime: false,
        },
      },
      autoStart: true,
    });

    try {
      await remoteServer.start();
      const adminPassword = (await remoteServer.getAdminPassword())!;
      expect(adminPassword).toBeTruthy();

      await plugin.rpc.saveRemoteServer({
        id: "ssh-box",
        name: "SSH Box",
        enabled: true,
        host: `127.0.0.1:${sshPort}`,
        username: "admin",
        authMode: "password",
        password: adminPassword,
      });

      // Saving an enabled connection must publish the discovered profiles.
      expect(acpEntry.options.config?.agents).toHaveProperty("ar-ssh-box-claude");
      await plugin.rpc.toggleRemoteServer("ssh-box", false);
      expect(acpEntry.options.config?.agents).not.toHaveProperty("ar-ssh-box-claude");
      await plugin.rpc.toggleRemoteServer("ssh-box", true);

      // Pull RAW entry straight from synced dsh-acp-adapter config
      const syncedAcp = acpEntry.options.config as {
        agents: Record<string, AcpAdapterAgentEntry>;
      };
      const entry = syncedAcp.agents["ar-ssh-box-claude"]!;
      expect(entry).toBeDefined();
      expect(entry.catalogId).toBe("claude-acp");
      expect("runtime" in entry).toBe(false);
      expect(Object.keys(entry.env)).toEqual(["AGENT_REMOTE_CONFIG"]);
      expect(JSON.stringify(acpEntry.options.config)).not.toContain(adminPassword);

      // Spawn directly with RAW { command, args, env } — NO resolveEntryEnv!
      // Verify initialize -> session/new (configOptions) -> session/set_config_option (model + reasoning_effort) -> session/prompt over real SSH!
      const remoteRoundTrip = await runRawEntryAcpRoundTrip(
        entry,
        workspaceDir,
        "echo-config:hello-remote-ssh",
        undefined,
        [
          { configId: "model", value: "opus" },
          { configId: "reasoning_effort", value: "max" },
        ],
      );
      expect(remoteRoundTrip.initialConfigOptions).toBeDefined();
      expect(remoteRoundTrip.initialConfigOptions).toHaveLength(2);
      expect(remoteRoundTrip.initialConfigOptions![0]).toMatchObject({
        id: "model",
        category: "model",
        currentValue: "sonnet",
      });
      expect(remoteRoundTrip.initialConfigOptions![1]).toMatchObject({
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
      });
      expect(remoteRoundTrip.finalConfigOptions?.map((o) => o.id)).toEqual(["model", "reasoning_effort"]);
      expect(remoteRoundTrip.finalConfigOptions![0]).toMatchObject({
        id: "model",
        currentValue: "opus",
      });
      expect(remoteRoundTrip.finalConfigOptions![1]).toMatchObject({
        id: "reasoning_effort",
        currentValue: "max",
      });
      expect(remoteRoundTrip.text).toContain(
        "dsh-acp-ok:echo-config:hello-remote-ssh[model=opus,effort=max]",
      );
      await verifyRestart(entry, workspaceDir);
    } finally {
      await plugin.dispose();
      await remoteServer.dispose();
    }
  }, 60_000);
});

// The fixture only reports whether it can see a host file and a proxy token.
// Run the very same entries again after the host gains a static credential.
it.skipIf(process.platform === "win32")("uses live credentials for compiled borrower local and connect", async () => {
  const home = process.env.HOME!;
  const binDir = createTempDir("ar-borrower-bin-");
  const workspace = createTempDir("ar-borrower-work-");
  const clientHome = createTempDir("ar-borrower-client-");
  const marker = path.join(home, "host-only");
  fs.writeFileSync(marker, "fixture");
  createFakeClaudeBin(binDir);
  // Keep the interpreter alongside the executable so the isolated process
  // has no dependency on the developer's Bun installation.
  fs.copyFileSync(process.execPath, path.join(binDir, "bun"));
  process.env.PATH = binDir + path.delimiter + process.env.PATH;
  const server = new LocalServerManager({
    dshHome: home,
    ensureBinary: async () => process.env.TEST_GATEWAY_BIN || COMPILED_BIN,
    config: { enabled: true, sshPort: await getFreePort(), webPort: await getFreePort() },
  });
  try {
    await server.start();
    const agent = { id: "claude", name: "Claude", via: "executable", version: "2.1.320" } as const;
    const entries = buildManagedAcpEntries({
      binaryPath: COMPILED_BIN,
      localConfig: { ...DEFAULT_LOCAL_SERVER_CONFIG, exposeLocalRuntime: true, enabledLocalAgents: ["claude"] },
      localState: { ...server.getState(), agents: [agent] },
      localDataDir: path.join(home, "local"),
      remoteCards: [{
        id: "box", name: "Box", enabled: true, host: server.getState().sshAddress!,
        username: "admin", authMode: "password", agents: [agent],
      }],
      getCardClientConfigPath: () => path.join(clientHome, "client.json"),
    });
    const local = entries["ar-local-claude"]!;
    const remote = entries["ar-box-claude"]!;
    remote.env = { ...remote.env, HOME: clientHome, AGENT_REMOTE_PASSWORD: (await server.getAdminPassword())! };
    const inspect = async (entry: AcpAdapterAgentEntry) => {
      const result = await runRawEntryAcpRoundTrip(entry, workspace, "inspect:" + marker);
      return JSON.parse(result.text);
    };
    for (const entry of [local, remote]) {
      expect(entry.args).not.toContain("--placement");
      expect(await inspect(entry)).toEqual({ canReadHost: true, sessionKey: false });
    }
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ primaryApiKey: "sk-ant-api03-fixture" }));
    for (const entry of [local, remote]) {
      expect(await inspect(entry)).toEqual({ canReadHost: false, sessionKey: true });
      // Standalone CLI callers can select placement separately from workspace tools.
      if (!process.env.TEST_GATEWAY_BIN) {
        const args = entry.args.map(arg => arg === "borrower" ? "client" : arg);
        expect(await inspect({ ...entry, args: [...args, "--placement", "auto"] }))
          .toEqual({ canReadHost: false, sessionKey: true });
      }
    }
  } finally {
    await server.dispose();
  }
}, 90_000);
