import { proxy } from "hono/proxy";

/**
 * Seatbelt has no private loopback. MXC can grant egress to exactly one
 * local proxy. Route only this workspace's authenticated HTTP endpoints on
 * that port, never a caller-supplied host, arbitrary proxy target or redirect.
 */
export function startSeatbeltRelay(options: {
  apiPort: number;
  token: string;
  mcp?: { url: string; token: string };
}) {
  const apiPath = "/api/proxy/" + options.token;
  const mcp = options.mcp;
  const mcpPort = mcp && Number(new URL(mcp.url).port);
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      let target: number;
      if (pathname === apiPath || pathname.startsWith(apiPath + "/")) {
        target = options.apiPort;
      } else if (mcpPort && mcp?.token &&
        (pathname === "/mcp" || /^\/dsh\/[a-f0-9]{64}$/.test(pathname)) &&
        request.headers.get("authorization") === "Bearer " + mcp.token) {
        target = mcpPort;
      } else {
        return new Response(null, { status: 403 });
      }
      const headers = new Headers(request.headers);
      headers.delete("host");
      headers.delete("proxy-authorization");
      return proxy(`http://127.0.0.1:${target}${pathname}${search}`, {
        raw: request, headers, redirect: "manual",
      });
    },
  });
  const url = `http://127.0.0.1:${listener.port}`;
  return {
    url,
    mcpEndpoint: mcp && { url: url + "/mcp", token: mcp.token },
    close: () => listener.stop(true),
  };
}
