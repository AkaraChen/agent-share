import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  probeSandboxCapabilities,
  resolveSafeReadonlyExecutablePaths,
  runInSandbox,
} from "../src/sandbox/index.ts";
import { startSeatbeltRelay } from "../src/sandbox/seatbelt.ts";
import { createSandboxSession } from "../src/sandbox/session.ts";
import { createSessionProxyTokenStore } from "../src/proxy/index.ts";
import { runOarCommand } from "./oar-launch-fixture.ts";

const roots: string[] = [];
function temp(prefix: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(script: string) {
  const workspaceRoot = temp("ar work ");
  const sessionTempDir = temp("ar-h-");
  const denied = path.join(temp("ar-d-"), "private");
  fs.writeFileSync(denied, "host-only");
  fs.writeFileSync(path.join(workspaceRoot, "probe.cjs"), script);
  const node = Bun.which("node");
  if (!node) throw new Error("Missing Node test executable");
  return {
    node, denied, workspaceRoot, sessionTempDir,
    extraDeniedPaths: [denied],
    extraReadonlyPaths: resolveSafeReadonlyExecutablePaths(node),
    command: "node probe.cjs",
    signal: new AbortController().signal,
  };
}

const caps = probeSandboxCapabilities();
console.log("MXC", process.platform, process.arch, caps.support);
const noPsec = process.platform === "win32" && !caps.support.availableMethods.includes("processcontainer");
const nativeTest = test.skipIf(noPsec);

test("a fresh agents --json only advertises inside when MXC can enforce isolation", () => {
  const cli = process.env.TEST_AGENT_REMOTE_BIN
    ? [process.env.TEST_AGENT_REMOTE_BIN]
    : [process.execPath, path.join(import.meta.dir, "../src/cli/index.ts")];
  const home = temp("ar-probe-");
  const proc = Bun.spawnSync([...cli, "agents", "--json"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, OPENAI_API_KEY: "fixture" },
    stdout: "pipe", stderr: "pipe",
  });
  expect(proc.exitCode).toBe(0);
  const { agents, sandbox } = JSON.parse(proc.stdout.toString());
  const codex = agents.find((agent: { id: string }) => agent.id === "codex");
  expect(sandbox.canEnforceNoneNetwork).toBe(caps.canEnforceNoneNetwork);
  expect(codex?.hasStaticApiKey).toBe(true);
  expect(codex.agentPlacement).toEqual(caps.canEnforceNoneNetwork ? ["outside", "inside"] : ["outside"]);
}, 30_000);

if (noPsec) {
  test("Windows without ProcessContainer reports unavailable and rejects a real native launch", async () => {
    const options = fixture('require("node:fs").writeFileSync("ran", "unexpected");');
    const result = await runInSandbox(options);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("backend_unavailable");
    expect(result.stderr).toContain("PSEC");
    expect(fs.existsSync(path.join(options.workspaceRoot, "ran"))).toBe(false);
    expect(caps.canEnforceNoneNetwork).toBe(false);
    expect(caps.canEnforcePublicOnlyNetwork).toBe(false);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const note = "PSEC unavailable on this Windows runner. Native refusal verified. Positive isolation, cancellation and relay tests NOT run.";
      console.warn("::warning::" + note);
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, note + "\n");
    }
  });
}

nativeTest("offline MXC command writes workspace, cannot read host file, and returns both pipes and status", async () => {
  const options = fixture(`
    const fs = require("node:fs");
    fs.writeFileSync("result", "sandbox-ok");
    if (!process.env.TEST_DENIED) process.exit(70);
    try { fs.readFileSync(process.env.TEST_DENIED); process.exit(71); } catch {}
    console.log("stdout-ok");
    console.error("stderr-ok");
    process.exitCode = 17;
  `);
  const result = await runInSandbox({ ...options, extraEnv: { TEST_DENIED: options.denied } });
  if (result.exitCode !== 17) console.error(result);
  expect(result.exitCode).toBe(17);
  expect(result.stdout).toContain("stdout-ok");
  expect(result.stderr).toContain("stderr-ok");
  expect(fs.readFileSync(path.join(options.workspaceRoot, "result"), "utf8")).toBe("sandbox-ok");
  expect(caps.canEnforceNoneNetwork).toBe(true);
});

nativeTest("native timeout reports a distinct result", async () => {
  const options = fixture("setTimeout(() => {}, 15000);");
  const result = await runInSandbox({ ...options, timeoutMs: 1000 });
  if (!result.timedOut) console.error(result);
  expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
});

