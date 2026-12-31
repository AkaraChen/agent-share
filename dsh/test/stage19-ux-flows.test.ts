import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ACP_ADAPTER_PACKAGE,
  DEFAULT_LOCAL_SERVER_CONFIG,
  NPMMIRROR_REGISTRY_ACP_URL,
  NPM_REGISTRY_ACP_URL,
  clearAcpAdapterVersionCache,
  createAgentRemoteManageTool,
  createAgentRemotePlugin,
  getSharedMemberSecretCredentialKey,
  resolveRecommendedAcpAdapterSpec,
  parseSemver,
  satisfiesSemverRange,
  type DshPluginContext,
} from "../src/index.ts";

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
        srv.close(() => reject(new Error("Failed to get free port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

afterEach(() => {
  clearAcpAdapterVersionCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Agent Share registration", () => {
  it("starts without a runtime download or installing DSH sandbox tools and commands", async () => {
    const dshHome = createTempDir("dsh-share-only-");
    const tools: string[] = [];
    const commands: string[] = [];
    const ctx = {
      dshHomePath: () => dshHome,
      tools: { register(tool: { name: string }) { tools.push(tool.name); } },
      commands: { register(command: { name: string }) { commands.push(command.name); } },
    };
    const calls: string[] = [];
    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome, env: {}, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [],
      fetchImpl: (async (input: string) => {
        calls.push(String(input));
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });
    try {
      const snap = await plugin.init();
      expect(snap.settings.localServer.exposeLocalRuntime).toBe(false);
      expect(snap.binary.state).toBe("idle");
      expect(calls).toEqual([]);
      expect(commands).toEqual([]);
      expect(tools).toEqual(["agent_remote_manage"]);
      expect(Object.keys(plugin.rpc).filter(name => /sandbox/i.test(name))).toEqual([]);
    } finally {
      await plugin.dispose();
    }
  });
});

describe("Stage 19 Path 2: ACP adapter exact version matching & installAcpAdapter spec forwarding", () => {
  it("applies npm range semantics, keeps short legacy pins and rejects malformed versions", () => {
    expect(parseSemver("v0.2")?.version).toBe("0.2.0");
    expect(parseSemver("0.3.0-rc.01")).toBeNull();
    expect(parseSemver("unknown 0.3.0")).toBeNull();
    expect(satisfiesSemverRange("0.3.2", "0.3.0 - 0.3.5 || ^0.4.0")).toBe(true);
    expect(satisfiesSemverRange("0.3.0-rc.2", "*")).toBe(false);
    expect(satisfiesSemverRange("0.3.2", "")).toBe(false);
  });

  it("selects highest SemVer matching engines.dsh for 0.3.0-rc.4, falls back to npmmirror, and falls back safely on no match or error", async () => {
    expect(satisfiesSemverRange("0.3.0-rc.4", "0.3.0-rc.4")).toBe(true);
    expect(satisfiesSemverRange("0.3.0-rc.4", ">=0.3.0-rc.1 <0.3.0-rc.5")).toBe(true);
    expect(satisfiesSemverRange("0.3.0-rc.4", "0.3.0-rc.5")).toBe(false);
    expect(satisfiesSemverRange("0.3.0-rc.4", ">=0.3.0")).toBe(false);

    const mockRegistryDoc = {
      versions: {
        "0.3.0-rc.4.2": { engines: { dsh: "0.3.0-rc.4" } },
        "0.3.0-rc.4.6": { engines: { dsh: "^0.3.0-rc.4" } },
        "0.3.0-rc.4.5": { engines: { dsh: "0.3.0-rc.4" } },
        "0.3.0-rc.5.0": { engines: { dsh: "0.3.0-rc.5" } },
        "0.2.9": { engines: { dsh: "^0.2.0" } },
      },
    };

    const requestedUrls: string[] = [];
    const primarySpec = await resolveRecommendedAcpAdapterSpec({
      dshRuntimeVersion: "0.3.0-rc.4",
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        return new Response(JSON.stringify(mockRegistryDoc), { status: 200 });
      }) as typeof fetch,
    });
    expect(requestedUrls).toEqual([NPM_REGISTRY_ACP_URL]);
    expect(primarySpec).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");

    // Fallback to npmmirror when npmjs fails
    const mirrorUrls: string[] = [];
    const mirrorSpec = await resolveRecommendedAcpAdapterSpec({
      dshRuntimeVersion: "0.3.0-rc.4",
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        mirrorUrls.push(url);
        if (url === NPM_REGISTRY_ACP_URL) {
          throw new Error("network timeout");
        }
        return new Response(JSON.stringify(mockRegistryDoc), { status: 200 });
      }) as typeof fetch,
    });
    expect(mirrorUrls).toEqual([NPM_REGISTRY_ACP_URL, NPMMIRROR_REGISTRY_ACP_URL]);
    expect(mirrorSpec).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");

    // No matching version -> safe fallback to bare package name
    const unmatchedSpec = await resolveRecommendedAcpAdapterSpec({
      dshRuntimeVersion: "9.9.9",
      fetchImpl: (async () =>
        new Response(JSON.stringify(mockRegistryDoc), { status: 200 })) as unknown as typeof fetch,
    });
    expect(unmatchedSpec).toBe(ACP_ADAPTER_PACKAGE);

    // All registries fail -> safe fallback
    const failedSpec = await resolveRecommendedAcpAdapterSpec({
      dshRuntimeVersion: "0.3.0-rc.4",
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(failedSpec).toBe(ACP_ADAPTER_PACKAGE);

    // installAcpAdapter() passes exact spec to pluginManager.installBundle(spec)
    const dshHome = createTempDir("dsh-stage19-p2-");
    const installedSpecs: string[] = [];
    const plugin = await createAgentRemotePlugin(
      {
        dshHomePath: () => dshHome,
        pluginManager: {
          async installBundle(spec: string) {
            installedSpecs.push(spec);
          },
        },
      },
      {
        dshHome,
        env: {},
        dshRuntimeVersion: "0.3.0-rc.4",
        acpRegistryFetchImpl: (async () =>
          new Response(JSON.stringify(mockRegistryDoc), { status: 200 })) as unknown as typeof fetch,
        detectNetworkInterfacesFn: async () => [],
      },
    );
    try {
      const snap = await plugin.init();
      expect(snap.acpAdapterRecommendedSpec).toBe("@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6");
      await plugin.rpc.installAcpAdapter();
      expect(installedSpecs).toEqual(["@zaimokuza/dsh-acp-adapter@0.3.0-rc.4.6"]);
    } finally {
      await plugin.dispose();
    }
  });
});

describe("Stage 19 Path 3: Loopback web-host, sharedMembers CRUD, and skill redaction", () => {
  it("binds web strictly to 127.0.0.1, runs sharedMembers CRUD + secret rotation + admin rejection, and redacts secrets in agent_remote_manage", async () => {
    expect(fs.existsSync(COMPILED_BIN)).toBe(true);

    const dshHome = createTempDir("dsh-stage19-p3-");
    const sshPort = await getFreePort();
    const webPort = await getFreePort();
    const creds = new Map<string, string>();

    const ctx: DshPluginContext = {
      dshHomePath: () => dshHome,
      credentials: {
        async resolve(ref) {
          const val = creds.get(ref);
          return val !== undefined ? { value: val } : undefined;
        },
        async set(ref, value) {
          creds.set(ref, value);
        },
        async unset(ref) {
          creds.delete(ref);
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome,
      env: {},
      dshRuntimeVersion: null,
      detectNetworkInterfacesFn: async () => [],
      initialConfig: {
        binaryPath: COMPILED_BIN,
        localServer: {
          enabled: true,
          configured: true,
          baseIp: "0.0.0.0",
          sshPort,
          webPort,
          exposeLocalRuntime: false,
        },
      },
      autoStart: true,
    });

    try {
      const snap = await plugin.rpc.getState();
      expect(snap.localServer.status).toBe("running");
      // Web control plane MUST bind strictly to 127.0.0.1 even when baseIp is 0.0.0.0
      expect(snap.localServer.webUrl).toBe(`http://127.0.0.1:${webPort}`);
      expect(snap.localServer.sshAddress).toBe(`0.0.0.0:${sshPort}`);
      expect(snap.sharedMembers).toEqual([]);

      // Reject "admin" (case-insensitive) and invalid usernames
      await expect(
        plugin.rpc.createSharedMember({ username: "admin" }),
      ).rejects.toThrow(/admin/i);
      await expect(
        plugin.rpc.createSharedMember({ username: "ADMIN" }),
      ).rejects.toThrow(/admin/i);
      await expect(
        plugin.rpc.createSharedMember({ username: "a" }),
      ).rejects.toThrow(/2-32/);

      // Create shared member "alice"
      const createdSnap = await plugin.rpc.createSharedMember({
        username: "alice",
        disabledAgents: ["codex"],
        allowedModels: { "test-agent": ["astra"] },
      });
      expect(createdSnap.sharedMembers).toHaveLength(1);
      const alice = createdSnap.sharedMembers[0]!;
      expect(alice.username).toBe("alice");
      expect(alice.banned).toBe(false);
      expect(alice.disabledAgents).toEqual(["codex"]);
      expect(alice.allowedModels).toEqual({ "test-agent": ["astra"] });
      expect(await plugin.rpc.listLocalAgentModels("test-agent")).toEqual([]);
      const modelsOnly = await plugin.rpc.updateSharedMember({
        userId: alice.id, allowedModels: { "test-agent": ["sol"] },
      });
      expect(modelsOnly.sharedMembers[0]?.disabledAgents).toEqual(["codex"]);
      expect(alice.shareSecret).toBeTruthy();
      expect(alice.shareSecret!.length).toBe(24);

      const credKey = getSharedMemberSecretCredentialKey(alice.id);
      expect(credKey).toMatch(/^[A-Z_][A-Z0-9_]*$/);
      expect(creds.get(credKey)).toBe(alice.shareSecret!);

      // Update disabledAgents, disable (ban), and rotate secret
      const updatedSnap = await plugin.rpc.updateSharedMember({
        userId: alice.id,
        disabledAgents: ["claude"],
        enabled: false,
        rotateSecret: true,
      });
      const updatedAlice = updatedSnap.sharedMembers[0]!;
      expect(updatedAlice.banned).toBe(true);
      expect(updatedAlice.disabledAgents).toEqual(["claude"]);
      expect(updatedAlice.allowedModels).toEqual({ "test-agent": ["sol"] });
      expect(updatedAlice.shareSecret).toBeTruthy();
      expect(updatedAlice.shareSecret).not.toBe(alice.shareSecret);
      expect(creds.get(credKey)).toBe(updatedAlice.shareSecret!);

      // agent_remote_manage tool strictly redacts shareSecret and ignores passwords in import_uri
      const tool = createAgentRemoteManageTool(plugin.rpc);
      const statusOut = await tool.execute({ action: "status" });
      expect(statusOut.isError).toBeUndefined();
      expect(statusOut.text).not.toContain(updatedAlice.shareSecret!);
      expect(statusOut.text).toContain("hasShareSecret");

      const importOut = await tool.execute({
        action: "import_uri",
        uri: "agent-remote://bob:secretShouldNotBeSaved@192.168.1.50:2222?fp=SHA256:fp999",
      });
      expect(importOut.isError).toBeUndefined();
      expect(importOut.text).not.toContain("secretShouldNotBeSaved");
      expect([...creds.values()]).not.toContain("secretShouldNotBeSaved");

      // Delete shared member -> removed from SQLite and ctx.credentials
      const deletedSnap = await plugin.rpc.deleteSharedMember(alice.id);
      expect(deletedSnap.sharedMembers).toEqual([]);
      expect(creds.has(credKey)).toBe(false);

      // Device member with SQLite username=NULL must appear in sharedMembers with isDevice=true
      // and pass strict Typert PluginStateSnapshotSchema validation
      const { LocalMembersManager } = await import("../src/host/local-members.ts");
      const { PluginStateSnapshotSchema } = await import("../src/typert/contract.ts");
      const devMembers = new LocalMembersManager({
        getWebPort: () => webPort,
        getControlToken: () => "tok",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              users: [
                {
                  id: "dsh-aabbccddeeff00112233445566778899",
                  username: null,
                  name: "DSH aabbccddeeff",
                  role: "user",
                  banned: false,
                  disabledAgents: ["codex"],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      });
      const devList = await devMembers.listMembers();
      expect(devList).toEqual([
        {
          id: "dsh-aabbccddeeff00112233445566778899",
          username: "DSH aabbccddeeff",
          isDevice: true,
          banned: false,
          disabledAgents: ["codex"],
          allowedModels: {},
          shareSecret: null,
        },
      ]);
      const parsedSnap = PluginStateSnapshotSchema.parse({
        ...deletedSnap,
        sharedMembers: devList,
      });
      expect(parsedSnap.sharedMembers[0]?.isDevice).toBe(true);
    } finally {
      await plugin.dispose();
    }
  }, 30_000);
});
