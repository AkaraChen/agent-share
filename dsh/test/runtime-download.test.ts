import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "bun:test";
import { BinaryManager, getCachedBinaryPath, type BinaryManagerOptions } from "../src/host/binary-manager.ts";
import { RELEASE_TARGETS, releaseHashes } from "../src/host/runtime-assets.ts";
import { DEFAULT_BINARY_VERSION as version, DEFAULT_RELEASE_BASE_URL } from "../src/shared/types.ts";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

describe("release checksums", () => {
  const raw = RELEASE_TARGETS.map(([, , name]) => `${sha(name)}  ${name}`);
  const compressed = RELEASE_TARGETS.map(([, , name]) => `${sha(name + ".zst")}  ${name}.zst`);

  it("embeds only the four raw hashes, before or after .zst publication", () => {
    const expected = Object.fromEntries(RELEASE_TARGETS.map(([, , name]) => [name, sha(name)]));
    expect(releaseHashes(raw.join("\n"))).toEqual(expected);
    expect(releaseHashes([...raw, ...compressed].join("\r\n"))).toEqual(expected);
  });

  it("rejects missing, duplicate, malformed and path-qualified release entries", () => {
    for (const line of raw) {
      expect(() => releaseHashes([...raw.filter(l => l !== line), ...compressed].join("\n"))).toThrow(/Missing/);
      expect(() => releaseHashes([...raw, line].join("\n"))).toThrow(/Duplicate/);
    }
    for (const line of [raw[0]!.slice(1), "g" + raw[0]!.slice(1), raw[0]!.replace("  ", "  dir/"), "bad .zst"]) {
      expect(() => releaseHashes([...raw, line].join("\n"))).toThrow(/Invalid SHA256SUMS/);
    }
  });
});

const asset = "agent-remote-linux-x64";
const cdn = `https://agent-share-cdn.akr.moe/agent-remote/v${version}`;
const github = `https://github.com/AkaraChen/agent-share/releases/download/v${version}`;
const cdnSums = `${cdn}/SHA256SUMS`;
const cdnZst = `${cdn}/${asset}.zst`;
const ghSums = `${github}/SHA256SUMS`;
const ghZst = `${github}/${asset}.zst`;
const ghRaw = `${github}/${asset}`;

const payload = Buffer.from(`#!/bin/sh\necho ${version}\n`);
const compressed = zstdCompressSync(payload);
const rawLine = `${sha(payload)}  ${asset}\n`;
const sums = rawLine + `${sha(compressed)}  ${asset}.zst\n`;
const unavailable = () => new Response(null, { status: 503 });
const interrupted = () => {
  let first = true;
  return new Response(new ReadableStream({
    pull(controller) {
      if (first) controller.enqueue(compressed.subarray(0, 3));
      else controller.error(new Error("network disconnected"));
      first = false;
    },
  }));
};

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

type Reply = (signal: AbortSignal) => Response | Promise<Response>;
function fixture(routes: Record<string, Reply> = {}, options: BinaryManagerOptions = {}) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pinned-"));
  homes.push(dshHome);
  const calls: string[] = [];
  const config = {
    dshHome, platform: "linux", arch: "x64", env: {},
    releaseHashes: { [asset]: sha(payload) },
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push(url);
      if (routes[url]) return routes[url](init.signal!);
      if (url.endsWith("/SHA256SUMS")) return new Response(sums);
      return new Response(url.endsWith(".zst") ? compressed : payload);
    }) as typeof fetch,
    ...options,
  } satisfies BinaryManagerOptions;
  return { manager: new BinaryManager(config), config, calls, file: getCachedBinaryPath(dshHome, version, "linux") };
}

