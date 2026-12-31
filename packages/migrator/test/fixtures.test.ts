import { expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseFixtures } from "../src/testing.ts";

it("replays tagged data even when a release is on a different branch", () => {
  const cwd = mkdtempSync(join(tmpdir(), "migrator-history-"));
  const dir = join(cwd, "plugin", "fixtures");
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", ...args,
  ], { cwd });
  try {
    mkdirSync(dir, { recursive: true });
    git("init", "--quiet");
    git("commit", "--allow-empty", "-qm", "before snapshots");
    git("tag", "v0.1.0");
    git("checkout", "-qb", "maintenance");
    writeFileSync(join(dir, "current.json"), '{"schemaVersion":1}');
    git("add", "plugin");
    git("commit", "-qm", "old snapshot");
    git("tag", "v0.2.0");
    git("checkout", "-q", "v0.1.0");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "current.json"), '{"schemaVersion":2}');
    writeFileSync(join(dir, "legacy.json"), '{}');
    expect(Object.fromEntries(releaseFixtures(dir, { includeTags: true }))).toEqual({
      legacy: '{}', current: '{"schemaVersion":2}', 'v0.2.0': '{"schemaVersion":1}',
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
