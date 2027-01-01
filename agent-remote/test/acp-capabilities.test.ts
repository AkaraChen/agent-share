import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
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
  type UserQuestionAnswer,
} from "@botiverse/oar";
import {
  getUserAcpSession,
  serveAcpOverChannel,
  type AuthenticatedSshUser,
} from "../src/acp/index.ts";
import {
  user as userTable,
} from "../src/db/index.ts";
import { createAcpTestContext, type AcpTestContext } from "./acp-test-context.ts";
import pkg from "../package.json" with { type: "json" };

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTestDbAndUser(): { dbCtx: AcpTestContext; user: AuthenticatedSshUser } {
  const dbCtx = createAcpTestContext();
  const now = new Date();
  const testUser: AuthenticatedSshUser = {
    id: "user-acp-caps-test",
    username: "tester",
    name: "Tester",
    role: "admin",
    disabledAgents: [],
  };
  dbCtx.db
    .insert(userTable)
    .values({
      id: testUser.id,
      name: testUser.name,
      email: "tester@example.com",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      username: testUser.username,
      displayUsername: testUser.username,
      role: testUser.role,
      banned: false,
      disabledAgents: "[]",
    })
    .run();
  return { dbCtx, user: testUser };
}

interface MockRuntimeHooks {
  id: string;
  commands?: Array<{ name: string; description?: string; argumentHint?: string }>;
  onSessionOpen?: (opts: SessionOptions) => void;
  onSessionDispose?: () => void;
  onPrompt?: (ctx: {
    input: string;
    emitRaw: (record: RawEvent) => void;
    emitText: (text: string) => void;
    waitForAnswer: () => Promise<{ requestId: string; answer: UserQuestionAnswer }>;
    mcpUrl?: string;
    mcpToken?: string;
  }) => Promise<void>;
}

