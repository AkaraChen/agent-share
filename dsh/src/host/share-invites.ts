import { createHash } from "node:crypto";
import { INVITE_PREFIX, parseShareCode, ShareEnvelope } from "../shared/share-uri.ts";
import type { DshPluginContext, InvitePermissions } from "../shared/types.ts";
import type { LocalMembersManager } from "./local-members.ts";
import { execBinaryJson, requireExternalAuth } from "./local-server.ts";
import {
  acceptAgentShareInvite, createAgentShareInvite,
  type AgentShareStreamHost, type DshRemoteP2pBridgeManager,
} from "./plugin-stream.ts";

export class ShareInvites {
  // Only retry a network redemption we observed for this exact envelope.
  // Never save either bearer credential or infer a pairing from arrival order.
  private paired = new Map<string, { hostName: string; expiresAt: number }>();
  private accepting = new Set<string>();

  constructor(
    private ctx: DshPluginContext,
    private host: AgentShareStreamHost,
    private members: LocalMembersManager,
    private bridges: DshRemoteP2pBridgeManager,
    private ensureBinary: () => Promise<string>,
    private gatewayFingerprint: () => string | null,
  ) {}

  async create(input: InvitePermissions) {
    const status = this.host.status();
    const target = status.deviceId;
    const fingerprint = this.gatewayFingerprint();
    if (!status.canInvite || !target || !fingerprint) throw new Error("INVITE_UPGRADE");
    const remote = await createAgentShareInvite(this.ctx).catch(() => { throw new Error("INVITE_CREATE"); });
    if (!remote.code || remote.code.length > 1024 || !Number.isSafeInteger(remote.expiresAt) ||
        remote.expiresAt <= Date.now()) throw new Error("INVITE_EXPIRED");
    if (this.gatewayFingerprint() !== fingerprint || this.host.status().deviceId !== target) {
      throw new Error("INVITE_TARGET");
    }
    const grant = await this.members.issueGrant(input, remote.expiresAt);
    try {
      const { token, expiresAt } = grant;
      const data = ShareEnvelope.parse({ target, fingerprint, code: remote.code, token, expiresAt });
      const code = INVITE_PREFIX + Buffer.from(JSON.stringify(data)).toString("base64url");
      if (code.length > 4096 || expiresAt <= Date.now() || grant.fingerprint !== fingerprint ||
          this.gatewayFingerprint() !== fingerprint || this.host.status().deviceId !== target) throw new Error();
      return { code, expiresAt };
    } catch {
      if (grant.id && this.gatewayFingerprint() === grant.fingerprint) {
        await this.members.deleteMember(grant.id).catch(() => {});
      }
      throw new Error("INVITE_TARGET");
    }
  }

  async accept(raw: string) {
    const text = raw.trim();
    const invite = parseShareCode(text);
    if (!invite) throw new Error("INVITE_FORMAT");
    const { code, target, token, fingerprint, expiresAt } = invite;
    const key = createHash("sha256").update(text).digest("hex");
    for (const [id, pair] of this.paired) if (pair.expiresAt <= Date.now()) this.paired.delete(id);
    if (expiresAt <= Date.now()) throw new Error("INVITE_EXPIRED");
    if (this.accepting.has(key)) throw new Error("INVITE_BUSY");
    this.accepting.add(key);
    try {
      const binary = await this.ensureBinary();
      await requireExternalAuth(binary).catch(() => { throw new Error("INVITE_UPGRADE"); });
      if (expiresAt <= Date.now()) throw new Error("INVITE_EXPIRED");
      let pair = this.paired.get(key);
      if (!pair) {
        const accepted = await acceptAgentShareInvite(this.ctx, code).catch(() => {
          throw new Error("INVITE_NETWORK");
        });
        if (accepted.hostDeviceId !== target) throw new Error("INVITE_TARGET");
        pair = { hostName: accepted.hostName || target, expiresAt };
        this.paired.set(key, pair);
      }
      const response = await this.bridges.withTemporaryBridge(target, (host, bridgeKey) =>
        execBinaryJson<{ result: string }>(binary, ["__claim-member"], {
          stdinData: JSON.stringify({ host, bridgeKey, fingerprint, token }), timeoutMs: 22_000,
        }),
      ).catch(() => null);
      if (response?.result === "mismatch") throw new Error("INVITE_TARGET");
      if (response?.result === "denied") throw new Error("INVITE_DENIED");
      if (response?.result !== "claimed") throw new Error("INVITE_RETRY");
      this.paired.delete(key);
      return { hostDeviceId: target, hostName: pair.hostName, fingerprint };
    } finally {
      this.accepting.delete(key);
    }
  }
}
