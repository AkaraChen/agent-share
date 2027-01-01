// Linux x64 packaging smoke test. Run with Node, optionally passing a locally
// compiled agent-remote. Keep all fixture pins out of the working tree's dist.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { RELEASE_TARGETS } from "../src/host/runtime-assets.ts";

const source = resolve(import.meta.dirname, "..");
const { version, files } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
const home = mkdtempSync(join(tmpdir(), "dsh-pack-test-"));
const cwd = join(home, "src");
const sums = join(home, "SHA256SUMS");
const env = { ...process.env, AGENT_REMOTE_CHECKSUMS_FILE: sums };
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

try {
  for (const file of ["package.json", "tsconfig.json", "scripts", "src", ...files.filter(f => f !== "dist")]) {
    cpSync(join(source, file), join(cwd, file), { recursive: true });
  }
  symlinkSync(join(source, "node_modules"), join(cwd, "node_modules"), "dir");
  const asset = "agent-remote-linux-x64";
  const raw = process.argv[2] ? readFileSync(process.argv[2]) : Buffer.from(`#!/bin/sh\necho ${version}\n`);
  const lines = RELEASE_TARGETS.map(([, , name]) => `${sha(name === asset ? raw : name)}  ${name}\n`);
  for (const invalid of [lines.slice(1).join(""), lines.join("").replace(/^./, "x")]) {
    writeFileSync(sums, invalid);
    const result = spawnSync("bun", ["run", "build"], { cwd, env, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing release checksum|Invalid SHA256SUMS/);
  }

  writeFileSync(sums, lines.join(""));
  execFileSync("npm", ["pack", "--offline", "--pack-destination", home], { cwd, env });
  execFileSync("tar", ["-xzf", `dsh-agent-share-${version}.tgz`], { cwd: home });
  const dir = join(home, "package");
  execFileSync(process.execPath, [join(source, "scripts/check-package.mjs"), dir], { env, stdio: "inherit" });

  const { BinaryManager } = await import(pathToFileURL(join(dir, "dist/index.js")));
  const zst = zstdCompressSync(raw);
  const manifest = lines.join("") + `${sha(zst)}  ${asset}.zst\n`;
  const calls = [];
  const options = {
    dshHome: home, platform: "linux", arch: "x64", env: {},
    async fetchImpl(url) {
      calls.push(url);
      return new Response(url.endsWith("/SHA256SUMS") ? manifest : zst);
    },
  };
  const manager = new BinaryManager(options);
  const installed = await manager.ensureBinary();
  assert.equal(sha(readFileSync(installed)), sha(raw));
  assert.equal(await new BinaryManager(options).restoreExistingBinary(), installed);
  const cdn = `https://agent-share-cdn.akr.moe/agent-remote/v${version}`;
  assert.deepEqual(calls, [`${cdn}/SHA256SUMS`, `${cdn}/${asset}.zst`]);
  console.log(`dsh-agent-share@${version} on ${process.version}: four pins, zero runtime dependencies, verified CDN install and cache`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
