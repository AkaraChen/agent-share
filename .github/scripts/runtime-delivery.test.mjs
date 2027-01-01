import assert from "node:assert/strict";
import crypto, { hash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { releaseMode } from "./runtime-release.mjs";
import { binaries, sync } from "./sync-runtime-r2.mjs";
import { r2Store } from "./runtime-store.mjs";

const tag = "v0.3.0";
const push = {
  GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "AkaraChen/agent-share",
  GITHUB_EVENT_NAME: "push", GITHUB_REF: `refs/tags/${tag}`, GITHUB_REF_NAME: tag,
};

test("only stable tag pushes publish, dispatch requires explicit tag-only repair", () => {
  const dispatch = { ...push, GITHUB_EVENT_NAME: "workflow_dispatch" };
  assert.equal(releaseMode(push), "publish");
  assert.equal(releaseMode(dispatch), "rehearse");
  assert.equal(releaseMode({ ...dispatch, GITHUB_REF: "refs/heads/main" }), "rehearse");
  assert.equal(releaseMode({ ...dispatch, SYNC_R2_ONLY: "true" }), "repair");
  for (const patch of [
    { GITHUB_ACTIONS: "" }, { GITHUB_REPOSITORY: "fork/agent-share" },
    { GITHUB_REF: `refs/heads/${tag}` }, { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/tags/v1.0.0-rc.1", GITHUB_REF_NAME: "v1.0.0-rc.1" },
    { GITHUB_REF: "refs/tags/v1.00.0", GITHUB_REF_NAME: "v1.00.0" },
  ]) {
    assert.throws(() => releaseMode({ ...push, ...patch }));
    assert.throws(() => releaseMode({ ...dispatch, SYNC_R2_ONLY: "true", ...patch }));
  }
});

const id = "a".repeat(32);
const email = "test@example.invalid";
const displayName = `${email}'s Account`;
const env = {
  CLOUDFLARE_ACCOUNT_ID: id, CLOUDFLARE_ACCOUNT_ID_SHA256: hash("sha256", id),
  RUNTIME_CF_ACCOUNT_READ_TOKEN: "mock", RUNTIME_R2_ACCESS_KEY_ID: "mock",
  RUNTIME_R2_SECRET_ACCESS_KEY: "mock",
};

function mockPersonalName(t) {
  // Map only the synthetic full-name digest to the reviewed pin. ID and
  // payload hashes stay real, and the production code has no override.
  const synthetic = hash("sha256", displayName.toLowerCase());
  t.mock.method(crypto, "hash", (...args) => {
    const digest = hash(...args);
    return digest === synthetic
      ? "09eb559eb51eaa4dd5f37a7a71ecb2267f010e9bd1e1ba35456c95f00ba41ca1"
      : digest;
  });
}

test("pin ID before lookup and reject other accounts before any S3 requests", async t => {
  mockPersonalName(t);
  let account;
  const lookups = [];
  t.mock.method(globalThis, "fetch", async url => {
    lookups.push(url);
    return Response.json({ success: true, result: account });
  });
  await assert.rejects(r2Store({ ...env, CLOUDFLARE_ACCOUNT_ID: "b".repeat(32) }), /Wrong Cloudflare account ID/);
  await assert.rejects(r2Store({ ...env, CLOUDFLARE_ACCOUNT_ID_SHA256: "" }), /Wrong Cloudflare account ID/);
  await assert.rejects(r2Store({ ...env, RUNTIME_CF_ACCOUNT_READ_TOKEN: "" }), /Missing restricted/);
  assert.deepEqual(lookups, []);
  const rejected = [
    ...[email, `other-${displayName}`, `${displayName} extra`, ` ${displayName}`, `${displayName} `, `${email}'s Team`]
      .map(name => ({ id, name })),
    { id: "b".repeat(32), name: displayName },
    { id, name: displayName, managed_by: { parent_org_id: "org" } },
    { id, name: displayName, managed_by: { parent_org_name: "org" } },
    { id, name: displayName, managed_by: { root_org_id: "org" } },
  ];
  for (account of rejected) {
    const ownerPin = hash("sha256", account.name.toLowerCase());
    await assert.rejects(r2Store({ ...env, ownerPin, OWNER_PIN: ownerPin }), /Expected the pinned personal/);
  }
  assert.deepEqual(lookups, rejected.map(() => `https://api.cloudflare.com/client/v4/accounts/${id}`));
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "runtime-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sums = join(dir, "SHA256SUMS");
  for (const name of binaries) {
    const raw = Buffer.from(name);
    const bytes = zstdCompressSync(raw);
    writeFileSync(join(dir, name + ".zst"), bytes);
    appendFileSync(sums, `${hash("sha256", raw)}  ${name}\n${hash("sha256", bytes)}  ${name}.zst\n`);
  }
  const objects = new Map();
  const writes = [];
  const store = {
    get: key => objects.get(key) ?? null,
    put(key, bytes) {
      assert.ok(!objects.has(key));
      writes.push(key);
      objects.set(key, bytes);
    },
  };
  return { dir, sums, objects, writes, store };
}

const keys = [...binaries.map(name => name + ".zst"), "SHA256SUMS"]
  .map(name => `agent-remote/${tag}/${name}`);

test("exact personal display name permits signed, create-only S3 writes and readback", async t => {
  mockPersonalName(t);
  const { dir, sums } = fixture(t);
  const objects = new Map();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (req, init) => {
    if (typeof req === "string") {
      assert.equal(req, `https://api.cloudflare.com/client/v4/accounts/${id}`);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.authorization, "Bearer mock");
      return Response.json({ success: true, result: { id, name: displayName.toUpperCase() } });
    }
    const base = `https://${id}.r2.cloudflarestorage.com/agent-share-cdn/`;
    assert.ok(req.url.startsWith(base));
    const key = req.url.slice(base.length);
    requests.push([req.method, key]);
    assert.equal(req.redirect, "error");
    assert.ok(req.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 "));
    if (req.method === "GET") {
      // R2 can gzip the text manifest when fetch negotiates compression.
      if (key.endsWith("/SHA256SUMS") && objects.has(key) && req.headers.get("accept-encoding") !== "identity") {
        return new Response(objects.get(key), { headers: { "content-encoding": "gzip" } });
      }
      return objects.has(key) ? new Response(objects.get(key)) : new Response(null, { status: 404 });
    }
    assert.equal(req.method, "PUT");
    const bytes = Buffer.from(await req.arrayBuffer());
    assert.equal(req.headers.get("if-none-match"), "*");
    assert.equal(req.headers.get("x-amz-content-sha256"), hash("sha256", bytes));
    objects.set(key, bytes);
    return new Response(null);
  });
  await sync(dir, tag, await r2Store(env));
  assert.deepEqual(requests, [
    ...keys.map(key => ["GET", key]),
    ...keys.flatMap(key => [["PUT", key], ["GET", key]]),
  ]);
  assert.deepEqual(objects.get(keys.at(-1)), readFileSync(sums));
});

test("write four compressed files and exact manifest last, skip matches, fill only a hole", async t => {
  const { dir, sums, store, objects, writes } = fixture(t);
  await sync(dir, tag, store);
  assert.deepEqual(writes, keys);
  assert.deepEqual(objects.get(keys.at(-1)), readFileSync(sums));
  await sync(dir, tag, store);
  assert.deepEqual(writes, keys);
  objects.delete(keys[1]);
  await sync(dir, tag, store);
  assert.deepEqual(writes, [...keys, keys[1]]);
});

test("reject incomplete, ambiguous or corrupted releases before any storage access", async t => {
  for (const change of [
    ({ sums }) => appendFileSync(sums, readFileSync(sums)),
    ({ sums }) => writeFileSync(sums, readFileSync(sums, "utf8").split("\n").slice(1).join("\n")),
    ({ sums }) => writeFileSync(sums, readFileSync(sums, "utf8").replace(/^[a-f0-9]{64}/, "0".repeat(64))),
    ({ dir }) => appendFileSync(join(dir, binaries.at(-1) + ".zst"), "bad"),
    ({ dir }) => writeFileSync(join(dir, "agent-remote-darwin-x64.zst"), "old"),
    ({ dir }) => rmSync(join(dir, binaries[0] + ".zst")),
  ]) {
    const input = fixture(t);
    change(input);
    let accessed = false;
    await assert.rejects(sync(input.dir, tag, { get() { accessed = true; } }));
    assert.equal(accessed, false);
  }
  await assert.rejects(sync(fixture(t).dir, "../v1.2.3", {}), assert.AssertionError);
});

test("abort on same-tag conflicts or a bad readback, never publish a partial manifest", async t => {
  const { dir, objects, writes, store } = fixture(t);
  objects.set(keys.at(-1), Buffer.from("conflict"));
  await assert.rejects(sync(dir, tag, store), /Conflicting object/);
  assert.deepEqual(writes, []);
  objects.clear();
  await assert.rejects(sync(dir, tag, {
    ...store, get: key => objects.has(key) ? Buffer.from("corrupt") : null,
  }), /Readback failed/);
  assert.deepEqual(writes, [keys[0]]);
  await sync(dir, tag, store);
  assert.deepEqual(writes, keys);
});
