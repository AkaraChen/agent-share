import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { startClientMcpBridge, type ClientMcpBridge } from "../src/engine/mcp-bridge.ts";
import { serveWorkspaceMcp, type AuthorizeToolCallFn, type ExecuteBashFn } from "../src/tools/index.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function setupBridgeWithRealWorkspaceMcp(opts: {
  authorizeToolCall?: AuthorizeToolCallFn;
  executeBash?: ExecuteBashFn;
  onOpenReverseStream?: () => void;
}) {
  const workspaceRoot = makeTempDir("ar-mcp-bridge-ws-");
  fs.writeFileSync(path.join(workspaceRoot, "hello.txt"), "hello-workspace\n", "utf8");

  // Mirrors SSH `--tools client`: serveWorkspaceMcp runs on the client host without
  // its own authorizeToolCall; startClientMcpBridge is the sole permission gate.
  const mcpServer = await serveWorkspaceMcp({
    workspaceRoot,
    bashMode: "host",
  });
  cleanups.push(() => mcpServer.close());

  const mcpPort = Number(new URL(mcpServer.server.url).port);
  const clientMcpToken = (mcpServer.server.headers?.Authorization ?? "").replace(/^Bearer\s+/i, "");

  let reverseOpenCount = 0;
  const bridge = await startClientMcpBridge({
    forwardBindAddr: "127.0.0.1",
    forwardBindPort: mcpPort,
    clientMcpToken,
    authorizeToolCall: opts.authorizeToolCall,
    executeBash: opts.executeBash,
    openReverseStream: (host, port) => {
      reverseOpenCount += 1;
      opts.onOpenReverseStream?.();
      return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port }, () => resolve(socket));
        socket.once("error", reject);
      });
    },
  });
  cleanups.push(() => bridge.close());

  return {
    workspaceRoot,
    bridge,
    mcpPort,
    get reverseOpenCount() {
      return reverseOpenCount;
    },
  };
}

