import { DEFAULT_BINARY_VERSION } from "../src/shared/types.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ACP_ADAPTER_NAMESPACE,
  ACP_ADAPTER_PACKAGE,
  AcpAdapterSynchronizer,
  LocalServerManager,
  DEFAULT_LOCAL_SERVER_CONFIG,
  createAgentRemotePlugin,
  detectAcpAdapterInstalled,
  mapPlatformAssetName,
  type CordisEntryLike,
  type DshPluginContext,
  type ProbedAgentInfo,
  type SubagentProvider,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeOarBinary(
  dir: string,
  options: {
    filename?: string;
    logFile: string;
    probeOutput?: Record<string, unknown>;
    agents?: ProbedAgentInfo[];
  },
): string {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, options.filename ?? "agent-remote");
  const probeJson = JSON.stringify(
    options.probeOutput ?? {
      canEnforceNoneNetwork: true,
      canEnforcePublicOnlyNetwork: false,
      backends: [{ backend: "bubblewrap" }],
      publicOnlyUnavailableReason: null,
    },
  );
  const agentsJson = JSON.stringify({
    agents: options.agents ?? [
      {
        id: "dsh",
        name: "DSH",
        installed: true,
        via: "executable",
        version: "0.3.0",
        agentPlacement: ["outside"],
      },
      {
        id: "claude",
        name: "Claude Code",
        installed: true,
        via: "executable",
        version: "2.1.0",
        agentPlacement: ["inside", "outside"],
      },
      {
        id: "codex",
        name: "Codex",
        installed: true,
        via: "executable",
        version: "1.4.0",
        agentPlacement: ["inside", "outside"],
      },
    ],
    sandbox: {
      canEnforceNoneNetwork: true,
      canEnforcePublicOnlyNetwork: false,
      backends: [{ backend: "bubblewrap" }],
      publicOnlyUnavailableReason: null,
    },
  });

  const script = `#!/bin/sh
echo "$*" >> ${JSON.stringify(options.logFile)}
if [ "$1" = "probe" ]; then
  printf '%s\n' '${probeJson}'
  exit 0
fi
if [ "$1" = "agents" ]; then
  printf '%s\n' '${agentsJson}'
  exit 0
fi
exit 1
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function readLogLines(logFile: string): string[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("On-demand local OAR agent scan, per-agent toggles, and thorough cleanup", () => {
  it("shows DSH in the member permissions catalog for both sharing transports", async () => {
    const dir = createTempDir("dsh-share-catalog-");
    const bin = createFakeOarBinary(dir, { logFile: path.join(dir, "calls") });
    for (const config of [{ enabled: true }, { remoteEnabled: true }]) {
      const manager = new LocalServerManager({
        dshHome: dir,
        ensureBinary: async () => bin,
        config,
      });
      await manager.probeLocalAgents();
      expect(manager.getState().agents.map((a) => a.id)).toEqual(["dsh", "claude", "codex"]);
    }
  });

  it("never invokes probeLocalAgents on init(), ensureBinary(), or setSandboxFeatureEnabled(true) when default off, and supports nested probe output", async () => {
    const dir = createTempDir("dsh-no-silent-probe-");
    const logFile = path.join(dir, "invocations.log");
    const binPath = createFakeOarBinary(dir, {
      logFile,
      // Nested sandbox shape (like stage19 mock binary)
      probeOutput: {
        agents: [],
        sandbox: {
          canEnforceNoneNetwork: true,
          canEnforcePublicOnlyNetwork: true,
          backends: [{ backend: "seatbelt" }],
          publicOnlyUnavailableReason: null,
        },
      },
    });

    const plugin = await createAgentRemotePlugin(
      { dshHomePath: () => dir },
      {
        dshHome: dir,
        env: {},
        dshRuntimeVersion: null,
        detectNetworkInterfacesFn: async () => [],
        initialConfig: {
          binaryPath: binPath,
          sandboxFeatureEnabled: false,
          localServer: {
            ...DEFAULT_LOCAL_SERVER_CONFIG,
            enabled: false,
            exposeLocalRuntime: false,
          },
        },
      },
    );

    try {
      const initSnap = await plugin.init();
      expect(initSnap.localServer.agents).toEqual([]);
      expect(plugin.localServerManager.hasProbedSandboxCapabilities()).toBe(false);
      expect(readLogLines(logFile)).toEqual([]);

      // ensureBinary() with everything off -> zero probeLocalAgents calls
      const ensuredSnap = await plugin.rpc.ensureBinary();
      expect(ensuredSnap.localServer.agents).toEqual([]);
      expect(readLogLines(logFile)).toEqual([]);

      // setSandboxFeatureEnabled(true) -> ONLY lightweight `probe`, never `agents --json`
      const sandboxOnSnap = await plugin.rpc.setSandboxFeatureEnabled(true);
      expect(sandboxOnSnap.settings.sandboxFeatureEnabled).toBe(true);
      expect(sandboxOnSnap.localServer.agents).toEqual([]);
      expect(plugin.localServerManager.hasProbedSandboxCapabilities()).toBe(true);
      expect(sandboxOnSnap.sandboxCapabilities.canEnforceNoneNetwork).toBe(true);
      expect(sandboxOnSnap.sandboxCapabilities.canEnforcePublicOnlyNetwork).toBe(true);
      expect(readLogLines(logFile)).toEqual(["probe"]);
    } finally {
      await plugin.dispose();
    }
  });

  it("scans on demand with default all-off agents, toggles individual ar-local-* entries, and thoroughly cleans up on master disable (including disabled adapter editRow & custom binary path)", async () => {
    const dir = createTempDir("dsh-manual-scan-cleanup-");
    const logFile = path.join(dir, "invocations.log");
    const binPath = createFakeOarBinary(dir, {
      filename: "my-custom-oar-cli",
      logFile,
    });

    const acpConfig: Record<string, unknown> = {
      keepMe: true,
      agents: {
        "manual-agent": {
          name: "Manual Agent",
          command: "echo",
          args: ["hi"],
          env: {},
        },
        "ar-srv1-claude": {
          name: "Claude (Remote)",
          command: "/opt/agent-remote",
          args: ["connect", "--host", "10.0.0.2:2222", "--agent", "claude"],
          env: {},
        },
      },
    };
    const acpEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: {
        id: ACP_ADAPTER_NAMESPACE,
        name: ACP_ADAPTER_PACKAGE,
        disabled: false,
        config: acpConfig,
      },
    };
    let editRowCalls = 0;
    const registeredSubagents = new Map<string, SubagentProvider>();

    const ctx: DshPluginContext = {
      dshHomePath: () => dir,
      configEditor: {
        entries: () => [acpEntry],
        edit<T = Record<string, unknown>>(
          entry: CordisEntryLike,
          updater: (current: T) => T,
        ) {
          if (entry.options.disabled) {
            throw new Error("Plugin entry is disabled");
          }
          entry.options.config = updater((entry.options.config ?? {}) as T) as Record<
            string,
            unknown
          >;
        },
        editRow<T = Record<string, unknown>>(
          entry: CordisEntryLike,
          updater: (current: T) => T,
        ) {
          editRowCalls += 1;
          entry.options.config = updater((entry.options.config ?? {}) as T) as Record<
            string,
            unknown
          >;
        },
      },
      subagents: {
        registerProvider(provider) {
          registeredSubagents.set(provider.name, provider);
          return () => {
            registeredSubagents.delete(provider.name);
          };
        },
      },
    };

    const plugin = await createAgentRemotePlugin(ctx, {
      dshHome: dir,
      env: {},
      dshRuntimeVersion: null,
      detectNetworkInterfacesFn: async () => [],
      initialConfig: {
        binaryPath: binPath,
        localServer: {
          ...DEFAULT_LOCAL_SERVER_CONFIG,
          enabled: false,
          exposeLocalRuntime: false,
        },
        remoteServers: [
          {
            id: "srv1",
            name: "Remote",
            enabled: true,
            host: "10.0.0.2:2222",
            username: "alice",
            authMode: "password",
            tools: "client",
            placement: "outside",
            agents: [
              {
                id: "claude",
                name: "Claude",
                via: "executable",
                version: "2.0.0",
                agentPlacement: ["outside"],
              },
            ],
          },
        ],
      },
    });

    const getAcpAgentKeys = () =>
      Object.keys(
        ((acpEntry.options.config as Record<string, unknown>).agents ?? {}) as Record<
          string,
          unknown
        >,
      ).sort();

    try {
      await plugin.init();
      expect(readLogLines(logFile)).toEqual([]);

      // 1. User clicks [Scan Local Agents] -> exposeLocalRuntime: true, enabledLocalAgents: []
      const scannedSnap = await plugin.rpc.updateLocalServer({
        exposeLocalRuntime: true,
        enabledLocalAgents: [],
      });
      expect(readLogLines(logFile)).toEqual(["agents --json"]);
      expect(scannedSnap.settings.localServer.exposeLocalRuntime).toBe(true);
      expect(scannedSnap.settings.localServer.enabledLocalAgents).toEqual([]);
      expect(scannedSnap.localServer.agents.map((a) => a.id)).toEqual(["claude", "codex"]);
      // 0 ar-local-* written to adapter or subagents!
      expect(getAcpAgentKeys()).toEqual(["ar-srv1-claude", "manual-agent"]);
      expect([...registeredSubagents.keys()]).toEqual(["ar-srv1-claude"]);

      // 2. Enable only claude
      const claudeOnSnap = await plugin.rpc.updateLocalServer({
        enabledLocalAgents: ["claude"],
      });
      // Should NOT re-invoke `agents --json` just to toggle a single agent
      expect(readLogLines(logFile)).toEqual(["agents --json"]);
      expect(claudeOnSnap.syncedEntryIds.sort()).toEqual([
        "ar-local-claude",
        "ar-srv1-claude",
      ]);
      expect(getAcpAgentKeys()).toEqual(["ar-local-claude", "ar-srv1-claude", "manual-agent"]);
      expect([...registeredSubagents.keys()].sort()).toEqual([
        "ar-local-claude",
        "ar-srv1-claude",
      ]);

      // 3. Enable codex too
      await plugin.rpc.updateLocalServer({
        enabledLocalAgents: ["claude", "codex"],
      });
      expect(getAcpAgentKeys()).toEqual([
        "ar-local-claude",
        "ar-local-codex",
        "ar-srv1-claude",
        "manual-agent",
      ]);
      expect([...registeredSubagents.keys()].sort()).toEqual([
        "ar-local-claude",
        "ar-local-codex",
        "ar-srv1-claude",
      ]);

      // 4. Disable claude -> only ar-local-claude removed
      await plugin.rpc.updateLocalServer({
        enabledLocalAgents: ["codex"],
      });
      expect(getAcpAgentKeys()).toEqual(["ar-local-codex", "ar-srv1-claude", "manual-agent"]);
      expect([...registeredSubagents.keys()].sort()).toEqual([
        "ar-local-codex",
        "ar-srv1-claude",
      ]);

      // 5. Simulate dsh-acp-adapter temporarily disabled, then turn OFF master switch
      acpEntry.options.disabled = true;
      expect(detectAcpAdapterInstalled(ctx)).toBe(false);

      const offSnap = await plugin.rpc.updateLocalServer({
        exposeLocalRuntime: false,
        enabledLocalAgents: [],
      });
      expect(offSnap.settings.localServer.exposeLocalRuntime).toBe(false);
      expect(offSnap.settings.localServer.enabledLocalAgents).toEqual([]);
      expect(offSnap.localServer.agents).toEqual([]);
      expect(offSnap.syncedEntryIds).toEqual(["ar-srv1-claude"]);
      expect(editRowCalls).toBeGreaterThanOrEqual(1);
      expect(getAcpAgentKeys()).toEqual(["ar-srv1-claude", "manual-agent"]);
      expect([...registeredSubagents.keys()]).toEqual(["ar-srv1-claude"]);
    } finally {
      await plugin.dispose();
    }

    // 6. Cross-restart cleanup with custom binary filename (previous = {})
    const freshEntry: CordisEntryLike = {
      id: ACP_ADAPTER_NAMESPACE,
      options: {
        id: ACP_ADAPTER_NAMESPACE,
        name: ACP_ADAPTER_PACKAGE,
        disabled: false,
        config: {
          agents: {
            "ar-local-claude": {
              name: "Claude Code (Local)",
              command: "/custom/bin/my-oar-wrapper",
              args: [
                "local",
                "--agent",
                "claude",
                "--tools",
                "client",
                "--placement",
                "outside",
                "--data-dir",
                "/tmp/ar-data",
              ],
              env: {},
            },
            "ar-local-user-custom": {
              name: "User Custom",
              command: "/usr/bin/my-tool",
              args: ["serve"],
              env: {},
            },
            "manual-agent": {
              name: "Manual",
              command: "echo",
              args: ["ok"],
              env: {},
            },
          },
        },
      },
    };
    const freshSync = new AcpAdapterSynchronizer({
      configEditor: {
        entries: () => [freshEntry],
        edit<T = Record<string, unknown>>(
          entry: CordisEntryLike,
          updater: (current: T) => T,
        ) {
          entry.options.config = updater((entry.options.config ?? {}) as T) as Record<
            string,
            unknown
          >;
        },
      },
    });
    await freshSync.sync({});
    const remainingKeys = Object.keys(
      ((freshEntry.options.config as Record<string, unknown>).agents ?? {}) as Record<
        string,
        unknown
      >,
    ).sort();
    expect(remainingKeys).toEqual(["ar-local-user-custom", "manual-agent"]);
  });

  it("awaits binary download + delayed probe on first-time [Scan Local Agents] without returning empty agents", async () => {
    const dir = createTempDir("dsh-first-scan-download-");
    const fakeBinContent = Buffer.from(
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo ${DEFAULT_BINARY_VERSION}; exit 0; fi
if [ "$1" = "agents" ]; then
  sleep 0.15
  printf '%s\\n' '{"agents":[{"id":"claude","name":"Claude Code","installed":true,"via":"executable","version":"2.1.0","agentPlacement":["inside","outside"]},{"id":"codex","name":"Codex","installed":true,"via":"executable","version":"1.4.0","agentPlacement":["outside"]}],"sandbox":{"canEnforceNoneNetwork":true,"backends":[{"backend":"bubblewrap"}]}}'
  exit 0
fi
exit 0
`,
    );
    const fakeBinHash = createHash("sha256").update(fakeBinContent).digest("hex");
    const assetName = mapPlatformAssetName(process.platform, process.arch);

    const mockFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith("/SHA256SUMS")) {
        return new Response(`${fakeBinHash}  ${assetName}\n`, { status: 200 });
      }
      if (url.endsWith(`/${assetName}`)) {
        return new Response(fakeBinContent, {
          status: 200,
          headers: { "content-length": String(fakeBinContent.byteLength) },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const plugin = await createAgentRemotePlugin(
      { dshHomePath: () => dir },
      {
        dshHome: dir,
        env: {},
        fetchImpl: mockFetch,
        dshRuntimeVersion: null,
        detectNetworkInterfacesFn: async () => [],
      },
    );

    try {
      const initSnap = await plugin.init();
      expect(initSnap.binary.state).toBe("idle");
      expect(initSnap.localServer.agents).toEqual([]);

      // First-time [Scan Local Agents] with no binary yet -> awaits download + probe
      const scannedSnap = await plugin.rpc.updateLocalServer({
        exposeLocalRuntime: true,
        enabledLocalAgents: [],
      });
      expect(scannedSnap.binary.state).toBe("ready");
      expect(scannedSnap.settings.localServer.exposeLocalRuntime).toBe(true);
      expect(scannedSnap.settings.localServer.enabledLocalAgents).toEqual([]);
      expect(scannedSnap.localServer.agents.map((a) => a.id)).toEqual([
        "claude",
        "codex",
      ]);
      expect(scannedSnap.syncedEntryIds).toEqual([]);
    } finally {
      await plugin.dispose();
    }
  });

  it("prevents an in-flight probeLocalAgents() from writing stale agents back after master disable / clearProbedAgents()", async () => {
    const dir = createTempDir("dsh-inflight-probe-race-");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const startedFile = path.join(dir, "probe-started");
    const releaseFile = path.join(dir, "probe-release");
    const binPath = path.join(binDir, "agent-remote");

    fs.writeFileSync(
      binPath,
      `#!/bin/sh
if [ "$1" = "agents" ]; then
  touch ${JSON.stringify(startedFile)}
  while [ ! -f ${JSON.stringify(releaseFile)} ]; do
    sleep 0.02
  done
  printf '%s\\n' '{"agents":[{"id":"claude","name":"Claude Code","installed":true,"via":"executable","version":"2.1.0","agentPlacement":["outside"]}],"sandbox":{"canEnforceNoneNetwork":true,"backends":[{"backend":"bubblewrap"}]}}'
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );

    const plugin = await createAgentRemotePlugin(
      { dshHomePath: () => dir },
      {
        dshHome: dir,
        env: {},
        dshRuntimeVersion: null,
        detectNetworkInterfacesFn: async () => [],
        initialConfig: {
          binaryPath: binPath,
          localServer: {
            ...DEFAULT_LOCAL_SERVER_CONFIG,
            enabled: false,
            exposeLocalRuntime: false,
          },
        },
      },
    );

    try {
      await plugin.init();
      // Start an in-flight scan while state.agents is still []
      const scanPromise = plugin.rpc.updateLocalServer({
        exposeLocalRuntime: true,
        enabledLocalAgents: [],
      });

      // Wait until the probe subprocess has actually started
      for (let i = 0; i < 100 && !fs.existsSync(startedFile); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(startedFile)).toBe(true);

      // User turns OFF master switch while probe is still in flight
      const offSnap = await plugin.rpc.updateLocalServer({
        exposeLocalRuntime: false,
        enabledLocalAgents: [],
      });
      expect(offSnap.localServer.agents).toEqual([]);

      // Release the in-flight probe subprocess and await its completion
      fs.writeFileSync(releaseFile, "go");
      await scanPromise;

      // In-flight probe must NOT write stale agents back into state.agents
      const finalSnap = await plugin.rpc.getState();
      expect(finalSnap.settings.localServer.exposeLocalRuntime).toBe(false);
      expect(finalSnap.localServer.agents).toEqual([]);
      expect(plugin.localServerManager.hasProbedSandboxCapabilities()).toBe(true);
    } finally {
      if (!fs.existsSync(releaseFile)) {
        fs.writeFileSync(releaseFile, "cleanup");
      }
      await plugin.dispose();
    }
  });
});
