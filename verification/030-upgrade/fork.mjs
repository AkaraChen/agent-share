// Opt-in Linux integration test. See README.md for the pinned inputs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const inputs = process.argv.slice(2).map(p => resolve(p));
assert.equal(inputs.length, 5, "Expected DSH package directory, old and new plugin tgz, old binary, new binary");
const [host, oldTarball, tarball, oldBin, newBin] = inputs;
const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
assert.equal(sha(oldTarball), "47dd0215ed9cd6e2ab348b83481a4d6d7a8a6b6523b42e27fc6d5912f534139f");
assert.equal(sha(oldBin), "bb323bde3a40a9260c11e3bac1ce5effd024c18d57c628ad0902d334152a894d");
assert.equal(sha(newBin), "98fc8132b5880dfdce5b7b1326095715e96165383fe57df6d5f7e97925bdbf34");
const pnpm = execFileSync("which", ["pnpm"], { encoding: "utf8" }).trim();
const cwd = process.cwd();
const root = fs.mkdtempSync(join(tmpdir(), "af-"));
const home = join(root, "borrower");
const bin = join(root, "bin");
const id = () => "session-" + randomUUID();
const load = path => import(pathToFileURL(path));

async function reproduce() {
  process.umask(0o077);
  for (const dir of [home, bin, join(root, "home"), join(root, "tmp"), join(root, "workspace")]) fs.mkdirSync(dir);
  process.chdir(join(root, "workspace"));
  fs.symlinkSync(process.execPath, join(bin, "node"));
  fs.symlinkSync(pnpm, join(bin, "pnpm"));
  fs.copyFileSync(join(import.meta.dirname, "claude.cjs"), join(bin, "claude"));
  fs.chmodSync(join(bin, "claude"), 0o700);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    HOME: join(root, "home"), DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1", TMPDIR: join(root, "tmp"),
    PATH: bin + ":/usr/bin:/bin", CI: "true", AGENT_REMOTE_BIN: newBin,
  });
  const profile = "verify";
  execFileSync(process.execPath, [join(host, "lib/bin.js"), "plugin", "--profile", profile,
    "add", "@zaimokuza/dsh-acp-adapter@0.4.0-rc.2.6", tarball], { stdio: "inherit" });
  const { runProfile } = await load(join(host, "lib/profile-boot.js"));
  const sibling = name => load(join(host, "..", "dsh-" + name, "lib/index.js"));
  const { loadLayeredEnv } = await sibling("app-boot");
  const { createUserMessage } = await sibling("llm");
  const { installModelSelection } = await sibling("agent");
  const plugin = join(home, "profiles", profile, "node_modules/dsh-agent-share/dist/index.js");
  const { LocalServerManager, suggestLocalPorts } = await load(plugin);
  const ports = await suggestLocalPorts({
    baseIp: "127.0.0.1", preferredSshPort: randomInt(30000, 40000), preferredWebPort: randomInt(40000, 50000),
  });
  // v0.2.4 emits human-readable readiness. The candidate uses --ready-json.
  execFileSync("tar", ["-xzf", oldTarball, "-C", root, "package/dist/index.js"]);
  const legacy = await load(join(root, "package/dist/index.js"));
  const credentials = new Map();
  const server = (Manager, binary) => new Manager({
    dshHome: join(root, "gateway"), credentials, ensureBinary: async () => binary,
    config: { enabled: true, baseIp: "127.0.0.1", sshPort: ports.sshPort, webPort: ports.webPort },
  });
  let gateway = server(legacy.LocalServerManager, oldBin);
  const { ctx, shutdown } = await runProfile({ profile, patchFiles: [], args: [], environment: loadLayeredEnv("dsh") });
  const agents = ctx.get("agents");
  const opts = {
    agentOptions: { provider: "acp-ar-peer-claude", model: "sonnet" },
    setup(child) { installModelSelection(child); },
  };

  async function turn({ agent }, text) {
    await agent.whenIdle();
    let reply, outcome;
    const stop = agent.ctx.on("session/event", (s, event) => {
      if (s !== agent.session) return;
      if (event.type === "assistant/message") {
        reply = event.data.message.content.filter(c => c.type === "text").map(c => c.text).join("");
      }
      if (event.type === "turn/end") outcome = event.data.reason;
    });
    try {
      agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }));
      await agent.whenIdle();
      await ctx.get("sessions").flush(agent.session);
      console.log(text, outcome?.kind, outcome?.error?.code ?? "", outcome?.error?.message ?? "");
      assert.equal(outcome?.kind, "completed", outcome?.error?.code ?? "No completed turn");
      return JSON.parse(reply);
    } finally { stop(); }
  }

  async function fork(parentId, native) {
    // The adapter validates an idle, live parent and the committed reply boundary.
    const source = await ctx.get("sessionQuery").observeSession(parentId);
    try {
      const childId = id();
      const at = source.events.findLast(e => e.type === "turn/end").seq;
      const data = await source.data.fork(childId, { at, meta: {} });
      const child = await agents.createFromData(data, { mode: "create", ...opts });
      try {
        await ctx.get("dshAcp").registerNativeFork(childId, parentId, at);
        const branch = await turn(child, "fork");
        assert(branch.fork && branch.resumed === native && branch.native !== native);
      } finally { await child.dispose(); }
    } finally { source[Symbol.dispose](); }
  }

  try {
    await gateway.start();
    const rpc = ctx.get("agentRemote");
    const state = await rpc.saveRemoteServer({
      name: "Loopback", id: "peer", enabled: true, host: gateway.getState().sshAddress,
      username: "admin", authMode: "password", password: await gateway.getAdminPassword(),
    });
    assert(state.syncedEntryIds.includes("ar-peer-claude"));
    const sessionId = id();
    const create = sessionId => agents.create({ ...opts, sessionId, meta: { cwd: process.cwd() } });
    const first = await create(sessionId);
    let native;
    try {
      ({ native } = await turn(first, "old"));
      assert(native);
    } finally { await first.dispose(); }
    await gateway.stop();
    gateway = server(LocalServerManager, newBin);
    await gateway.start();
    await rpc.probeRemoteServer("peer");

    const controlId = id();
    const control = await create(controlId);
    try { await fork(controlId, (await turn(control, "new control")).native); }
    finally { await control.dispose(); }

    const parent = await agents.resume({ ...opts, resumeSessionId: sessionId });
    try {
      assert.equal((await turn(parent, "resume old")).resumed, native);
      const db = new DatabaseSync(join(home, "dsh-acp/sidecar.sqlite"), { readOnly: true });
      try {
        const row = db.prepare("SELECT payload FROM bindings WHERE dsh_session_id = ? ORDER BY time DESC LIMIT 1").get(sessionId);
        console.log("Saved agent version", JSON.parse(row.payload).agent.version);
      } finally { db.close(); }
      const adapter = ctx.get("dshAcp");
      const source = await ctx.get("sessionQuery").observeSession(sessionId);
      try {
        const at = source.events.findLast(e => e.type === "turn/end").seq;
        console.log("Warm fork preflight", await adapter.nativeForkUnsupported(sessionId, at, adapter.nativeForkScope(sessionId)));
      } finally { source[Symbol.dispose](); }
    } finally { await parent.dispose(); }

    // Reopen the parent without an existing subprocess, then branch from the latest reply.
    const reopened = await agents.resume({ ...opts, resumeSessionId: sessionId });
    try {
      await reopened.agent.whenIdle();
      await fork(sessionId, native);
    } finally { await reopened.dispose(); }
  } finally {
    await gateway.dispose();
    await shutdown.shutdown(0);
  }
}

try {
  await reproduce();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  process.chdir(cwd);
  fs.rmSync(root, { recursive: true, force: true });
}
