import { isPortAvailableOnIp } from "../src/host/port-scanner.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { spawn as spawnChild } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { createHash } from "node:crypto";
import { MemberDevices } from "../src/host/member-devices.ts";
import { mockRemote } from "./stream-fixture.ts";

import { claimExternalMember, fetchRemoteAgents } from "../../agent-remote/src/client/ssh-client.ts";
import { issueExternalGrant } from "../../agent-remote/src/db/members.ts";
import { openDatabase } from "../../agent-remote/src/db/index.ts";
import {
  startSshGatewayServer,
  type SshGatewayServer,
  type StartSshGatewayOptions,
} from "../../agent-remote/src/ssh/index.ts";
import {
  createAgentRemotePlugin,
  getPluginSettingsFilePath,
  type CordisEntryLike,
  type DshPluginContext,
} from "../src/index.ts";
import { AgentShareStreamHost } from "../src/host/plugin-stream.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Creates an executable shim script that launches `bun run agent-remote/src/cli/index.ts`
 * so `dsh-plugin` can run `remote-agents` and `connect` without needing a precompiled binary.
 */
function createAgentRemoteCliShim(dir: string): string {
  const cliEntry = path.resolve(
    import.meta.dirname,
    "../../agent-remote/src/cli/index.ts",
  );
  const bunBin = process.execPath;
  const shimPath = path.join(dir, "agent-remote-shim.sh");
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh\nexec ${JSON.stringify(bunBin)} run ${JSON.stringify(cliEntry)} "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(shimPath, 0o755);
  return shimPath;
}

type GatewayRuntime = NonNullable<StartSshGatewayOptions["runtimes"]>[number];

function createEchoLargePayloadRuntime(id = "p2p-test-agent"): GatewayRuntime {
  return {
    id,
    brand: { name: id },
    installation: async () => ({
      kind: "available" as const,
      via: "bundled" as const,
    }),
    listModels: async () => ({ kind: "ok", models: [
      { id: "forbidden", displayName: "Forbidden", default: true },
      { id: "test-model", displayName: "Allowed" },
    ] }),
    session: async (_install: unknown, opts: { model?: string }) => {
      expect(opts.model).toBe("test-model");
      const sessionId = `p2p_session_${crypto.randomUUID()}`;
      const rawRecords: unknown[] = [];
      const eventObservers = new Set<(e: unknown) => void>();
      const rawObservers = new Set<(r: unknown) => void>();
      let seq = 0;

      const emitFrame = (events: Array<Record<string, unknown>>) => {
        const currentSeq = seq++;
        const now = Date.now();
        const frame = {
          kind: "frame",
          sessionId,
          agentPath: [],
          seq: currentSeq,
          receivedAt: now,
          body: { type: "test", native: null, events },
        };
        rawRecords.push(frame);
        for (const obs of rawObservers) obs(frame);
        for (const ev of events) {
          const full = {
            ...ev,
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
          };
          for (const obs of eventObservers) obs(full);
        }
      };

      return {
        id: sessionId,
        placement: "in_process" as const,
        capabilities: {
          queue: { durable: false },
          attribution: "none" as const,
          images: false,
        },
        events(observer: (e: unknown) => void) {
          eventObservers.add(observer);
          return () => {
            eventObservers.delete(observer);
          };
        },
        rawEvents(observer: (r: unknown) => void) {
          rawObservers.add(observer);
          return () => {
            rawObservers.delete(observer);
          };
        },
        records: () => rawRecords,
        graph: () => ({ rootId: sessionId, nodes: {}, edges: [] }),
        model: () => ({ value: "test-model", seq: -1 }),
        effort: () => ({ value: null, seq: -1 }),
        serviceTier: () => ({ value: null, seq: -1 }),
        usage: () => ({ value: { total: null }, seq: -1 }),
        contextUsage: () => ({ value: null, seq: -1 }),
        status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
        queue: async () => ({
          kind: "rejected" as const,
          code: "unsupported" as const,
          reason: "not implemented",
          seq,
          requestId: "req",
        }),
        steerOrQueue: async () => {
          throw new Error("not implemented");
        },
        deliver: async () => {
          throw new Error("not implemented");
        },
        abort: async () => {
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `abort_${reqSeq}`;
          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: {
              kind: "request",
              id: requestId,
              direction: "toRuntime",
              sessionId,
              agentPath: [],
              seq: reqSeq,
              receivedAt: Date.now(),
              body: { kind: "abort" },
            },
            response: {
              kind: "response",
              requestId,
              sessionId,
              agentPath: [],
              seq: resSeq,
              receivedAt: Date.now(),
              body: { kind: "accepted" },
            },
          };
        },
        dispose: async () => {},
        prompt: async (input: string) => {
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `prompt_${reqSeq}`;
          const reqRec = {
            kind: "request",
            id: requestId,
            direction: "toRuntime",
            sessionId,
            agentPath: [],
            seq: reqSeq,
            receivedAt: Date.now(),
            body: { kind: "prompt", input },
          };
          const resRec = {
            kind: "response",
            requestId,
            sessionId,
            agentPath: [],
            seq: resSeq,
            receivedAt: Date.now(),
            body: { kind: "accepted" },
          };
          rawRecords.push(reqRec, resRec);
          for (const obs of rawObservers) {
            obs(reqRec);
            obs(resRec);
          }

          void Promise.resolve().then(() => {
            emitFrame([
              {
                kind: "text_delta",
                text: JSON.stringify({
                  receivedLength: input.length,
                  head: input.slice(0, 16),
                  tail: input.slice(-16),
                }),
              },
              { kind: "turn_ended", outcome: { kind: "completed" } },
            ]);
          });

          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          };
        },
      };
    },
  } as unknown as GatewayRuntime;
}

