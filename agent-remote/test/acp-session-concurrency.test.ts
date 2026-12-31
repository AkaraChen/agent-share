import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable, Transform, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  type PromptRequest,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import {
  defineRuntime,
  type ControlOutcome,
  type Event as OarEvent,
  type RawEvent,
  type Runtime,
  type Session as OarSession,
  type SessionOptions,
} from "@botiverse/oar";
import { asc, eq } from "drizzle-orm";
import {
  AcpSessionManager,
  type SessionLease,
  appendAcpSessionEvent,
  clearModelCatalogCache,
  getUserAcpSession,
  serveAcpOverChannel,
  type AuthenticatedSshUser,
} from "../src/acp/index.ts";
import {
  acpSessionEvents,
  openDatabase,
  user as userTable,
} from "../src/db/index.ts";
import { probeSandboxCapabilities } from "../src/sandbox/index.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface MockHooks {
  onListModels?: () => Promise<void>;
  onSessionOpen?: (opts: SessionOptions) => Promise<void> | void;
  onSessionDispose?: (nativeId: string) => Promise<void> | void;
  onConfigure?: () => Promise<void> | void;
  onPrompt?: (ctx: { input: string; emitText: (text: string) => void }) => Promise<void>;
}

function createMockRuntime(hooks: MockHooks = {}): Runtime {
  const id = "mock-concurrency-agent";
  return defineRuntime({
    id,
    installation: async () => ({
      kind: "available" as const,
      via: "executable" as const,
      command: "/usr/bin/true",
      version: "1.0.0",
    }),
    sessionCapabilities: () => ({ images: false }),
    listModels: async () => {
      await hooks.onListModels?.();
      return {
        kind: "ok" as const,
        models: [
          { id: "model-a", label: "Model A" },
          { id: "model-b", label: "Model B" },
          { id: "model-c", label: "Model C" },
        ],
      };
    },
    session: async (_installation: unknown, opts: SessionOptions): Promise<OarSession> => {
      await hooks.onSessionOpen?.(opts);
      const nativeId =
        opts.fork !== undefined
          ? `native_fork_${crypto.randomUUID()}`
          : (opts.resume ?? `native_${crypto.randomUUID()}`);
      const eventObs = new Set<(e: OarEvent) => void>();
      const rawObs = new Set<(r: RawEvent) => void>();
      let seq = 0;

      const emitFrame = (events: Array<Record<string, unknown>>) => {
        const s = seq++;
        const receivedAt = Date.now();
        const frame = {
          kind: "frame",
          sessionId: nativeId,
          agentPath: [],
          seq: s,
          receivedAt,
          body: { type: "test", native: null, events },
        } as unknown as RawEvent;
        for (const o of rawObs) o(frame);
        for (const ev of events) {
          const full = { ...ev, sessionId: nativeId, agentPath: [], seq: s, receivedAt } as unknown as OarEvent;
          for (const o of eventObs) o(full);
        }
      };

      return {
        id: nativeId,
        runtime: id,
        placement: null,
        capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
        prompt: async (input: string): Promise<ControlOutcome> => {
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `req_${reqSeq}`;
          const reqRec = { kind: "request", id: requestId, direction: "toRuntime", sessionId: nativeId, agentPath: [], seq: reqSeq, receivedAt: Date.now(), body: { kind: "prompt", input } } as unknown as RawEvent;
          const resRec = { kind: "response", requestId, sessionId: nativeId, agentPath: [], seq: resSeq, receivedAt: Date.now(), body: { kind: "accepted" } } as unknown as RawEvent;
          for (const o of rawObs) { o(reqRec); o(resRec); }
          void (async () => {
            await Promise.resolve();
            if (hooks.onPrompt) {
              await hooks.onPrompt({ input, emitText: (text) => emitFrame([{ kind: "text_delta", text }]) });
            } else {
              emitFrame([{ kind: "text_delta", text: `reply:${input}` }]);
            }
            emitFrame([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
          })();
          return { kind: "accepted", seq: reqSeq, requestId, request: reqRec as never, response: resRec as never } as unknown as ControlOutcome;
        },
        configure: async () => {
          await hooks.onConfigure?.();
          return { kind: "accepted" as const, requestId: `cfg_${seq}`, seq: seq++, response: {} as never };
        },
        queue: async () => ({ kind: "rejected" as const, requestId: "r", code: "unsupported" as const, reason: "unused" }),
        abort: async () => ({ kind: "accepted" as const, requestId: "a", seq: seq++, response: {} as never }),
        dispose: async () => {
          await hooks.onSessionDispose?.(nativeId);
        },
        events: (o: (e: OarEvent) => void) => { eventObs.add(o); return () => eventObs.delete(o); },
        rawEvents: (o: (r: RawEvent) => void) => { rawObs.add(o); return () => rawObs.delete(o); },
        records: () => [],
        graph: () => ({ rootId: nativeId, nodes: {}, edges: [] }),
        model: () => ({ value: null, seq }),
        effort: () => ({ value: null, seq }),
        serviceTier: () => ({ value: null, seq }),
        usage: () => ({ value: { total: null, byAgent: {}, unattributed: null }, seq }),
        contextUsage: () => ({ value: null, seq }),
        status: () => ({ value: { kind: "idle" as const }, seq }),
      } as unknown as OarSession;
    },
  } as unknown as Parameters<typeof defineRuntime>[0]);
}

function createHarness(hooks: MockHooks = {}, opts?: { sessionManager?: AcpSessionManager }) {
  const dbCtx = openDatabase(":memory:");
  const sessionManager = opts?.sessionManager ?? new AcpSessionManager();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-conc-data-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-conc-cwd-"));
  const now = new Date();
  const user: AuthenticatedSshUser = {
    id: "user-acp-concurrency",
    username: "tester",
    name: "Tester",
    role: "admin",
    disabledAgents: [],
  };
  dbCtx.db.insert(userTable).values({
    id: user.id,
    name: user.name,
    email: "tester@example.com",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
    username: user.username,
    displayUsername: user.username,
    role: user.role,
    banned: false,
    disabledAgents: "[]",
  }).run();
  const runtime = createMockRuntime(hooks);

  cleanups.push(() => {
    dbCtx.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  async function connect(
    onUpdate?: (update: SessionUpdate) => void,
    opts?: {
      localMode?: { allowHome?: boolean };
      onServerWrite?: (chunk: string) => Promise<void> | void;
    },
  ) {
    const c2s = new PassThrough();
    const s2c = opts?.onServerWrite
      ? new Transform({
          highWaterMark: 1,
          transform(chunk, _enc, cb) {
            Promise.resolve(opts.onServerWrite!(String(chunk))).then(
              () => cb(null, chunk),
              (err) => cb(err instanceof Error ? err : new Error(String(err))),
            );
          },
        })
      : new PassThrough();
    const gateway = await serveAcpOverChannel({
      channel: { readable: c2s, writable: s2c },
      db: dbCtx.db,
      sessionManager,
      user,
      execCommand: { agentId: runtime.id, placement: "outside", tools: "client" },
      dataDir,
      localMode: opts?.localMode,
      runtimes: [runtime],
      probeAgents: async () => [{
        id: runtime.id,
        name: runtime.id,
        installed: true,
        installationKind: "available" as const,
        via: "executable" as const,
        command: "/usr/bin/true",
        version: "1.0.0",
        reason: null,
      }],
      resolveHostApiKey: () => null,
    });
    const clientConn = createAcpClientApp({ name: "concurrency-test-client" })
      .onNotification("session/update", ({ params }) => onUpdate?.(params.update))
      .onRequest("session/request_permission", async () => ({
        outcome: { outcome: "selected", optionId: "allow_once" },
      }))
      .connect(
        ndJsonStream(
          Writable.toWeb(c2s) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(s2c) as unknown as ReadableStream<Uint8Array>,
        ),
      ).agent;

    await clientConn.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "concurrency-test-client", version: "1.0.0" },
      clientCapabilities: {},
    });

    const close = async () => {
      c2s.end();
      s2c.end();
      await gateway.dispose();
    };
    cleanups.push(close);
    return { rpc: clientConn, close };
  }

  const seqs = (sessionId: string) =>
    dbCtx.db
      .select({ seq: acpSessionEvents.seq })
      .from(acpSessionEvents)
      .where(eq(acpSessionEvents.sessionId, sessionId))
      .orderBy(asc(acpSessionEvents.seq))
      .all()
      .map((r) => r.seq);

  return { dbCtx, user, runtime, dataDir, cwd, connect, seqs };
}

async function expectRejects(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("Expected promise to reject");
}

async function expectInvalidParams(promise: Promise<unknown>, pattern: RegExp) {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  const rpcErr = caught as { code?: number; message?: string; data?: unknown } | undefined;
  expect(rpcErr?.code).toBe(-32602);
  expect(String(rpcErr?.data ?? rpcErr?.message ?? "")).toMatch(pattern);
}

describe("ACP cross-connection session concurrency control", () => {
  it("blocks concurrent load, resume, fork, and delete from another connection during an active turn", async () => {
    const turnEntered = deferred();
    const releaseTurn = deferred();
    cleanups.push(() => releaseTurn.resolve());
    let openCount = 0;

    const h = createHarness({
      onSessionOpen: () => { openCount += 1; },
      onPrompt: async ({ emitText }) => {
        emitText("part-1");
        turnEntered.resolve();
        await releaseTurn.promise;
        emitText("part-2");
      },
    });
    const connBUpdates: SessionUpdate[] = [];
    const connA = await h.connect();
    const connB = await h.connect((u) => connBUpdates.push(u));

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const turn1 = connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "t1" }] });
    await turnEntered.promise;

    await expectInvalidParams(connB.rpc.request("session/load", { sessionId, cwd: h.cwd, mcpServers: [] }), /busy/i);
    expect(connBUpdates).toHaveLength(0);
    await expectInvalidParams(connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] }), /busy/i);
    await expectInvalidParams(connB.rpc.request("session/fork", { sessionId, cwd: h.cwd }), /idle|busy/i);
    await expectInvalidParams(connB.rpc.request("session/delete", { sessionId }), /busy/i);

    expect(openCount).toBe(1);
    expect(getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id })).not.toBeNull();

    releaseTurn.resolve();
    expect((await turn1).stopReason).toBe("end_turn");
    const seqs = h.seqs(sessionId);
    expect(seqs.length).toBeGreaterThanOrEqual(3);
    expect(seqs).toEqual(seqs.map((_, i) => i));
  });

  it("cleanly hands off an idle session across connections, preserves monotonic seq and clientStubDir, and invalidates stale owner", async () => {
    const resumes: Array<string | undefined> = [];
    let disposeCount = 0;
    const h = createHarness({
      onSessionOpen: (opts) => { resumes.push(opts.resume); },
      onSessionDispose: () => { disposeCount += 1; },
    });
    const connA = await h.connect();
    const connB = await h.connect();

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    expect((await connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "t1" }] })).stopReason).toBe("end_turn");

    const stubDir = path.resolve(h.dataDir, "client-stubs", h.user.id, sessionId);
    const seqs1 = h.seqs(sessionId);
    const nativeId = getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id })?.nativeSessionId;
    expect(nativeId).toBeTruthy();

    await connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });
    expect(disposeCount).toBe(1);
    expect(fs.existsSync(stubDir)).toBe(true);
    await expectInvalidParams(connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "stale" }] }), /not loaded/i);

    expect((await connB.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "t2" }] })).stopReason).toBe("end_turn");
    expect(resumes).toEqual([undefined, nativeId!]);
    const seqs2 = h.seqs(sessionId);
    expect(seqs2.length).toBeGreaterThan(seqs1.length);
    expect(seqs2).toEqual(seqs2.map((_, i) => i));

    await connA.close();
    expect(fs.existsSync(stubDir)).toBe(true);
    expect((await connB.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "t3" }] })).stopReason).toBe("end_turn");
    const seqs3 = h.seqs(sessionId);
    expect(seqs3.length).toBeGreaterThan(seqs2.length);
    expect(seqs3).toEqual(seqs3.map((_, i) => i));
  });

  it("prevents concurrent session/resume races during async restore and releases lock on disconnect", async () => {
    let listCalls = 0;
    const secondListEntered = deferred();
    const releaseSecondList = deferred();
    cleanups.push(() => releaseSecondList.resolve());

    const h = createHarness({
      onListModels: async () => {
        listCalls += 1;
        if (listCalls === 2) {
          secondListEntered.resolve();
          await releaseSecondList.promise;
        }
      },
    });
    const connA = await h.connect();
    const connB = await h.connect();
    const connC = await h.connect();

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await connA.rpc.request("session/close", { sessionId });

    clearModelCatalogCache();
    const resumeB = connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });
    await secondListEntered.promise;

    await expectInvalidParams(connC.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] }), /busy/i);
    await expectInvalidParams(connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] }), /busy/i);

    const closeB = connB.close();
    releaseSecondList.resolve();
    await Promise.allSettled([resumeB, closeB]);

    await connC.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });
    expect((await connC.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "ok" }] })).stopReason).toBe("end_turn");
  });

  it("guards source session during fork and waits for in-flight disposal on reconnect", async () => {
    const forkEntered = deferred();
    const releaseFork = deferred();
    const disposeEntered = deferred();
    const releaseDispose = deferred();
    cleanups.push(() => { releaseFork.resolve(); releaseDispose.resolve(); });

    let blockDispose = false;
    let disposeDone = false;
    let openedAfterDispose = false;

    const h = createHarness({
      onSessionOpen: async (opts) => {
        if (opts.fork !== undefined) {
          forkEntered.resolve();
          await releaseFork.promise;
        }
        if (blockDispose) openedAfterDispose = disposeDone;
      },
      onSessionDispose: async () => {
        if (blockDispose) {
          disposeEntered.resolve();
          await releaseDispose.promise;
          disposeDone = true;
        }
      },
    });
    const connA = await h.connect();
    const connB = await h.connect();

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "seed" }] });

    const forkPromise = connB.rpc.request("session/fork", { sessionId, cwd: h.cwd });
    await forkEntered.promise;
    await expectInvalidParams(connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "blocked" }] }), /busy/i);
    await expectInvalidParams(connA.rpc.request("session/delete", { sessionId }), /busy/i);

    releaseFork.resolve();
    expect((await forkPromise).sessionId).toBeTruthy();

    blockDispose = true;
    const closeA = connA.close();
    await disposeEntered.promise;
    const resumeB = connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });

    releaseDispose.resolve();
    await closeA;
    await resumeB;

    expect(fs.existsSync(path.resolve(h.dataDir, "client-stubs", h.user.id, sessionId))).toBe(true);
    expect((await connB.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "after" }] })).stopReason).toBe("end_turn");
    expect(openedAfterDispose).toBe(true);
  });

  it("evicts idle owner on cross-connection delete and blocks takeover during set_config_option", async () => {
    const cfgEntered = deferred();
    const releaseCfg = deferred();
    cleanups.push(() => releaseCfg.resolve());
    let disposeCount = 0;

    const h = createHarness({
      onSessionDispose: () => { disposeCount += 1; },
      onConfigure: async () => {
        cfgEntered.resolve();
        await releaseCfg.promise;
      },
    });
    const connA = await h.connect();
    const connB = await h.connect();

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "open" }] });

    const cfgPromise = connA.rpc.request("session/set_config_option", { sessionId, configId: "model", value: "model-b" });
    await cfgEntered.promise;
    await expectInvalidParams(connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] }), /busy/i);
    releaseCfg.resolve();
    await cfgPromise;

    await connB.rpc.request("session/delete", { sessionId });
    expect(disposeCount).toBe(1);
    expect(getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id })).toBeNull();
    await expectRejects(connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "gone" }] }));
  });

  it("disposes late runtime and preserves DB state when disconnecting mid-runtime-init before takeover", async () => {
    const openEntered = deferred();
    const releaseOpen = deferred();
    cleanups.push(() => releaseOpen.resolve());
    let openCalls = 0;
    const disposedIds: string[] = [];

    const h = createHarness({
      onSessionOpen: async () => {
        openCalls += 1;
        if (openCalls === 1) {
          openEntered.resolve();
          await releaseOpen.promise;
        }
      },
      onSessionDispose: (nativeId) => {
        disposedIds.push(nativeId);
      },
    });
    const connA = await h.connect();
    const connB = await h.connect();

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const promptA = connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "from A" }] });
    await openEntered.promise;

    const closeA = connA.close();
    const resumeB = connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });

    // Unblock Conn A's stale runtime open; Conn A must dispose it without writing DB or racing Conn B
    releaseOpen.resolve();
    await Promise.allSettled([promptA, closeA]);
    await resumeB;

    expect(disposedIds).toHaveLength(1);
    expect(
      getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id })?.nativeSessionId,
    ).toBeNull();

    expect((await connB.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "from B" }] })).stopReason).toBe("end_turn");
    const saved = getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id });
    expect(saved?.nativeSessionId).toBeTruthy();
    expect(saved?.nativeSessionId).not.toBe(disposedIds[0]);
    const seqs = h.seqs(sessionId);
    expect(seqs.length).toBeGreaterThanOrEqual(2);
    expect(seqs).toEqual(seqs.map((_, i) => i));
  });

  it("does not overwrite DB when disconnecting mid-configure or mid-workspace-switch before takeover", async () => {
    const cfgEntered = deferred();
    const releaseCfg = deferred();
    const disposeEntered = deferred();
    const releaseDispose = deferred();
    cleanups.push(() => { releaseCfg.resolve(); releaseDispose.resolve(); });
    let blockDispose = false;

    const h = createHarness({
      onConfigure: async () => {
        cfgEntered.resolve();
        await releaseCfg.promise;
      },
      onSessionDispose: async () => {
        if (blockDispose) {
          disposeEntered.resolve();
          await releaseDispose.promise;
        }
      },
    });
    const connA = await h.connect();
    const connB = await h.connect();

    // 1. Model configure interrupted by disconnect
    const { sessionId: sModel } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await connA.rpc.request("session/prompt", { sessionId: sModel, prompt: [{ type: "text", text: "init" }] });
    const cfgA = connA.rpc.request("session/set_config_option", { sessionId: sModel, configId: "model", value: "model-b" });
    await cfgEntered.promise;

    const closeA = connA.close();
    const resumeB = connB.rpc.request("session/resume", { sessionId: sModel, cwd: h.cwd, mcpServers: [] });
    releaseCfg.resolve();
    await Promise.allSettled([cfgA, closeA]);
    await resumeB;

    expect(getUserAcpSession(h.dbCtx.db, { sessionId: sModel, userId: h.user.id, agentId: h.runtime.id })?.model).toBe("model-a");
    await connB.rpc.request("session/set_config_option", { sessionId: sModel, configId: "model", value: "model-c" });
    expect(getUserAcpSession(h.dbCtx.db, { sessionId: sModel, userId: h.user.id, agentId: h.runtime.id })?.model).toBe("model-c");

    // 2. Workspace tools switch interrupted by disconnect (requires host sandbox backend)
    if (probeSandboxCapabilities().canEnforceNoneNetwork) {
      const connC = await h.connect(undefined, { localMode: {} });
      const connD = await h.connect(undefined, { localMode: {} });
      const { sessionId: sTools } = await connC.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
      await connC.rpc.request("session/prompt", { sessionId: sTools, prompt: [{ type: "text", text: "init" }] });

      blockDispose = true;
      const switchC = connC.rpc.request("session/set_config_option", {
        sessionId: sTools,
        configId: "workspace_tools",
        value: "sandbox",
      });
      await disposeEntered.promise;

      const closeC = connC.close();
      const resumeD = connD.rpc.request("session/resume", { sessionId: sTools, cwd: h.cwd, mcpServers: [] });
      blockDispose = false;
      releaseDispose.resolve();
      await Promise.allSettled([switchC, closeC]);
      await resumeD;

      expect(getUserAcpSession(h.dbCtx.db, { sessionId: sTools, userId: h.user.id, agentId: h.runtime.id })?.toolsLocation).toBe("client");
    }
  });

  it("waits for source session disposal to finish before opening a native fork, and releases lock after runtime init error", async () => {
    const disposeEntered = deferred();
    const releaseDispose = deferred();
    cleanups.push(() => releaseDispose.resolve());
    let blockDispose = false;
    let disposeDone = false;
    let forkOpenedAfterDispose = false;
    let failNextOpen = false;

    const h = createHarness({
      onSessionOpen: (opts) => {
        if (failNextOpen) {
          failNextOpen = false;
          throw new Error("simulated runtime open error");
        }
        if (opts.fork !== undefined) {
          forkOpenedAfterDispose = disposeDone;
        }
      },
      onSessionDispose: async () => {
        if (blockDispose) {
          disposeEntered.resolve();
          await releaseDispose.promise;
          disposeDone = true;
        }
      },
    });
    const connA = await h.connect();
    const connB = await h.connect();

    // 1. Fork waits for source disposal
    const { sessionId: sFork } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await connA.rpc.request("session/prompt", { sessionId: sFork, prompt: [{ type: "text", text: "seed" }] });

    blockDispose = true;
    const closeA = connA.close();
    await disposeEntered.promise;
    const forkB = connB.rpc.request("session/fork", { sessionId: sFork, cwd: h.cwd });

    releaseDispose.resolve();
    await closeA;
    const forked = await forkB;
    expect(forked.sessionId).toBeTruthy();
    expect(forkOpenedAfterDispose).toBe(true);

    // 2. Runtime init failure leaves session idle so another connection can take over
    blockDispose = false;
    const connC = await h.connect();
    const { sessionId: sFail } = await connB.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    failNextOpen = true;
    await expectRejects(
      connB.rpc.request("session/prompt", { sessionId: sFail, prompt: [{ type: "text", text: "boom" }] }),
    );

    await connC.rpc.request("session/resume", { sessionId: sFail, cwd: h.cwd, mcpServers: [] });
    expect((await connC.rpc.request("session/prompt", { sessionId: sFail, prompt: [{ type: "text", text: "recovered" }] })).stopReason).toBe("end_turn");
  });

  it("aborts same-connection session/load replay on close without running refreshMemberConfig or clobbering takeover", async () => {
    const replayPaused = deferred();
    const releaseReplay = deferred();
    const closeEntered = deferred();
    cleanups.push(() => releaseReplay.resolve());
    let interceptReplay = false;
    let pausedOnce = false;

    const h = createHarness({
      onSessionDispose: () => {
        closeEntered.resolve();
      },
    });
    const connA = await h.connect(undefined, {
      onServerWrite: async (chunk) => {
        if (interceptReplay && !pausedOnce && chunk.includes("user_message_chunk")) {
          pausedOnce = true;
          replayPaused.resolve();
          await releaseReplay.promise;
        }
      },
    });
    const connB = await h.connect();

    const { sessionId } = await connA.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await connA.rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "turn 1" }] });

    // Trigger same-connection session/load and pause mid-replay via transport backpressure
    interceptReplay = true;
    const loadA = connA.rpc.request("session/load", { sessionId, cwd: h.cwd, mcpServers: [] });
    await replayPaused.promise;

    // Restrict allowed models while replay is paused: if stale loadA later ran
    // refreshMemberConfig(), it would auto-switch DB model to "model-b".
    h.dbCtx.db
      .update(userTable)
      .set({ allowedModels: JSON.stringify({ [h.runtime.id]: ["model-b", "model-c"] }) })
      .where(eq(userTable.id, h.user.id))
      .run();

    const closeA = connA.rpc.request("session/close", { sessionId });
    await closeEntered.promise;
    releaseReplay.resolve();

    await expectInvalidParams(loadA, /closed/i);
    await closeA;

    // DB model must NOT have been overwritten by the aborted loadA
    expect(
      getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id })?.model,
    ).toBe("model-a");

    // Conn B cleanly resumes and picks an allowed model
    await connB.rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });
    await connB.rpc.request("session/set_config_option", { sessionId, configId: "model", value: "model-c" });
    expect(
      getUserAcpSession(h.dbCtx.db, { sessionId, userId: h.user.id, agentId: h.runtime.id })?.model,
    ).toBe("model-c");
  });

  it("allocates monotonic event seq atomically in SQLite when seq is omitted", async () => {
    const h = createHarness();
    const conn = await h.connect();
    const { sessionId } = await conn.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });

    const s0 = appendAcpSessionEvent(h.dbCtx.db, {
      sessionId,
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "a" } },
    });
    const s1 = appendAcpSessionEvent(h.dbCtx.db, {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b" } },
    });
    const s2 = appendAcpSessionEvent(h.dbCtx.db, {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "c" } },
    });

    expect([s0, s1, s2]).toEqual([0, 1, 2]);
    expect(h.seqs(sessionId)).toEqual([0, 1, 2]);
  });
});

