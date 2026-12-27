// Run the release executable outside the checkout with a disposable DB and user.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const exe = resolve(process.argv[2]);
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
const cwd = mkdtempSync(join(tmpdir(), "ar-smoke-"));
const password = randomBytes(24).toString("hex");
const env = {
  ...process.env, HOME: cwd, USERPROFILE: cwd, XDG_CACHE_HOME: cwd,
  AGENT_REMOTE_CONFIG: join(cwd, "client.json"), NO_COLOR: "1",
};
const run = (...args) => execFileSync(exe, args, {
  env, cwd, encoding: "utf8", timeout: 45000, input: password,
}).trim();

async function port() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  return port;
}

let server;
try {
  assert.equal(run("--version"), version);
  const size = statSync(exe).size / 2 ** 20;
  console.log(process.platform, process.arch, version, size.toFixed(1), "MiB");
  assert.ok(size < 160, "Unexpected binary size, check runtime trimming and embedded assets");
  assert.ok(JSON.parse(run("net-interfaces", "--json")).interfaces.some(i => i.address === "127.0.0.1"));
  assert.equal(JSON.parse(run("probe")).platform, process.platform);
  const [http, ssh] = await Promise.all([port(), port()]);
  server = spawn(exe, ["serve", "--db", "smoke.db", "--data-dir", "data",
    "--web-host", "127.0.0.1", "--web-port", String(http),
    "--ssh-host", "127.0.0.1", "--ssh-port", String(ssh)], {
    cwd, env: { ...env, AGENT_REMOTE_ADMIN_PASSWORD: password }, stdio: "inherit",
  });
  const url = "http://127.0.0.1:" + http;
  for (let i = 0; i < 150; i++) {
    assert.equal(server.exitCode, null, "gateway exited during startup");
    const page = await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (page) {
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<title>agent-remote<\/title>/);
      break;
    }
    assert.ok(i < 149, "gateway did not start");
    await delay(200);
  }
  const host = "127.0.0.1:" + ssh;
  const remote = JSON.parse(run("remote-agents", "--host", host, "--user", "admin",
    "--password-stdin", "--accept-tofu", "--json"));
  assert.equal(remote.username, "admin");
  assert.match(remote.hostKeyFingerprint, /^SHA256:/);
  assert.ok(Array.isArray(remote.agents));
  // A rejected exec must not take down the listener on session cleanup.
  mkdirSync(join(cwd, "project"));
  assert.throws(() => execFileSync(exe, ["connect", "--host", host, "--user", "admin",
    "--cwd", join(cwd, "project"), "--agent", "smoke-unavailable", "--tools", "client"], {
    cwd, env: { ...env, AGENT_REMOTE_PASSWORD: password }, input: "", timeout: 30000, stdio: "pipe",
  }), /Unable to exec/);
  const retry = JSON.parse(run("remote-agents", "--host", host, "--user", "admin",
    "--password-stdin", "--fingerprint", remote.hostKeyFingerprint, "--json"));
  assert.equal(retry.hostKeyFingerprint, remote.hostKeyFingerprint);
  console.log("OK: probe, interfaces, web, SQLite, SSH catalog, rejected exec and reconnect");
} finally {
  if (server?.exitCode === null && server.signalCode === null) {
    const exit = once(server, "exit");
    server.kill();
    await exit;
  }
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
}