describe("Agent Share PluginStream (mock Remote, real SSH)", () => {
  it("authenticates, pins the host, sends >300 KiB over ACP and releases disabled bridges", async () => {
    const dshHome = createTempDir("dsh-p2p-home-");
    const dbDir = createTempDir("dsh-p2p-db-");
    const dataDir = createTempDir("dsh-p2p-data-");
    const shimDir = createTempDir("dsh-p2p-shim-");
    const workspaceDir = createTempDir("dsh-p2p-work-");
    const cliShim = process.env.TEST_AGENT_REMOTE_BIN || createAgentRemoteCliShim(shimDir);

    const dbCtx = openDatabase(path.join(dbDir, "test.db"));
    const key = crypto.randomUUID().replaceAll("-", "").repeat(2);
    const secondaryKey = crypto.randomUUID().replaceAll("-", "").repeat(2);
    let activeKey = key;
    let sshServer: SshGatewayServer | null = null;
    let provider: AgentShareStreamHost | undefined;

    try {
      sshServer = await startSshGatewayServer({
        db: dbCtx.db,
        externals: [
          { key, source: "ds-harness-remote" },
          { key: secondaryKey, source: "second-platform" },
        ],
        host: "127.0.0.1",
        port: 0,
        dataDir,
        runtimes: [createEchoLargePayloadRuntime("p2p-test-agent"), createEchoLargePayloadRuntime("other")],
        // The synthetic runtime needs no host keys. Avoid an on-demand Cargo build during SSH auth.
        resolveHostApiKey: () => null,
      });

      // A direct loopback connection cannot assert the device principal.
      await expect(
        fetchRemoteAgents({
          host: `127.0.0.1:${sshServer.port}`,
          username: "dsh-device",
          configPath: path.join(dshHome, "direct.json"),
          acceptTofu: true,
        }),
      ).rejects.toThrow();
      const remote = mockRemote("dev-lab-gpu");
      const file = path.join(dshHome, "member-devices.json");
      const grant = issueExternalGrant(dbCtx.db, {
        source: "ds-harness-remote", expiresAt: Date.now() + 60_000,
        allowedAgents: ["p2p-test-agent"], allowedModels: { "p2p-test-agent": ["test-model"] },
      });
      const invite = "agent-share:v1:" + Buffer.from(JSON.stringify({
        code: "network-only", target: "dev-lab-gpu", fingerprint: grant.fingerprint,
        token: grant.token, expiresAt: grant.expiresAt,
      })).toString("base64url");
      const subjects = new Map([[grant.id, createHash("sha256").update("peer").digest("hex")]]);
      const labels = new MemberDevices(file, subjects);
      remote.host.hostStatus = () => ({
        deviceId: "dev-lab-gpu",
        connectedClients: [{ deviceId: "peer", name: "Office Mac", platform: "darwin" }],
      });
      provider = new AgentShareStreamHost({ get: () => remote.host }, () => ({
        port: sshServer!.externalPort!,
        key: activeKey,
      }), labels);
      const acpEntry: CordisEntryLike = {
        id: "dsh-acp-adapter",
        options: {
          id: "dsh-acp-adapter",
          name: "@zaimokuza/dsh-acp-adapter",
          config: { agents: {} },
        },
      };
      const credentialsStore = new Map<string, string>();


      let adapterInstalled = false;
      const ctx: DshPluginContext = {
        dshHome,
        credentials: {
          async resolve(ref) {
            const val = credentialsStore.get(ref);
            return val !== undefined ? { value: val } : undefined;
          },
          async set(ref, val) {
            credentialsStore.set(ref, val);
          },
          async unset(ref) {
            credentialsStore.delete(ref);
          },
        },
        configEditor: {
          entries() {
            return adapterInstalled ? [acpEntry] : [];
          },
          async edit(entry, updater) {
            expect(entry).toBe(acpEntry);
            const current = (entry.options.config ?? {}) as Record<string, unknown>;
            entry.options.config = updater(current as never) as Record<string, unknown>;
          },
        },
        settings: {
          describe() {
            return {};
          },
        },
        get(key: string) {
          if (key === "dsHarnessRemoteClient") return {
            ...remote.client, async acceptAgentShareInvite(code: string) {
              expect(code).toBe("network-only");
              return { hostDeviceId: "dev-lab-gpu", hostName: "GPU" };
            },
          };
          return (ctx as Record<string, unknown>)[key];
        },
      };

      const controller = await createAgentRemotePlugin(ctx, {
        dshHome,
        initialConfig: {
          binaryPath: cliShim,
          remoteServers: [{
            id: "lab-p2p", name: "Legacy", enabled: true, transport: "dsh-remote-p2p",
            host: "dsh-remote://dev-lab-gpu:3000", dshRemoteDeviceId: "dev-lab-gpu",
            dshRemoteWebPort: 3000, fingerprint: sshServer.hostKeyFingerprint,
            username: "alice", authMode: "password", agents: [],
          }],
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
        // DSH 0.3 settings have no namespace get(). Sharing must still start and probe.
        const snapshot = await controller.rpc.getState();
        expect(snapshot.acpAdapterInstalled).toBe(false);
        expect(snapshot.dshRemoteClient.available).toBe(true);
        expect((await controller.rpc.listDshRemoteDevices())[0]?.id).toBe("dev-lab-gpu");
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
        await expect(controller.rpc.probeRemoteServer("lab-p2p")).rejects.toThrow("Legacy");
        expect(remote.requests).toHaveLength(0);

        // Closing the temporary bridge immediately after rejection must not
        // produce a second, uncaught socket error or consume the real grant.
        const denied = await controller.p2pBridgeManager.withTemporaryBridge("dev-lab-gpu",
          (host, bridgeKey) => claimExternalMember({
            host, bridgeKey, fingerprint: grant.fingerprint, token: "z".repeat(43),
          }));
        expect(denied).toBe("denied");
        // Same peer ID, shared listener. Only the authenticated source may claim this invitation.
        activeKey = secondaryKey;
        const claim = (token: string) => controller.p2pBridgeManager.withTemporaryBridge("dev-lab-gpu",
          (host, bridgeKey) => claimExternalMember({ host, bridgeKey, fingerprint: grant.fingerprint, token }));
        expect(await claim(grant.token)).toBe("denied");
        activeKey = key;
        expect(remote.active.size).toBe(0);
        expect(await controller.rpc.acceptAgentShareInvite(invite)).toMatchObject({
          fingerprint: grant.fingerprint, hostDeviceId: "dev-lab-gpu",
        });
        await expect(controller.rpc.acceptAgentShareInvite(invite)).rejects.toThrow("INVITE_DENIED");
        const migrated = await controller.rpc.saveRemoteServer({
          id: "lab-p2p",
          name: "Lab P2P",
          enabled: true,
          transport: "dsh-remote-p2p",
          host: "",
          dshRemoteDeviceId: "dev-lab-gpu",
        });

        expect(migrated.settings.remoteServers[0]?.dshRemoteWebPort).toBeUndefined();
        expect(migrated.settings.remoteServers[0]?.fingerprint).toBe(sshServer.hostKeyFingerprint);
        expect(migrated.settings.remoteServers[0]?.agents.map(a => a.id)).toContain("p2p-test-agent");
        const member = {
          id: grant.id,
          isDevice: true, username: "DSH legacy", banned: false, disabledAgents: [], shareSecret: null,
        };
        expect(new MemberDevices(file, subjects).describe(member)).toMatchObject({
          deviceName: "Office Mac", devicePlatform: "darwin", username: "DSH legacy",
        });
        expect(labels.describe({ ...member, isDevice: false }).deviceName).toBeUndefined();
        labels.forget(labels.subject(member.id));
        expect(new MemberDevices(file, subjects).describe(member).deviceName).toBeUndefined();
        provider.status([member]);
        expect(labels.describe(member).deviceName).toBe("Office Mac");
        remote.host.hostStatus = () => ({ deviceId: "dev-lab-gpu" });
        const probedSnap = await controller.rpc.probeRemoteServer("lab-p2p");
        const p2pCard = probedSnap.settings.remoteServers.find((c) => c.id === "lab-p2p");
        expect(p2pCard?.authMode).toBe("device");
        expect(credentialsStore.size).toBe(0);
        const rows = dbCtx.sqlite.query("SELECT role, username FROM user").all();
        expect(rows).toEqual([{ role: "user", username: null }]);
        expect(p2pCard!.fingerprint).toBe(sshServer.hostKeyFingerprint);
        expect(p2pCard!.agents).toMatchObject([{ id: "p2p-test-agent", allowedModels: ["test-model"] }]);

        const second = issueExternalGrant(dbCtx.db, {
          source: "second-platform", expiresAt: Date.now() + 60_000,
          allowedAgents: ["other"], allowedModels: {},
        });
        activeKey = secondaryKey;
        expect(await claim(second.token)).toBe("claimed");
        const listAgents = async () => (await controller.rpc.probeRemoteServer("lab-p2p"))
          .settings.remoteServers[0]!.agents.map(a => a.id);
        expect(await listAgents()).toEqual(["other"]);
        activeKey = key;
        expect(await listAgents()).toEqual(["p2p-test-agent"]);

        // Verify 0600 clients/<id>.json exists and plugin-settings.json has ZERO plaintext password
        const clientCfgPath = controller.remoteServersManager.getCardClientConfigPath("lab-p2p");
        expect(fs.existsSync(clientCfgPath)).toBe(true);
        if (process.platform !== "win32") {
          expect(fs.statSync(clientCfgPath).mode & 0o777).toBe(0o600);
        }
        const settingsJsonRaw = fs.readFileSync(controller.settingsFilePath, "utf8");
        expect(settingsJsonRaw).not.toContain("P2pSecretPassword123!");

        adapterInstalled = true;
        expect((await controller.syncNow()).acpAdapterInstalled).toBe(true);

        // 5. Directly spawn the bare { command, args, env } synced to @zaimokuza/dsh-acp-adapter
        const syncedAgents = (acpEntry.options.config?.agents ?? {}) as Record<
          string,
          { name: string; command: string; args: string[]; env: Record<string, string> }
        >;
        const entry = syncedAgents["ar-lab-p2p-p2p-test-agent"];
        expect(entry).toBeTruthy();
        expect(JSON.stringify(entry)).not.toContain("P2pSecretPassword123!");

        const bridgeAddr = controller.p2pBridgeManager.getBridgeAddress("lab-p2p");
        expect(bridgeAddr).toMatch(/^127\.0\.0\.1:\d+$/);
        expect(entry!.args).toContain(bridgeAddr!);

        const child = spawnChild(entry!.command, entry!.args, {
          cwd: workspaceDir,
          env: { ...process.env, ...entry!.env },
          stdio: ["pipe", "pipe", "pipe"],
        });

        const rl = readline.createInterface({ input: child.stdout! });
        const pending = new Map<
          number,
          { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
        >();
        const textChunks: string[] = [];

        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const msg = JSON.parse(trimmed) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: Record<string, unknown>;
            error?: { code: number; message: string };
          };
          if (msg.method === "session/update" && msg.params) {
            const u = msg.params.update as
              | { sessionUpdate?: string; content?: { type?: string; text?: string } }
              | undefined;
            if (
              u?.sessionUpdate === "agent_message_chunk" &&
              u.content?.type === "text" &&
              typeof u.content.text === "string"
            ) {
              textChunks.push(u.content.text);
            }
            return;
          }
          if (typeof msg.id === "number" && pending.has(msg.id)) {
            const w = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) {
              w.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
            } else {
              w.resolve(msg.result ?? {});
            }
          }
        });

        const rpcCall = (id: number, method: string, params: Record<string, unknown>) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            pending.set(id, { resolve, reject });
            child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          });

        try {
          await rpcCall(1, "initialize", {
            protocolVersion: 1,
            clientInfo: { name: "p2p-e2e-client", version: "1.0.0" },
            clientCapabilities: {},
          });
          const created = await rpcCall(2, "session/new", {
            cwd: workspaceDir,
            mcpServers: [],
          });
          expect((created.configOptions as unknown[])[0]).toMatchObject({
            id: "model", currentValue: "test-model", options: [{ value: "test-model" }],
          });
          await expect(rpcCall(4, "session/set_config_option", {
            sessionId: created.sessionId, configId: "model", value: "forbidden",
          })).rejects.toThrow("-32602");
          const largePrompt = `P2P_HEAD_${"Z".repeat(310 * 1024)}_P2P_TAIL`;
          const prompted = await rpcCall(3, "session/prompt", {
            sessionId: String(created.sessionId),
            prompt: [{ type: "text", text: largePrompt }],
          });
          expect(prompted.stopReason).toBe("end_turn");

          const echoed = JSON.parse(textChunks.join("")) as {
            receivedLength: number;
            head: string;
            tail: string;
          };
          expect(echoed.receivedLength).toBe(largePrompt.length);
          expect(echoed.head).toBe(largePrompt.slice(0, 16));
          expect(echoed.tail).toBe(largePrompt.slice(-16));
          const prompt = (id: number) => rpcCall(id, "session/prompt", {
            sessionId: created.sessionId, prompt: [{ type: "text", text: "revoked" }],
          });
          dbCtx.sqlite.exec(`UPDATE server_settings SET global_disabled_agents = '["p2p-test-agent"]'`);
          await expect(prompt(5)).rejects.toThrow();
          dbCtx.sqlite.exec("UPDATE server_settings SET global_disabled_agents = '[]'");
          dbCtx.sqlite.exec("UPDATE user SET banned = 1");
          await expect(prompt(6)).rejects.toThrow();
        } finally {
          rl.close();
          child.stdin!.end();
          child.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            setTimeout(resolve, 1_500);
          });
        }

        expect(remote.requests.length).toBeGreaterThanOrEqual(2);
        expect(remote.requests.every(id => id === "dev-lab-gpu")).toBe(true);

        // 6. Disabling P2P card MUST close local TCP bridge and NOT re-open it via materializeAllCardClientConfigs
        dbCtx.sqlite.exec("UPDATE user SET banned = 1");
        await expect(controller.rpc.probeRemoteServer("lab-p2p")).rejects.toThrow();
        expect(controller.remoteServersManager.getCard("lab-p2p")?.agents).toEqual([]);
        expect(acpEntry.options.config?.agents).not.toHaveProperty("ar-lab-p2p-p2p-test-agent");
        dbCtx.sqlite.exec("UPDATE user SET banned = 0");
        await controller.rpc.toggleRemoteServer("lab-p2p", false);
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();

        expect(acpEntry.options.config?.agents).not.toHaveProperty("ar-lab-p2p-p2p-test-agent");
        await controller.rpc.toggleRemoteServer("lab-p2p", true);
        expect(acpEntry.options.config?.agents).toHaveProperty("ar-lab-p2p-p2p-test-agent");
        await controller.rpc.toggleRemoteServer("lab-p2p", false);

        // Probing a disabled P2P card temporarily opens the bridge and closes it cleanly in finally
        await controller.rpc.probeRemoteServer("lab-p2p");
        expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
      } finally {
        await controller.dispose();
      }

      expect(remote.active.size).toBe(0);
      expect(controller.p2pBridgeManager.getBridgeAddress("lab-p2p")).toBeUndefined();
    } finally {
      provider?.dispose();
      await sshServer?.close();
      dbCtx.close();
    }
  }, 90_000);
});

