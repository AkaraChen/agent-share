import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it } from "bun:test";
import {
  BinaryManager,
  getCachedBinaryPath,
  mapPlatformAssetName,
} from "../src/host/binary-manager.ts";
import type { BinaryStatus } from "../src/shared/types.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("BinaryManager", () => {
  it("maps the four supported release targets to their binary names", () => {
    expect(mapPlatformAssetName("darwin", "arm64")).toBe("agent-remote-darwin-arm64");
    expect(mapPlatformAssetName("linux", "arm64")).toBe("agent-remote-linux-arm64");
    expect(mapPlatformAssetName("linux", "x64")).toBe("agent-remote-linux-x64");
    expect(mapPlatformAssetName("win32", "x64")).toBe("agent-remote-windows-x64.exe");
  });

  it("explains the macOS ARM64 requirement before requesting any release asset", async () => {
    let requests = 0;
    const manager = new BinaryManager({
      dshHome: createTempDir("dsh-intel-mac-"),
      platform: "darwin",
      arch: "x64",
      env: {},
      fetchImpl: (async (_url: string) => {
        requests++;
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });

    await expect(manager.ensureBinary()).rejects.toThrow(/Apple silicon.*arm64/);
    expect(manager.getStatus().state).toBe("error");
    expect(manager.getStatus().error).toContain("Intel Macs");
    expect(requests).toBe(0);
  });

  it("downloads from mock GitHub Release, verifies SHA256SUMS, caches, and shares concurrent downloads", async () => {
    const dshHome = createTempDir("dsh-bin-ok-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const payload = Buffer.from("#!/bin/sh\necho 0.3.0\n", "utf8");
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const sumsBody = `${expectedSha}  ${assetName}\n`;

    let binaryRequests = 0;
    let sumsRequests = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          sumsRequests += 1;
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${assetName}`) {
          binaryRequests += 1;
          await Bun.sleep(40);
          return new Response(payload, {
            status: 200,
            headers: { "content-length": String(payload.byteLength) },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const statuses: BinaryStatus[] = [];
      const manager = new BinaryManager({
        dshHome,
        version: "v0.3.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
        onStatusChange: (s) => statuses.push(s),
      });

      // Concurrent calls must share one in-flight download
      const [p1, p2, p3] = await Promise.all([
        manager.ensureBinary(),
        manager.ensureBinary(),
        manager.ensureBinary(),
      ]);

      const expectedCachePath = getCachedBinaryPath(dshHome, "v0.3.0", process.platform);
      expect(p1).toBe(expectedCachePath);
      expect(p2).toBe(expectedCachePath);
      expect(p3).toBe(expectedCachePath);
      expect(binaryRequests).toBe(1);
      expect(sumsRequests).toBe(1);
      expect(fs.existsSync(expectedCachePath)).toBe(true);
      expect(fs.readFileSync(expectedCachePath)).toEqual(payload);

      if (process.platform !== "win32") {
        const mode = fs.statSync(expectedCachePath).mode & 0o777;
        expect(mode & 0o111).toBeGreaterThan(0);
      }

      expect(statuses.some((s) => s.state === "downloading")).toBe(true);
      expect(statuses.some((s) => s.state === "verifying")).toBe(true);
      expect(manager.getStatus().state).toBe("ready");
      expect(manager.getStatus().source).toBe("download");

      // Subsequent call hits cache with zero extra HTTP requests
      const p4 = await manager.ensureBinary();
      expect(p4).toBe(expectedCachePath);
      expect(binaryRequests).toBe(1);
      expect(sumsRequests).toBe(1);
      expect(manager.getStatus().source).toBe("cache");
    } finally {
      server.stop(true);
    }
  });

  it("pins the default download to the target release and never caches another version", async () => {
    const dshHome = createTempDir("dsh-version-gate-");
    const version = "0.3.0";
    const file = getCachedBinaryPath(dshHome, version);
    const asset = mapPlatformAssetName(process.platform, process.arch);
    const base = "https://github.com/AkaraChen/agent-share/releases/download/v0.3.0";
    const requests: string[] = [];
    let actual = "0.2.2";
    const fetchImpl = (async (input: string) => {
      requests.push(input);
      const bytes = Buffer.from(`#!/bin/sh\n[ "$1" = "--version" ] && echo ${actual}\n`);
      const sha = createHash("sha256").update(bytes).digest("hex");
      return input.endsWith("/SHA256SUMS")
        ? new Response(`${sha}  ${asset}\n`)
        : new Response(bytes);
    }) as typeof fetch;
    const manager = new BinaryManager({ dshHome, env: {}, version, fetchImpl });
    await expect(manager.ensureBinary()).rejects.toThrow(/version mismatch.*0.3.0.*0.2.2/);
    expect(requests).toEqual([`${base}/SHA256SUMS`, `${base}/${asset}`]);
    expect(manager.resolveExistingBinaryPath()).toBeNull();
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);

    // A previous plugin may have already written the wrong version into this directory.
    fs.writeFileSync(file, "#!/bin/sh\necho 0.2.2\n", { mode: 0o755 });
    expect(await manager.restoreExistingBinary()).toBeNull();
    expect(requests).toHaveLength(2);
    actual = version;
    expect(await manager.ensureBinary()).toBe(file);
    expect(requests).toHaveLength(4);
    expect(manager.resolveExistingBinaryPath()).toBe(file);
    const rebooted = new BinaryManager({ dshHome, env: {}, version, fetchImpl });
    expect(await rebooted.restoreExistingBinary()).toBe(file);
    expect(await rebooted.ensureBinary()).toBe(file);
    expect(requests).toHaveLength(4);
  });

  it("fails closed on SHA-256 mismatch and immediately deletes the .tmp file", async () => {
    const dshHome = createTempDir("dsh-bin-bad-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const tamperedPayload = Buffer.from("tampered-binary-content", "utf8");
    const wrongSha = "0".repeat(64);
    const sumsBody = `${wrongSha}  ${assetName}\n`;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${assetName}`) {
          return new Response(tamperedPayload, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const manager = new BinaryManager({
        dshHome,
        version: "v0.3.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
      });

      await expect(manager.ensureBinary()).rejects.toThrow(/SHA-256 checksum mismatch/);
      expect(manager.getStatus().state).toBe("error");

      const cachePath = getCachedBinaryPath(dshHome, "v0.3.0", process.platform);
      expect(fs.existsSync(cachePath)).toBe(false);

      const cacheDir = path.dirname(cachePath);
      if (fs.existsSync(cacheDir)) {
        const leftovers = fs.readdirSync(cacheDir);
        expect(leftovers).toEqual([]);
      }
    } finally {
      server.stop(true);
    }
  });

  it.each(["custom", "env"])("restores only a compatible %s binary without fallback", async (source) => {
    const dshHome = createTempDir("dsh-bin-restore-");
    const file = path.join(dshHome, "runtime");
    const fallback = path.join(dshHome, "fallback");
    fs.writeFileSync(fallback, "#!/bin/sh\necho 0.3.0\n", { mode: 0o755 });
    const manager = new BinaryManager({
      dshHome,
      binaryPath: source === "custom" ? file : undefined,
      env: { AGENT_REMOTE_BIN: source === "custom" ? fallback : file },
      version: "0.2.1",
    });
    for (const version of ["0.2.2", "0.2.3-rc.1", "0.2.3", "unknown", ""]) {
      fs.writeFileSync(file, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
      expect(manager.resolveExistingBinaryPath()).toBeNull();
      expect(await manager.restoreExistingBinary()).toBeNull();
      expect(manager.getStatus()).toMatchObject({
        state: "error", binaryPath: null, source, version: version || "unknown",
      });
      expect(manager.getStatus().error).toContain("Upgrade to 0.3.0-dev.0");
    }
    fs.writeFileSync(file, "#!/bin/sh\necho v0.3.0-dev.0\n", { mode: 0o755 });
    expect(await manager.restoreExistingBinary()).toBe(file);
    expect(manager.resolveExistingBinaryPath()).toBe(file);
    expect(manager.getStatus()).toMatchObject({ state: "ready", version: "0.3.0-dev.0", source, error: null });
  });

  it("resolves custom binaryPath before AGENT_REMOTE_BIN and cache", async () => {
    const dshHome = createTempDir("dsh-bin-prio-");
    const customBin = path.join(dshHome, "custom-agent-remote");
    const envBin = path.join(dshHome, "env-agent-remote");
    fs.writeFileSync(customBin, "#!/bin/sh\necho v0.3.0-dev.0\n", { mode: 0o755 });
    fs.writeFileSync(envBin, "#!/bin/sh\necho 0.3.1\n", { mode: 0o755 });

    const m1 = new BinaryManager({
      dshHome,
      binaryPath: customBin,
      env: { AGENT_REMOTE_BIN: envBin },
    });
    expect(await m1.ensureBinary()).toBe(customBin);
    expect(m1.getStatus().source).toBe("custom");

    const m2 = new BinaryManager({
      dshHome,
      env: { AGENT_REMOTE_BIN: envBin },
    });
    expect(await m2.ensureBinary()).toBe(envBin);
    expect(m2.getStatus().source).toBe("env");
  });

  it("prefers .zst compressed asset when listed in SHA256SUMS, streams decompress, and verifies both hashes", async () => {
    const dshHome = createTempDir("dsh-bin-zst-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const zstAssetName = `${assetName}.zst`;
    const rawPayload = Buffer.from(`#!/bin/sh\necho 0.3.0-dev.0\n# zstd-ok-${"x".repeat(4096)}\n`, "utf8");
    const zstPayload = Buffer.from(Bun.zstdCompressSync(rawPayload));
    const rawSha = createHash("sha256").update(rawPayload).digest("hex");
    const zstSha = createHash("sha256").update(zstPayload).digest("hex");
    const sumsBody = `${rawSha}  ${assetName}\n${zstSha}  ${zstAssetName}\n`;

    let rawRequests = 0;
    let zstRequests = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${zstAssetName}`) {
          zstRequests += 1;
          return new Response(zstPayload, {
            status: 200,
            headers: { "content-length": String(zstPayload.byteLength) },
          });
        }
        if (url.pathname === `/${assetName}`) {
          rawRequests += 1;
          return new Response(rawPayload, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const manager = new BinaryManager({
        dshHome,
        version: "0.3.0-dev.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
      });

      const resolved = await manager.ensureBinary();
      const expectedCachePath = getCachedBinaryPath(dshHome, "0.3.0-dev.0", process.platform);
      expect(resolved).toBe(expectedCachePath);
      expect(fs.readFileSync(expectedCachePath)).toEqual(rawPayload);

      const hasNativeZstd =
        typeof (zlib as unknown as { createZstdDecompress?: unknown }).createZstdDecompress ===
        "function";
      if (hasNativeZstd) {
        expect(zstRequests).toBe(1);
        expect(rawRequests).toBe(0);
      } else {
        expect(rawRequests).toBe(1);
      }
      expect(manager.getStatus().state).toBe("ready");
      expect(manager.getStatus().source).toBe("download");
    } finally {
      server.stop(true);
    }
  });

  it("falls back to uncompressed binary when .zst returns 404", async () => {
    const dshHome = createTempDir("dsh-bin-zst-fallback-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const zstAssetName = `${assetName}.zst`;
    const rawPayload = Buffer.from("#!/bin/sh\necho 0.3.0-dev.0\n", "utf8");
    const rawSha = createHash("sha256").update(rawPayload).digest("hex");
    const dummyZstSha = "a".repeat(64);
    const sumsBody = `${rawSha}  ${assetName}\n${dummyZstSha}  ${zstAssetName}\n`;

    let rawRequests = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${zstAssetName}`) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.pathname === `/${assetName}`) {
          rawRequests += 1;
          return new Response(rawPayload, {
            status: 200,
            headers: { "content-length": String(rawPayload.byteLength) },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const manager = new BinaryManager({
        dshHome,
        version: "0.3.0-dev.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
      });

      const resolved = await manager.ensureBinary();
      expect(fs.readFileSync(resolved)).toEqual(rawPayload);
      expect(rawRequests).toBe(1);
      expect(manager.getStatus().state).toBe("ready");
    } finally {
      server.stop(true);
    }
  });

  it("fails closed on corrupt .zst payload, closes stream cleanly, and deletes .tmp", async () => {
    const hasNativeZstd =
      typeof (zlib as unknown as { createZstdDecompress?: unknown }).createZstdDecompress ===
      "function";
    if (!hasNativeZstd) {
      return;
    }

    const dshHome = createTempDir("dsh-bin-zst-corrupt-");
    const assetName = mapPlatformAssetName(process.platform, process.arch);
    const zstAssetName = `${assetName}.zst`;
    const corruptPayload = Buffer.from("not-a-valid-zstd-frame-at-all", "utf8");
    const corruptSha = createHash("sha256").update(corruptPayload).digest("hex");
    const sumsBody = `${"b".repeat(64)}  ${assetName}\n${corruptSha}  ${zstAssetName}\n`;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/SHA256SUMS") {
          return new Response(sumsBody, { status: 200 });
        }
        if (url.pathname === `/${zstAssetName}`) {
          return new Response(corruptPayload, {
            status: 200,
            headers: { "content-length": String(corruptPayload.byteLength) },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const manager = new BinaryManager({
        dshHome,
        version: "0.3.0-dev.0",
        releaseBaseUrl: `http://127.0.0.1:${server.port}`,
        env: {},
      });

      await expect(manager.ensureBinary()).rejects.toThrow();
      expect(manager.getStatus().state).toBe("error");

      const cachePath = getCachedBinaryPath(dshHome, "0.3.0-dev.0", process.platform);
      expect(fs.existsSync(cachePath)).toBe(false);
      const cacheDir = path.dirname(cachePath);
      if (fs.existsSync(cacheDir)) {
        expect(fs.readdirSync(cacheDir)).toEqual([]);
      }
    } finally {
      server.stop(true);
    }
  });
});
