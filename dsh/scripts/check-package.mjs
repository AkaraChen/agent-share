import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2]);
const read = file => readFileSync(resolve(root, file), "utf8");
const pkg = JSON.parse(read("package.json"));
assert.equal(pkg.name, "dsh-agent-share");
assert.equal(pkg.main, pkg.exports["."]);
assert.match(read(pkg.dsh.bundle.patch), /name: 'dsh-agent-share'/);
assert.match(read(pkg.exports["./client"]), /id: "dsh-agent-share"/);
for (const entry of [".", "./remote", "./typert"]) {
  const mod = await import(pathToFileURL(resolve(root, pkg.exports[entry])));
  if (entry === ".") assert.equal(typeof mod.apply, "function");
}
for (const lang of ["en", "zh"]) {
  JSON.parse(read(pkg.exports["./locale/*.json"].replace("*", lang)));
}
read(pkg.icon);
read(resolve(root, pkg.main, "../../docs/SKILL.md"));

// Check what DSH actually loads, including bundled schemas, client and Skill.
// The README carries an upgrade notice and is intentionally excluded.
for (const file of ["package.json", "docs/SKILL.md", "locale/en.json", "locale/zh.json",
  ...[".", "./client", "./remote", "./typert"].map(entry => pkg.exports[entry])]) {
  assert.doesNotMatch(read(file),
    /sandbox|沙盒|--placement|agentPlacement|canEnforce(None|PublicOnly)Network|localTools|ui-sidebar-right|#acp-style/i,
    `Retired runtime integration in ${file}`);
}