function createCapabilitiesMockRuntime(hooks: MockRuntimeHooks): Runtime {
  const baseDef = {
    id: hooks.id,
    installation: async () => ({
      kind: "available" as const,
      via: "executable" as const,
      command: "/usr/bin/true",
      version: "1.0.0",
    }),
    sessionCapabilities: () => ({
      images: false,
    }),
    ...(hooks.commands
      ? {
          commands: async (_installation: unknown, opts?: { cwd?: string }) => ({
            kind: "ok" as const,
            scope: { kind: "workspace" as const, cwd: opts?.cwd ?? "/" },
            observedAt: new Date().toISOString(),
            view: "discovered" as const,
            items: hooks.commands!,
            partial: false,
          }),
        }
      : {}),
    session: async (_installation: unknown, sessionOpts: SessionOptions): Promise<OarSession> => {
      hooks.onSessionOpen?.(sessionOpts);
      const sessionId = `native_${crypto.randomUUID()}`;
      const rawRecords: RawEvent[] = [];
      const eventObservers = new Set<(e: OarEvent) => void>();
      const rawObservers = new Set<(r: RawEvent) => void>();
      let seq = 0;

      const httpMcp = sessionOpts.mcpServers?.find(
        (s): s is Extract<typeof s, { type: "http" }> => "type" in s && s.type === "http",
      );
      const mcpUrl = httpMcp?.url;
      const mcpToken = httpMcp?.headers?.Authorization?.replace(/^Bearer\s+/i, "");

      let pendingAnswerResolve:
        | ((val: { requestId: string; answer: UserQuestionAnswer }) => void)
        | null = null;

      const emitFrame = (events: Array<Record<string, unknown>>) => {
        const currentSeq = seq++;
        const now = Date.now();
        const frame = {
          kind: "frame",
          sessionId,
          agentPath: [],
          seq: currentSeq,
          receivedAt: now,
          body: { type: "test", native: null, events },
        } as unknown as RawEvent;
        rawRecords.push(frame);
        for (const obs of rawObservers) obs(frame);
        for (const ev of events) {
          const fullEv = {
            ...ev,
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
          } as unknown as OarEvent;
          for (const obs of eventObservers) obs(fullEv);
        }
      };

      const emitRaw = (record: RawEvent) => {
        rawRecords.push(record);
        for (const obs of rawObservers) obs(record);
      };

      const sessionObj = {
        id: sessionId,
        runtime: hooks.id,
        placement: null,
        capabilities: { queue: { durable: false }, attribution: "attributed", images: false },
        prompt: async (input: string): Promise<ControlOutcome> => {
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `req_${reqSeq}`;
          const reqRec = {
            kind: "request",
            id: requestId,
            direction: "toRuntime",
            sessionId,
            agentPath: [],
            seq: reqSeq,
            receivedAt: Date.now(),
            body: { kind: "prompt", input },
          } as unknown as RawEvent;
          const resRec = {
            kind: "response",
            requestId,
            sessionId,
            agentPath: [],
            seq: resSeq,
            receivedAt: Date.now(),
            body: { kind: "accepted" },
          } as unknown as RawEvent;
          rawRecords.push(reqRec, resRec);
          for (const obs of rawObservers) {
            obs(reqRec);
            obs(resRec);
          }

          void (async () => {
            await Promise.resolve();
            if (hooks.onPrompt) {
              await hooks.onPrompt({
                input,
                emitRaw,
                emitText: (text: string) => {
                  emitFrame([{ kind: "text_delta", text }]);
                },
                waitForAnswer: () =>
                  new Promise((resolve) => {
                    pendingAnswerResolve = resolve;
                  }),
                mcpUrl,
                mcpToken,
              });
            } else {
              emitFrame([{ kind: "text_delta", text: `echo:${input}` }]);
            }
            emitFrame([
              {
                kind: "turn_ended",
                outcome: { kind: "completed" },
              },
            ]);
          })();
          return {
            kind: "accepted",
            seq: reqSeq,
            requestId,
            request: reqRec as never,
            response: resRec as never,
          } as unknown as ControlOutcome;
        },
        answerQuestion: async (requestId: string, answer: UserQuestionAnswer) => {
          pendingAnswerResolve?.({ requestId, answer });
          pendingAnswerResolve = null;
          return {
            kind: "answered" as const,
            requestId,
            seq: seq++,
            response: {} as never,
          };
        },
        queue: async () => ({
          kind: "rejected" as const,
          requestId: "r",
          code: "unsupported" as const,
          reason: "unused",
        }),
        abort: async () => ({
          kind: "accepted" as const,
          requestId: "a",
          seq: seq++,
          response: {} as never,
        }),
        dispose: async () => {
          hooks.onSessionDispose?.();
        },
        events: (obs: (e: OarEvent) => void) => {
          eventObservers.add(obs);
          return () => eventObservers.delete(obs);
        },
        rawEvents: (obs: (r: RawEvent) => void) => {
          rawObservers.add(obs);
          return () => rawObservers.delete(obs);
        },
        records: () => rawRecords,
        graph: () => ({ rootId: sessionId, nodes: {}, edges: [] }),
        model: () => ({ value: null, seq }),
        effort: () => ({ value: null, seq }),
        serviceTier: () => ({ value: null, seq }),
        usage: () => ({ value: { total: null, byAgent: {}, unattributed: null }, seq }),
        contextUsage: () => ({ value: null, seq }),
        status: () => ({ value: { kind: "idle" as const }, seq }),
      } as unknown as OarSession;

      return sessionObj;
    },
  };

  return defineRuntime(baseDef as unknown as Parameters<typeof defineRuntime>[0]);
}

