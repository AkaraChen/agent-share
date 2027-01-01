import { basename } from "node:path";

export const RELEASE_TARGETS = [
  ["linux", "x64", "agent-remote-linux-x64"],
  ["linux", "arm64", "agent-remote-linux-arm64"],
  ["darwin", "arm64", "agent-remote-darwin-arm64"],
  ["win32", "x64", "agent-remote-windows-x64.exe"],
] as const;

export function mapPlatformAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const target = RELEASE_TARGETS.find(([os, cpu]) => platform === os && arch === cpu);
  if (target) return target[2];
  if (platform === "darwin" && arch === "x64") {
    throw new Error(
      "Agent Share for macOS requires Apple silicon and an arm64 DSH process. Intel Macs are unsupported.",
    );
  }
  throw new Error(
    `Unsupported platform/arch for agent-remote binary: ${platform}/${arch}`,
  );
}

// Releases use flat filenames. Keep path-qualified names working on custom mirrors.
// A malformed .zst entry must never look like an absent (optional) .zst asset.
export function parseSha256Sums(content: string, { official = false } = {}): Map<string, string> {
  const sums = new Map<string, string>();
  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})[ \t]+\*?([^\s*].*)$/.exec(line);
    if (!match || (official && !/^[\w.-]+$/.test(match[2]!))) {
      throw new Error(`Invalid SHA256SUMS entry on line ${index + 1}`);
    }
    const hash = match[1]!.toLowerCase();
    const name = match[2]!;
    const asset = basename(name);
    if (sums.has(asset)) throw new Error(`Duplicate SHA256SUMS entry for ${asset}`);
    sums.set(name, hash);
    sums.set(asset, hash);
  }
  return sums;
}

export function releaseHashes(content: string): Record<string, string> {
  const sums = parseSha256Sums(content, { official: true });
  const hashes: Record<string, string> = {};
  for (const [, , asset] of RELEASE_TARGETS) {
    const hash = sums.get(asset);
    if (!hash) throw new Error(`Missing release checksum for ${asset}`);
    hashes[asset] = hash;
  }
  return hashes;
}