it("rejects share codes at the save RPC before credentials, card IDs, settings or probes change", async () => {
  const dshHome = createTempDir("share-save-");
  const writes: string[] = [];
  const plugin = await createAgentRemotePlugin({
    credentials: {
      async set(key) { writes.push(key); },
      async unset(key) { writes.push(key); },
    },
  }, { dshHome, autoStart: false, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [] });
  const ip = { id: "lab", name: "Lab", host: "127.0.0.1:2222", username: "alice", enabled: false };
  const code = "agent-share:v1:demo";
  try {
    const { rpc, settingsFilePath, remoteServersManager } = plugin;
    await rpc.saveRemoteServer(ip);
    const before = fs.readFileSync(settingsFilePath, "utf8");
    const config = remoteServersManager.getCardClientConfigPath(ip.id);
    const client = fs.readFileSync(config, "utf8");
    const saved = remoteServersManager.listCards();
    for (const patch of [
      { host: code }, { host: code, id: undefined, name: "" }, { id: code }, { name: "alias " + code },
      { username: code }, { identityPath: code }, { password: code }, { fingerprint: code },
      { dshRemoteDeviceId: code }, { host: "agent-share:v2:unknown" },
      { host: "agent-share:v1:" }, { name: "Invite " + encodeURIComponent(code) },
      { host: "https://example.test/?q=AGENT-SHARE%3av42%3Abad" },
    ]) {
      await expect(rpc.saveRemoteServer({ ...ip, enabled: true, password: "ignored", ...patch }))
        .rejects.toThrow(/^Use Agent Share codes only when adding a Remote connection\.$/);
    }
    expect(writes).toEqual([]);
    expect(fs.readFileSync(settingsFilePath, "utf8")).toBe(before);
    expect(fs.readFileSync(config, "utf8")).toBe(client);
    expect(remoteServersManager.listCards()).toEqual(saved);
    const snapshot = await rpc.getState();
    expect(snapshot.settings.remoteServers).toEqual(saved);
    expect(snapshot.binary.state).toBe("idle");
    expect(JSON.stringify(snapshot)).not.toContain(code);
  } finally { await plugin.dispose(); }
});

