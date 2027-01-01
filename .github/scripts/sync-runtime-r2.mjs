// Inputs are the final GitHub manifest and four compressed assets. Never run
// release binaries in this job or let a manifest choose paths or object keys.
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { releaseMode, stable } from "./runtime-release.mjs";

export const binaries = [
  "agent-remote-darwin-arm64", "agent-remote-linux-arm64",
  "agent-remote-linux-x64", "agent-remote-windows-x64.exe",
];
const compressed = binaries.map(name => name + ".zst");
const manifest = "SHA256SUMS";
const sha = bytes => hash("sha256", bytes);

function verifiedFiles(dir) {
  const names = [...compressed, manifest];
  assert.deepEqual(readdirSync(dir).sort(), [...names].sort(), "Expected four .zst files and SHA256SUMS");
  const files = new Map();
  for (const name of names) {
    const path = join(dir, name);
    assert.ok(lstatSync(path).isFile(), `Not a regular file: ${name}`);
    files.set(name, readFileSync(path));
  }

  const sums = new Map();
  for (const line of files.get(manifest).toString().replace(/\n$/, "").split("\n")) {
    const match = /^([a-f0-9]{64})  ([a-z0-9.-]+)$/.exec(line);
    assert.ok(match, "Malformed SHA256SUMS");
    const [, digest, name] = match;
    assert.ok(!sums.has(name), `Duplicate checksum: ${name}`);
    sums.set(name, digest);
  }
  assert.deepEqual([...sums.keys()].sort(), [...binaries, ...compressed].sort(), "Expected exactly eight checksums");
  for (const name of binaries) {
    const bytes = files.get(name + ".zst");
    assert.equal(sha(bytes), sums.get(name + ".zst"), `Bad compressed checksum: ${name}`);
    const raw = zstdDecompressSync(bytes, { maxOutputLength: 160 * 1024 * 1024 });
    assert.ok(raw.length > 0, `Empty binary: ${name}`);
    assert.equal(sha(raw), sums.get(name), `Bad raw checksum: ${name}`);
  }
  return files;
}

export async function sync(dir, tag, store) {
  assert.match(tag, /^v\d+\.\d+\.\d+(-dev\.\d+)?$/);
  const files = verifiedFiles(dir);
  const missing = [];
  // Reject conflicts before writing even the first object. An interrupted
  // upload can only be completed with the same bytes from the same release.
  for (const [name, bytes] of files) {
    const key = `agent-remote/${tag}/${name}`;
    const existing = await store.get(key);
    if (existing === null) missing.push([key, bytes]);
    else assert.ok(bytes.equals(existing), `Conflicting object: ${key}`);
  }
  // Map order keeps the unmodified manifest last, after all four readbacks.
  for (const [key, bytes] of missing) {
    await store.put(key, bytes);
    const copy = await store.get(key);
    assert.ok(copy && bytes.equals(copy), `Readback failed: ${key}`);
    console.log("Verified", key);
  }
  console.log(`${tag}: 8 checksums OK, ${missing.length} created, ${files.size - missing.length} unchanged`);
}

export function localStore(root) {
  return {
    get(key) {
      try {
        return readFileSync(join(root, key));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return null;
      }
    },
    put(key, bytes) {
      const dest = join(root, key);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes, { flag: "wx" });
    },
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 4 && args[0] === "--dry-run") {
    const [, tag, dir, root] = args;
    console.log("DRY RUN: local mirror only");
    await sync(dir, tag, localStore(root));
  } else if (args.length === 1 && args[0] === "--write") {
    const mode = releaseMode(process.env);
    assert.ok(mode === "publish" || mode === "repair", "Rehearsals cannot write to R2");
    const tag = process.env.GITHUB_REF_NAME;
    assert.match(tag, stable);
    const { r2Store } = await import("./runtime-store.mjs");
    await sync("r2-input", tag, await r2Store(process.env));
  } else {
    throw new Error("Usage: --dry-run TAG INPUT_DIR LOCAL_DIR (or --write in the release job only)");
  }
}
