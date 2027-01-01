import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";

export const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// Only a real tag push can start publication. Dispatch is a rehearsal even on
// a tag unless the operator explicitly requests a mirror-only repair.
export function releaseMode(env) {
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REF_NAME: tag } = env;
  if (event === "workflow_dispatch" && env.SYNC_R2_ONLY !== "true") return "rehearse";
  assert.ok(event === "push" || event === "workflow_dispatch", "Unexpected release event");
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.GITHUB_REPOSITORY, "AkaraChen/agent-share");
  assert.match(tag, stable);
  assert.equal(ref, `refs/tags/${tag}`);
  return event === "push" ? "publish" : "repair";
}

if (import.meta.main) {
  const mode = releaseMode(process.env);
  const tag = "v" + JSON.parse(readFileSync("agent-remote/package.json")).version;
  assert.match(tag, /^v\d+\.\d+\.\d+(-dev\.\d+)?$/);
  if (mode !== "rehearse") assert.equal(tag, process.env.GITHUB_REF_NAME);
  console.log(`Runtime delivery: ${mode} ${tag}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\ntag=${tag}\n`);
}