const directHosts = ["agent-share:2222", "lab-agent-share:2222", "wss://my-agent-share:443/api/ws-ssh", "192.0.2.12:2222"];

it("keeps legitimate legacy hosts through startup and an unrelated save, dropping only the invitation", async () => {
  const dshHome = createTempDir("share-old-card-");
  const code = "agent-share:v1:" + Buffer.from(JSON.stringify({
    code: "demo", target: "lab", fingerprint: "SHA256:" + "A".repeat(43), token: "t".repeat(43), expiresAt: Date.now() + 60_000,
  })).toString("base64url");
  const cards = directHosts.map((host, i) => ({
    id: "lab-" + i, name: "Lab " + i, host, username: "alice",
    authMode: "password" as const, enabled: false, agents: [],
  }));
  const file = getPluginSettingsFilePath(dshHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    remoteServers: [...cards, { ...cards[0], id: "bad", enabled: true, host: code }],
  }));
  const plugin = await createAgentRemotePlugin({}, {
    dshHome, autoStart: false, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [],
    initialConfig: { binaryPath: path.join(dshHome, "must-not-run") },
  });
  try {
    const snapshot = await plugin.init();
    expect(snapshot.binary.state).toBe("idle");
    expect(snapshot.settings.remoteServers).toEqual(cards);
    expect(fs.existsSync(plugin.remoteServersManager.getCardClientConfigPath("bad"))).toBe(false);
    expect(JSON.stringify(await plugin.rpc.getState())).not.toContain(code);
    const renamed = { ...cards[3]!, name: "Renamed" };
    await plugin.rpc.saveRemoteServer(renamed);
    const disk = fs.readFileSync(file, "utf8");
    expect(disk).not.toContain(code);
    expect(JSON.parse(disk).remoteServers).toEqual([...cards.slice(0, 3), renamed]);
  } finally { await plugin.dispose(); }
});

