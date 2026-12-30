import type { RemoteServerCard, RemoteServerInput, RemoteTransportMode } from "../shared/types.ts";
import { requireExternalAuth } from "./local-server.ts";
import { STREAM_UPGRADE } from "./plugin-stream.ts";

export function formatRemoteHostAddress(host: string, port?: number): string {
  const trimmed = host.trim();
  if (!trimmed) {
    throw new Error("Remote host must not be empty");
  }
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx !== -1 && trimmed.slice(closeIdx + 1).startsWith(":")) {
      return trimmed;
    }
    return `${trimmed}:${port ?? 2222}`;
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1 && /^\d+$/.test(trimmed.slice(lastColon + 1))) {
    return trimmed;
  }
  return `${trimmed}:${port ?? 2222}`;
}

type Target = Pick<RemoteServerCard, "transport" | "host" | "port" | "username" | "authMode" |
  "identityPath" | "dshRemoteDeviceId" | "dshRemoteWebPort">;

export interface TransportContext {
  resolveCardHost?: (card: RemoteServerCard) => Promise<string | undefined> | string | undefined;
  bridgeKey?: (id: string) => string | undefined;
  closeBridge?: (id: string) => Promise<void>;
  remoteAvailable?: () => boolean;
}

interface RemoteTransport {
  fields(input: RemoteServerInput & { dshRemoteWebPort?: number }, operation: "save" | "restore"): Target;
  sameTarget(a: Target, b: Target): boolean;
  address(card: RemoteServerCard, bridge?: (id: string) => string | undefined): string | undefined;
  resolve(card: RemoteServerCard, ctx: TransportContext, probe: boolean): Promise<string | undefined>;
  auth(card: RemoteServerCard, ctx: TransportContext, request: {
    password(): Promise<string | undefined>;
    probeBinary?: string;
  }): Promise<{ password?: string; identityPath?: string; bridgeKey?: string }>;
  release?(card: RemoteServerCard, ctx: TransportContext): Promise<void> | undefined;
  revoked?(message: string): boolean;
}

const direct: RemoteTransport = {
  fields(input, operation) {
    const host = input.host.trim();
    const username = input.username?.trim() ?? "";
    if (input.authMode === "device") throw new Error("Device authentication requires Remote");
    if (operation === "save") {
      if (!host) throw new Error("Remote server host is required");
      if (!username) throw new Error("Remote server username is required");
    }
    return {
      ...(input.transport ? { transport: input.transport } : {}),
      host, username, authMode: input.authMode ?? "password",
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.authMode === "identity" && input.identityPath?.trim() ? { identityPath: input.identityPath.trim() } : {}),
    };
  },
  sameTarget: (a, b) => a.host === b.host && a.port === b.port,
  address: card => formatRemoteHostAddress(card.host, card.port),
  async resolve(card) { return this.address(card); },
  async auth(card, _ctx, request) {
    return card.authMode === "password" ? { password: await request.password() } : { identityPath: card.identityPath };
  },
};

const remote: RemoteTransport = {
  fields(input, operation) {
    const device = operation === "restore" ? input.dshRemoteDeviceId : input.dshRemoteDeviceId?.trim();
    if (operation === "save" && !device) throw new Error("DSH Remote P2P device ID is required");
    return {
      transport: "dsh-remote-p2p", username: "dsh-device", authMode: "device",
      host: operation === "save" ? `dsh-remote://${device}` : input.host,
      ...(device ? { dshRemoteDeviceId: device } : {}),
      ...(operation === "restore" && input.dshRemoteWebPort !== undefined ? { dshRemoteWebPort: input.dshRemoteWebPort } : {}),
    };
  },
  sameTarget: (a, b) => a.dshRemoteDeviceId === b.dshRemoteDeviceId,
  address: (card, bridge) => bridge?.(card.id),
  async resolve(card, ctx, probe) {
    if (!probe && !card.enabled) return;
    if (card.dshRemoteWebPort !== undefined || ctx.remoteAvailable?.() === false) {
      if (probe) throw new Error(card.dshRemoteWebPort !== undefined
        ? "Legacy Remote card. Authorize stream dsh-agent-share/sshDevice and save the card again."
        : STREAM_UPGRADE);
      return;
    }
    return ctx.resolveCardHost?.(card);
  },
  async auth(card, ctx, { probeBinary }) {
    if (probeBinary) {
      try { await requireExternalAuth(probeBinary); } catch (err) {
        const reason = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        throw new Error(`Local agent-remote device authentication check failed (${probeBinary}): ${reason}. Check the configured path or update the binary.`);
      }
    }
    const bridgeKey = ctx.bridgeKey?.(card.id);
    if (!bridgeKey) throw new Error("DSH device bridge unavailable");
    return { bridgeKey };
  },
  release: (card, ctx) => ctx.closeBridge?.(card.id),
  revoked: message => message.includes("authentication methods failed"),
};

const transports: Record<RemoteTransportMode, RemoteTransport> = { direct, "dsh-remote-p2p": remote };

export function transportFor(card: Pick<RemoteServerCard, "transport">): RemoteTransport {
  const name = card.transport ?? "direct";
  if (!Object.hasOwn(transports, name)) throw new Error("Unsupported server transport");
  return transports[name];
}