describe("ACP session handoff and operation exclusion", () => {
  const prompt = (sessionId: string, text: string): PromptRequest => ({
    sessionId,
    prompt: [{ type: "text", text }],
  });

  it("rejects prompt and another model change while configure is in flight on the same connection", async () => {
    const entered = deferred();
    const release = deferred();
    let opens = 0;
    let disposals = 0;
    const h = createHarness({
      onConfigure: async () => { entered.resolve(); await release.promise; },
      onSessionOpen: () => { opens++; },
      onSessionDispose: () => { disposals++; },
    });
    const { rpc } = await h.connect();
    const { sessionId } = await rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await rpc.request("session/prompt", prompt(sessionId, "first"));
    const seqs = h.seqs(sessionId);
    const change = (value: string) => rpc.request("session/set_config_option", {
      sessionId, configId: "model", value,
    });
    const config = change("model-b");
    await entered.promise;
    try {
      await expectInvalidParams(rpc.request("session/prompt", prompt(sessionId, "second")), /busy/i);
      await expectInvalidParams(change("model-c"), /busy/i);
      expect([opens, disposals]).toEqual([1, 0]);
      expect(h.seqs(sessionId)).toEqual(seqs);
    } finally {
      release.resolve();
      await config;
    }
    expect((await rpc.request("session/prompt", prompt(sessionId, "retry"))).stopReason).toBe("end_turn");
  });

  it("waits for partial setup cleanup before the next owner can reuse the same directory", async () => {
    const manager = new AcpSessionManager();
    const h = createHarness();
    const dir = path.join(h.dataDir, "stub");
    const release = deferred();
    const a = new Map<string, SessionLease>();
    const b = new Map<string, SessionLease>();
    // Stop before setup can register its disposal hooks, just like a pending MCP listener.
    const first = manager.claim("s", "busy", async (lease) => {
      fs.mkdirSync(dir);
      try {
        await release.promise;
        lease.assertCurrent();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, a);
    const closed = a.get("s")!.evict();
    const next = manager.claim("s", "busy", async () => {
      expect(fs.existsSync(dir)).toBe(false);
      fs.mkdirSync(dir);
    }, b);
    release.resolve();
    await expectRejects(first);
    await Promise.all([closed, next]);
    expect(a.size).toBe(0);
    expect(fs.existsSync(dir)).toBe(true);
    await b.get("s")!.evict();
  });

  it("cancels a pending resume on close and allows a clean retry", async () => {
    clearModelCatalogCache();
    const entered = deferred();
    const release = deferred();
    let blocked = false;
    const h = createHarness({
      onListModels: async () => {
        if (blocked) { entered.resolve(); await release.promise; }
      },
    });
    const { rpc } = await h.connect();
    const { sessionId } = await rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await rpc.request("session/close", { sessionId });
    clearModelCatalogCache();
    blocked = true;
    const resume = () => rpc.request("session/resume", { sessionId, cwd: h.cwd, mcpServers: [] });
    const pending = expectInvalidParams(resume(), /closed/i);
    await entered.promise;
    const closing = rpc.request("session/close", { sessionId });
    // The following request on the same transport is a barrier for close dispatch.
    await rpc.request("session/list", {});
    release.resolve();
    await Promise.all([pending, closing]);
    await expectInvalidParams(rpc.request("session/prompt", prompt(sessionId, "stale")), /not loaded/i);
    await resume();
    expect((await rpc.request("session/prompt", prompt(sessionId, "retry"))).stopReason).toBe("end_turn");
  });

  it("drops stale channel references after each takeover and after deletion", async () => {
    const manager = new AcpSessionManager();
    const a = new Map<string, SessionLease>();
    const b = new Map<string, SessionLease>();
    for (let i = 0; i < 20; i++) {
      const current = i % 2 ? a : b;
      await manager.claim("s", "busy", async () => {}, current);
      expect(current.size).toBe(1);
      expect(a.size + b.size).toBe(1);
    }
    await manager.withIdleSession("s", "delete", "busy", async () => {});
    expect(a.size + b.size).toBe(0);
  });

  it("cannot skip the first owner's teardown if its successor also disconnects", async () => {
    const manager = new AcpSessionManager();
    const a = new Map<string, SessionLease>();
    const b = new Map<string, SessionLease>();
    const c = new Map<string, SessionLease>();
    const release = deferred();
    const stopped = deferred();
    const events: string[] = [];
    await manager.claim("s", "busy", async (lease) => {
      lease.setHooks({
        stop: async () => { stopped.resolve(); await release.promise; },
        dispose: async () => { events.push("disposed A"); },
      });
    }, a);
    const second = manager.claim("s", "busy", async () => { events.push("opened B"); }, b);
    await stopped.promise;
    const closeB = b.get("s")!.evict();
    const third = manager.claim("s", "busy", async () => { events.push("opened C"); }, c);
    release.resolve();
    await expectRejects(second);
    await Promise.all([closeB, third]);
    expect(events).toEqual(["disposed A", "opened C"]);
    expect(a.size + b.size).toBe(0);
    await c.get("s")!.evict();
  });

  it("refuses a second native fork of the same parent until the first finishes", async () => {
    const entered = deferred();
    const release = deferred();
    let forks = 0;
    const h = createHarness({
      onSessionOpen: async (opts) => {
        if (opts.fork !== undefined) {
          forks++;
          entered.resolve();
          await release.promise;
        }
      },
    });
    const owner = await h.connect();
    const other = await h.connect();
    const { sessionId } = await owner.rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    await owner.rpc.request("session/prompt", prompt(sessionId, "seed"));
    const first = owner.rpc.request("session/fork", { sessionId, cwd: h.cwd });
    await entered.promise;
    try {
      await expectInvalidParams(other.rpc.request("session/fork", { sessionId, cwd: h.cwd }), /idle|busy/i);
      expect(forks).toBe(1);
    } finally {
      release.resolve();
      await first;
    }
    await other.rpc.request("session/fork", { sessionId, cwd: h.cwd });
    expect(forks).toBe(2);
  });

  it("accepts cancel during startup without sending the cancelled input or blocking another session", async () => {
    const entered = deferred();
    const release = deferred();
    const sent: string[] = [];
    let first = true;
    const h = createHarness({
      onSessionOpen: async () => {
        if (!first) return;
        first = false;
        entered.resolve();
        await release.promise;
      },
      onPrompt: async ({ input }) => { sent.push(input); },
    });
    const { rpc } = await h.connect();
    const a = await rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const b = await rpc.request("session/new", { cwd: h.cwd, mcpServers: [] });
    const pending = rpc.request("session/prompt", prompt(a.sessionId, "cancel me"));
    await entered.promise;
    try {
      await rpc.notify("session/cancel", { sessionId: a.sessionId });
      expect((await rpc.request("session/prompt", prompt(b.sessionId, "other"))).stopReason).toBe("end_turn");
    } finally {
      release.resolve();
    }
    expect((await pending).stopReason).toBe("cancelled");
    expect(h.seqs(a.sessionId)).toEqual([]);
    await rpc.request("session/prompt", prompt(a.sessionId, "retry"));
    expect(sent).toEqual(["other", "retry"]);
  });
});
