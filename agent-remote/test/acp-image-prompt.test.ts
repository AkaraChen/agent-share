import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  client as createAcpClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk/unstable";
import {
  defineRuntime,
  type ControlOutcome,
  type Event as OarEvent,
  type RawEvent,
  type Runtime,
  type Session as OarSession,
} from "@botiverse/oar";
import {
  getAcpSessionEvents,
  getUserAcpSession,
  serveAcpOverChannel,
  type AuthenticatedSshUser,
} from "../src/acp/index.ts";
import {
  user as userTable,
} from "../src/db/index.ts";
import { createAcpTestContext, type AcpTestContext } from "./acp-test-context.ts";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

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
    id: "user-image-prompt-test",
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

interface CapturedPrompt {
  input: string;
  images?: ReadonlyArray<{ path: string; mediaType?: string; bytes: Buffer }>;
}

function createImageMockRuntime(params: {
  id: string;
  supportsImages: boolean | undefined;
  sessionSupportsImages?: boolean;
  rejectImagePromptUnsupported?: boolean;
  onSessionOpen?: () => void;
  captured?: CapturedPrompt[];
}): Runtime {
  const effectiveSessionImages =
    params.sessionSupportsImages ?? Boolean(params.supportsImages);
  const baseDef = {
    id: params.id,
    installation: async () => ({
      kind: "available" as const,
      via: "executable" as const,
      command: "/usr/bin/true",
      version: "1.0.0",
    }),
    sessionCapabilities: () =>
      params.supportsImages === undefined ? {} : { images: params.supportsImages },
    session: async (): Promise<OarSession> => {
      params.onSessionOpen?.();
      const sessionId = `native_${crypto.randomUUID()}`;
      const rawRecords: RawEvent[] = [];
      const eventObservers = new Set<(e: OarEvent) => void>();
      const rawObservers = new Set<(r: RawEvent) => void>();
      let seq = 0;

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
          const full = {
            ...ev,
            sessionId,
            agentPath: [],
            seq: currentSeq,
            receivedAt: now,
          } as unknown as OarEvent;
          for (const obs of eventObservers) obs(full);
        }
      };

      return {
        id: sessionId,
        placement: "in_process" as const,
        capabilities: {
          queue: { durable: false },
          attribution: "none" as const,
          images: effectiveSessionImages,
        },
        events(observer: (e: OarEvent) => void) {
          eventObservers.add(observer);
          return () => {
            eventObservers.delete(observer);
          };
        },
        rawEvents(observer: (r: RawEvent) => void) {
          rawObservers.add(observer);
          return () => {
            rawObservers.delete(observer);
          };
        },
        records: () => rawRecords,
        graph: () => ({ rootId: sessionId, nodes: {}, edges: [] }),
        model: () => ({ value: null, seq: -1 }),
        effort: () => ({ value: null, seq: -1 }),
        serviceTier: () => ({ value: null, seq: -1 }),
        usage: () => ({ value: { total: null }, seq }),
        contextUsage: () => ({ value: null, seq: -1 }),
        status: () => ({ value: { kind: "idle" as const }, seq: -1 }),
        prompt: async (
          input: string,
          promptOpts?: {
            inputId?: string;
            images?: ReadonlyArray<{ path: string; mediaType?: string }>;
          },
        ) => {
          const rejectUnsupported =
            Boolean(params.rejectImagePromptUnsupported) &&
            (promptOpts?.images?.length ?? 0) > 0;
          const reqSeq = seq++;
          const resSeq = seq++;
          const requestId = `prompt_${reqSeq}`;
          const reqRec = {
            kind: "request",
            id: requestId,
            direction: "toRuntime",
            sessionId,
            agentPath: [],
            seq: reqSeq,
            receivedAt: Date.now(),
            body: { kind: "prompt", input, ...(promptOpts?.inputId ? { inputId: promptOpts.inputId } : {}) },
          } as unknown as RawEvent;
          const resRec = {
            kind: "response",
            requestId,
            sessionId,
            agentPath: [],
            seq: resSeq,
            receivedAt: Date.now(),
            body: rejectUnsupported
              ? {
                  kind: "rejected",
                  code: "unsupported",
                  reason: "selected model takes no image input",
                }
              : { kind: "accepted" },
          } as unknown as RawEvent;
          rawRecords.push(reqRec, resRec);
          for (const obs of rawObservers) {
            obs(reqRec);
            obs(resRec);
          }

          if (rejectUnsupported) {
            return {
              kind: "rejected" as const,
              code: "unsupported" as const,
              reason: "selected model takes no image input",
              seq: reqSeq,
              requestId,
              request: reqRec,
              response: resRec,
            } as unknown as ControlOutcome;
          }

          params.captured?.push({
            input,
            images: promptOpts?.images?.map((img) => ({
              path: img.path,
              mediaType: img.mediaType,
              bytes: fs.readFileSync(img.path),
            })),
          });

          void (async () => {
            await Promise.resolve();
            emitFrame([
              {
                kind: "text_delta",
                text: `images=${promptOpts?.images?.length ?? 0};text=${input}`,
              },
            ]);
            emitFrame([{ kind: "turn_ended", outcome: { kind: "completed" } }]);
          })();

          return {
            kind: "accepted" as const,
            seq: reqSeq,
            requestId,
            request: reqRec,
            response: resRec,
          } as unknown as ControlOutcome;
        },
        queue: async () => {
          throw new Error("not implemented");
        },
        steerOrQueue: async () => {
          throw new Error("not implemented");
        },
        deliver: async () => {
          throw new Error("not implemented");
        },
        abort: async () => ({ kind: "accepted" }) as unknown as ControlOutcome,
        dispose: async () => {},
      } as unknown as OarSession;
    },
  };

  return defineRuntime(baseDef as Parameters<typeof defineRuntime>[0]);
}

