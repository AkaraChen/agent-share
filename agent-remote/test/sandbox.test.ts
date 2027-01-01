import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createSessionProxyTokenStore } from "../src/proxy/index.ts";
import { createSandboxSession } from "../src/sandbox/session.ts";
import type { PlatformSupport } from "@microsoft/mxc-sdk/v1";
import {
  computeAgentPlacement,
  computeEffectiveAgents,
} from "../src/agents/index.ts";
import {
  createSandboxedExecutableWrapper,
  runCommandInsideSandboxWithRelays,
  spawnCommandInsideSandboxWithRelays,
  startHostUnixRelay,
} from "../src/sandbox/relay.ts";
import {
  FORBIDDEN_EGRESS_CIDRS,
  getHostInterfaceIps,
} from "../src/network/ip-guard.ts";
import {
  assertPlacementAllowed,
  buildSandboxFilesystemPolicy,
  buildSandboxNetworkPolicy,
  probeSandboxCapabilities,
  resolveSafeReadonlyExecutablePaths,
  runInSandbox,
  SandboxCapabilityError,
  SandboxPlacementError,
} from "../src/sandbox/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("sandbox placement & network policy invariants", () => {
  test.skipIf(process.platform !== "darwin")(
    "cancellable public-only commands keep the managed Seatbelt proxy in __sandbox-exec",
    async () => {
      const result = await runInSandbox({
        workspaceRoot: fs.realpathSync(makeTempDir("seatbelt-workspace-")),
        networkMode: "public-only",
        command: "printf sandbox-ok",
        signal: new AbortController().signal,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("sandbox-ok");
    },
  );

  test("assertPlacementAllowed rejects inside placement without static API key", () => {
    expect(() =>
      assertPlacementAllowed({ placement: "outside", hasStaticApiKey: false }),
    ).not.toThrow();
    expect(() =>
      assertPlacementAllowed({ placement: "outside", hasStaticApiKey: true }),
    ).not.toThrow();
    expect(() =>
      assertPlacementAllowed({ placement: "inside", hasStaticApiKey: true }),
    ).not.toThrow();
    expect(() =>
      assertPlacementAllowed({ placement: "inside", hasStaticApiKey: false }),
    ).toThrow(SandboxPlacementError);
    expect(() =>
      assertPlacementAllowed({
        placement: "inside",
        hasStaticApiKey: true,
        sandboxAvailable: false,
      }),
    ).toThrow(SandboxCapabilityError);
    expect(() =>
      assertPlacementAllowed({
        placement: "outside",
        hasStaticApiKey: true,
        sandboxAvailable: false,
      }),
    ).not.toThrow();
    expect(computeAgentPlacement(true, true)).toEqual(["outside", "inside"]);
    expect(computeAgentPlacement(true, false)).toEqual(["outside"]);
    expect(
      computeEffectiveAgents(
        [
          {
            id: "codex",
            name: "Codex",
            installed: true,
            installationKind: "available",
            via: "executable",
            command: "/usr/local/bin/codex",
            version: "0.180.0",
            reason: null,
          },
        ],
        { globalDisabledAgents: [], publicSshHost: "", updatedAt: new Date() },
        [],
        () => ({
          provider: "openai",
          apiKey: "sk-test",
          upstreamBaseUrl: "https://api.openai.com",
          source: "environment",
        }),
        false,
      )[0]?.agentPlacement,
    ).toEqual(["outside"]);
  });

  test("buildSandboxNetworkPolicy emits all FORBIDDEN_EGRESS_CIDRS and hostLoopback deny when supported", () => {
    const linuxSupported: PlatformSupport = {
      isSupported: true,
      availableMethods: ["bubblewrap"],
      bubblewrapNetwork: {
        proxyEnforcement: "supported",
        warnings: [],
      },
    };

    const linuxPolicy = buildSandboxNetworkPolicy({
      mode: "public-only",
      platform: "linux",
      support: linuxSupported,
    });
    expect(linuxPolicy.egress?.default).toBe("allow");
    expect(linuxPolicy.ingress).toEqual({ default: "deny", hostLoopback: "deny" });
    const deniedCidrs = linuxPolicy.egress?.deny?.[0]?.to?.map((p) => p.cidr) ?? [];
    for (const cidr of FORBIDDEN_EGRESS_CIDRS) {
      expect(deniedCidrs).toContain(cidr);
    }
    for (const hostIp of getHostInterfaceIps()) {
      const family = net.isIP(hostIp);
      if (family === 4) {
        expect(deniedCidrs).toContain(`${hostIp}/32`);
      } else if (family === 6) {
        expect(deniedCidrs).toContain(`${hostIp}/128`);
      }
    }

    const darwinSupported: PlatformSupport = {
      isSupported: true,
      availableMethods: ["seatbelt"],
    };
    expect(() =>
      buildSandboxNetworkPolicy({
        mode: "public-only",
        platform: "darwin",
        support: darwinSupported,
      }),
    ).toThrow(SandboxCapabilityError);

    const darwinPolicy = buildSandboxNetworkPolicy({
      mode: "public-only",
      platform: "darwin",
      support: darwinSupported,
      proxyUrl: "http://127.0.0.1:41234",
    });
    expect(darwinPolicy.runtimeConfig?.networkProxy).toBe("http://127.0.0.1:41234");
    expect(darwinPolicy.ingress).toEqual({ default: "deny", hostLoopback: "deny" });
  });

  test("an inside session owns its control files, rechecks new roots and disposes once", async () => {
    const sessionTempDir = makeTempDir("ar-session-data-");
    const workspaceRoot = makeTempDir("ar-workspace-");
    const denied = path.join(workspaceRoot, "db");
    const proxyTokenStore = createSessionProxyTokenStore();
    const session = await createSandboxSession({
      agentId: "codex",
      installation: { kind: "available", via: "executable", command: "/bin/sh", version: "1.0.0" },
      sessionTempDir,
      proxyServerPort: 12345,
      proxyTokenStore,
      resolveHostApiKey: () => ({
        apiKey: "test-key", provider: "openai", source: "test", upstreamBaseUrl: "https://example.com",
      }),
      extraDeniedPaths: [denied],
    });
    let controlDir: string;
    try {
      const bound = await session.bindWorkspace({ workspaceRoot });
      const executable = bound.effectiveInstallation;
      if (executable.via !== "executable") throw new Error("Missing launcher");
      controlDir = path.dirname(executable.command);
      expect(fs.lstatSync(controlDir).isDirectory()).toBe(true);
      expect(fs.lstatSync(executable.command).isFile()).toBe(true);
      expect(session.toolPolicy(workspaceRoot).extraDeniedPaths).toEqual([denied, controlDir]);
      await session.releaseWorkspace();

      const alias = path.join(workspaceRoot, "alias");
      fs.symlinkSync(controlDir, alias, process.platform === "win32" ? "junction" : "dir");
      expect(() => session.toolPolicy(alias)).toThrow(/overlap/);
      await expect(session.bindWorkspace({
        workspaceRoot: alias,
        mcpEndpoint: { url: "http://127.0.0.1:12346/mcp", token: "test" },
      })).rejects.toThrow(/overlap/);
      expect(fs.existsSync(path.join(sessionTempDir, "mcp.sock"))).toBe(false);
      expect(proxyTokenStore.size).toBe(1);
    } finally {
      await session.dispose();
    }
    await session.dispose();
    expect(proxyTokenStore.size).toBe(0);
    expect(fs.existsSync(controlDir)).toBe(false);
    expect(fs.readdirSync(sessionTempDir)).toEqual([]);
    await expect(session.bindWorkspace({ workspaceRoot })).rejects.toThrow(/closed/);
  });

  test("createSandboxedExecutableWrapper refuses controlDir overlapping sessionTempDir or workspaceRoot", () => {
    const workspaceRoot = makeTempDir("ar-ctrl-ws-");
    const sessionTempDir = makeTempDir("ar-ctrl-sess-");
    const parentOfSession = makeTempDir("ar-ctrl-parent-");
    const nestedSession = path.join(parentOfSession, "sess");
    fs.mkdirSync(nestedSession, { recursive: true });
    const symlinkToSession = path.join(makeTempDir("ar-ctrl-link-"), "sess-link");
    fs.symlinkSync(sessionTempDir, symlinkToSession);

    const spec = {
      proxySocketPath: path.join(sessionTempDir, "proxy.sock"),
      proxySessionToken: "ar_sess_test_token",
      agentId: "codex",
      provider: "openai",
    };

    const nestedInsideWorkspace = path.join(workspaceRoot, "nested");
    const badControlDirs: Array<[string, string]> = [
      [sessionTempDir, sessionTempDir],
      [path.join(sessionTempDir, "nested"), sessionTempDir],
      [workspaceRoot, sessionTempDir],
      [nestedInsideWorkspace, sessionTempDir],
      [parentOfSession, nestedSession],
      [symlinkToSession, sessionTempDir],
      [path.join(symlinkToSession, "deep"), sessionTempDir],
    ];

    for (const [controlDir, sessDir] of badControlDirs) {
      expect(() =>
        createSandboxedExecutableWrapper({
          sessionTempDir: sessDir,
          controlDir,
          workspaceRoot,
          realCommand: "/bin/sh",
          spec,
        }),
      ).toThrow(/must not overlap/i);
    }
    expect(fs.existsSync(nestedInsideWorkspace)).toBe(false);

    expect(() =>
      createSandboxedExecutableWrapper({
        sessionTempDir,
        controlDir: os.tmpdir(),
        workspaceRoot,
        realCommand: "/bin/sh",
        spec,
      }),
    ).toThrow(/broad host directory/i);
  });

  test("runInSandbox, runCommandInsideSandboxWithRelays, and spawnCommandInsideSandboxWithRelays reject sandbox-writable roots overlapping os.tmpdir()", async () => {
    const tmpRoot = os.tmpdir();
    const safeDir = makeTempDir("ar-tmp-overlap-safe-");
    const listTmpControlDirs = () =>
      fs
        .readdirSync(tmpRoot)
        .filter((name) => name.startsWith("agent-remote-exec-") || name.startsWith("agent-remote-relay-"))
        .sort();
    const before = listTmpControlDirs();

    const spec = {
      proxySocketPath: path.join(safeDir, "proxy.sock"),
      proxySessionToken: "ar_sess_overlap_test",
      agentId: "codex",
      provider: "openai",
    };

    await expect(
      runInSandbox({
        command: "echo should-not-run",
        workspaceRoot: tmpRoot,
        sessionTempDir: safeDir,
        networkMode: "none",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/overlap/i);

    await expect(
      runInSandbox({
        command: "echo should-not-run",
        workspaceRoot: safeDir,
        sessionTempDir: tmpRoot,
        networkMode: "none",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/overlap/i);

    await expect(
      runCommandInsideSandboxWithRelays({
        workspaceRoot: tmpRoot,
        sessionTempDir: safeDir,
        spec,
        targetArgv: ["/bin/sh", "-c", "echo should-not-run"],
      }),
    ).rejects.toThrow(/overlap/i);

    await expect(
      spawnCommandInsideSandboxWithRelays({
        workspaceRoot: safeDir,
        sessionTempDir: tmpRoot,
        spec,
        targetArgv: ["/bin/sh", "-c", "echo should-not-run"],
      }),
    ).rejects.toThrow(/overlap/i);

    expect(listTmpControlDirs()).toEqual(before);
  });
});

describe("MXC v1 real bubblewrap execution on Linux", () => {
  test("enforces workspace writability, outside read-only/unwritable, deniedPaths, env isolation, and offline network", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspace = makeTempDir("ar-sbx-ws-");
    const outsideDir = makeTempDir("ar-sbx-out-");
    const secretDir = makeTempDir("ar-sbx-secret-");
    const secretFile = path.join(secretDir, "id_rsa");
    fs.writeFileSync(secretFile, "PRIVATE_KEY_MATERIAL", "utf8");

    // 1. stdout / exitCode and workspaceRoot writability
    const writeRes = await runInSandbox({
      command: `sh -c 'echo sandbox-ok && echo written > "${path.join(workspace, "created.txt")}"'`,
      workspaceRoot: workspace,
      networkMode: "none",
      timeoutMs: 10_000,
    });
    expect(writeRes.exitCode).toBe(0);
    expect(writeRes.stdout.trim()).toBe("sandbox-ok");
    expect(fs.readFileSync(path.join(workspace, "created.txt"), "utf8").trim()).toBe("written");

    // 2. Outside workspace is NOT writable
    const outsideWrite = await runInSandbox({
      command: `sh -c 'echo nope > "${path.join(outsideDir, "escaped.txt")}"'`,
      workspaceRoot: workspace,
      networkMode: "none",
      timeoutMs: 10_000,
    });
    expect(outsideWrite.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(outsideDir, "escaped.txt"))).toBe(false);

    // 3. deniedPaths sensitive file is NOT readable
    const deniedRead = await runInSandbox({
      command: `sh -c 'cat "${secretFile}"'`,
      workspaceRoot: workspace,
      extraDeniedPaths: [secretDir],
      networkMode: "none",
      timeoutMs: 10_000,
    });
    expect(deniedRead.exitCode).not.toBe(0);
    expect(deniedRead.stdout).not.toContain("PRIVATE_KEY_MATERIAL");

    // 4. inheritDefaultEnvironment: false filters host secret env vars
    const prevSecret = process.env.AGENT_REMOTE_TEST_HOST_SECRET;
    process.env.AGENT_REMOTE_TEST_HOST_SECRET = "super-secret-host-token";
    try {
      const envRes = await runInSandbox({
        command: `sh -c 'printf "%s|%s" "$AGENT_REMOTE_TEST_HOST_SECRET" "$SANDBOX_SAFE_VAR"'`,
        workspaceRoot: workspace,
        extraEnv: { SANDBOX_SAFE_VAR: "visible" },
        networkMode: "none",
        timeoutMs: 10_000,
      });
      expect(envRes.exitCode).toBe(0);
      expect(envRes.stdout).toBe("|visible");
    } finally {
      if (prevSecret === undefined) {
        delete process.env.AGENT_REMOTE_TEST_HOST_SECRET;
      } else {
        process.env.AGENT_REMOTE_TEST_HOST_SECRET = prevSecret;
      }
    }

    // 5. "none" network policy blocks loopback access to a host listener
    const loopbackServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("HOST_LOOPBACK_REACHED"),
    });
    try {
      const netRes = await runInSandbox({
        command: `sh -c 'bun -e "const r = await fetch(\\"http://127.0.0.1:${loopbackServer.port}\\"); console.log(await r.text());"'`,
        workspaceRoot: workspace,
        networkMode: "none",
        timeoutMs: 10_000,
      });
      expect(netRes.exitCode).not.toBe(0);
      expect(netRes.stdout).not.toContain("HOST_LOOPBACK_REACHED");
    } finally {
      loopbackServer.stop(true);
    }

    // 6. Fail-closed when host lacks slirp4netns for "public-only"
    if (!caps.canEnforcePublicOnlyNetwork) {
      await expect(
        runInSandbox({
          command: "echo should-not-run",
          workspaceRoot: workspace,
          networkMode: "public-only",
          timeoutMs: 10_000,
        }),
      ).rejects.toBeInstanceOf(SandboxCapabilityError);
    }
  });

  test("tightens inside sandbox mounts: executes script directly under $HOME without exposing ~/.claude.json, ~/.codex/auth.json, or ~/.secret.txt", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspace = makeTempDir("ar-sbx-home-ws-");
    const fakeHome = makeTempDir("ar-sbx-fake-home-");
    const sessionTempDir = makeTempDir("ar-sbx-home-tmp-");

    const claudeJson = path.join(fakeHome, ".claude.json");
    const codexDir = path.join(fakeHome, ".codex");
    const codexAuth = path.join(codexDir, "auth.json");
    const secretTxt = path.join(fakeHome, ".secret.txt");
    const homeScript = path.join(fakeHome, "run-in-home.sh");

    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(claudeJson, '{"primaryApiKey":"sk-ant-secret-claude"}', "utf8");
    fs.writeFileSync(codexAuth, '{"OPENAI_API_KEY":"sk-secret-codex"}', "utf8");
    fs.writeFileSync(secretTxt, "TOP_SECRET_HOME_FILE", "utf8");
    fs.writeFileSync(
      homeScript,
      `#!/bin/sh
echo "SCRIPT_EXECUTED_OK"
cat "${claudeJson}" 2>/dev/null || echo "CLAUDE_BLOCKED"
cat "${codexAuth}" 2>/dev/null || echo "CODEX_BLOCKED"
cat "${secretTxt}" 2>/dev/null || echo "SECRET_BLOCKED"
`,
      { mode: 0o755 },
    );

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const safeReadonly = resolveSafeReadonlyExecutablePaths(homeScript);
      expect(safeReadonly).toContain(homeScript);
      expect(safeReadonly).not.toContain(fakeHome);

      const fsPolicy = buildSandboxFilesystemPolicy({
        workspaceRoot: workspace,
        sessionTempDir,
        extraReadonlyPaths: [fakeHome, "/", os.tmpdir(), ...safeReadonly],
      });
      expect(fsPolicy.readonlyPaths).not.toContain(fakeHome);
      expect(fsPolicy.readonlyPaths).not.toContain("/");
      expect(fsPolicy.readonlyPaths).not.toContain(path.resolve(os.tmpdir()));
      expect(fsPolicy.deniedPaths).toContain(claudeJson);
      expect(fsPolicy.deniedPaths).toContain(codexDir);

      const res = await runInSandbox({
        command: `"${homeScript}"`,
        workspaceRoot: workspace,
        sessionTempDir,
        extraReadonlyPaths: safeReadonly,
        networkMode: "none",
        timeoutMs: 10_000,
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("SCRIPT_EXECUTED_OK");
      expect(res.stdout).toContain("CLAUDE_BLOCKED");
      expect(res.stdout).toContain("CODEX_BLOCKED");
      expect(res.stdout).toContain("SECRET_BLOCKED");
      expect(res.stdout).not.toContain("sk-ant-secret-claude");
      expect(res.stdout).not.toContain("sk-secret-codex");
      expect(res.stdout).not.toContain("TOP_SECRET_HOME_FILE");
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
    }
  });

  test("compiled dist/agent-remote probe succeeds in empty /tmp with canEnforceNoneNetwork=true and bubblewrap", async () => {
    const repoRoot = path.resolve(import.meta.dir, "..");
    const binPath = path.join(repoRoot, "dist", "agent-remote");
    if (!fs.existsSync(binPath)) {
      const buildProc = Bun.spawnSync(["bun", "run", "compile"], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(buildProc.exitCode).toBe(0);
    }

    const emptyTmp = makeTempDir("ar-compiled-probe-");
    const proc = Bun.spawnSync([binPath, "probe"], {
      cwd: emptyTmp,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(proc.stdout.toString("utf8")) as {
      canEnforceNoneNetwork: boolean;
      support: { isSupported: boolean; availableMethods: string[] };
      backends: Array<{ backend: string }>;
    };
    expect(parsed.canEnforceNoneNetwork).toBe(true);
    expect(parsed.support.isSupported).toBe(true);
    expect(parsed.support.availableMethods).toContain("bubblewrap");
    expect(parsed.backends.some((b) => b.backend === "bubblewrap")).toBe(true);
  });

  test("createSandboxedExecutableWrapper isolates host wrapper, exec config, and relay spec from writable sessionTempDir", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspaceRoot = makeTempDir("ar-wrap-ws-");
    const sessionTempDir = makeTempDir("ar-wrap-sess-");
    const controlDir = makeTempDir("ar-wrap-ctrl-");
    const binDir = makeTempDir("ar-wrap-bin-");

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    const proxySocketPath = path.join(sessionTempDir, "proxy.sock");
    const relay = await startHostUnixRelay({
      socketPath: proxySocketPath,
      targetPort: mockServer.port!,
    });

    try {
      const configPath = path.join(controlDir, "sandbox-exec-config.json");
      const relaySpecPath = path.join(controlDir, "sandbox-relay-spec.json");
      const targetScript = path.join(binDir, "probe-wrapper.sh");
      fs.writeFileSync(
        targetScript,
        `#!/bin/sh
echo "TOKEN=$OPENAI_API_KEY"
echo "BASE=$OPENAI_BASE_URL"
echo "HOME_ENTRIES=$(ls -A "$HOME" | tr '\\n' ',')"
(echo "PWNED" > "${path.join(controlDir, "sandboxed-agent-wrapper.sh")}") 2>/dev/null && echo "WRAPPER_WRITABLE" || echo "WRAPPER_PROTECTED"
(echo "PWNED" > "${configPath}") 2>/dev/null && echo "CONFIG_WRITABLE" || echo "CONFIG_PROTECTED"
(echo "PWNED" > "${relaySpecPath}") 2>/dev/null && echo "SPEC_WRITABLE" || echo "SPEC_PROTECTED"
cat "${path.join(controlDir, "sandboxed-agent-wrapper.sh")}" 2>/dev/null && echo "WRAPPER_READABLE" || echo "WRAPPER_HIDDEN"
cat "${configPath}" 2>/dev/null && echo "CONFIG_READABLE" || echo "CONFIG_HIDDEN"
`,
        { mode: 0o755 },
      );

      const wrapperPath = createSandboxedExecutableWrapper({
        sessionTempDir,
        controlDir,
        workspaceRoot,
        realCommand: targetScript,
        spec: {
          proxySocketPath,
          proxySessionToken: "ar_sess_wrapper_isolation_test",
          agentId: "codex",
          provider: "openai",
        },
      });

      expect(path.dirname(wrapperPath)).toBe(path.resolve(controlDir));
      expect(fs.existsSync(path.join(sessionTempDir, "sandboxed-agent-wrapper.sh"))).toBe(false);
      expect(fs.existsSync(path.join(sessionTempDir, "sandbox-exec-config.json"))).toBe(false);
      expect(fs.existsSync(path.join(sessionTempDir, "sandbox-relay-spec.json"))).toBe(false);

      const wrapperBefore = fs.readFileSync(wrapperPath, "utf8");
      const configBefore = fs.readFileSync(configPath, "utf8");
      const specBefore = fs.readFileSync(relaySpecPath, "utf8");

      const proc = Bun.spawnSync([wrapperPath], {
        cwd: workspaceRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = proc.stdout.toString("utf8");
      expect(proc.exitCode).toBe(0);
      expect(stdout).toContain("TOKEN=ar_sess_wrapper_isolation_test");
      expect(stdout).toContain("BASE=http://127.0.0.1:");
      expect(stdout).toContain("WRAPPER_PROTECTED");
      expect(stdout).toContain("CONFIG_PROTECTED");
      expect(stdout).toContain("SPEC_PROTECTED");
      expect(stdout).toContain("WRAPPER_HIDDEN");
      expect(stdout).toContain("CONFIG_HIDDEN");
      expect(stdout).not.toContain("sandboxed-agent-wrapper.sh");
      expect(stdout).not.toContain("sandbox-exec-config.json");
      expect(stdout).not.toContain("sandbox-relay-spec.json");

      expect(fs.readFileSync(wrapperPath, "utf8")).toBe(wrapperBefore);
      expect(fs.readFileSync(configPath, "utf8")).toBe(configBefore);
      expect(fs.readFileSync(relaySpecPath, "utf8")).toBe(specBefore);
    } finally {
      await relay.close();
      mockServer.stop();
    }
  });

  test("runInSandbox with AbortSignal keeps host config outside writable sessionTempDir even under concurrency", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspaceRoot = makeTempDir("ar-sig-ws-");
    const sessionTempDir = makeTempDir("ar-sig-sess-");

    const [res1, res2] = await Promise.all([
      runInSandbox({
        command: `sh -c 'ls -A "$HOME"'`,
        workspaceRoot,
        sessionTempDir,
        networkMode: "none",
        signal: new AbortController().signal,
        timeoutMs: 10_000,
      }),
      runInSandbox({
        command: `sh -c 'ls -A "$HOME"'`,
        workspaceRoot,
        sessionTempDir,
        networkMode: "none",
        signal: new AbortController().signal,
        timeoutMs: 10_000,
      }),
    ]);

    expect(res1.exitCode).toBe(0);
    expect(res2.exitCode).toBe(0);
    expect(res1.stdout.trim()).toBe("");
    expect(res2.stdout.trim()).toBe("");
    expect(fs.readdirSync(sessionTempDir)).toEqual([]);
  });

  test("runInSandbox cleans up host control directory when AbortSignal actually aborts", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspaceRoot = makeTempDir("ar-abort-ctrl-ws-");
    const sessionTempDir = makeTempDir("ar-abort-ctrl-sess-");
    const readyFile = path.join(workspaceRoot, "ready.txt");
    const listExecDirs = () =>
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("agent-remote-exec-"));
    const before = new Set(listExecDirs());

    const controller = new AbortController();
    const runPromise = runInSandbox({
      command: `echo ready > "${readyFile}" && sleep 10`,
      workspaceRoot,
      sessionTempDir,
      networkMode: "none",
      signal: controller.signal,
      timeoutMs: 10_000,
    });

    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(fs.existsSync(readyFile)).toBe(true);

    controller.abort();
    await expect(runPromise).rejects.toThrow(/aborted/i);

    const leaked = listExecDirs().filter((name) => !before.has(name));
    expect(leaked).toEqual([]);
    expect(fs.readdirSync(sessionTempDir)).toEqual([]);
  });

  test("runCommandInsideSandboxWithRelays keeps sandbox-relay-spec.json outside writable sessionTempDir", async () => {
    const caps = probeSandboxCapabilities();
    expect(caps.support.isSupported).toBe(true);
    expect(caps.support.availableMethods).toContain("bubblewrap");

    const workspaceRoot = makeTempDir("ar-relay-ws-");
    const sessionTempDir = makeTempDir("ar-relay-sess-");
    const binDir = makeTempDir("ar-relay-bin-");
    const probeScript = path.join(binDir, "probe.sh");
    fs.writeFileSync(
      probeScript,
      `#!/bin/sh
echo "TOKEN=$OPENAI_API_KEY"
echo "HOME_ENTRIES=$(ls -A "$HOME" | tr '\\n' ',')"
`,
      { mode: 0o755 },
    );

    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    const proxySocketPath = path.join(sessionTempDir, "proxy.sock");
    const relay = await startHostUnixRelay({
      socketPath: proxySocketPath,
      targetPort: mockServer.port!,
    });

    try {
      const res = await runCommandInsideSandboxWithRelays({
        workspaceRoot,
        sessionTempDir,
        spec: {
          proxySocketPath,
          proxySessionToken: "ar_sess_relay_ro_test",
          agentId: "codex",
          provider: "openai",
        },
        targetArgv: [probeScript],
        timeoutMs: 10_000,
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("TOKEN=ar_sess_relay_ro_test");
      expect(res.stdout).not.toContain("sandbox-relay-spec.json");
      expect(fs.existsSync(path.join(sessionTempDir, "sandbox-relay-spec.json"))).toBe(false);
    } finally {
      await relay.close();
      mockServer.stop();
    }
  });
});
