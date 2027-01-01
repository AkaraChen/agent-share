// Exercise a published plugin's BinaryManager with an explicit CDN URL.
// Keep the independent GitHub manifest outside the CDN and the installation cache.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdtempSync, openAsBlob, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BinaryManager, mapPlatformAssetName, parseSha256Sums } from "../../release/dsh/src/host/binary-manager.ts";

const tag = process.env.TAG;
const local = process.env.LOCAL_MIRROR;
assert.match(tag, local ? /^v\d+\.\d+\.\d+(-dev\.\d+)?$/ : /^v\d+\.\d+\.\d+$/);
assert.equal(tag, "v" + JSON.parse(readFileSync("release/agent-remote/package.json")).version);
const base = `https://agent-share-cdn.akr.moe/agent-remote/${tag}`;
const asset = mapPlatformAssetName();
assert.equal(asset, `agent-remote-${process.argv[2]}`);
const manifest = readFileSync("SHA256SUMS", "utf8");
const hashes = parseSha256Sums(manifest);
for (const name of [asset, asset + ".zst"]) assert.match(hashes.get(name), /^[0-9a-f]{64}$/);

const home = mkdtempSync(join(tmpdir(), "cdn-check-"));
const requests = [];
async function get(name) {
  const response = local
    ? new Response(await openAsBlob(join(local, "agent-remote", tag, name)))
    : await fetch(`${base}/${name}`, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  assert.equal(response.status, 200);
  if (name.endsWith(".zst")) assert.equal(response.headers.get("content-encoding"), null);
  return response;
}

async function digest(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function fetchMirror(url) {
  const name = ["SHA256SUMS", asset + ".zst"][requests.length];
  assert.ok(name, "Unexpected network request after the first download");
  assert.equal(url, `${base}/${name}`);
  requests.push(name);
  const response = await get(name);
  console.log(name, response.status, response.headers.get("cf-cache-status"), response.headers.get("cf-ray"));
  // BinaryManager uses this exact manifest to check both compressed and extracted bytes.
  if (name === "SHA256SUMS") assert.equal(await response.clone().text(), manifest);
  return response;
}

try {
  function installer() {
    return new BinaryManager({
      dshHome: home, version: tag.slice(1), releaseBaseUrl: base, fetchImpl: fetchMirror, env: {},
    });
  }
  const cold = installer();
  const executable = await cold.ensureBinary();
  assert.deepEqual(requests, ["SHA256SUMS", asset + ".zst"]);
  console.log("Downloaded", cold.getStatus().downloadedBytes, "bytes");
  const warm = installer();
  assert.equal(await warm.ensureBinary(), executable);
  assert.equal(warm.getStatus().source, "cache");
  assert.equal(await digest(createReadStream(executable)), hashes.get(asset));
  const edge = await get(asset + ".zst");
  assert.equal(await digest(edge.body), hashes.get(asset + ".zst"));
  // A new connection can land at a different edge. Report hit rate separately from correctness.
  console.log("Repeat GET", edge.headers.get("cf-cache-status"), edge.headers.get("cf-ray"));
  assert.equal(execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 15_000 }).trim(), tag.slice(1));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `executable=${executable}\n`);
  }
} finally {
  // Hosted runners need the file for the next step and are discarded after the job.
  if (!process.env.GITHUB_OUTPUT) rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
