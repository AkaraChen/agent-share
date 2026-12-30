import { z } from "zod";
import type { RemoteTransportMode } from "./types.ts";

export const INVITE_PREFIX = "agent-share:v1:";

// Match the versioned prefix even in embedded or URL-encoded text, regardless
// of payload validity. A bare "agent-share:" can be a host or SSH username.
export function containsShareCode(value: unknown): boolean {
  return typeof value === "string" && /agent-share(?::|%3a)v\d+(?::|%3a)/i.test(value);
}

export const ShareEnvelope = z.strictObject({
  code: z.string().min(1).max(1024),
  target: z.string().min(1).max(256),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  token: z.string().regex(/^[\w-]{43}$/),
  expiresAt: z.number().int().positive(),
});

// Shared by the settings paste handler and the host. Never expose parser
// diagnostics, which may contain the original credential.
export function parseShareCode(text: string) {
  if (!text.startsWith(INVITE_PREFIX) || text.length > 4096) return null;
  const encoded = text.slice(INVITE_PREFIX.length);
  try {
    const bytes = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    if (btoa(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== encoded) return null;
    const json = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes, c => c.charCodeAt(0)));
    return ShareEnvelope.parse(JSON.parse(json));
  } catch {
    return null;
  }
}

export interface ParsedShareUri {
  transport: RemoteTransportMode;
  host: string;
  port?: number;
  dshRemoteDeviceId?: string;
  legacyP2p?: boolean;
  username: string;
  password?: string;
  name?: string;
  fingerprint?: string;
}

export interface BuildDirectShareUriOptions {
  host: string;
  sshPort: number;
  username?: string;
  password?: string;
  fingerprint?: string | null;
  name?: string;
}

export interface BuildP2pShareUriOptions {
  deviceId: string;
  username?: string;
  password?: string;
  fingerprint?: string | null;
  name?: string;
}

const SHARE_SCHEME = "agent-remote://";

function formatHostForUri(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * Builds a direct `agent-remote://` share URI:
 * - without password: `agent-remote://<user>@<host>:<sshPort>?fp=SHA256:...`
 * - with password: `agent-remote://<user>:<pwd>@<host>:<sshPort>?fp=SHA256:...`
 */
export function buildDirectShareUri(options: BuildDirectShareUriOptions): string {
  const host = options.host.trim();
  if (!host) {
    throw new Error("Host is required to build a direct share URI");
  }
  const user = encodeURIComponent((options.username ?? "admin").trim() || "admin");
  const pwd = options.password?.trim()
    ? `:${encodeURIComponent(options.password.trim())}`
    : "";
  const params = new URLSearchParams();
  if (options.fingerprint?.trim()) {
    params.set("fp", options.fingerprint.trim());
  }
  if (options.name?.trim()) {
    params.set("name", options.name.trim());
  }
  const query = params.toString();
  return `${SHARE_SCHEME}${user}${pwd}@${formatHostForUri(host)}:${options.sshPort}${query ? `?${query}` : ""}`;
}

/**
 * Builds a P2P `agent-remote://` share URI:
 * - without password: `agent-remote://p2p/<deviceId>?fp=...`
 * - with password: `agent-remote://<user>:<pwd>@p2p/<deviceId>?fp=...`
 */
export function buildP2pShareUri(options: BuildP2pShareUriOptions): string {
  const deviceId = options.deviceId.trim();
  if (!deviceId) {
    throw new Error("Device ID is required to build a P2P share URI");
  }
  const username = (options.username ?? "admin").trim() || "admin";
  const params = new URLSearchParams();
  if (options.fingerprint?.trim()) {
    params.set("fp", options.fingerprint.trim());
  }
  if (options.name?.trim()) {
    params.set("name", options.name.trim());
  }
  if (options.password?.trim()) {
    const query = params.toString();
    return `${SHARE_SCHEME}${encodeURIComponent(username)}:${encodeURIComponent(options.password.trim())}@p2p/${encodeURIComponent(deviceId)}${query ? `?${query}` : ""}`;
  }
  return `${SHARE_SCHEME}p2p/${encodeURIComponent(deviceId)}${params.size ? `?${params}` : ""}`;
}

/**
 * Checks whether a string looks like an `agent-remote://` share URI.
 */
export function isAgentRemoteShareUri(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith(SHARE_SCHEME);
}

/**
 * Parses an `agent-remote://` share URI (direct or P2P), including optional embedded password.
 */
export function parseAgentRemoteShareUri(raw: string): ParsedShareUri | null {
  const trimmed = raw.trim();
  if (!isAgentRemoteShareUri(trimmed)) {
    return null;
  }

  // Replace custom scheme with http:// so standard URL parser handles IPv6, userinfo, port, query
  const normalized = `http://${trimmed.slice(SHARE_SCHEME.length)}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const fpRaw = parsed.searchParams.get("fp") ?? parsed.searchParams.get("fingerprint") ?? undefined;
  const fingerprint = fpRaw?.trim() || undefined;
  const nameRaw = parsed.searchParams.get("name") ?? undefined;
  const name = nameRaw?.trim() || undefined;
  let password: string | undefined;
  if (parsed.password) {
    try {
      password = decodeURIComponent(parsed.password) || undefined;
    } catch {
      password = parsed.password || undefined;
    }
  }

  // P2P form: agent-remote://p2p/<deviceId>?user=admin or agent-remote://user:pwd@p2p/<deviceId>?fp=...
  if (parsed.hostname.toLowerCase() === "p2p") {
    const match = /^\/([^/:]+)(?::(\d+))?$/.exec(parsed.pathname);
    if (!match || parsed.port) return null;
    let deviceId: string;
    try {
      deviceId = decodeURIComponent(match[1]!);
    } catch {
      return null;
    }
    if (!deviceId || deviceId.trim() !== deviceId) return null;
    const username = password
      ? (parsed.searchParams.get("user")?.trim() ||
          decodeURIComponent(parsed.username || "").trim() ||
          "dsh-device")
      : "dsh-device";

    return {
      transport: "dsh-remote-p2p",
      host: `dsh-remote://${deviceId}`,
      dshRemoteDeviceId: deviceId,
      ...(match[2] ? { legacyP2p: true } : {}),
      username,
      ...(password ? { password } : {}),
      ...(name ? { name } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  }

  // Direct form: agent-remote://user[:pwd]@host:2222?fp=SHA256:...
  const hostname = parsed.hostname.trim();
  if (!hostname) return null;
  const port = parsed.port ? Number(parsed.port) : 2222;
  const effectivePort =
    Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 2222;
  const host = `${hostname.includes(":") ? `[${hostname}]` : hostname}:${effectivePort}`;
  const username =
    decodeURIComponent(parsed.username || "").trim() ||
    parsed.searchParams.get("user")?.trim() ||
    "admin";

  return {
    transport: "direct",
    host,
    port: effectivePort,
    username,
    ...(password ? { password } : {}),
    ...(name ? { name } : {}),
    ...(fingerprint ? { fingerprint } : {}),
  };
}