async function connectAcpClient(
  runtime: Runtime,
  dbCtx: AcpTestContext,
  user: AuthenticatedSshUser,
  dataDir: string,
  placement: "outside" | "inside" = "outside",
) {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const gateway = await serveAcpOverChannel({
    channel: { readable: c2s as Readable, writable: s2c as Writable },
    db: dbCtx.db,
    sessionManager: dbCtx.sessionManager,
    user,
    execCommand: {
      agentId: runtime.id,
      placement,
      tools: "client",
    },
    dataDir,
    runtimes: [runtime],
    resolveHostApiKey: () =>
      placement === "inside"
        ? {
            provider: "anthropic",
            upstreamBaseUrl: "https://api.anthropic.com",
            apiKey: "sk-test",
            source: "test",
          }
        : null,
  });

  const clientApp = createAcpClientApp({ name: "@zaimokuza/dsh-acp-adapter" }).onNotification(
    "session/update",
    async () => {},
  );

  const clientStream = ndJsonStream(
    Writable.toWeb(c2s) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(s2c) as unknown as ReadableStream<Uint8Array>,
  );
  const clientConn = clientApp.connect(clientStream);

  const initRes = await clientConn.agent.request("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: "@zaimokuza/dsh-acp-adapter", version: "0.4.0-rc.1.2" },
  });

  return {
    initRes,
    clientConn: clientConn.agent,
    close: async () => {
      c2s.end();
      s2c.end();
      await gateway.dispose();
    },
  };
}