async function connectClient(options: {
  runtime: Runtime;
  dbCtx: AcpTestContext;
  user: AuthenticatedSshUser;
  dataDir: string;
  localMode?: { allowHome?: boolean };
  tools?: "client" | "sandbox";
  enableClientTerminal?: boolean;
  clientCapabilities?: Record<string, unknown>;
  onUpdate?: (sessionId: string, update: SessionUpdate) => void;
  onElicitation?: (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
  terminalHandlers?: {
    create?: (params: {
      sessionId: string;
      command: string;
      cwd?: string | null;
    }) => Promise<{ terminalId: string }>;
    waitForExit?: (params: {
      sessionId: string;
      terminalId: string;
    }) => Promise<{ exitCode?: number | null; signal?: string | null }>;
    output?: (params: {
      sessionId: string;
      terminalId: string;
    }) => Promise<{ output: string; truncated: boolean }>;
    kill?: (params: { sessionId: string; terminalId: string }) => Promise<Record<string, never>>;
    release?: (params: { sessionId: string; terminalId: string }) => Promise<Record<string, never>>;
  };
}) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();

  const gateway = await serveAcpOverChannel({
    channel: { readable: c2s, writable: s2c },
    db: options.dbCtx.db,
    sessionManager: options.dbCtx.sessionManager,
    user: options.user,
    execCommand: {
      agentId: options.runtime.id,
      placement: "outside",
      tools: options.tools ?? "sandbox",
    },
    dataDir: options.dataDir,
    localMode: options.localMode,
    enableClientTerminal: options.enableClientTerminal,
    runtimes: [options.runtime],
    probeAgents: async () => [
      {
        id: options.runtime.id,
        name: options.runtime.id,
        installed: true,
        installationKind: "available" as const,
        via: "executable" as const,
        command: "/usr/bin/true",
        version: "1.0.0",
        reason: null,
      },
    ],
    resolveHostApiKey: () => null,
  });

  const clientApp = createAcpClientApp({ name: "@zaimokuza/dsh-acp-adapter" })
    .onNotification("session/update", ({ params }) => {
      options.onUpdate?.(params.sessionId, params.update);
    })
    .onRequest("session/request_permission", async () => ({
      outcome: { outcome: "selected", optionId: "allow_once" },
    }))
    .onRequest("elicitation/create", async ({ params }) => {
      if (!options.onElicitation) {
        return { action: "decline" };
      }
      return options.onElicitation(params);
    })
    .onRequest("terminal/create", async ({ params }) => {
      if (!options.terminalHandlers?.create) {
        throw RequestError.methodNotFound("terminal/create");
      }
      return options.terminalHandlers.create(params);
    })
    .onRequest("terminal/wait_for_exit", async ({ params }) => {
      if (!options.terminalHandlers?.waitForExit) {
        return { exitCode: 0 };
      }
      return options.terminalHandlers.waitForExit(params);
    })
    .onRequest("terminal/output", async ({ params }) => {
      if (!options.terminalHandlers?.output) {
        return { output: "", truncated: false };
      }
      return options.terminalHandlers.output(params);
    })
    .onRequest("terminal/kill", async ({ params }) => {
      if (options.terminalHandlers?.kill) {
        return options.terminalHandlers.kill(params);
      }
      return {};
    })
    .onRequest("terminal/release", async ({ params }) => {
      if (options.terminalHandlers?.release) {
        return options.terminalHandlers.release(params);
      }
      return {};
    });

  const conn = clientApp.connect(
    ndJsonStream(
      Writable.toWeb(c2s) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(s2c) as unknown as ReadableStream<Uint8Array>,
    ),
  );
  const clientConn = conn.agent;

  const initRes = (await clientConn.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: options.clientCapabilities ?? {},
    clientInfo: {
      name: options.tools === "client" ? "@zaimokuza/dsh-acp-adapter" : "test-client",
      version: "0.4.0",
    },
  })) as InitializeResponse;

  return {
    initRes,
    clientConn,
    close: async () => {
      c2s.end();
      s2c.end();
      await gateway.dispose();
    },
  };
}