it("accepts new direct hosts ending in agent-share and derives their names", async () => {
  const plugin = await createAgentRemotePlugin({}, {
    dshHome: createTempDir("direct-host-"), autoStart: false, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [],
  });
  try {
    for (const host of directHosts) {
      await plugin.rpc.saveRemoteServer({ name: "", host, username: "agent-share", enabled: false });
    }
    const { remoteServers } = JSON.parse(fs.readFileSync(plugin.settingsFilePath, "utf8"));
    expect(remoteServers).toMatchObject(directHosts.map(host => ({ name: host, host, username: "agent-share" })));
  } finally { await plugin.dispose(); }
});

it("detects a same-version gateway missing its external listener and keeps IP usable", async () => {
  const dshHome = createTempDir("share-old-gateway-");
  const remote = mockRemote("owner");
  const runtime = process.env.TEST_AGENT_REMOTE_BIN || createAgentRemoteCliShim(dshHome);
  // Simulate a build without the private grant listener. Keep the actual version, SSH and admin endpoints
  // but no private listener and no live direct-SSH toggle.
  const binaryPath = path.join(dshHome, "old-gateway");
  fs.writeFileSync(binaryPath, `#!/bin/sh\nunset AGENT_REMOTE_EXTERNAL_KEY\nexec "${runtime}" "$@"\n`, { mode: 0o700 });
  let created = 0;
  const host = { ...remote.host, async createAgentShareInvite() { created++; } };
  const plugin = await createAgentRemotePlugin({
    get: name => name === "dsHarnessRemote" ? host : undefined,
  }, { dshHome, initialConfig: { binaryPath }, autoStart: false, dshRuntimeVersion: null });
  try {
    const { rpc } = plugin;
    const baseIp = "127.0.0.1";
    const { sshPort, webPort } = await rpc.suggestLocalPorts({ baseIp });
    const state = await rpc.updateLocalServer({ baseIp, sshPort, webPort, remoteEnabled: true, enabled: false });
    expect(state.dshRemoteHost).toMatchObject({ registered: true, gatewayReady: false, canInvite: false });
    await expect(rpc.createAgentShareInvite({ allowedAgents: ["pi"], allowedModels: {} }))
      .rejects.toThrow("INVITE_UPGRADE");
    expect(created).toBe(0);
    await expect(rpc.createSharedMember({ username: "alice" })).rejects.toThrow("Enable direct IP");
    const both = await rpc.updateLocalServer({ enabled: true });
    expect(both.dshRemoteHost.gatewayReady).toBe(false);
    expect(both.localServer.sshAddress).toBe(`${baseIp}:${sshPort}`);
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(false);
    const direct = await rpc.updateLocalServer({ remoteEnabled: false });
    expect(direct.localServer.pid).toBe(both.localServer.pid);
  } finally { await plugin.dispose(); }
}, 60_000);