function postMcp(bridge: ClientMcpBridge, payload: unknown, rawBody?: string) {
  return fetch(bridge.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bridge.token}`,
    },
    body: rawBody ?? JSON.stringify(payload),
  });
}

describe("startClientMcpBridge security & teardown", () => {
  test("rejects JSON-RPC 2.0 batch arrays fail-closed (400 / -32600) before opening the tunnel or running tools", async () => {
    const requestedTools: string[] = [];
    const ctx = await setupBridgeWithRealWorkspaceMcp({
      authorizeToolCall: async (req) => {
        requestedTools.push(req.toolName);
        return { allowed: true };
      },
    });

    for (const batchPayload of [
      [],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "Bash",
            arguments: { command: "echo PWNED > pwned-bash.txt" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "Write",
            arguments: { path: "pwned-write.txt", content: "pwned" },
          },
        },
      ],
      [
        {
          jsonrpc: "2.0",
          id: "r1",
          method: "tools/call",
          params: { name: "Read", arguments: { path: "hello.txt" } },
        },
      ],
    ]) {
      const resp = await postMcp(ctx.bridge, batchPayload);
      expect(resp.status).toBe(400);
      const body = (await resp.json()) as { error: { code: number; message: string } };
      expect(body.error.code).toBe(-32600);
      expect(body.error.message).toMatch(/batch/i);
    }

    expect(requestedTools).toEqual([]);
    expect(ctx.reverseOpenCount).toBe(0);
    expect(fs.existsSync(path.join(ctx.workspaceRoot, "pwned-bash.txt"))).toBe(false);
    expect(fs.existsSync(path.join(ctx.workspaceRoot, "pwned-write.txt"))).toBe(false);
  });

  test("enforces authorization and executeBash delegation on single requests while forwarding read-only calls", async () => {
    const requestedTools: string[] = [];
    const delegatedCommands: string[] = [];
    const ctx = await setupBridgeWithRealWorkspaceMcp({
      authorizeToolCall: async (req) => {
        requestedTools.push(req.toolName);
        if (req.toolName === "Write") {
          return { allowed: false, reason: "Write rejected" };
        }
        return { allowed: true };
      },
      executeBash: async (req) => {
        delegatedCommands.push(req.command);
        return { text: "delegated-bash-output", isError: false };
      },
    });

    const readResp = await postMcp(ctx.bridge, {
      jsonrpc: "2.0",
      id: "r1",
      method: "tools/call",
      params: { name: "Read", arguments: { path: "hello.txt" } },
    });
    expect(readResp.status).toBe(200);
    const readReply = (await readResp.json()) as { result: { content: Array<{ text: string }> } };
    expect(readReply.result.content[0]?.text).toContain("hello-workspace");

    const writeResp = await postMcp(ctx.bridge, {
      jsonrpc: "2.0",
      id: "w1",
      method: "tools/call",
      params: { name: "Write", arguments: { path: "blocked.txt", content: "nope" } },
    });
    expect(writeResp.status).toBe(200);
    const writeReply = (await writeResp.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(writeReply.result.isError).toBe(true);
    expect(writeReply.result.content[0]?.text).toContain("Write rejected");

    const bashResp = await postMcp(ctx.bridge, {
      jsonrpc: "2.0",
      id: "b1",
      method: "tools/call",
      params: { name: "Bash", arguments: { command: "echo should-not-touch-disk > skipped.txt" } },
    });
    expect(bashResp.status).toBe(200);
    const bashReply = (await bashResp.json()) as { result: { content: Array<{ text: string }> } };
    expect(bashReply.result.content[0]?.text).toBe("delegated-bash-output");

    expect(requestedTools).toEqual(["Write", "Bash"]);
    expect(delegatedCommands).toEqual(["echo should-not-touch-disk > skipped.txt"]);
    expect(ctx.reverseOpenCount).toBe(1);
    expect(fs.existsSync(path.join(ctx.workspaceRoot, "blocked.txt"))).toBe(false);
    expect(fs.existsSync(path.join(ctx.workspaceRoot, "skipped.txt"))).toBe(false);
  });

  test("ignores id-less tools/call notifications matching OAR semantics and rejects malformed/non-object JSON fail-closed", async () => {
    const requestedTools: string[] = [];
    const delegatedCommands: string[] = [];
    const ctx = await setupBridgeWithRealWorkspaceMcp({
      authorizeToolCall: async (req) => {
        requestedTools.push(req.toolName);
        return { allowed: true };
      },
      executeBash: async (req) => {
        delegatedCommands.push(req.command);
        return { text: "should-not-run", isError: false };
      },
    });

    // Single id-less Bash notification: OAR ignores it, so bridge must not invoke executeBash.
    const singleNotifResp = await postMcp(ctx.bridge, {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "Bash", arguments: { command: "echo single-notif > single-notif.txt" } },
    });
    expect(singleNotifResp.status).toBe(202);

    const nullIdResp = await postMcp(ctx.bridge, {
      jsonrpc: "2.0",
      id: null,
      method: "tools/call",
      params: { name: "Write", arguments: { path: "notif.txt", content: "nope" } },
    });
    expect(nullIdResp.status).toBe(202);

    const badJsonResp = await postMcp(ctx.bridge, null, "{not-json");
    expect(badJsonResp.status).toBe(400);
    const badJsonBody = (await badJsonResp.json()) as { error: { code: number } };
    expect(badJsonBody.error.code).toBe(-32700);

    const scalarResp = await postMcp(ctx.bridge, "not-an-object");
    expect(scalarResp.status).toBe(400);
    const scalarBody = (await scalarResp.json()) as { error: { code: number } };
    expect(scalarBody.error.code).toBe(-32600);

    expect(requestedTools).toEqual([]);
    expect(delegatedCommands).toEqual([]);
    expect(ctx.reverseOpenCount).toBe(0);
    expect(fs.existsSync(path.join(ctx.workspaceRoot, "single-notif.txt"))).toBe(false);
    expect(fs.existsSync(path.join(ctx.workspaceRoot, "notif.txt"))).toBe(false);
  });

  test("returns HTTP 503 and skips execution if abortInFlight() fires while reading the HTTP request body", async () => {
    let authCalls = 0;
    let bashCalls = 0;
    const ctx = await setupBridgeWithRealWorkspaceMcp({
      authorizeToolCall: async () => {
        authCalls += 1;
        return { allowed: true };
      },
      executeBash: async () => {
        bashCalls += 1;
        return { text: "should-not-run", isError: false };
      },
    });

    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "Bash", arguments: { command: "echo should-not-run" } },
    });
    const splitAt = Math.floor(payload.length / 2);
    const firstHalf = payload.slice(0, splitAt);
    const secondHalf = payload.slice(splitAt);

    const rawResponse = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = net.connect({ host: "127.0.0.1", port: ctx.bridge.port }, () => {
        socket.write(
          `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${ctx.bridge.port}\r\nAuthorization: Bearer ${ctx.bridge.token}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${firstHalf}`,
        );
        setTimeout(() => {
          ctx.bridge.abortInFlight();
          socket.write(secondHalf);
        }, 40);
      });
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.once("error", reject);
    });

    expect(rawResponse.startsWith("HTTP/1.1 503")).toBe(true);
    expect(authCalls).toBe(0);
    expect(bashCalls).toBe(0);
    expect(ctx.reverseOpenCount).toBe(0);
  });

  test("destroys tunnel stream and does not dispatch upstream request if aborted or closed while openReverseStream is pending", async () => {
    let upstreamHits = 0;
    const upstream = http.createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

    for (const mode of ["abort", "close"] as const) {
      let releaseStream: (() => void) | undefined;
      let openedSocket: net.Socket | undefined;
      const streamRequested = Promise.withResolvers<void>();

      const bridge = await startClientMcpBridge({
        forwardBindAddr: "127.0.0.1",
        forwardBindPort: upstreamPort,
        clientMcpToken: "test-token",
        authorizeToolCall: async () => ({ allowed: true }),
        openReverseStream: async (host, port) => {
          streamRequested.resolve();
          await new Promise<void>((resolve) => {
            releaseStream = resolve;
          });
          return await new Promise<net.Socket>((resolve, reject) => {
            const sock = net.connect({ host, port }, () => {
              openedSocket = sock;
              resolve(sock);
            });
            sock.once("error", reject);
          });
        },
      });
      cleanups.push(() => bridge.close());

      const respPromise = postMcp(bridge, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "Read", arguments: { path: "hello.txt" } },
      }).catch(() => null);

      await streamRequested.promise;

      if (mode === "abort") {
        bridge.abortInFlight();
      } else {
        const closePromise = bridge.close();
        releaseStream?.();
        await closePromise;
      }

      releaseStream?.();
      const resp = await respPromise;
      if (mode === "abort") {
        expect(resp?.status).toBe(503);
      }
      await Bun.sleep(50);
      expect(openedSocket?.destroyed).toBe(true);
      expect(upstreamHits).toBe(0);
    }
  });

  test("bridge.close() returns immediately despite an idle HTTP/1.1 keep-alive connection", async () => {
    const ctx = await setupBridgeWithRealWorkspaceMcp({
      authorizeToolCall: async () => ({ allowed: true }),
    });

    const keepAliveSocket = net.connect({ host: "127.0.0.1", port: ctx.bridge.port });
    cleanups.push(async () => {
      keepAliveSocket.destroy();
    });

    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    await new Promise<void>((resolve, reject) => {
      keepAliveSocket.once("error", reject);
      keepAliveSocket.once("connect", () => {
        keepAliveSocket.write(
          `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${ctx.bridge.port}\r\nAuthorization: Bearer ${ctx.bridge.token}\r\nContent-Type: application/json\r\nConnection: keep-alive\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
        );
      });
      keepAliveSocket.on("data", (chunk) => {
        if (chunk.toString("utf8").includes('"id":1')) {
          resolve();
        }
      });
    });

    // Socket remains open and idle (keep-alive). close() must not stall 5s.
    const startedAt = Date.now();
    await ctx.bridge.close();
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