describe("ACP image prompt support", () => {
  it("advertises promptCapabilities.image unless statically false or inside placement", async () => {
    let dynamicOpenCount = 0;
    const withImages = createImageMockRuntime({ id: "img-yes", supportsImages: true });
    const dynamicImages = createImageMockRuntime({
      id: "img-dynamic",
      supportsImages: undefined,
      onSessionOpen: () => {
        dynamicOpenCount += 1;
      },
    });
    const withoutImages = createImageMockRuntime({ id: "img-no", supportsImages: false });

    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-img-cap-");
    const c1 = await connectAcpClient(withImages, dbCtx, user, dataDir);
    const c2 = await connectAcpClient(dynamicImages, dbCtx, user, dataDir);
    const c3 = await connectAcpClient(withoutImages, dbCtx, user, dataDir);
    const c4 = await connectAcpClient(dynamicImages, dbCtx, user, dataDir, "inside");
    try {
      expect(c1.initRes.agentCapabilities?.promptCapabilities?.image).toBe(true);
      expect(c2.initRes.agentCapabilities?.promptCapabilities?.image).toBe(true);
      expect(dynamicOpenCount).toBe(0);
      expect(c3.initRes.agentCapabilities?.promptCapabilities?.image).toBeUndefined();
      expect(c4.initRes.agentCapabilities?.promptCapabilities?.image).toBeUndefined();
    } finally {
      await c1.close();
      await c2.close();
      await c3.close();
      await c4.close();
      dbCtx.sqlite.close();
    }
  });

  it("materializes ACP image blocks to temp files, delivers them to OAR, and cleans them up on close", async () => {
    const captured: CapturedPrompt[] = [];
    const runtime = createImageMockRuntime({
      id: "img-deliver",
      supportsImages: true,
      captured,
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-img-deliver-");
    const workDir = createTempDir("ar-img-work-");
    const client = await connectAcpClient(runtime, dbCtx, user, dataDir);
    let imagePath = "";
    try {
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });

      const res1 = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [
          { type: "text", text: "Describe this image" },
          { type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" },
        ],
      });
      expect(res1.stopReason).toBe("end_turn");
      expect(captured).toHaveLength(1);
      expect(captured[0]!.input).toBe("Describe this image");
      expect(captured[0]!.images).toHaveLength(1);
      imagePath = captured[0]!.images![0]!.path;
      expect(captured[0]!.images![0]!.mediaType).toBe("image/png");
      expect(captured[0]!.images![0]!.bytes).toEqual(Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
      expect(fs.existsSync(imagePath)).toBe(true);

      // Image-only prompt (no text block)
      const { sessionId: imgOnlySessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });
      const res2 = await client.clientConn.request("session/prompt", {
        sessionId: imgOnlySessionId,
        prompt: [
          { type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/jpg" },
        ],
      });
      expect(res2.stopReason).toBe("end_turn");
      expect(captured).toHaveLength(2);
      expect(captured[1]!.input).toBe("");
      expect(captured[1]!.images![0]!.mediaType).toBe("image/jpeg");
      const savedRow = getUserAcpSession(dbCtx.db, {
        sessionId: imgOnlySessionId,
        userId: user.id,
        agentId: runtime.id,
      });
      expect(savedRow?.title).toBe("[Image]");
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
    expect(fs.existsSync(imagePath)).toBe(false);
  });

  it("rejects unsupported image MIME types, invalid base64, and image prompts on non-image runtimes", async () => {
    let staticNoOpenCount = 0;
    const withImages = createImageMockRuntime({ id: "img-validate", supportsImages: true });
    const withoutImages = createImageMockRuntime({
      id: "img-unsupported",
      supportsImages: false,
      onSessionOpen: () => {
        staticNoOpenCount += 1;
      },
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-img-err-");
    const workDir = createTempDir("ar-img-err-work-");
    const c1 = await connectAcpClient(withImages, dbCtx, user, dataDir);
    const c2 = await connectAcpClient(withoutImages, dbCtx, user, dataDir);
    try {
      const expectInvalidParams = async (promise: Promise<unknown>, pattern: RegExp) => {
        let caught: unknown;
        try {
          await promise;
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeDefined();
        const rpcErr = caught as { code?: number; message?: string; data?: unknown };
        expect(rpcErr.code).toBe(-32602);
        expect(`${rpcErr.message ?? ""} ${String(rpcErr.data ?? "")}`).toMatch(pattern);
      };

      const s1 = await c1.clientConn.request("session/new", { cwd: workDir, mcpServers: [] });
      await expectInvalidParams(
        c1.clientConn.request("session/prompt", {
          sessionId: s1.sessionId,
          prompt: [{ type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/svg+xml" }],
        }),
        /Unsupported image MIME type/,
      );

      await expectInvalidParams(
        c1.clientConn.request("session/prompt", {
          sessionId: s1.sessionId,
          prompt: [{ type: "image", data: "!!!not-base64!!!", mimeType: "image/png" }],
        }),
        /invalid base64/,
      );

      const s2 = await c2.clientConn.request("session/new", { cwd: workDir, mcpServers: [] });
      await expectInvalidParams(
        c2.clientConn.request("session/prompt", {
          sessionId: s2.sessionId,
          prompt: [{ type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" }],
        }),
        /does not support image prompts/,
      );
      expect(staticNoOpenCount).toBe(0);
    } finally {
      await c1.close();
      await c2.close();
      dbCtx.sqlite.close();
    }
  });

  it("delivers images for dynamic runtimes when session capabilities allow images and cleans up on close", async () => {
    const captured: CapturedPrompt[] = [];
    const runtime = createImageMockRuntime({
      id: "img-dynamic-yes",
      supportsImages: undefined,
      sessionSupportsImages: true,
      captured,
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-img-dyn-yes-");
    const workDir = createTempDir("ar-img-dyn-yes-work-");
    const client = await connectAcpClient(runtime, dbCtx, user, dataDir);
    let imagePath = "";
    try {
      expect(client.initRes.agentCapabilities?.promptCapabilities?.image).toBe(true);
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });
      const res = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [
          { type: "text", text: "Check dynamic image" },
          { type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" },
        ],
      });
      expect(res.stopReason).toBe("end_turn");
      expect(captured).toHaveLength(1);
      expect(captured[0]!.input).toBe("Check dynamic image");
      expect(captured[0]!.images).toHaveLength(1);
      imagePath = captured[0]!.images![0]!.path;
      expect(captured[0]!.images![0]!.bytes).toEqual(Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"));
      expect(fs.existsSync(imagePath)).toBe(true);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
    expect(fs.existsSync(imagePath)).toBe(false);
  });

  it("rejects dynamic runtime image prompts on session/prompt without persisting user_message_chunk or title", async () => {
    const captured: CapturedPrompt[] = [];
    const runtime = createImageMockRuntime({
      id: "img-dynamic-no",
      supportsImages: undefined,
      sessionSupportsImages: false,
      captured,
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-img-dyn-no-");
    const workDir = createTempDir("ar-img-dyn-no-work-");
    const client = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      expect(client.initRes.agentCapabilities?.promptCapabilities?.image).toBe(true);
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });

      let caught: unknown;
      try {
        await client.clientConn.request("session/prompt", {
          sessionId,
          prompt: [{ type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" }],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const rpcErr = caught as { code?: number; message?: string; data?: unknown };
      expect(rpcErr.code).toBe(-32602);
      expect(`${rpcErr.message ?? ""} ${String(rpcErr.data ?? "")}`).toMatch(
        /does not support image prompts/,
      );
      expect(captured).toHaveLength(0);
      expect(getAcpSessionEvents(dbCtx.db, sessionId)).toHaveLength(0);
      expect(
        getUserAcpSession(dbCtx.db, { sessionId, userId: user.id, agentId: runtime.id })?.title,
      ).toBeNull();

      // Text-only prompt continues to work normally.
      const textRes = await client.clientConn.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Hello text only" }],
      });
      expect(textRes.stopReason).toBe("end_turn");
      expect(captured).toHaveLength(1);
      expect(captured[0]!.input).toBe("Hello text only");
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });

  it("rejects per-turn unsupported image prompt rejections from OAR with invalidParams", async () => {
    const captured: CapturedPrompt[] = [];
    const runtime = createImageMockRuntime({
      id: "img-dynamic-reject",
      supportsImages: undefined,
      sessionSupportsImages: true,
      rejectImagePromptUnsupported: true,
      captured,
    });
    const { dbCtx, user } = createTestDbAndUser();
    const dataDir = createTempDir("ar-img-dyn-rej-");
    const workDir = createTempDir("ar-img-dyn-rej-work-");
    const client = await connectAcpClient(runtime, dbCtx, user, dataDir);
    try {
      const { sessionId } = await client.clientConn.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });

      let caught: unknown;
      try {
        await client.clientConn.request("session/prompt", {
          sessionId,
          prompt: [
            { type: "text", text: "Image rejected by model" },
            { type: "image", data: ONE_PIXEL_PNG_BASE64, mimeType: "image/png" },
          ],
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const rpcErr = caught as { code?: number; message?: string; data?: unknown };
      expect(rpcErr.code).toBe(-32602);
      expect(`${rpcErr.message ?? ""} ${String(rpcErr.data ?? "")}`).toMatch(
        /takes no image input|does not support image prompts/,
      );
      expect(captured).toHaveLength(0);
    } finally {
      await client.close();
      dbCtx.sqlite.close();
    }
  });
});
