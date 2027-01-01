import * as net from "node:net";
import type { DshRoute } from "./dsh-mcp.ts";
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { Duplex } from "node:stream";
import type { AuthorizeToolCallFn, ExecuteBashFn } from "../tools/index.ts";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
export const ACP_GATED_TOOLS = ["Write", "Edit", "Bash"] as const;
const DESTRUCTIVE_TOOLS = new Set<string>(ACP_GATED_TOOLS);

export function isDestructiveWorkspaceTool(toolName: string): boolean {
  return DESTRUCTIVE_TOOLS.has(toolName);
}

export type OpenReverseTunnelStreamFn = (
  bindAddr: string,
  bindPort: number,
) => Promise<Duplex>;

export interface StartClientMcpBridgeOptions {
  /** Remote bind address registered by client's `tcpip-forward` (e.g. "127.0.0.1"). */
  localTargets?: boolean;
  forwardBindAddr: string;
  /** Remote port allocated by server for client's `tcpip-forward`. */
  forwardBindPort: number;
  /** Bearer token expected by the client's local `serveWorkspaceMcp`. */
  clientMcpToken: string;
  /** Opens a reverse-forwarded SSH channel (`sshConnection.forwardOut`). */
  openReverseStream: OpenReverseTunnelStreamFn;
  /** Called before forwarding destructive `tools/call` requests to the client. */
  authorizeToolCall?: AuthorizeToolCallFn;
  /** Optional handler to run `Bash` calls via ACP `terminal/*` instead of the SSH MCP tunnel. Returning `null` falls back to the tunnel. */
  executeBash?: ExecuteBashFn;
}

export interface ClientMcpBridge {
  readonly dshRoutes: Map<string, DshRoute>;
  readonly port: number;
  readonly url: string;
  readonly token: string;
  /** Aborts any in-flight tool authorization or forwarded requests (e.g., on session/cancel). */
  abortInFlight(): void;
  /** Closes the local bridge HTTP server and destroys all active streams. */
  close(): Promise<void>;
}

interface JsonRpcToolCall {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: {
    name?: unknown;
    arguments?: unknown;
  };
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        finish(() => reject(new Error("MCP request body too large")));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => finish(() => resolve(Buffer.concat(chunks))));
    req.once("error", (err) => finish(() => reject(err)));
    req.once("close", () => finish(() => reject(new Error("MCP stream closed prematurely"))));
  });
}

interface ParsedToolCall {
  id: string | number | null;
  hasId: boolean;
  toolName: string;
  args: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractToolCall(entry: unknown): ParsedToolCall | null {
  if (!isPlainObject(entry)) return null;
  const parsed = entry as JsonRpcToolCall;
  if (parsed.method !== "tools/call" || typeof parsed.params?.name !== "string") {
    return null;
  }
  const rawArgs = parsed.params.arguments;
  const args = isPlainObject(rawArgs) ? rawArgs : {};
  const hasId = typeof parsed.id === "string" || typeof parsed.id === "number";
  return {
    id: hasId ? (parsed.id as string | number) : null,
    hasId,
    toolName: parsed.params.name,
    args,
  };
}

function sendJsonRpc(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const encoded = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(encoded, "utf8")),
    ...extraHeaders,
  });
  res.end(encoded);
}

/**
 * Starts a session-scoped loopback HTTP MCP bridge on `127.0.0.1:0` that:
 * 1. Authenticates local agent requests with a fresh per-session bridge Bearer token.
 * 2. Intercepts JSON-RPC `tools/call` (both single requests and JSON-RPC 2.0 batch arrays)
 *    for destructive tools (`Write`, `Edit`, `Bash`) and asks `authorizeToolCall`
 *    (ACP `session/request_permission`) BEFORE touching the SSH reverse tunnel.
 * 3. Forwards authorized MCP HTTP traffic over `sshConnection.forwardOut(...)` to
 *    the client's local `serveWorkspaceMcp`.
 */
