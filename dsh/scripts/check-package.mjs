import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RELEASE_TARGETS, releaseHashes } from "../src/host/runtime-assets.ts";

const root = resolve(process.argv[2]);
const read = file => readFileSync(resolve(root, file), "utf8");
const pkg = JSON.parse(read("package.json"));
assert.equal(pkg.name, "dsh-agent-share");
assert.equal(pkg.main, pkg.exports["."]);
for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundledDependencies"]) {
  assert.deepEqual(Object.keys(pkg[field] ?? {}), [], `Unexpected runtime ${field}`);
}
assert.match(read(pkg.dsh.bundle.patch), /name: 'dsh-agent-share'/);
assert.match(read(pkg.exports["./client"]), /id: "dsh-agent-share"/);
const host = await import(pathToFileURL(resolve(root, pkg.main)));
assert.equal(typeof host.apply, "function");
assert.equal(host.DEFAULT_BINARY_VERSION, pkg.version);
for (const entry of ["./remote", "./typert"]) await import(pathToFileURL(resolve(root, pkg.exports[entry])));
for (const lang of ["en", "zh"]) {
  JSON.parse(read(pkg.exports["./locale/*.json"].replace("*", lang)));
}
read(pkg.icon);
read(resolve(root, pkg.main, "../../docs/SKILL.md"));

// Probe the bundled manager, without supplying pins or executing any download.
// The CDN omits .zst, then GitHub contradicts the expected raw hash.
const file = process.env.AGENT_REMOTE_CHECKSUMS_FILE;
if (file !== undefined) {
  const hashes = releaseHashes(readFileSync(file, "utf8"));
  const home = mkdtempSync(resolve(tmpdir(), "dsh-pack-"));
  try {
    for (const [platform, arch, asset] of RELEASE_TARGETS) {
      const expected = hashes[asset];
      const incorrect = expected.replace(/^./, c => c === "0" ? "1" : "0");
      const calls = [];
      const manager = new host.BinaryManager({
        dshHome: home, platform, arch, env: {},
        async fetchImpl(url) {
          calls.push(url);
          const hash = calls.length === 1 ? expected : incorrect;
          return new Response(`${hash}  ${asset}\n`);
        },
      });
      await assert.rejects(manager.ensureBinary(), /checksum mismatch with plugin/);
      assert.deepEqual(calls, [
        `https://agent-share-cdn.akr.moe/agent-remote/v${pkg.version}/SHA256SUMS`,
        `https://github.com/AkaraChen/agent-share/releases/download/v${pkg.version}/SHA256SUMS`,
      ]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Check what DSH actually loads, including bundled schemas, client and Skill.
// The README carries an upgrade notice and is intentionally excluded.
for (const file of ["package.json", "docs/SKILL.md", "locale/en.json", "locale/zh.json",
  ...[".", "./client", "./remote", "./typert"].map(entry => pkg.exports[entry])]) {
  assert.doesNotMatch(read(file),
    /sandbox|沙盒|--placement|agentPlacement|canEnforce(None|PublicOnly)Network|localTools|ui-sidebar-right|#acp-style/i,
    `Retired runtime integration in ${file}`);
}
