import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as React from "react";
import { RemoteServersManager } from "../src/host/remote-servers.ts";
import { buildManagedAcpEntries } from "../src/host/acp-sync.ts";
import { ProbedAgentInfoSchema } from "../src/typert/contract.ts";
import type { DshClientContext } from "../src/client/index.tsx";

const CLIENT_BUNDLE_PATH = path.resolve(import.meta.dirname, "../dist/client.js");

function loadClientApply(): (ctx: DshClientContext) => Promise<() => Promise<void>> {
  const source = fs.readFileSync(CLIENT_BUNDLE_PATH, "utf8");
  let applyFn: ((ctx: DshClientContext) => Promise<() => Promise<void>>) | null = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(spec: { factory: (req: (id: string) => unknown) => unknown }) {
        const mod = spec.factory((dep: string) => {
          if (dep === "react") return React;
          if (dep === "@deepseek-ai/dsh-client-ui-primitives/client") return {};
          throw new Error(`Unexpected browser require("${dep}")`);
        }) as { apply?: (ctx: DshClientContext) => Promise<() => Promise<void>> };
        applyFn = mod.apply ?? null;
      },
    },
  };
  new Function("window", source)(fakeWindow);
  if (!applyFn) throw new Error("Failed to load dist/client.js");
  return applyFn;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Borrower background remote refresh", () => {
  it("throttles, deduplicates, skips when no binary exists, and reports agent changes", async () => {
    const dshHome = makeTempDir("dsh-auto-refresh-");
    let hasBin = false;
    let ensureCalls = 0;
    let probeCalls = 0;
    let returnedAgents: Array<{
      id: string;
      name: string;
      via: "executable";
      version: string;
      agentPlacement: ("outside" | "inside")[];
      allowedModels?: string[];
    }> = [
      { id: "claude", name: "Claude Code", via: "executable" as const, version: "2.1.0", agentPlacement: ["outside" as const] },
    ];

    const fakeBin = path.join(dshHome, "fake-agent-remote.sh");
    const stateFile = path.join(dshHome, "probe-state.json");
    const countFile = path.join(dshHome, "probe-count.txt");
    fs.writeFileSync(stateFile, JSON.stringify({ host: "127.0.0.1:2222", username: "alice", hostKeyFingerprint: "SHA256:abc", agents: returnedAgents }));
    fs.writeFileSync(countFile, "");
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh\necho x >> "${countFile}"\ncat "${stateFile}"\n`,
      { mode: 0o755 },
    );

    const mgr = new RemoteServersManager({
      dshHome,
      hasExistingBinary: () => hasBin,
      ensureBinary: async () => {
        ensureCalls += 1;
        return fakeBin;
      },
      initialCards: [
        {
          id: "srv-enabled",
          name: "Enabled",
          enabled: true,
          host: "127.0.0.1",
          port: 2222,
          username: "alice",
          authMode: "identity",
          fingerprint: "SHA256:abc",
          tools: "client",
          placement: "outside",
          agents: [],
        },
        {
          id: "srv-disabled",
          name: "Disabled",
          enabled: false,
          host: "127.0.0.1",
          port: 2223,
          username: "bob",
          authMode: "password",
          tools: "client",
          placement: "outside",
          agents: [],
        },
      ],
    });

    // 1. No binary yet -> skips without calling ensureBinary
    const skippedNoBin = await mgr.refreshEnabledCards({ now: 100_000 });
    expect(skippedNoBin).toEqual({ refreshed: false, changed: false });
    expect(ensureCalls).toBe(0);

    // 2. Binary ready -> probes enabled card only and reports changed=true
    hasBin = true;
    const first = await mgr.refreshEnabledCards({ now: 100_000 });
    expect(first).toEqual({ refreshed: true, changed: true });
    probeCalls = fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
    expect(probeCalls).toBe(1);
    expect(mgr.getCard("srv-enabled")?.agents.map((a) => a.id)).toEqual(["claude"]);

    // 3. Within 5s cooldown -> skipped
    const throttled = await mgr.refreshEnabledCards({ now: 103_000 });
    expect(throttled).toEqual({ refreshed: false, changed: false });

    // 4. force: true after 2s safety floor -> probes again, unchanged -> changed=false
    const forced = await mgr.refreshEnabledCards({ force: true, now: 103_000 });
    expect(forced).toEqual({ refreshed: true, changed: false });
    probeCalls = fs.readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
    expect(probeCalls).toBe(2);

    // 5. After 5s cooldown with new agent added -> changed=true
    returnedAgents = [
      ...returnedAgents,
      { id: "codex", name: "Codex", via: "executable", version: "0.180.0", agentPlacement: ["outside"], allowedModels: ["gpt-6.2-sol", "gpt-6.3-astra"] },
    ];
    fs.writeFileSync(stateFile, JSON.stringify({ host: "127.0.0.1:2222", username: "alice", hostKeyFingerprint: "SHA256:abc", agents: returnedAgents }));
    const updated = await mgr.refreshEnabledCards({ now: 110_000 });
    expect(updated).toEqual({ refreshed: true, changed: true });
    expect(mgr.getCard("srv-enabled")?.agents.map((a) => a.id)).toEqual(["claude", "codex"]);

    // 6. Changing ONLY allowedModels on an existing agent -> changed=true (triggers DSH catalog refresh)
    returnedAgents = returnedAgents.map((a) =>
      a.id === "codex" ? { ...a, allowedModels: ["gpt-6.2-sol"] } : a,
    );
    fs.writeFileSync(stateFile, JSON.stringify({ host: "127.0.0.1:2222", username: "alice", hostKeyFingerprint: "SHA256:abc", agents: returnedAgents }));
    const modelRestricted = await mgr.refreshEnabledCards({ now: 116_000 });
    expect(modelRestricted).toEqual({ refreshed: true, changed: true });
    expect(mgr.getCard("srv-enabled")?.agents.find((a) => a.id === "codex")?.allowedModels).toEqual(["gpt-6.2-sol"]);
  });

  it("triggers background refresh on model picker open and acp-ar-* catalog errors, and restores hooks on dispose", async () => {
    const refreshCalls: Array<{ force?: boolean } | undefined> = [];
    let catalogRefreshes = 0;
    const catalogListeners = new Set<() => void>();
    let catalogSnapshot: { groups: Array<{ provider: string; error?: string }> } = { groups: [] };

    const originalPickerGroups = (groups: readonly unknown[]) => groups;
    const modelDirectories = {
      pickerGroups: originalPickerGroups,
      refreshCatalog: async () => {
        catalogRefreshes += 1;
      },
      catalogState: {
        subscribe: (fn: () => void) => {
          catalogListeners.add(fn);
          return () => catalogListeners.delete(fn);
        },
        getSnapshot: () => catalogSnapshot,
      },
    };

    const disposers: Array<() => void | Promise<void>> = [];
    const ctx: DshClientContext = {
      modelDirectories,
      remote: {
        agentRemote: {
          getState: async () => ({
            settings: {
              sandboxFeatureEnabled: false,
              localServer: {
                enabled: false,
                baseIp: "127.0.0.1",
                sshPort: 2222,
                webPort: 3000,
                exposeLocalRuntime: true,
                localTools: "client",
                preferSandboxPlacement: true,
              },
              remoteServers: [],
            },
            binary: { state: "idle", binaryPath: null, version: null, source: null, downloadedBytes: 0, totalBytes: null, percent: null, error: null },
            localServer: { running: false, pid: null, sshHost: "127.0.0.1", sshPort: 2222, webPort: 3000, sshFingerprint: null, webUrl: null, agents: [], lastError: null },
            acpAdapterInstalled: true,
            acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
            syncedEntryIds: [],
            dshRemoteHost: { installed: false, registered: false, deviceId: null, hostname: null, streamAuthorized: null },
            dshRemoteClient: { installed: false, available: false },
            networkInterfaces: [],
            sandboxCapabilities: { platform: "linux", canEnforceNoneNetwork: false, canEnforcePublicOnlyNetwork: false, backends: [] },
            sharedMembers: [],
          }),
          refreshRemoteServers: async (opts?: { force?: boolean }) => {
            refreshCalls.push(opts);
            return { refreshed: true, changed: true };
          },
        } as unknown as DshClientContext["remote"] extends { agentRemote?: infer R } ? R : never,
      },
      effect: (setup) => {
        const clean = setup();
        if (typeof clean === "function") disposers.push(clean);
      },
    };

    const applyClient = loadClientApply();
    await applyClient(ctx);

    // 1. Opening model picker triggers non-forced refresh and refreshes catalog on change
    const out = modelDirectories.pickerGroups([{ provider: "acp-ar-a-codex" }]);
    expect(out).toEqual([{ provider: "acp-ar-a-codex" }]);
    await new Promise((r) => setTimeout(r, 15));
    expect(refreshCalls).toEqual([undefined]);
    expect(catalogRefreshes).toBe(1);

    // 2. Catalog error for acp-ar-* triggers forced refresh
    catalogSnapshot = {
      groups: [{ provider: "acp-ar-a-claude", error: "Agent access revoked" }],
    };
    for (const fn of catalogListeners) fn();
    await new Promise((r) => setTimeout(r, 15));
    expect(refreshCalls).toEqual([undefined, { force: true }]);
    expect(catalogRefreshes).toBe(2);

    // 3. Dispose restores original pickerGroups and unsubscribes catalogState
    for (const fn of disposers) await fn();
    expect(modelDirectories.pickerGroups).toBe(originalPickerGroups);
    expect(catalogListeners.size).toBe(0);
  });

  it("supports DSH 0.3 directoryFor().load() + catalog.refresh() and invalidates ACP adapter probe cache via AGENT_REMOTE_MODEL_POLICY", async () => {
    // 1. ProbedAgentInfoSchema preserves allowedModels (never strips/rejects)
    const parsed = ProbedAgentInfoSchema.parse({
      id: "codex",
      name: "Codex",
      via: "executable",
      version: "0.180.0",
      agentPlacement: ["outside"],
      allowedModels: ["gpt-6.2-sol"],
    });
    expect(parsed.allowedModels).toEqual(["gpt-6.2-sol"]);

    // 2. buildManagedAcpEntries stamps AGENT_REMOTE_MODEL_POLICY when allowedModels is present
    const entriesRestricted = buildManagedAcpEntries({
      binaryPath: "/usr/local/bin/agent-remote",
      localConfig: {
        enabled: false,
        baseIp: "127.0.0.1",
        sshPort: 2222,
        webPort: 3000,
        exposeLocalRuntime: false,
        localTools: "client",
        preferSandboxPlacement: true,
      },
      localState: {
        status: "stopped",
        pid: null,
        webUrl: null,
        sshAddress: null,
        sshFingerprint: null,
        initialAdminPassword: null,
        error: null,
        agents: [],
        sandboxAvailable: false,
      },
      localDataDir: "/tmp/local",
      remoteCards: [
        {
          id: "srv-a",
          name: "A",
          enabled: true,
          host: "127.0.0.1",
          port: 2222,
          username: "alice",
          authMode: "password",
          tools: "client",
          placement: "outside",
          agents: [
            {
              id: "codex",
              name: "Codex",
              via: "executable",
              version: "0.180.0",
              agentPlacement: ["outside"],
              allowedModels: ["gpt-6.3-astra", "gpt-6.2-sol"],
            },
            {
              id: "claude",
              name: "Claude Code",
              via: "executable",
              version: "2.1.0",
              agentPlacement: ["outside"],
            },
          ],
        },
      ],
      getCardClientConfigPath: () => "/tmp/srv-a.json",
    });
    expect(entriesRestricted["ar-srv-a-codex"]?.env.AGENT_REMOTE_MODEL_POLICY).toBe(
      "gpt-6.2-sol,gpt-6.3-astra",
    );
    expect(entriesRestricted["ar-srv-a-claude"]?.env.AGENT_REMOTE_MODEL_POLICY).toBeUndefined();

    // 3. DSH 0.3 modelDirectories (only directoryFor + catalog.refresh + catalog.store)
    const refreshCalls: Array<{ force?: boolean } | undefined> = [];
    let catalogRefreshes = 0;
    const storeListeners = new Set<() => void>();
    let storeSnap: { value?: { failures?: Array<{ provider: string; error?: string }> } | null } = {
      value: { failures: [] },
    };
    const fakeDir = {
      store: {
        getSnapshot: () => ({ status: "ready" as const }),
        subscribe: () => () => {},
      },
      load: async () => ({ status: "ready" }),
    };
    const originalDirectoryFor = (_sessionId: string) => fakeDir;
    const modelDirectories = {
      directoryFor: originalDirectoryFor,
      catalog: {
        refresh: () => {
          catalogRefreshes += 1;
        },
        store: {
          subscribe: (fn: () => void) => {
            storeListeners.add(fn);
            return () => storeListeners.delete(fn);
          },
          getSnapshot: () => storeSnap,
        },
      },
    };
    const disposers: Array<() => void | Promise<void>> = [];
    const ctx: DshClientContext = {
      modelDirectories,
      remote: {
        agentRemote: {
          getState: async () => ({
            settings: {
              sandboxFeatureEnabled: false,
              localServer: {
                enabled: false,
                baseIp: "127.0.0.1",
                sshPort: 2222,
                webPort: 3000,
                exposeLocalRuntime: false,
                localTools: "client",
                preferSandboxPlacement: true,
              },
              remoteServers: [],
            },
            binary: { state: "idle", binaryPath: null, version: null, source: null, downloadedBytes: 0, totalBytes: null, percent: null, error: null },
            localServer: { running: false, pid: null, sshHost: "127.0.0.1", sshPort: 2222, webPort: 3000, sshFingerprint: null, webUrl: null, agents: [], lastError: null },
            acpAdapterInstalled: true,
            acpAdapterRecommendedSpec: "@zaimokuza/dsh-acp-adapter",
            syncedEntryIds: [],
            dshRemoteHost: { installed: false, registered: false, deviceId: null, hostname: null, streamAuthorized: null },
            dshRemoteClient: { installed: false, available: false },
            networkInterfaces: [],
            sandboxCapabilities: { platform: "linux", canEnforceNoneNetwork: false, canEnforcePublicOnlyNetwork: false, backends: [] },
            sharedMembers: [],
          }),
          refreshRemoteServers: async (opts?: { force?: boolean }) => {
            refreshCalls.push(opts);
            return { refreshed: true, changed: true };
          },
        } as unknown as DshClientContext["remote"] extends { agentRemote?: infer R } ? R : never,
      },
      effect: (setup) => {
        const clean = setup();
        if (typeof clean === "function") disposers.push(clean);
      },
    };

    const applyClient = loadClientApply();
    await applyClient(ctx);

    const dir = modelDirectories.directoryFor("sess-1");
    await dir.load?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(refreshCalls).toEqual([undefined]);
    expect(catalogRefreshes).toBe(1);

    storeSnap = { value: { failures: [{ provider: "acp-ar-srv-a-codex", error: "ACP_CONFIG_UNSUPPORTED" }] } };
    for (const fn of storeListeners) fn();
    await new Promise((r) => setTimeout(r, 15));
    expect(refreshCalls).toEqual([undefined, { force: true }]);
    expect(catalogRefreshes).toBe(2);

    for (const fn of disposers) await fn();
    expect(modelDirectories.directoryFor).toBe(originalDirectoryFor);
    expect(storeListeners.size).toBe(0);
  });
});