nativeTest("cancelling a running process prevents subsequent workspace writes", async () => {
  const options = fixture(`
    const fs = require("node:fs");
    fs.writeFileSync("ready", "");
    setTimeout(() => fs.writeFileSync("late", ""), 1200);
  `);
  const controller = new AbortController();
  const run = runInSandbox({ ...options, signal: controller.signal, timeoutMs: 15000 });
  try {
    const ready = path.join(options.workspaceRoot, "ready");
    while (!fs.existsSync(ready)) {
      const result = await Promise.race([run, delay(30)]);
      if (result) throw new Error("Process exited before ready: " + JSON.stringify(result));
    }
    controller.abort();
    await expect(run).rejects.toThrow(/aborted/i);
    await delay(1500);
    expect(fs.existsSync(path.join(options.workspaceRoot, "late"))).toBe(false);
  } finally {
    controller.abort();
    await run.catch(() => {});
  }
});

nativeTest("OAR preserves argv and stdin, reaches only session API and MCP, and releases controls", async () => {
  const { workspaceRoot, sessionTempDir, node, denied } = fixture(`
    const fs = require("node:fs");
    const data = Buffer.alloc(8);
    const stdin = data.toString("utf8", 0, fs.readSync(0, data));
    try { fs.readFileSync(process.argv[2]); process.exit(71); } catch {}
    const get = async (url, headers) => {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(4000) });
      return res.text();
    };
    (async () => {
      const api = await get(process.env.OPENAI_BASE_URL);
      const mcp = await get(process.argv[3], { authorization: "Bearer fixture" });
      let isolated = false;
      try { await get(process.argv[4]); } catch { isolated = true; }
      console.log(JSON.stringify([stdin, process.argv.slice(5), api, mcp, isolated]));
    })();
  `);
  const host = (text: string) => Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch: () => new Response(text),
  });
  const api = host("api-ok"), mcp = host("mcp-ok"), unrelated = host("unexpected");
  try {
    const session = await createSandboxSession({
      agentId: "codex", installation: { kind: "available", via: "executable", command: node, version: "1.0.0" },
      sessionTempDir, proxyServerPort: api.port, proxyTokenStore: createSessionProxyTokenStore(),
      resolveHostApiKey: () => ({
        apiKey: "fixture", provider: "openai", source: "test", upstreamBaseUrl: "https://example.com",
      }),
      extraDeniedPaths: [denied],
    });
    try {
      const endpoint = { url: new URL("/mcp", mcp.url).href, token: "fixture" };
      const launch = await session.bindWorkspace({ workspaceRoot, mcpEndpoint: endpoint });
      const executable = launch.effectiveInstallation;
      if (executable.via !== "executable") throw new Error("Missing launcher");
      const argv = ["", "二号 ' $HOME & *", "two\nlines"];
      const args = ["probe.cjs", denied, (launch.mcpEndpoint ?? endpoint).url, unrelated.url.href, ...argv];
      const text = await runOarCommand(executable.command, args, workspaceRoot, "stdin-ok");
      expect(JSON.parse(text)).toEqual(["stdin-ok", argv, "api-ok", "mcp-ok", true]);
      expect(fs.readdirSync(executable.command)).toEqual([]);
      await session.releaseWorkspace();
      expect(fs.existsSync(executable.command)).toBe(false);
    } finally {
      await session.dispose();
    }
  } finally {
    await Promise.all([api.stop(true), mcp.stop(true), unrelated.stop(true)]);
  }
}, 60_000);

test("Seatbelt route grants expire with the workspace and reject unrelated API and MCP requests", async () => {
  const calls: string[] = [];
  const host = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      calls.push(url.pathname);
      if (url.pathname.endsWith("/redirect")) return Response.redirect(url.origin + "/");
      return new Response(await request.text());
    },
  });
  const relay = startSeatbeltRelay({
    apiPort: host.port!, token: "ar_sess_a", mcp: { url: host.url.href, token: "a" },
  });
  try {
    expect((await fetch(relay.url + "/api/proxy/ar_sess_b")).status).toBe(403);
    expect((await fetch(relay.url + "/mcp")).status).toBe(403);
    expect((await fetch(relay.url + "/other")).status).toBe(403);
    expect(calls).toEqual([]);
    const route = "/dsh/" + "a".repeat(64);
    const response = await fetch(relay.url + route, {
      method: "POST", headers: { authorization: "Bearer a" }, body: "payload",
    });
    expect(await response.text()).toBe("payload");
    const api = "/api/proxy/ar_sess_a/redirect";
    expect((await fetch(relay.url + api, { redirect: "manual" })).status).toBe(302);
    expect(calls).toEqual([route, api]);
  } finally {
    await relay.close();
    await host.stop(true);
  }
  await expect(fetch(relay.url + "/mcp")).rejects.toThrow();
});
