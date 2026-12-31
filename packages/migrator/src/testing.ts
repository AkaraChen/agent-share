import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * A release tag freezes the plugin's current.json. Read only data from that
 * commit. Files alongside current.json cover releases predating the snapshot.
 */
export function releaseFixtures(directory: string, options: { includeTags?: boolean } = {}) {
  const fixtures = new Map<string, string>();
  for (const file of readdirSync(directory).sort()) {
    if (file.endsWith(".json")) {
      fixtures.set(file.slice(0, -5), readFileSync(join(directory, file), "utf8"));
    }
  }
  if (!fixtures.has("current")) throw new Error(`Missing current.json in ${directory}`);
  if (options.includeTags) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" });
    const tags = git("for-each-ref", "--format=%(refname)", "refs/tags/v[0-9]*");
    for (const ref of tags.split("\n").filter(Boolean)) {
      if (!git("ls-tree", ref, "--", "current.json")) continue;
      fixtures.set(ref.slice("refs/tags/".length), git("show", ref + ":./current.json"));
    }
  }
  return fixtures;
}
