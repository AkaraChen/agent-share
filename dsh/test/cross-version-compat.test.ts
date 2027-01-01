import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_NAMESPACE,
  DEFAULT_BINARY_VERSION,
  DEFAULT_LOCAL_SERVER_CONFIG,
  LocalMembersManager,
  createAgentRemotePlugin,
  getCachedBinaryPath,
  getPluginSettingsFilePath,
  hasAnyCachedBinary,
  mapPlatformAssetName,
  type CordisEntryLike,
  type DshPluginContext,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSettings(dshHome: string, data: Record<string, unknown>): void {
  const filePath = getPluginSettingsFilePath(dshHome);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function writeFakeCachedBinary(
  dshHome: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const binPath = getCachedBinaryPath(dshHome, version, platform);
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  return binPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Cross-version & in-place upgrade compatibility", () => {
  it("auto-upgrades older SemVer and 'latest' binaryVersion values while preserving custom binaryPath and newer pins", async () => {
    for (const oldVersion of ["0.2.4", "0.2.3", "0.2.2", "0.2.1", "0.2.0", "latest"]) {
      const dshHome = createTempDir("dsh-xver-ver-");
      writeSettings(dshHome, {
        binaryVersion: oldVersion,
        sandboxFeatureEnabled: false,
        localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
        remoteServers: [],
      });
      const plugin = await createAgentRemotePlugin(
        { dshHomePath: () => dshHome },
        { dshHome, env: {}, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [] },
      );
      try {
        const snap = await plugin.init();
        expect(snap.settings.binaryVersion).toBe(DEFAULT_BINARY_VERSION);
        expect(snap.binary.version).toBe(DEFAULT_BINARY_VERSION);
      } finally {
        await plugin.dispose();
      }
    }

    // Custom binaryPath preserves explicit binaryVersion
    const customHome = createTempDir("dsh-xver-custom-");
    const customBin = path.join(customHome, "my-agent-remote");
    fs.writeFileSync(customBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeSettings(customHome, {
      binaryPath: customBin,
      binaryVersion: "0.2.1",
      sandboxFeatureEnabled: false,
      localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
      remoteServers: [],
    });
    const customPlugin = await createAgentRemotePlugin(
      { dshHomePath: () => customHome },
      { dshHome: customHome, env: {}, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [] },
    );
    try {
      const snap = await customPlugin.init();
      expect(snap.settings.binaryVersion).toBe("0.2.1");
      expect(snap.settings.binaryPath).toBe(customBin);
    } finally {
      await customPlugin.dispose();
    }

    // Newer pinned version (9.9.9) must not be downgraded
    const newerHome = createTempDir("dsh-xver-newer-");
    writeSettings(newerHome, {
      binaryVersion: "9.9.9",
      sandboxFeatureEnabled: false,
      localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG },
      remoteServers: [],
    });
    const newerPlugin = await createAgentRemotePlugin(
      { dshHomePath: () => newerHome },
      { dshHome: newerHome, env: {}, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [] },
    );
    try {
      const snap = await newerPlugin.init();
      expect(snap.settings.binaryVersion).toBe("9.9.9");
    } finally {
      await newerPlugin.dispose();
    }
  });

  it("upgrades cached runtimes for enabled local Agents but ignores the retired sandbox flag", async () => {
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const fakeAgentsJson = JSON.stringify({
      agents: [
        {
          id: "claude",
          name: "Claude Code",
          installed: true,
          via: "executable",
          version: "2.1.0",
          agentPlacement: ["outside"],
        },
      ],
      sandbox: {
        canEnforceNoneNetwork: true,
        canEnforcePublicOnlyNetwork: false,
        backends: [{ backend: "bubblewrap" }],
        publicOnlyUnavailableReason: null,
      },
    });
    const fakeBin = Buffer.from(
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${DEFAULT_BINARY_VERSION}; exit 0; fi\nif [ "$1" = "agents" ]; then printf '%s\\n' '${fakeAgentsJson}'; exit 0; fi\nif [ "$1" = "probe" ]; then printf '%s\\n' '{"canEnforceNoneNetwork":true,"canEnforcePublicOnlyNetwork":false,"backends":[{"backend":"bubblewrap"}],"publicOnlyUnavailableReason":null}'; exit 0; fi\nexit 0\n`,
    );
    const fakeHash = createHash("sha256").update(fakeBin).digest("hex");

    const makeMockFetch = (calls: string[]) =>
      (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(url);
        if (url.endsWith("/SHA256SUMS")) {
          return new Response(`${fakeHash}  ${assetName}\n`, { status: 200 });
        }
        if (url.endsWith(`/${assetName}`)) {
          return new Response(fakeBin, {
            status: 200,
            headers: { "content-length": String(fakeBin.byteLength) },
          });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;

    // 1. No cached binary: never start a download on a fresh install.
    const freshHome = createTempDir("dsh-xver-fresh-");
    expect(hasAnyCachedBinary(freshHome)).toBe(false);
    writeSettings(freshHome, {
      sandboxFeatureEnabled: true,
      localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, exposeLocalRuntime: true, enabledLocalAgents: ["claude"] },
      remoteServers: [],
    });
    const freshCalls: string[] = [];
    const freshPlugin = await createAgentRemotePlugin(
      { dshHomePath: () => freshHome },
      { dshHome: freshHome, env: {}, fetchImpl: makeMockFetch(freshCalls), dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [] },
    );
    try {
      const snap = await freshPlugin.init();
      expect(snap.binary.state).toBe("idle");
      expect(freshCalls).toEqual([]);
    } finally {
      await freshPlugin.dispose();
    }

    // 2. Upgrading user with cached 0.2.1 binary + exposeLocalRuntime: true -> auto-downloads new version and preserves ar-local-claude
    const upgradeHome = createTempDir("dsh-xver-upgrade-");
    writeFakeCachedBinary(upgradeHome, "0.2.1");
    expect(hasAnyCachedBinary(upgradeHome)).toBe(true);
    writeSettings(upgradeHome, {
      binaryVersion: "0.2.1",
      sandboxFeatureEnabled: true,
      localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, exposeLocalRuntime: true, enabledLocalAgents: ["claude"] },
      remoteServers: [],
    });
    const acpConfig: Record<string, unknown> = { agents: {} };
    const acpEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: {
        id: ACP_ADAPTER_NAMESPACE,
        name: "@zaimokuza/dsh-acp-adapter",
        config: acpConfig,
      },
    };
    const ctx: DshPluginContext = {
      dshHomePath: () => upgradeHome,
      configEditor: {
        entries: () => [acpEntry],
        async edit(_entry, updater) {
          const next = updater((acpEntry.options.config ?? {}) as never);
          acpEntry.options.config = next as Record<string, unknown>;
        },
        async editRow(_entry, updater) {
          const next = updater((acpEntry.options.config ?? {}) as never);
          acpEntry.options.config = next as Record<string, unknown>;
        },
      },
    };
    const upgradeCalls: string[] = [];
    const upgradePlugin = await createAgentRemotePlugin(ctx, {
      dshHome: upgradeHome,
      env: {},
      fetchImpl: makeMockFetch(upgradeCalls),
      dshRuntimeVersion: null,
      detectNetworkInterfacesFn: async () => [],
    });
    try {
      const snap = await upgradePlugin.init();
      expect(snap.binary.state).toBe("ready");
      expect(snap.binary.version).toBe(DEFAULT_BINARY_VERSION);
      expect(upgradeCalls.some((u) => u.endsWith(`/${assetName}`))).toBe(true);
      expect(snap.syncedEntryIds).toContain("ar-local-claude");
      const command = getCachedBinaryPath(upgradeHome, "current");
      expect(acpEntry.options.config).toMatchObject({
        agents: { "ar-local-claude": { command } },
      });
      expect(fs.realpathSync(command)).toBe(fs.realpathSync(snap.binary.binaryPath!));
    } finally {
      await upgradePlugin.dispose();
    }

    // 3. An old sandbox preference alone cannot trigger a download or reactivate tools.
    const sandboxHome = createTempDir("dsh-xver-sandbox-");
    const cached = writeFakeCachedBinary(sandboxHome, DEFAULT_BINARY_VERSION);
    const started = path.join(sandboxHome, "started");
    fs.writeFileSync(cached, `#!/bin/sh\ntouch "${started}"\necho ${DEFAULT_BINARY_VERSION}\n`);
    const vault = new Map([["AGENT_REMOTE_PASSWORD_LAB", "vault-fixture"]]);
    const agent = {
      id: "codex", name: "Codex", version: "1", via: "executable" as const, allowedModels: ["model-a"],
    };
    writeSettings(sandboxHome, {
      binaryVersion: "0.2.1",
      sandboxFeatureEnabled: true,
      localServer: {
        ...DEFAULT_LOCAL_SERVER_CONFIG, sshPort: 2323, preferSandboxPlacement: true, localTools: "sandbox",
      },
      remoteServers: [{
        id: "lab", name: "Office", enabled: false, host: "lab.invalid:2222", username: "alice",
        authMode: "password", fingerprint: "SHA256:fixture", tools: "sandbox", placement: "inside",
        agents: [{ ...agent, agentPlacement: ["outside", "inside"] }],
      }],
    });
    const legacyPath = path.join(sandboxHome, "agent-remote", "session-sandboxes.json");
    const legacyData = JSON.stringify({ "sess-upgrade": { enabled: true } });
    fs.writeFileSync(legacyPath, legacyData);
    const sandboxCalls: string[] = [];
    const sandboxPlugin = await createAgentRemotePlugin(
      {
        dshHomePath: () => sandboxHome,
        credentials: {
          async get(ref) { return vault.get(ref); },
          async set(ref, value) { vault.set(ref, value); },
          async unset(ref) { vault.delete(ref); },
        },
      },
      { dshHome: sandboxHome, env: { AGENT_REMOTE_BIN: cached }, fetchImpl: makeMockFetch(sandboxCalls), dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [] },
    );
    try {
      const snap = await sandboxPlugin.init();
      expect(snap.binary.state).toBe("idle");
      expect(snap.settings).not.toHaveProperty("sandboxFeatureEnabled");
      expect(snap.settings.localServer.sshPort).toBe(2323);
      expect(JSON.stringify(snap)).not.toMatch(/sandbox|placement|localTools/i);
      expect(snap.settings.remoteServers[0]?.agents).toEqual([agent]);
      await sandboxPlugin.rpc.updateLocalServer({ sshPort: 2324 });
      const saved = JSON.parse(fs.readFileSync(getPluginSettingsFilePath(sandboxHome), "utf8"));
      expect(saved).not.toHaveProperty("sandboxFeatureEnabled");
      expect(saved.localServer.sshPort).toBe(2324);
      expect(saved.remoteServers[0]).toMatchObject({ fingerprint: "SHA256:fixture", agents: [agent] });
      expect(JSON.stringify(saved)).not.toMatch(/sandbox|placement|localTools|vault-fixture/i);
      expect(vault.get("AGENT_REMOTE_PASSWORD_LAB")).toBe("vault-fixture");
      expect(fs.existsSync(started)).toBe(false);
      expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyData);
      expect(sandboxCalls).toEqual([]);
    } finally {
      await sandboxPlugin.dispose();
    }
  });

  it.each(["binaryPath", "AGENT_REMOTE_BIN"])("checks %s before registering local or remote providers and recovers on replacement", async (source) => {
    const dshHome = createTempDir("dsh-xver-runtime-");
    const file = path.join(dshHome, "my-cli");
    const log = path.join(dshHome, "calls");
    const agent = { id: "claude", name: "Claude", via: "executable", version: "2.1.0" } as const;
    const install = (version: string, dest = file) => {
      // Old CLIs also accept the catalog command. Only --version distinguishes them.
      fs.writeFileSync(dest + ".new", `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi
printf '%s\\n' '${JSON.stringify({ agents: [agent] })}'
`, { mode: 0o755 });
      fs.renameSync(dest + ".new", dest);
    };
    install("0.2.2");
    const localServer = {
      ...DEFAULT_LOCAL_SERVER_CONFIG, exposeLocalRuntime: true, enabledLocalAgents: ["claude"],
    };
    const remote = {
      id: "lab", name: "Lab", enabled: true, host: "lab.invalid:2222", username: "alice",
      authMode: "password", agents: [agent],
    };
    writeSettings(dshHome, {
      ...(source === "binaryPath" ? { binaryPath: file } : {}),
      localServer, remoteServers: [remote],
    });
    const adapter: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: { name: "@zaimokuza/dsh-acp-adapter", config: { agents: {} } },
    };
    const providers = new Set<string>();
    const ctx: DshPluginContext = {
      configEditor: {
        entries: () => [adapter],
        edit(entry, update) {
          entry.options.config = update(entry.options.config as never) as Record<string, unknown>;
        },
      },
      subagents: {
        registerProvider(provider) {
          providers.add(provider.name);
          return () => { providers.delete(provider.name); };
        },
      },
    };
    let downloads = 0;
    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome, env: source === "AGENT_REMOTE_BIN" ? { AGENT_REMOTE_BIN: file } : {},
      fetchImpl: new Proxy(fetch, {
        apply() { downloads++; throw new Error("Unexpected download"); },
      }),
      dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [],
    });
    const entries = () => adapter.options.config!.agents as Record<string, { command: string; args: string[] }>;
    const expectEntries = (ids: string[]) => {
      expect(Object.keys(entries()).sort()).toEqual(ids);
      expect([...providers].sort()).toEqual(ids);
      expect(plugin.acpSync.getSyncedEntryIds().sort()).toEqual(ids);
    };
    try {
      const first = await plugin.init();
      expect(first.binary).toMatchObject({ state: "error", version: "0.2.2", binaryPath: null });
      expect(first.binary.error).toContain(source);
      expect(first.binary.error).toContain("Upgrade to 0.3.0");
      expect(first.settings.remoteServers[0]?.agents).toEqual([agent]);
      expect(first.settings.localServer.enabledLocalAgents).toEqual(["claude"]);
      expect(plugin.binaryManager.resolveExistingBinaryPath()).toBeNull();
      expectEntries([]);
      await plugin.syncNow();
      expectEntries([]);
      expect(fs.readFileSync(log, "utf8")).toBe("--version\n");

      install("v0.3.0");
      const ready = await plugin.rpc.ensureBinary();
      expect(ready.binary).toMatchObject({ state: "ready", version: "0.3.0", binaryPath: file });
      const ids = ["ar-lab-claude", "ar-local-claude"];
      expectEntries(ids);
      for (const id of ids) {
        expect(entries()[id]?.args).toContain("borrower");
        expect(entries()[id]?.command).toBe(file);
      }

      install("0.2.3"); // Maintenance release without the managed workspace interface.
      expect(plugin.binaryManager.resolveExistingBinaryPath()).toBeNull();
      await expect(plugin.rpc.ensureBinary()).rejects.toThrow("Upgrade");
      expectEntries([]);
      const replacement = path.join(dshHome, "compatible");
      install(DEFAULT_BINARY_VERSION, replacement);
      const restored = await plugin.rpc.setBinaryPath(replacement);
      expect(restored.binary.version).toBe(DEFAULT_BINARY_VERSION);
      expectEntries(ids);
      expect(entries()["ar-local-claude"]?.command).toBe(replacement);
      expect((await plugin.rpc.setBinaryPath(file)).binary.state).toBe("error");
      expectEntries([]);
      const saved = JSON.parse(fs.readFileSync(getPluginSettingsFilePath(dshHome), "utf8"));
      expect(saved).toMatchObject({ binaryPath: file, localServer, remoteServers: [remote] });
      expect(downloads).toBe(0);
    } finally {
      await plugin.dispose();
    }
  });

  it("checks a pre-0006 server before any restricted member write and preserves existing permissions", async () => {
    const users = new Map<
      string,
      { id: string; username: string; role: string; banned: boolean; disabledAgents: string[] }
    >([
      ["u1", { id: "u1", username: "alice", role: "user", banned: false, disabledAgents: ["codex"] }],
    ]);
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let supportsOnRead = false;
    let nextId = 2;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });

      if (method === "GET" && url.pathname === "/api/admin/users") {
        // v0.2.2 omits allowedModels completely
        const rows = [...users.values()].map((u) => supportsOnRead ? { ...u, allowedModels: {} } : u);
        return Response.json({ users: rows });
      }
      if (method === "POST" && url.pathname === "/api/admin/users") {
        const id = `u${nextId++}`;
        const created = {
          id,
          username: String(body.username),
          role: "user",
          banned: false,
          disabledAgents: Array.isArray(body.disabledAgents) ? body.disabledAgents : [],
        };
        users.set(id, created);
        // Simulate Zod stripping unknown `allowedModels`
        return new Response(JSON.stringify({ user: created }), { status: 201 });
      }
      const delMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(url.pathname);
      if (method === "DELETE" && delMatch) {
        users.delete(decodeURIComponent(delMatch[1]!));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const putMatch = /^\/api\/admin\/users\/([^/]+)\/disabled-agents$/.exec(url.pathname);
      if (method === "PUT" && putMatch) {
        if (!Array.isArray(body?.disabledAgents)) {
          return new Response(JSON.stringify({ error: "disabledAgents is required" }), { status: 400 });
        }
        const target = users.get(decodeURIComponent(putMatch[1]!));
        if (!target) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        target.disabledAgents = body.disabledAgents;
        return new Response(JSON.stringify({ user: target }), { status: 200 });
      }
      const banMatch = /^\/api\/admin\/users\/([^/]+)\/ban$/.exec(url.pathname);
      if (method === "PATCH" && banMatch) {
        const target = users.get(decodeURIComponent(banMatch[1]!));
        if (!target) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        target.banned = Boolean(body.banned);
        return new Response(JSON.stringify({ user: target }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    }) as typeof fetch;

    const manager = new LocalMembersManager({
      getWebPort: () => 3000,
      getControlToken: () => "tok-test",
      fetchImpl: mockFetch,
    });

    // Normal list / create (no allowedModels) / ban / toggle without allowedModels succeed
    const initial = await manager.listMembers();
    expect(initial).toHaveLength(1);
    expect(initial[0]?.username).toBe("alice");

    const afterCreateOk = await manager.createMember({ username: "carol", disabledAgents: [] });
    expect(afterCreateOk.some((m) => m.username === "carol")).toBe(true);

    const afterBan = await manager.updateMember({ userId: "u1", enabled: false });
    expect(afterBan.find((m) => m.id === "u1")?.banned).toBe(true);

    // Re-enabling Codex with a model restriction must not grant unrestricted access on 0.2.2.
    const before = calls.length;
    await expect(manager.updateMember({
      userId: "u1", disabledAgents: [], allowedModels: { codex: ["astra"] }, enabled: true,
    })).rejects.toThrow(/outdated.*model restrictions/i);
    expect(users.get("u1")).toMatchObject({ banned: true, disabledAgents: ["codex"] });
    await expect(
      manager.updateMember({ userId: "u1", allowedModels: { claude: ["claude-sonnet-5-6"] } }),
    ).rejects.toThrow(/outdated.*model restrictions/i);
    await expect(manager.createMember({
      username: "dave", disabledAgents: [], allowedModels: { codex: ["astra"] },
    })).rejects.toThrow(/outdated.*model restrictions/i);
    expect(calls.slice(before).every((c) => c.method === "GET")).toBe(true);

    // Keep the post-write rollback if a server reports support and then strips the field.
    supportsOnRead = true;
    await expect(
      manager.createMember({
        username: "dave",
        disabledAgents: [],
        allowedModels: { claude: ["claude-sonnet-5-6"] },
      }),
    ).rejects.toThrow(/outdated.*model restrictions/i);
    expect([...users.values()].some((u) => u.username === "dave")).toBe(false);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/admin/users/u3")).toBe(true);

    // Updating only disabledAgents continues to work smoothly on v0.2.2
    supportsOnRead = false;
    const afterDisabled = await manager.updateMember({ userId: "u1", disabledAgents: ["dsh"] });
    expect(afterDisabled.find((m) => m.id === "u1")?.disabledAgents).toEqual(["dsh"]);
  });
});