export async function startClientMcpBridge(
  options: StartClientMcpBridgeOptions,
): Promise<ClientMcpBridge> {
  const dshRoutes = new Map<string, DshRoute>();
  const bridgeToken = `ar_mcp_${crypto.randomBytes(24).toString("hex")}`;
  let activeAbortController = new AbortController();
  const activeStreams = new Set<Duplex>();
  const activeRequests = new Set<http.ClientRequest>();
  let closed = false;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (closed) {
        sendJsonRpc(res, 503, { error: "MCP bridge closed" });
        return;
      }

      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${bridgeToken}`) {
        sendJsonRpc(res, 401, { error: "Unauthorized MCP bridge request" });
        return;
      }

      const dsh = dshRoutes.get(req.url ?? "");
      if (!dsh && req.url !== "/mcp") {
        res.writeHead(404).end();
        return;
      }

      // Capture the current abort signal BEFORE awaiting readRequestBody() so an
      // abortInFlight() during body reads aborts this request instead of letting it
      // inherit the newly rotated controller afterward.
      const signal = activeAbortController.signal;
      let body: Buffer;
      try {
        body = await readRequestBody(req);
      } catch (err) {
        if (signal.aborted || closed) {
          sendJsonRpc(res, 503, { error: "MCP request aborted" });
          return;
        }
        sendJsonRpc(res, 413, {
          error: err instanceof Error ? err.message : "Failed to read request body",
        });
        return;
      }

      if (signal.aborted || closed) {
        sendJsonRpc(res, 503, { error: "MCP request aborted" });
        return;
      }

      let forwardBody = body;
      let isBatch = false;
      const localReplies: Array<Record<string, unknown>> = [];

      // Intercept destructive tools/call (single or JSON-RPC 2.0 batch) before touching the SSH tunnel.
      if (!dsh && req.method === "POST" && (options.authorizeToolCall || options.executeBash)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          sendJsonRpc(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "parse error" },
          });
          return;
        }

        isBatch = Array.isArray(parsed);
        const entries: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
        if (entries.length === 0 || !entries.every(isPlainObject)) {
          sendJsonRpc(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "invalid request" },
          });
          return;
        }

        const forwardedEntries: unknown[] = [];

        for (const entry of entries) {
          if (signal.aborted || closed) {
            sendJsonRpc(res, 503, { error: "MCP request aborted" });
            return;
          }

          const toolCall = extractToolCall(entry);
          if (!toolCall) {
            forwardedEntries.push(entry);
            continue;
          }

          // Match @botiverse/oar serveMcpTools semantics: tools/call notifications
          // without a string or number JSON-RPC id are ignored and must not run tools.
          if (!toolCall.hasId) {
            continue;
          }

          if (options.authorizeToolCall && isDestructiveWorkspaceTool(toolCall.toolName)) {
            let decision: { allowed: true } | { allowed: false; reason?: string };
            try {
              decision = await options.authorizeToolCall({
                toolName: toolCall.toolName,
                input: toolCall.args,
                readOnly: false,
                signal,
              });
            } catch (err) {
              decision = {
                allowed: false,
                reason: err instanceof Error ? err.message : "Permission request failed",
              };
            }

            if (signal.aborted || closed) {
              sendJsonRpc(res, 503, { error: "MCP request aborted" });
              return;
            }

            if (!decision.allowed) {
              const denialText =
                decision.reason || `Tool "${toolCall.toolName}" was rejected by the user.`;
              localReplies.push({
                jsonrpc: "2.0",
                id: toolCall.id,
                result: {
                  isError: true,
                  content: [{ type: "text", text: denialText }],
                },
              });
              continue;
            }
          }

          // Optionally execute Bash via ACP client `terminal/*` for real-time streaming cards.
          if (
            toolCall.toolName === "Bash" &&
            options.executeBash &&
            typeof toolCall.args.command === "string" &&
            toolCall.args.command.trim().length > 0
          ) {
            const cwdArg =
              typeof toolCall.args.cwd === "string" && toolCall.args.cwd.trim().length > 0
                ? toolCall.args.cwd
                : undefined;
            const timeoutMs =
              typeof toolCall.args.timeoutMs === "number" && Number.isFinite(toolCall.args.timeoutMs)
                ? Math.min(Math.max(Math.trunc(toolCall.args.timeoutMs), 1000), 300_000)
                : 30_000;
            const delegated = await options.executeBash({
              command: toolCall.args.command,
              cwd: cwdArg,
              timeoutMs,
              signal,
            });
            if (signal.aborted || closed) {
              sendJsonRpc(res, 503, { error: "MCP request aborted" });
              return;
            }
            if (delegated !== null) {
              localReplies.push({
                jsonrpc: "2.0",
                id: toolCall.id,
                result: {
                  isError: delegated.isError,
                  content: [{ type: "text", text: delegated.text }],
                },
              });
              continue;
            }
          }

          forwardedEntries.push(entry);
        }

        if (forwardedEntries.length === 0) {
          if (localReplies.length === 0) {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(202).end();
            }
            return;
          }
          sendJsonRpc(res, 200, isBatch ? localReplies : localReplies[0]);
          return;
        }

        if (forwardedEntries.length !== entries.length) {
          forwardBody = Buffer.from(JSON.stringify(isBatch ? forwardedEntries : forwardedEntries[0]), "utf8");
        }
      }

      if (signal.aborted || closed) {
        sendJsonRpc(res, 503, { error: "MCP request aborted" });
        return;
      }

      // Forward over SSH reverse tunnel (`forwardOut`) to client's `serveWorkspaceMcp`.
      let tunnelStream: Duplex;
      try {
        tunnelStream = await options.openReverseStream(
          options.forwardBindAddr,
          dsh && options.localTargets ? dsh.port : options.forwardBindPort,
        );
      } catch (err) {
        sendJsonRpc(res, 502, {
          error: `Failed to open reverse MCP tunnel: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      // Re-check after awaiting the SSH reverse tunnel: abortInFlight()/close()
      // may have fired while openReverseStream() was pending, and an already-aborted
      // AbortSignal will never fire a newly attached "abort" listener.
      if (signal.aborted || closed) {
        tunnelStream.destroy();
        sendJsonRpc(res, 503, { error: "MCP request aborted" });
        return;
      }

      activeStreams.add(tunnelStream);
      tunnelStream.once("close", () => {
        activeStreams.delete(tunnelStream);
      });

      const forwardHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (
          lower === "host" ||
          lower === "authorization" ||
          lower === "connection" ||
          lower === "transfer-encoding" ||
          lower === "content-length"
        ) {
          continue;
        }
        if (value !== undefined) {
          forwardHeaders[key] = value;
        }
      }
      forwardHeaders.host = "127.0.0.1";
      if (dsh && options.localTargets) forwardHeaders.host = `127.0.0.1:${dsh.port}`;
      else forwardHeaders.authorization = `Bearer ${options.clientMcpToken}`;
      forwardHeaders.connection = "close";
      if (forwardBody.byteLength > 0) {
        forwardHeaders["content-length"] = String(forwardBody.byteLength);
      }

      const mergeBatchReplies = isBatch && localReplies.length > 0;
      const upstreamReq = http.request(
        {
          method: req.method ?? "POST",
          path: dsh && options.localTargets ? dsh.path : req.url ?? "/mcp",
          headers: forwardHeaders,
          createConnection: () => tunnelStream as unknown as import("node:net").Socket,
        },
        (upstreamRes) => {
          if (!mergeBatchReplies) {
            const responseHeaders = { ...upstreamRes.headers };
            delete responseHeaders["transfer-encoding"];
            res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
            upstreamRes.pipe(res);
            return;
          }

          void (async () => {
            try {
              const upstreamBody = await readRequestBody(upstreamRes);
              const status = upstreamRes.statusCode ?? 502;
              const sessionHeader = upstreamRes.headers["mcp-session-id"];
              const extraHeaders =
                typeof sessionHeader === "string" && sessionHeader.length > 0
                  ? { "mcp-session-id": sessionHeader }
                  : undefined;

              if (status === 202) {
                sendJsonRpc(res, 200, localReplies, extraHeaders);
                return;
              }
              if (status !== 200) {
                if (res.writableEnded || res.destroyed) return;
                const responseHeaders = { ...upstreamRes.headers };
                delete responseHeaders["transfer-encoding"];
                delete responseHeaders["content-length"];
                if (upstreamBody.byteLength > 0) {
                  responseHeaders["content-length"] = String(upstreamBody.byteLength);
                }
                res.writeHead(status, responseHeaders);
                res.end(upstreamBody);
                return;
              }
              const parsedUpstream = JSON.parse(upstreamBody.toString("utf8")) as unknown;
              const upstreamReplies = Array.isArray(parsedUpstream)
                ? parsedUpstream
                : [parsedUpstream];
              sendJsonRpc(res, 200, [...upstreamReplies, ...localReplies], extraHeaders);
            } catch (err) {
              if (!res.headersSent) {
                sendJsonRpc(res, 502, {
                  error: `MCP batch response error: ${err instanceof Error ? err.message : String(err)}`,
                });
              } else {
                res.destroy(err instanceof Error ? err : new Error(String(err)));
              }
            }
          })();
        },
      );

      activeRequests.add(upstreamReq);
      const cleanupReq = () => {
        activeRequests.delete(upstreamReq);
      };
      upstreamReq.once("close", cleanupReq);

      const onAbort = () => {
        upstreamReq.destroy(new Error("Aborted"));
        tunnelStream.destroy();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      upstreamReq.once("close", () => {
        signal.removeEventListener("abort", onAbort);
      });

      upstreamReq.on("error", (err) => {
        if (!res.headersSent) {
          sendJsonRpc(res, 502, { error: `MCP tunnel error: ${err.message}` });
        } else {
          res.destroy(err);
        }
      });

      if (forwardBody.byteLength > 0) {
        upstreamReq.write(forwardBody);
      }
      upstreamReq.end();
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to determine local MCP bridge port");
  }

  return {
    dshRoutes,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    token: bridgeToken,
    abortInFlight() {
      activeAbortController.abort();
      for (const req of activeRequests) {
        req.destroy(new Error("Cancelled"));
      }
      activeRequests.clear();
      for (const stream of activeStreams) {
        stream.destroy();
      }
      activeStreams.clear();
      activeAbortController = new AbortController();
    },
    async close() {
      if (closed) return;
      closed = true;
      activeAbortController.abort();
      for (const req of activeRequests) {
        req.destroy();
      }
      activeRequests.clear();
      for (const stream of activeStreams) {
        stream.destroy();
      }
      activeStreams.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// Only the client-side listener resolves registered routes to local ports.
// The gateway forwards the opaque route over its existing workspace tunnel.
export function startLocalMcpRouter(port: number, token: string) {
  return startClientMcpBridge({
    localTargets: true,
    forwardBindAddr: "127.0.0.1",
    forwardBindPort: port,
    clientMcpToken: token,
    openReverseStream: (host, target) => new Promise((resolve, reject) => {
      const socket = net.connect({ host, port: target }, () => resolve(socket));
      socket.once("error", reject);
    }),
  });
}
