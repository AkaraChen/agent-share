import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { releaseFixtures } from "@agent-share/migrator/testing";
import {
  apply, createAgentRemotePlugin, DEFAULT_BINARY_VERSION, DEFAULT_LOCAL_SERVER_CONFIG,
  getPluginSettingsFilePath, getRemotePasswordCredentialKey, PluginSettingsStateSchema,
} from "../src/index.ts";
import { openPluginSettings, settingsMigrator } from "../src/host/settings/index.ts";

const fixtures = releaseFixtures(join(import.meta.dirname, "fixtures/settings"), {
  includeTags: process.env.MIGRATOR_TAGS === "1",
});
const dirs: string[] = [];
function seed(source: string) {
  const dshHome = mkdtempSync(join(tmpdir(), "settings-upgrade-"));
  dirs.push(dshHome);
  const file = getPluginSettingsFilePath(dshHome);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
  return { file, dshHome };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

for (const [label, source] of fixtures) {
  const prior = JSON.parse(source);
  // A maintenance branch can see tags whose format it cannot read.
  if (label !== "current" && prior.schemaVersion > settingsMigrator.version) {
    it(`refuses to downgrade ${label} settings`, () => {
      const { file } = seed(source);
      expect(() => openPluginSettings(file)).toThrow("newer than supported");
      expect(readFileSync(file, "utf8")).toBe(source);
    });
    continue;
  }

  it(`loads ${label} settings, restarts without rewriting, and saves through the plugin`, async () => {
    const { file, dshHome } = seed(source);
    const start = () => createAgentRemotePlugin({}, {
      dshHome, autoStart: false, env: {}, dshRuntimeVersion: null, detectNetworkInterfacesFn: async () => [],
    });
    const first = await start();
    const snapshot = await first.init().finally(() => first.dispose());
    const settings = PluginSettingsStateSchema.parse(snapshot.settings);
    expect(settings).not.toHaveProperty("schemaVersion");
    expect(settings.localServer).toMatchObject({ enabled: false, configured: true, sshPort: 2301 });
    expect(settings.remoteServers).toHaveLength(prior.remoteServers.length);
    const [west, other] = settings.remoteServers;
    expect(west).toMatchObject({
      id: "lab-west", enabled: false, host: "west.example.invalid", username: "alice",
      fingerprint: "SHA256:" + "A".repeat(43), authMode: "password",
    });
    expect(getRemotePasswordCredentialKey(west!.id)).toBe("AGENT_REMOTE_PASSWORD_LAB_WEST");
    expect(west!.agents.map(a => a.id)).toEqual(["codex"]);
    expect(west!.agents[0]?.allowedModels).toEqual(prior.remoteServers[0].agents[0].allowedModels);
    expect(settings.localServer.enabledLocalAgents).toEqual(prior.localServer.enabledLocalAgents);
    if (prior.binaryPath) {
      expect(settings).toMatchObject({ binaryPath: prior.binaryPath, binaryVersion: prior.binaryVersion });
    }
    if (label === "0.2.4" || label === "current") {
      expect(settings.binaryVersion).toBe(DEFAULT_BINARY_VERSION);
      expect(snapshot.binary.version).toBe(DEFAULT_BINARY_VERSION);
    }
    const secondCard = prior.remoteServers[1];
    if (secondCard?.transport === "dsh-remote-p2p") {
      expect(other).toMatchObject({ authMode: "device", dshRemoteDeviceId: secondCard.dshRemoteDeviceId });
      // A paired device from before stream authorization must still require reauthorization.
      expect(other?.dshRemoteWebPort).toBe(secondCard.dshRemoteWebPort);
    }
    if (secondCard?.authMode === "identity") {
      expect(other).toMatchObject({ authMode: "identity", identityPath: secondCard.identityPath });
    }
    if (label === "current") {
      expect(west!.agents[0]?.allowedModels).toEqual(["example-model"]);
      expect(settingsMigrator.migrate(prior).changed).toBe(false);
    }

    const migrated = readFileSync(file, "utf8");
    expect(JSON.parse(migrated).schemaVersion).toBe(settingsMigrator.version);
    expect(migrated).not.toMatch(/sandbox|placement|localTools|"password"\s*:/i);
    if (process.platform !== "win32" && prior.schemaVersion !== settingsMigrator.version) {
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const before = statSync(file, { bigint: true });
    const second = await start();
    try {
      expect((await second.init()).settings).toEqual(settings);
      expect(readFileSync(file, "utf8")).toBe(migrated);
      expect(statSync(file, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
      await second.rpc.updateLocalServer({ sshPort: 2302 });
      const saved = JSON.parse(readFileSync(file, "utf8"));
      expect(saved).toMatchObject({ schemaVersion: settingsMigrator.version, localServer: { sshPort: 2302 } });
      expect(saved.binaryVersion).toBe(settings.binaryVersion);
      expect(saved.remoteServers).toEqual(settings.remoteServers);
    } finally { await second.dispose(); }
  });
}

it("upgrades the 0.3.0 development pin on an already migrated file only when saved", () => {
  const source = JSON.stringify({ ...JSON.parse(fixtures.get("current")!), binaryVersion: "0.3.0-dev.0" });
  const { file } = seed(source);
  const settings = openPluginSettings(file);
  expect(settings.initial.binaryVersion).toBe(DEFAULT_BINARY_VERSION);
  expect(readFileSync(file, "utf8")).toBe(source);
  settings.save(settings.initial);
  expect(JSON.parse(readFileSync(file, "utf8")).binaryVersion).toBe(DEFAULT_BINARY_VERSION);
  expect(openPluginSettings(file).initial).toEqual(settings.initial);
});

it("keeps injected defaults and runtime upgrades out of a structural migration", () => {
  const { file } = seed('{"localServer":{"enabled":true},"binaryVersion":"0.2.2"}');
  const first = openPluginSettings(file, { localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, sshPort: 2500 } });
  expect(first.initial.localServer).toMatchObject({ configured: true, enabled: true, sshPort: 2500 });
  expect(first.initial.binaryVersion).toBe(DEFAULT_BINARY_VERSION);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    schemaVersion: settingsMigrator.version, binaryVersion: "0.2.2", localServer: { enabled: true, configured: true },
  });
  const second = openPluginSettings(file);
  expect(second.initial.binaryVersion).toBe(DEFAULT_BINARY_VERSION);
  expect(second.initial.localServer.sshPort).toBe(DEFAULT_LOCAL_SERVER_CONFIG.sshPort);
});

it("refuses malformed settings before exposing providers or touching credentials", async () => {
  for (const source of [
    '{"localServer":{"enabled":"false"}}', '{"remoteServers":[{"password":"secret"}]}',
    '{"schemaVersion":1,"localServer":{"enabled":42}}', '{"schemaVersion":1,"unexpected":"secret"}', '{"schemaVersion":500}', "secret",
  ]) {
    const { file, dshHome } = seed(source);
    const calls: string[] = [];
    await expect(createAgentRemotePlugin({
      provide(name) { calls.push(name); },
      credentials: { async get(key) { calls.push(key); return undefined; }, async set(key) { calls.push(key); } },
    }, { dshHome, autoStart: true })).rejects.toThrow(/^Cannot open (?!.*secret)/);
    expect(calls).toEqual([]);
    expect(readdirSync(dirname(file))).toEqual(["plugin-settings.json"]);
    expect(readFileSync(file, "utf8")).toBe(source);
  }
});

it("reports an unsupported downgrade from the non-blocking host entrypoint", async () => {
  const { dshHome } = seed('{"schemaVersion":500}');
  const errors: string[] = [];
  apply({ dshHome, logger: { ...console, error(message) { errors.push(String(message)); } } });
  await Promise.resolve();
  expect(errors[0]).toContain("newer than supported");
});