describe("ACP v1 extended capabilities", () => {
  it("advertises embeddedContext and session lifecycle capabilities, and handles resume/close/delete/set_title/info_update", async () => {
    let disposeCount = 0;
    const runtime = createCapabilitiesMockRuntime({
      id: "caps-lifecycle",
      onSessionDispose: () => {
        disposeCount += 1;
      },
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-caps-life-");
    const workDir = createTempDir("ar-caps-work-");

    const updates: Array<{ sessionId: string; update: SessionUpdate }> = [];
    const client = await connectClient({
      runtime,
      dbCtx,
      user,
      dataDir,
      onUpdate: (sessionId, update) => updates.push({ sessionId, update }),
    });

    try {
      expect(client.initRes.agentInfo).toEqual({ name: pkg.name, version: pkg.version });
      expect(client.initRes.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true);
      expect(client.initRes.agentCapabilities?.sessionCapabilities?.resume).toEqual({});
      expect(client.initRes.agentCapabilities?.sessionCapabilities?.close).toEqual({});
      expect(client.initRes.agentCapabilities?.sessionCapabilities?.delete).toEqual({});
      expect(client.initRes.agentCapabilities?.sessionCapabilities?.title).toEqual({});

      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });

      await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Fix login bug" }],
      });

      // Auto-title emits session_info_update
      const autoTitleUpdate = updates.find(
        (u) => u.sessionId === sessionId && u.update.sessionUpdate === "session_info_update",
      );
      expect(autoTitleUpdate).toBeDefined();
      expect(
        (autoTitleUpdate!.update as { title?: string | null }).title,
      ).toBe("Fix login bug");

      // session/set_title updates DB and notifies session_info_update
      updates.length = 0;
      const renamed = await client.clientConn.request("session/set_title", {
        sessionId,
        title: "   Auth   Fix   ",
      });
      expect(renamed.title).toBe("Auth Fix");
      expect(
        getUserAcpSession(dbCtx.db, { sessionId, userId: user.id, agentId: runtime.id })?.title,
      ).toBe("Auth Fix");
      expect(
        updates.some(
          (u) =>
            u.sessionId === sessionId &&
            u.update.sessionUpdate === "session_info_update" &&
            (u.update as { title?: string | null }).title === "Auth Fix",
        ),
      ).toBe(true);

      // Empty title is rejected with -32602
      let emptyErr: unknown;
      try {
        await client.clientConn.request("session/set_title", { sessionId, title: "   " });
      } catch (err) {
        emptyErr = err;
      }
      expect((emptyErr as { code?: number })?.code).toBe(-32602);

      // session/close disposes live OAR session but retains persisted row
      await client.clientConn.request("session/close", { sessionId });
      expect(disposeCount).toBe(1);
      expect(
        getUserAcpSession(dbCtx.db, { sessionId, userId: user.id, agentId: runtime.id }),
      ).not.toBeNull();

      // session/resume restores session WITHOUT replaying history updates
      updates.length = 0;
      const resumeRes = await client.clientConn.request("session/resume", {
        sessionId,
        cwd: workDir,
      });
      expect(resumeRes).toBeDefined();
      const replayedHistory = updates.filter(
        (u) =>
          u.update.sessionUpdate === "user_message_chunk" ||
          u.update.sessionUpdate === "agent_message_chunk",
      );
      expect(replayedHistory).toHaveLength(0);

      // session/delete removes persisted session and subsequent resume fails with -32002
      await client.clientConn.request("session/delete", { sessionId });
      expect(
        getUserAcpSession(dbCtx.db, { sessionId, userId: user.id, agentId: runtime.id }),
      ).toBeNull();

      let missingErr: unknown;
      try {
        await client.clientConn.request("session/resume", { sessionId, cwd: workDir });
      } catch (err) {
        missingErr = err;
      }
      expect((missingErr as { code?: number })?.code).toBe(-32002);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });

  it("pushes available_commands_update from OAR runtime commands inventory", async () => {
    const runtime = createCapabilitiesMockRuntime({
      id: "caps-commands",
      commands: [
        { name: "/compact", description: "Compact conversation", argumentHint: "[focus]" },
        { name: "review", description: "Review local diff" },
        { name: "review", description: "Duplicate ignored" },
      ],
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-caps-cmd-");
    const workDir = createTempDir("ar-caps-cmd-work-");

    let resolveCmds!: (cmds: Array<{ name: string; description: string; input?: { hint: string } | null }>) => void;
    const cmdsPromise = new Promise<
      Array<{ name: string; description: string; input?: { hint: string } | null }>
    >((resolve) => {
      resolveCmds = resolve;
    });

    const client = await connectClient({
      runtime,
      dbCtx,
      user,
      dataDir,
      onUpdate: (_sessionId, update) => {
        if (update.sessionUpdate === "available_commands_update") {
          resolveCmds(
            (update as { availableCommands: Array<{ name: string; description: string; input?: { hint: string } | null }> })
              .availableCommands,
          );
        }
      },
    });

    try {
      await client.clientConn.request("session/new", { cwd: workDir, mcpServers: [] });
      const received = await cmdsPromise;
      expect(received).toEqual([
        { name: "compact", description: "Compact conversation", input: { hint: "[focus]" } },
        { name: "review", description: "Review local diff" },
      ]);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });

  it("bridges OAR userQuestions to ACP elicitation/create (form mode) when client advertises elicitation.form", async () => {
    let capturedSessionOpts: SessionOptions | undefined;
    let capturedAnswer: { requestId: string; answer: UserQuestionAnswer } | undefined;
    const receivedElicitations: CreateElicitationRequest[] = [];

    const runtime = createCapabilitiesMockRuntime({
      id: "caps-elicit",
      onSessionOpen: (opts) => {
        capturedSessionOpts = opts;
      },
      onPrompt: async ({ emitRaw, emitText, waitForAnswer }) => {
        const reqId = "q_codex_1";
        emitRaw({
          kind: "request",
          direction: "toApp",
          id: reqId,
          sessionId: "native",
          agentPath: [],
          seq: 1,
          receivedAt: Date.now(),
          body: {
            kind: "native",
            type: "item/tool/requestUserInput",
            native: {
              questions: [
                {
                  id: "target_env",
                  header: "Environment",
                  question: "Which environment should I deploy to?",
                  options: [
                    { label: "staging", description: "Staging cluster" },
                    { label: "prod", description: "Production cluster" },
                  ],
                  isOther: false,
                  isSecret: false,
                },
              ],
            },
          },
        } as unknown as RawEvent);

        capturedAnswer = await waitForAnswer();
        emitText("Got your answer.");
      },
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-caps-elicit-");
    const workDir = createTempDir("ar-caps-elicit-work-");

    const client = await connectClient({
      runtime,
      dbCtx,
      user,
      dataDir,
      clientCapabilities: { elicitation: { form: {} } },
      onElicitation: async (req) => {
        receivedElicitations.push(req);
        return {
          action: "accept",
          content: { target_env: "staging" },
        };
      },
    });

    try {
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });
      const res = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Deploy it" }],
      });

      expect(res.stopReason).toBe("end_turn");
      expect(capturedSessionOpts?.userQuestions).toBe("host");
      expect(receivedElicitations).toHaveLength(1);
      expect(receivedElicitations[0]!.mode).toBe("form");
      expect(receivedElicitations[0]!.message).toContain("Which environment");
      expect(capturedAnswer).toEqual({
        requestId: "q_codex_1",
        answer: {
          kind: "answered",
          answers: {
            target_env: { selected: ["staging"] },
          },
        },
      });
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });

  it("streams Bash via ACP terminal/* when client advertises terminal capability and falls back if terminal/create is rejected", async () => {
    const terminalCalls: string[] = [];
    const terminalUpdates: SessionUpdate[] = [];
    let failCreate = false;

    const runtime = createCapabilitiesMockRuntime({
      id: "caps-term",
      onPrompt: async ({ input, emitText, mcpUrl, mcpToken }) => {
        expect(mcpUrl).toBeDefined();
        expect(mcpToken).toBeDefined();
        const rpcRes = await fetch(mcpUrl!, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${mcpToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "Bash",
              arguments: { command: input },
            },
          }),
        });
        const text = await rpcRes.text();
        emitText(text);
      },
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-caps-term-");
    const workDir = createTempDir("ar-caps-term-work-");

    const client = await connectClient({
      runtime,
      dbCtx,
      user,
      dataDir,
      localMode: { allowHome: true },
      tools: "client",
      enableClientTerminal: true,
      clientCapabilities: { terminal: true },
      onUpdate: (_sessionId, update) => {
        if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update"
        ) {
          terminalUpdates.push(update);
        }
      },
      terminalHandlers: {
        create: async (params) => {
          terminalCalls.push(`create:${params.command}`);
          if (failCreate) {
            throw RequestError.methodNotFound("terminal/create");
          }
          return { terminalId: "term_live_1" };
        },
        waitForExit: async (params) => {
          terminalCalls.push(`wait:${params.terminalId}`);
          return { exitCode: 0 };
        },
        output: async (params) => {
          terminalCalls.push(`output:${params.terminalId}`);
          return { output: "hello from acp terminal\n", truncated: false };
        },
        release: async (params) => {
          terminalCalls.push(`release:${params.terminalId}`);
          return {};
        },
      },
    });

    try {
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });

      const res1 = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "echo hi" }],
      });
      expect(res1.stopReason).toBe("end_turn");
      expect(terminalCalls).toEqual([
        "create:echo hi",
        "wait:term_live_1",
        "output:term_live_1",
        "release:term_live_1",
      ]);
      expect(terminalUpdates.some((u) => u.sessionUpdate === "tool_call")).toBe(true);
      expect(terminalUpdates.some((u) => u.sessionUpdate === "tool_call_update")).toBe(true);

      // Now simulate terminal/create rejection -> falls back to host Bash
      failCreate = true;
      terminalCalls.length = 0;
      const res2 = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "printf fallback_ok" }],
      });
      expect(res2.stopReason).toBe("end_turn");
      expect(terminalCalls).toEqual(["create:printf fallback_ok"]);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });

  it("keeps ACP terminal/* dormant by default even when client advertises terminal: true", async () => {
    let terminalCreateCalled = false;
    const runtime = createCapabilitiesMockRuntime({
      id: "caps-term-default-off",
      onPrompt: async ({ input, emitText, mcpUrl, mcpToken }) => {
        const rpcRes = await fetch(mcpUrl!, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${mcpToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "Bash",
              arguments: { command: input },
            },
          }),
        });
        emitText(await rpcRes.text());
      },
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-caps-term-off-");
    const workDir = createTempDir("ar-caps-term-off-work-");

    const client = await connectClient({
      runtime,
      dbCtx,
      user,
      dataDir,
      localMode: { allowHome: true },
      tools: "client",
      clientCapabilities: { terminal: true },
      terminalHandlers: {
        create: async () => {
          terminalCreateCalled = true;
          return { terminalId: "should_never_happen" };
        },
      },
    });

    try {
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });
      const res = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "printf default_mcp_ok" }],
      });
      expect(res.stopReason).toBe("end_turn");
      expect(terminalCreateCalled).toBe(false);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });

  it("kills and releases a late ACP terminal if session/cancel arrives while terminal/create is pending", async () => {
    const terminalCalls: string[] = [];
    const createStarted = Promise.withResolvers<void>();
    const releaseCreate = Promise.withResolvers<void>();
    const terminalReleased = Promise.withResolvers<void>();

    const runtime = createCapabilitiesMockRuntime({
      id: "caps-term-late-cancel",
      onPrompt: async ({ input, emitText, mcpUrl, mcpToken }) => {
        try {
          const rpcRes = await fetch(mcpUrl!, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${mcpToken}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "Bash",
                arguments: { command: input },
              },
            }),
          });
          emitText(await rpcRes.text());
        } catch {
          emitText("aborted");
        }
      },
    });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-caps-term-cancel-");
    const workDir = createTempDir("ar-caps-term-cancel-work-");

    const client = await connectClient({
      runtime,
      dbCtx,
      user,
      dataDir,
      localMode: { allowHome: true },
      tools: "client",
      enableClientTerminal: true,
      clientCapabilities: { terminal: true },
      terminalHandlers: {
        create: async (params) => {
          terminalCalls.push(`create:${params.command}`);
          createStarted.resolve();
          await releaseCreate.promise;
          return { terminalId: "term_late_1" };
        },
        waitForExit: async (params) => {
          terminalCalls.push(`wait:${params.terminalId}`);
          return { exitCode: 0 };
        },
        kill: async (params) => {
          terminalCalls.push(`kill:${params.terminalId}`);
          return {};
        },
        release: async (params) => {
          terminalCalls.push(`release:${params.terminalId}`);
          terminalReleased.resolve();
          return {};
        },
      },
    });

    try {
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });

      const promptPromise = client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "sleep 30" }],
      });

      await createStarted.promise;
      await client.clientConn.notify("session/cancel", { sessionId });
      // Allow the cancelled MCP request to close and abort serveMcpTools's signal
      // before terminal/create finishes returning the late terminalId.
      await Bun.sleep(50);
      releaseCreate.resolve();

      await terminalReleased.promise;
      const promptRes = await promptPromise;
      expect(promptRes.stopReason).toBe("cancelled");
      expect(terminalCalls).toEqual([
        "create:sleep 30",
        "kill:term_late_1",
        "release:term_late_1",
      ]);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });
});