describe("pinned runtime downloads", () => {
  const cases: [string, Record<string, Reply>, string[]][] = [
    ["CDN", {}, [cdnSums, cdnZst]],
    ["CDN offline", { [cdnSums]: () => { throw new Error("offline"); } }, [cdnSums, ghSums, ghZst]],
    ["interrupted manifest", { [cdnSums]: interrupted }, [cdnSums, ghSums, ghZst]],
    ["interrupted CDN .zst", { [cdnZst]: interrupted }, [cdnSums, cdnZst, ghSums, ghZst]],
    ["interrupted GitHub .zst", { [cdnSums]: unavailable, [ghZst]: interrupted }, [cdnSums, ghSums, ghZst, ghRaw]],
    ["no .zst listed", { [cdnSums]: () => new Response(rawLine), [ghSums]: () => new Response(rawLine) },
      [cdnSums, ghSums, ghRaw]],
    ["both .zst unavailable", { [cdnZst]: unavailable, [ghZst]: unavailable }, [cdnSums, cdnZst, ghSums, ghZst, ghRaw]],
  ];
  for (const [label, routes, expected] of cases) {
    it(`downloads only the pinned tag and reuses verified bytes offline (${label})`, async () => {
      const { manager, config, file, calls } = fixture(routes, {
        version: "latest", releaseBaseUrl: DEFAULT_RELEASE_BASE_URL + "/",
      });
      expect(await manager.ensureBinary()).toBe(file);
      expect(fs.readFileSync(file)).toEqual(payload);
      expect(await manager.ensureBinary()).toBe(file);
      expect(manager.getStatus().source).toBe("cache");
      expect(await new BinaryManager(config).restoreExistingBinary()).toBe(file);
      expect(calls).toEqual(expected);
      expect(fs.readdirSync(path.dirname(file))).toEqual(["agent-remote"]);
    });
  }

  it("aborts stalled headers and a stalled body, then retries the same tag", async () => {
    let aborted = 0;
    const { manager, file, calls } = fixture({
      [cdnSums]: signal => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => { aborted++; reject(signal.reason); });
      }),
      [ghZst]: signal => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(compressed.subarray(0, 3));
          signal.addEventListener("abort", () => { aborted++; controller.error(signal.reason); });
        },
      })),
    }, { downloadTimeoutMs: 50 });
    expect(await manager.ensureBinary()).toBe(file);
    expect(aborted).toBe(2);
    expect(calls).toEqual([cdnSums, ghSums, ghZst, ghRaw]);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agent-remote"]);
  });

  it("cancels a stalled stream even when the injected fetch ignores abort", async () => {
    let cancelled = false;
    const { manager, file, calls } = fixture({
      [cdnSums]: () => new Promise(() => {}),
      [ghZst]: () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(compressed.subarray(0, 3)); },
        cancel() { cancelled = true; },
      })),
    }, { downloadTimeoutMs: 50 });
    expect(await manager.ensureBinary()).toBe(file);
    expect(cancelled).toBe(true);
    expect(calls).toEqual([cdnSums, ghSums, ghZst, ghRaw]);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agent-remote"]);
  });

  it("uses only the custom mirror and its hashes, even on transport failure", async () => {
    const base = "https://mirror.invalid/custom";
    const { manager, calls } = fixture({ [`${base}/${asset}.zst`]: unavailable }, {
      releaseBaseUrl: base + "/", releaseHashes: { [asset]: sha("different") },
    });
    await manager.ensureBinary();
    expect(calls).toEqual([`${base}/SHA256SUMS`, `${base}/${asset}.zst`, `${base}/${asset}`]);
    manager.configure({ releaseBaseUrl: DEFAULT_RELEASE_BASE_URL });
    expect(await manager.restoreExistingBinary()).toBeNull();
    expect(calls).toHaveLength(3);
  });

  it("skips the CDN for an unpinned build or another explicit tag", async () => {
    const local = fixture({}, { releaseHashes: {} });
    await local.manager.ensureBinary();
    expect(local.calls).toEqual([ghSums, ghZst]);
    const other = fixture({}, { version: "v9.9.9", releaseHashes: { [asset]: sha("different") } });
    await expect(other.manager.ensureBinary()).rejects.toThrow(/version mismatch/);
    expect(other.calls).toEqual([ghSums, ghZst].map(url => url.replace(version, "9.9.9")));
  });

  it("does not execute a replaced cache file that reports the correct version", async () => {
    const { manager, file, calls } = fixture();
    await manager.ensureBinary();
    fs.writeFileSync(file, `#!/bin/sh\ntouch ran\necho ${version}\n`);
    expect(manager.resolveExistingBinaryPath()).toBeNull();
    expect(await manager.restoreExistingBinary()).toBeNull();
    expect(await manager.activateAcpBinary()).toBeNull();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["agent-remote"]);
    expect(calls).toEqual([cdnSums, cdnZst]);
  });

  it("does not install a custom mirror download after switching to the official source", async () => {
    const base = "https://mirror.invalid/custom";
    const { manager, file } = fixture({
      [`${base}/${asset}.zst`]: () => {
        manager.configure({ releaseBaseUrl: DEFAULT_RELEASE_BASE_URL });
        return new Response(compressed);
      },
    }, { releaseBaseUrl: base, releaseHashes: { [asset]: sha("different") } });
    await expect(manager.ensureBinary()).rejects.toThrow(/settings changed/);
    expect(await manager.activateAcpBinary()).toBeNull();
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  });

  const other = Buffer.from("#!/bin/sh\necho 0.1.0\n");
  const otherZst = zstdCompressSync(other);
  const otherSums = `${sha(other)}  ${asset}\n${sha(otherZst)}  ${asset}.zst\n`;
  const brokenZst = Buffer.from("invalid zstd frame");
  const failures: [string, Record<string, Reply>, string[], RegExp, string?][] = [
    ["CDN pin", { [cdnSums]: () => new Response(otherSums) }, [cdnSums], /checksum mismatch with plugin/],
    ["GitHub pin", { [cdnSums]: unavailable, [ghSums]: () => new Response(otherSums) },
      [cdnSums, ghSums], /checksum mismatch with plugin/],
    ["missing raw hash", { [cdnSums]: () => new Response(sums.slice(rawLine.length)) }, [cdnSums], /does not contain/],
    ["malformed .zst hash", { [cdnSums]: () => new Response(rawLine + `invalid  ${asset}.zst`) },
      [cdnSums], /Invalid SHA256SUMS/],
    ["corrupt frame", { [cdnSums]: () => new Response(sums.replace(sha(compressed), sha(brokenZst))),
      [cdnZst]: () => new Response(brokenZst) }, [cdnSums, cdnZst], /zstd|data|frame|magic/i],
    ["compressed hash", { [cdnSums]: () => new Response(sums.replace(sha(compressed), sha("bad"))) },
      [cdnSums, cdnZst], /checksum mismatch.*\.zst/],
    ["decompressed hash", { [cdnSums]: () => new Response(sums.replace(sha(compressed), sha(otherZst))),
      [cdnZst]: () => new Response(otherZst) }, [cdnSums, cdnZst], /checksum mismatch.*linux-x64$/],
    ["GitHub compressed hash", { [cdnSums]: unavailable, [ghZst]: () => new Response(otherZst) },
      [cdnSums, ghSums, ghZst], /checksum mismatch.*\.zst/],
    ["raw GitHub bytes", { [cdnSums]: unavailable, [ghZst]: unavailable, [ghRaw]: () => new Response(other) },
      [cdnSums, ghSums, ghZst, ghRaw], /checksum mismatch/],
    ["raw stream interruption", { [cdnSums]: unavailable, [ghZst]: unavailable, [ghRaw]: interrupted },
      [cdnSums, ghSums, ghZst, ghRaw], /Interrupted/],
    ["reported version", { [cdnSums]: () => new Response(otherSums), [cdnZst]: () => new Response(otherZst) },
      [cdnSums, cdnZst], /version mismatch/, sha(other)],
  ];
  for (const [label, routes, expected, error, pin = sha(payload)] of failures) {
    it(`leaves current untouched and no partial file on failure (${label})`, async () => {
      const { manager, config, file, calls } = fixture(routes, { releaseHashes: { [asset]: pin } });
      const previous = getCachedBinaryPath(config.dshHome, "0.2.4");
      fs.mkdirSync(path.dirname(previous), { recursive: true });
      fs.writeFileSync(previous, "previous");
      const current = getCachedBinaryPath(config.dshHome, "current");
      fs.symlinkSync(path.dirname(previous), path.dirname(current), "dir");
      await expect(manager.ensureBinary()).rejects.toThrow(error);
      expect(manager.getStatus().state).toBe("error");
      expect(await manager.activateAcpBinary()).toBeNull();
      expect(fs.realpathSync(current)).toBe(fs.realpathSync(previous));
      expect(fs.readFileSync(current, "utf8")).toBe("previous");
      expect(calls).toEqual(expected);
      const dir = path.dirname(file);
      expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    });
  }
});
