import { expect, it, mock } from "bun:test";
import { agent, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { PassThrough, Readable, Writable } from "node:stream";
import { AcpAdapterSynchronizer } from "../src/host/acp-sync.ts";
import type { SubagentProvider } from "../src/shared/types.ts";
import pkg from "../package.json" with { type: "json" };

for (const mode of ["approve", "cancel", "exit"] as const) {
  it(`uses the SDK for the subagent permission round trip (${mode})`, async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const controller = new AbortController();
    const parent = { session: { header: { cwd: process.cwd() } } };
    const pending = Promise.withResolvers<AbortSignal>();
    const approve = mock(async ({ agent, signal }: { agent: typeof parent; signal: AbortSignal }) => {
      expect(agent).toBe(parent);
      pending.resolve(signal);
      if (mode === "cancel") await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return "allowed-once";
    });
    let provider!: SubagentProvider;
    const terminate = mock(() => { stdin.end(); stdout.end(); });
    const sync = new AcpAdapterSynchronizer({
      get(key) { if (key === "approval") return { request: approve }; },
      subagents: { registerProvider(p) { provider = p; return () => {}; } },
      subprocess: { spawn: () => ({ stdin, stdout, stderr, done: new Promise(() => {}), terminate }) },
    });
    const peer = agent({ name: "test-agent" })
      .onRequest("initialize", async ({ params }) => {
        expect(params.clientInfo).toEqual({ name: pkg.name, version: pkg.version });
        return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} };
      })
      .onRequest("session/new", async () => ({ sessionId: "one" }))
      .onRequest("session/prompt", async ({ client }) => {
        if (mode === "exit") {
          stderr.write("agent exited early");
          stdout.end();
          return { stopReason: "cancelled" };
        }
        for (const sessionId of ["other", "one"]) {
          await client.notify("session/update", {
            sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: sessionId } },
          });
          const answer = await client.request("session/request_permission", {
            sessionId,
            toolCall: { toolCallId: "perm_" + sessionId, name: "Bash", title: "Command" },
            options: [{ kind: "allow_once", optionId: "allow_once", name: "Allow" }],
          });
          if (sessionId === "other") expect(answer.outcome).toEqual({ outcome: "cancelled" });
          else expect(answer.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
        }
        return { stopReason: "end_turn" };
      }).connect(ndJsonStream(
        Writable.toWeb(stdout) as WritableStream<Uint8Array>,
        Readable.toWeb(stdin) as unknown as ReadableStream<Uint8Array>,
      ));
    try {
      await sync.sync({ "ar-box-agent": { name: "Agent", command: "agent-remote", args: ["connect"], env: {} } });
      const run = await provider.start({ prompt: "go", signal: controller.signal, parent });
      if (mode === "cancel") {
        const signal = await pending.promise;
        controller.abort();
        expect((await run.result).stopReason).toBe("aborted");
        expect(signal.aborted).toBe(true);
      } else if (mode === "approve") {
        expect(await run.result).toEqual({ stopReason: "completed", output: [{ type: "text", text: "one" }] });
      } else {
        expect(await run.result).toMatchObject({ stopReason: "error", error: expect.stringContaining("agent exited early") });
      }
      expect(approve).toHaveBeenCalledTimes(mode === "exit" ? 0 : 1);
      await run.dispose();
      expect(terminate).toHaveBeenCalledTimes(1);
    } finally {
      peer.close();
      await sync.dispose();
    }
  });
}