it("switches SSH and Remote independently without restarting live streams", async () => {
  const home = createTempDir("dsh-independent-sharing-");
  const remote = mockRemote("local-host");
  const ctx: DshPluginContext = {
    dshHomePath: () => home,
    get: (name) => name === "dsHarnessRemote" ? remote.host : undefined,
  };
  const plugin = await createAgentRemotePlugin(ctx, {
    dshHome: home,
    initialConfig: { binaryPath: process.env.TEST_AGENT_REMOTE_BIN || createAgentRemoteCliShim(home) },
    autoStart: false,
  });
  try {
    const { rpc } = plugin;
    const baseIp = "127.0.0.1";
    const { sshPort, webPort } = await rpc.suggestLocalPorts({ baseIp });
    const open = () => remote.client.openPluginStream(ctx, "local-host", "dsh-agent-share",
      "dsh-agent-share/sshDevice", new AbortController().signal);
    const onlyRemote = await rpc.updateLocalServer({ baseIp, sshPort, webPort, remoteEnabled: true });
    expect(onlyRemote.dshRemoteHost).toMatchObject({ registered: true, gatewayReady: true, canInvite: false });
    await expect(rpc.createSharedMember({ username: "alice" })).rejects.toThrow("Enable direct IP");
    expect(onlyRemote.localServer.sshAddress).toBeNull();
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(true);
    const stream = await open();
    expect(new TextDecoder().decode(await stream.read() ?? undefined)).toContain("SSH-");
    const both = await rpc.updateLocalServer({ enabled: true });
    expect(both.localServer.pid).toBe(onlyRemote.localServer.pid);
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(false);
    await rpc.updateLocalServer({ enabled: false });
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(true);
    expect(stream.signal.aborted).toBe(false);
    await rpc.updateLocalServer({ enabled: true });
    await rpc.updateLocalServer({ remoteEnabled: false });
    expect(stream.signal.aborted).toBe(true);
    expect((await open()).signal.aborted).toBe(true);
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(false);
    expect((await rpc.updateLocalServer({ enabled: false })).localServer.status).toBe("stopped");
    expect(await isPortAvailableOnIp(sshPort, baseIp)).toBe(true);
  } finally {
    await plugin.dispose();
  }
}, 30000);

