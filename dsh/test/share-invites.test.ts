import { expect, it } from "bun:test";
import { ShareInvites } from "../src/host/share-invites.ts";
import { LocalMembersManager } from "../src/host/local-members.ts";
import {
  acceptAgentShareInvite,
  AgentShareStreamHost,
  DshRemoteP2pBridgeManager,
  createAgentShareInvite,
  getDshRemoteClientStatus,
  listDshRemoteDevices,
} from "../src/host/plugin-stream.ts";
import type { DshPluginContext } from "../src/shared/types.ts";

it("uses Remote for invitations and only returns connection details to settings", async () => {
  const invite = { code: "single-use", expiresAt: Date.now() + 60_000 };
  const host = {
    hostStatus: () => ({ deviceId: "friend" }),
    createAgentShareInvite: async () => invite,
    registerPluginStream: () => () => {},
  };
  const client = {
    async acceptAgentShareInvite(code: string) {
      expect(code).toBe(invite.code);
      return { hostDeviceId: "friend", hostName: "GPU", grantId: "private", hostIdentityKey: "private" };
    },
    openPluginStream() {},
    devices: async () => [
      { deviceId: "own", name: "My PC", online: true, authorization: "account" },
      { deviceId: "friend", name: "GPU", online: false, authorization: "agent-share", grantId: "private" },
    ],
  };
  const ctx: DshPluginContext = {
    get: key => key === "dsHarnessRemote" ? host : key === "dsHarnessRemoteClient" ? client : undefined,
  };
  const provider = new AgentShareStreamHost(ctx, () => ({ port: 1, key: "test" }));
  try {
    expect(provider.status([]).canInvite).toBe(true);
    expect(getDshRemoteClientStatus(ctx).canAcceptInvite).toBe(true);
    expect(await createAgentShareInvite(ctx)).toEqual(invite);
    expect(await acceptAgentShareInvite(ctx, " single-use ")).toEqual({ hostDeviceId: "friend", hostName: "GPU" });
    expect(await listDshRemoteDevices(ctx)).toEqual([
      { id: "own", name: "My PC", online: true },
      { id: "friend", name: "GPU", online: false, authorization: "agent-share" },
    ]);
  } finally {
    provider.dispose();
  }
});

it("keeps older PluginStream services available without invitation controls", async () => {
  const ctx: DshPluginContext = { get: () => ({ openPluginStream() {}, devices: async () => [] }) };
  expect(getDshRemoteClientStatus(ctx)).toEqual({ installed: true, available: true });
  await expect(createAgentShareInvite(ctx)).rejects.toThrow();
  await expect(acceptAgentShareInvite(ctx, "code")).rejects.toThrow();
});

it("cancels a pending local grant if the Remote host changes and refuses an unsupported client before pairing", async () => {
  const fingerprint = "SHA256:" + "B".repeat(43);
  const target = "original";
  let deviceId = target;
  let accepts = 0;
  let simulateChange = true;
  const host = {
    hostStatus: () => ({ deviceId }),
    registerPluginStream: () => () => {},
    createAgentShareInvite: async () => ({ code: "only-network", expiresAt: Date.now() + 60_000 }),
  };
  const ctx: DshPluginContext = {
    get: key => key === "dsHarnessRemote" ? host : {
      async acceptAgentShareInvite() { accepts++; },
      openPluginStream() {},
    },
  };
  const calls: string[] = [];
  const members = new LocalMembersManager({
    getControlToken: () => "control", getWebPort: () => 1,
    fetchImpl: (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(init.method + " " + path);
      if (init.method === "POST") {
        const input = JSON.parse(String(init.body));
        expect(input.source).toBe("ds-harness-remote");
        expect(JSON.stringify(input)).not.toContain("only-network");
        if (simulateChange) deviceId = "changed";
        return Response.json({ id: "pending", token: "t".repeat(43), fingerprint, expiresAt: input.expiresAt });
      }
      return Response.json({ users: [] });
    }) as unknown as typeof fetch,
  });
  const provider = new AgentShareStreamHost(ctx, () => ({ port: 1, key: "test" }));
  const bridges = new DshRemoteP2pBridgeManager(ctx);
  const rules = { allowedAgents: ["pi"], allowedModels: {} };
  const invites = new ShareInvites(ctx, provider, members, bridges,
    async () => "/missing-agent-remote", () => fingerprint);
  try {
    await expect(invites.create(rules)).rejects.toThrow("INVITE_TARGET");
    expect(calls).toContain("DELETE /api/admin/users/pending");
    simulateChange = false;
    const { code } = await invites.create(rules);
    await expect(invites.accept(code)).rejects.toThrow("INVITE_UPGRADE");
    expect(accepts).toBe(0);
  } finally {
    provider.dispose();
    await bridges.dispose();
  }
});
