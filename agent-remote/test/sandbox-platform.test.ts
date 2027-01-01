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
import { bindSandboxedExecutable, startHostUnixRelay } from "../src/sandbox/relay.ts";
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

test("offline MXC command writes workspace, cannot read host file, and returns both pipes and status", async () => {
  const caps = probeSandboxCapabilities();
  console.log("MXC", process.platform, process.arch, caps.support);
  const options = fixture(`
    const fs = require("node:fs");
    fs.writeFileSync("result", "sandbox-ok");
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

test("native timeout reports a distinct result", async () => {
  const options = fixture("setTimeout(() => {}, 15000);");
  const result = await runInSandbox({ ...options, timeoutMs: 1000 });
  if (!result.timedOut) console.error(result);
  expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
});

test("cancelling a running process prevents subsequent workspace writes", async () => {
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

test("OAR launches the Rust relay, keeps argv and stdin intact and removes launch files", async () => {
  const { workspaceRoot, sessionTempDir, node, denied } = fixture(`
    const fs = require("node:fs");
    const data = Buffer.alloc(8);
    const stdin = data.toString("utf8", 0, fs.readSync(0, data));
    try { fs.readFileSync(process.argv[2]); process.exit(71); } catch {}
    const url = process.env.OPENAI_BASE_URL;
    fetch(url, { signal: AbortSignal.timeout(4000) }).then(async res => {
      console.log(JSON.stringify([stdin, process.argv.slice(3), await res.text()]));
    });
  `);
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("relay-ok") });
  const controlDir = temp("ar control ");
  const proxySocketPath = path.join(sessionTempDir, "p.sock");
  try {
    const relay = await startHostUnixRelay({ socketPath: proxySocketPath, targetPort: host.port! });
    try {
      const binding = bindSandboxedExecutable({
        workspaceRoot, sessionTempDir, controlDir, realCommand: node, extraDeniedPaths: [denied],
        spec: { agentId: "codex", provider: "openai", proxySocketPath, proxySessionToken: "ar_sess_fixture" },
      });
      try {
        const argv = ["", "二号 ' $HOME & *", "two\nlines"];
        const text = await runOarCommand(binding.command, ["probe.cjs", denied, ...argv], workspaceRoot, "stdin-ok");
        expect(JSON.parse(text)).toEqual(["stdin-ok", argv, "relay-ok"]);
        expect(fs.readdirSync(binding.command)).toEqual([]);
      } finally {
        binding.dispose();
      }
      expect(fs.readdirSync(controlDir)).toEqual([]);
    } finally {
      await relay.close();
    }
  } finally {
    host.stop(true);
  }
});
