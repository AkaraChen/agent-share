import { expect, it } from "bun:test";
import { createReadyReader } from "../src/host/serve-ready.ts";
import { DEFAULT_LOCAL_SERVER_CONFIG } from "../src/shared/types.ts";

const fingerprint = "SHA256:" + "a".repeat(43);
const config = { ...DEFAULT_LOCAL_SERVER_CONFIG, enabled: true };
const ready = { event: "ready", version: 1, webPort: 3000, sshPort: 2222, fingerprint, externalPort: 42137 } as const;

it("validates the managed readiness event and never trusts a child-provided URL", () => {
  const read = createReadyReader(config);
  for (const bad of [{ version: 2 }, { event: "log" }, { fingerprint: "" }, { externalPort: 0 },
    { webPort: 5000 }, { sshPort: null }, { sshPort: 2223 }]) {
    expect(read(JSON.stringify({ ...ready, ...bad }))).toBeUndefined();
  }
  expect(read("{bad")).toBeUndefined();
  expect(read(JSON.stringify({ ...ready, webUrl: "https://invalid.test" }))).toEqual(ready);
  const remote = { ...ready, sshPort: null };
  expect(createReadyReader({ ...config, enabled: false })(JSON.stringify(remote))).toEqual(remote);
});

it("ignores human-readable logs even when all expected ports and the fingerprint are present", () => {
  const read = createReadyReader(config);
  const ssh = "[agent-remote] SSH ACP gateway listening on 127.0.0.1:2222 (fingerprint: " + fingerprint + ")";
  expect(read(ssh)).toBeUndefined();
  expect(read("External member listener v1 42137")).toBeUndefined();
  expect(read("[agent-remote] Control plane listening on http://127.0.0.1:3000 (db: test)")).toBeUndefined();
  expect(read(ssh)).toBeUndefined();
  expect(read(JSON.stringify(ready))).toEqual(ready);
});
