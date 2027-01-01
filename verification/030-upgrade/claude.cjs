#!/usr/bin/env node
// Offline stream-json peer. Only report the native resume/fork flags the CLI received.
const { createInterface } = require("node:readline");
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("2.1.320 (Claude Code)");
  process.exit(0);
}
const flag = name => args.find(a => a.startsWith(name + "="))?.slice(name.length + 1);
const config = args[args.indexOf("--mcp-config") + 1];
if (config?.startsWith("/")) require("node:fs").readFileSync(config); // Consume the MCP config FIFO.
const resumed = flag("--resume");
const session_id = flag("--session-id") ?? resumed ?? crypto.randomUUID();
const send = value => console.log(JSON.stringify(value));
const models = [{ value: "sonnet", displayName: "Claude Sonnet", resolvedModel: "claude-sonnet-4-6" }];
const responses = {
  list_models: { models },
  get_settings: { applied: { model: "sonnet" } },
  get_status: { sections: [{ rows: [{ label: "Session ID", value: session_id }] }] },
};
createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: msg.request_id, response: responses[msg.request.subtype] ?? {},
    } });
  }
  if (msg.type !== "user") return;
  const text = JSON.stringify({ native: session_id, resumed, fork: args.includes("--fork-session") });
  send({ type: "system", subtype: "init", cwd: process.cwd(), model: "sonnet", session_id, tools: [], mcp_servers: [] });
  send({ type: "assistant", session_id, message: {
    id: crypto.randomUUID(), role: "assistant", model: "sonnet", type: "message",
    content: [{ type: "text", text }], stop_reason: "end_turn",
  } });
  send({ type: "result", subtype: "success", session_id, result: text, is_error: false, num_turns: 1, duration_ms: 1 });
});