it("binds two differently scoped invitations in reverse order, handles partial failures and races", async () => {
  const home = createTempDir("share-invites-");
  const binaryPath = process.env.TEST_AGENT_REMOTE_BIN || createAgentRemoteCliShim(home);
  const target = "owner";
  const remote = mockRemote(target);
  const codes: string[] = [];
  const redeemed: string[] = [];
  const host = {
    ...remote.host,
    async createAgentShareInvite() {
      const code = crypto.randomUUID();
      codes.push(code);
      return { code, expiresAt: Date.now() + 180_000 };
    },
  };
  const controllers: Awaited<ReturnType<typeof createAgentRemotePlugin>>[] = [];
  let offline = false;
  const setup = async (peer: string) => {
    const transport = remote.clientFor(peer);
    const client = {
      ...transport,
      async acceptAgentShareInvite(code: string) {
        if (!codes.includes(code)) throw new Error("Remote saw an unexpected code");
        // Deliberately allow Remote replay to exercise the independent member check.
        redeemed.push(code);
        return { hostDeviceId: target, hostName: "Host" };
      },
      async openPluginStream(...args: Parameters<typeof transport.openPluginStream>) {
        if (offline) throw new Error("Unavailable");
        return transport.openPluginStream(...args);
      },
    };
    const plugin = await createAgentRemotePlugin({
      get: key => peer === target && key === "dsHarnessRemote" ? host
        : key === "dsHarnessRemoteClient" ? client : undefined,
    }, {
      dshHome: path.join(home, peer), initialConfig: { binaryPath },
      dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [],
    });
    controllers.push(plugin);
    return plugin.rpc;
  };
  try {
    const owner = await setup(target);
    const a = await setup("A");
    const b = await setup("B");
    const c = await setup("C");
    const baseIp = "127.0.0.1";
    const { sshPort, webPort } = await owner.suggestLocalPorts({ baseIp });
    await owner.updateLocalServer({ baseIp, sshPort, webPort, remoteEnabled: true });
    const card = {
      id: "host", enabled: true, transport: "dsh-remote-p2p" as const,
      host: "", dshRemoteDeviceId: target, name: "Host",
    };
    const ungranted = (await a.saveRemoteServer(card)).settings.remoteServers[0]!;
    expect(ungranted.lastError).toContain("authentication methods failed");
    expect(ungranted.agents).toEqual([]);
    expect((await owner.getState()).sharedMembers).toEqual([]);
    const issue = (agent: string, model: string) => owner.createAgentShareInvite({
      allowedAgents: [agent], allowedModels: { [agent]: [model] },
    });
    const first = await issue("pi", "small");
    const second = await owner.createAgentShareInvite({
      allowedAgents: ["pi", "codex"], allowedModels: { pi: ["large"] },
    });
    const payload = JSON.parse(Buffer.from(first.code.split(":")[2]!, "base64url").toString());
    const change = (patch: object) => "agent-share:v1:" +
      Buffer.from(JSON.stringify({ ...payload, ...patch })).toString("base64url");
    expect(Object.keys(payload).sort()).toEqual(["code", "expiresAt", "fingerprint", "target", "token"]);
    const pending = (await owner.getState()).sharedMembers;
    expect(pending).toHaveLength(2);
    expect(pending.every(m => m.pendingUntil && m.shareSecret === null)).toBe(true);
    await expect(a.acceptAgentShareInvite(codes[0]!)).rejects.toThrow("INVITE_FORMAT");
    await expect(a.acceptAgentShareInvite(change({ expiresAt: 1 }))).rejects.toThrow("INVITE_EXPIRED");
    expect(redeemed).toEqual([]);
    await expect(b.acceptAgentShareInvite(change({ target: "wrong" }))).rejects.toThrow("INVITE_TARGET");
    await expect(b.acceptAgentShareInvite(change({ fingerprint: "SHA256:" + "A".repeat(43) }))).rejects.toThrow("INVITE_TARGET");
    expect(remote.active.size).toBe(0);
    offline = true;
    await expect(b.acceptAgentShareInvite(second.code)).rejects.toThrow("INVITE_RETRY");
    offline = false;
    const pin = await b.acceptAgentShareInvite(second.code);
    expect(redeemed.filter(code => code === codes[1])).toHaveLength(1);
    const saved = await b.saveRemoteServer({ ...card, fingerprint: pin.fingerprint });
    // Pi is bundled. Codex may or may not be installed on a CI host.
    expect(saved.settings.remoteServers[0]?.agents.find(agent => agent.id === "pi")?.allowedModels)
      .toEqual(["large"]);
    await a.acceptAgentShareInvite(first.code);
    expect((await a.probeRemoteServer("host")).settings.remoteServers[0]?.agents)
      .toMatchObject([{ id: "pi", allowedModels: ["small"] }]);
    await expect(c.acceptAgentShareInvite(first.code)).rejects.toThrow("INVITE_DENIED");
    const race = await issue("pi", "other");
    const d = await setup("D");
    const results = await Promise.allSettled([c.acceptAgentShareInvite(race.code), d.acceptAgentShareInvite(race.code)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const after = await owner.getState();
    expect(after.sharedMembers.filter(m => !m.pendingUntil)).toHaveLength(3);
    const member = after.sharedMembers.find(m => m.allowedModels?.pi?.includes("small"))!;
    await owner.updateSharedMember({ userId: member.id, allowedModels: { pi: ["edited"] } });
    expect((await a.probeRemoteServer("host")).settings.remoteServers[0]?.agents)
      .toMatchObject([{ id: "pi", allowedModels: ["edited"] }]);
    const extra = await issue("codex", "another");
    // Losing the invitation API does not revoke paired, authorized devices.
    Reflect.deleteProperty(host, "createAgentShareInvite");
    expect((await owner.getState()).dshRemoteHost).toMatchObject({ gatewayReady: true, canInvite: false });
    expect((await a.probeRemoteServer("host")).settings.remoteServers[0]?.agents)
      .toMatchObject([{ id: "pi", allowedModels: ["edited"] }]);
    await expect(a.acceptAgentShareInvite(extra.code)).rejects.toThrow("INVITE_DENIED");
    await owner.updateSharedMember({ userId: member.id, enabled: false });
    await expect(a.acceptAgentShareInvite(extra.code)).rejects.toThrow("INVITE_DENIED");
    await expect(a.probeRemoteServer("host")).rejects.toThrow();
    await owner.deleteSharedMember(member.id);
    await expect(a.probeRemoteServer("host")).rejects.toThrow();
    await expect(a.acceptAgentShareInvite(first.code)).rejects.toThrow("INVITE_DENIED");
    for (const controller of controllers) {
      const snapshot = JSON.stringify(await controller.rpc.getState());
      expect(snapshot).not.toContain(payload.token);
      expect(snapshot).not.toContain(codes[0]!);
      if (fs.existsSync(controller.settingsFilePath)) {
        expect(fs.readFileSync(controller.settingsFilePath, "utf8")).not.toContain(payload.token);
      }
    }
  } finally {
    for (const controller of controllers.reverse()) await controller.dispose();
  }
  expect(remote.active.size).toBe(0);
}, 120_000);
