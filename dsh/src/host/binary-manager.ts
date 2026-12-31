import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_RELEASE_BASE_URL,
  type BinaryStatus,
} from "../shared/types.ts";

declare const __AGENT_REMOTE_HASHES__: Record<string, string> | undefined;
const bundledHashes = typeof __AGENT_REMOTE_HASHES__ === "undefined" ? {} : __AGENT_REMOTE_HASHES__;
const CDN = "https://agent-share-cdn.akr.moe/agent-remote";
const execFileAsync = promisify(execFile);

// Only transport failures permit another source. Integrity and local errors are fatal.
class Unavailable extends Error {}

export interface BinaryManagerOptions {
  dshHome?: string;
  binaryPath?: string;
  version?: string;
  releaseBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  releaseHashes?: Readonly<Record<string, string>>;
  onStatusChange?: (status: BinaryStatus) => void;
}

export function resolveDshHome(
  explicitHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = explicitHome?.trim() || env.DSH_HOME?.trim();
  if (candidate) {
    return path.resolve(candidate);
  }
  return path.join(os.homedir(), ".dsh");
}

export function mapPlatformAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "linux" && arch === "x64") {
    return "agent-remote-linux-x64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "agent-remote-linux-arm64";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "agent-remote-darwin-arm64";
  }
  if (platform === "darwin" && arch === "x64") {
    throw new Error(
      "Agent Share for macOS requires Apple silicon and an arm64 DSH process. Intel Macs are unsupported.",
    );
  }
  if (platform === "win32" && arch === "x64") {
    return "agent-remote-windows-x64.exe";
  }
  throw new Error(
    `Unsupported platform/arch for agent-remote binary: ${platform}/${arch}`,
  );
}

export function getCachedBinaryPath(
  dshHome: string,
  version: string = DEFAULT_BINARY_VERSION,
  platform: NodeJS.Platform = process.platform,
): string {
  const safeVersion = version.trim().replace(/[^a-zA-Z0-9._-]+/g, "_") || DEFAULT_BINARY_VERSION;
  const filename = platform === "win32" ? "agent-remote.exe" : "agent-remote";
  return path.join(dshHome, "cache", "agent-remote", safeVersion, filename);
}

export function hasAnyCachedBinary(
  dshHome: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const cacheRoot = path.join(dshHome, "cache", "agent-remote");
  const filename = platform === "win32" ? "agent-remote.exe" : "agent-remote";
  try {
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (isUsableBinaryFile(path.join(cacheRoot, entry.name, filename))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const rawName = match[2]!.trim();
    const baseName = path.basename(rawName);
    map.set(rawName, hash);
    map.set(baseName, hash);
  }
  return map;
}

function isUsableBinaryFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function joinUrl(baseUrl: string, asset: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${asset.replace(/^\/+/, "")}`;
}

export class BinaryManager {
  private dshHome: string;
  private customBinaryPath: string | undefined;
  private version: string;
  private releaseBaseUrl: string;
  private platform: NodeJS.Platform;
  private arch: string;
  private env: NodeJS.ProcessEnv;
  private fetchImpl: typeof fetch;
  private readonly releaseHashes: Readonly<Record<string, string>>;
  private onStatusChange?: (status: BinaryStatus) => void;

  private status: BinaryStatus;
  private inflight: Promise<string> | null = null;

  constructor(options: BinaryManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.dshHome = resolveDshHome(options.dshHome, this.env);
    this.customBinaryPath = options.binaryPath?.trim() || undefined;
    this.version = options.version?.trim() || DEFAULT_BINARY_VERSION;
    this.releaseBaseUrl = options.releaseBaseUrl?.trim() || DEFAULT_RELEASE_BASE_URL;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.releaseHashes = options.releaseHashes ?? bundledHashes;
    this.onStatusChange = options.onStatusChange;

    this.status = {
      state: "idle",
      binaryPath: null,
      version: this.version,
      source: null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: null,
      error: null,
    };
  }

  getStatus(): BinaryStatus {
    return { ...this.status };
  }

  /**
   * Synchronously resolves an already-available local binary (custom path, `AGENT_REMOTE_BIN`,
   * or cached download) without triggering any network download.
   */
  resolveExistingBinaryPath(): string | null {
    const candidates = [
      this.status.binaryPath,
      this.customBinaryPath ? path.resolve(this.customBinaryPath) : undefined,
      this.env.AGENT_REMOTE_BIN?.trim()
        ? path.resolve(this.env.AGENT_REMOTE_BIN.trim())
        : undefined,
      getCachedBinaryPath(this.dshHome, this.version, this.platform),
    ];
    for (const candidate of candidates) {
      if (candidate && isUsableBinaryFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * Synchronously marks an already-available local binary as `ready` without any network call.
   */
  syncExistingBinary(): string | null {
    if (this.customBinaryPath) {
      const resolved = path.resolve(this.customBinaryPath);
      if (isUsableBinaryFile(resolved)) {
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "custom",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }
    }
    const envBin = this.env.AGENT_REMOTE_BIN?.trim();
    if (envBin) {
      const resolved = path.resolve(envBin);
      if (isUsableBinaryFile(resolved)) {
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "env",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }
    }
    const cachePath = getCachedBinaryPath(this.dshHome, this.version, this.platform);
    if (isUsableBinaryFile(cachePath)) {
      this.updateStatus({
        state: "ready",
        binaryPath: cachePath,
        source: "cache",
        downloadedBytes: 0,
        totalBytes: null,
        percent: 100,
        error: null,
      });
      return cachePath;
    }
    return null;
  }

  configure(patch: {
    binaryPath?: string;
    version?: string;
    releaseBaseUrl?: string;
  }): void {
    if (patch.binaryPath !== undefined) {
      this.customBinaryPath = patch.binaryPath.trim() || undefined;
    }
    if (patch.version !== undefined) {
      this.version = patch.version.trim() || DEFAULT_BINARY_VERSION;
    }
    if (patch.releaseBaseUrl !== undefined) {
      this.releaseBaseUrl = patch.releaseBaseUrl.trim() || DEFAULT_RELEASE_BASE_URL;
    }
    this.updateStatus({
      version: this.version,
    });
  }

  private updateStatus(patch: Partial<BinaryStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    this.onStatusChange?.({ ...this.status });
  }

  async ensureBinary(): Promise<string> {
    if (this.inflight) {
      return this.inflight;
    }

    const promise = this.resolveOrDownload().finally(() => {
      if (this.inflight === promise) {
        this.inflight = null;
      }
    });
    this.inflight = promise;
    return promise;
  }

  private async resolveOrDownload(): Promise<string> {
    this.updateStatus({
      state: "checking",
      error: null,
      version: this.version,
    });

    try {
      // 1. Custom binaryPath from settings
      if (this.customBinaryPath) {
        const resolved = path.resolve(this.customBinaryPath);
        if (!isUsableBinaryFile(resolved)) {
          throw new Error(`Configured binaryPath does not exist or is not a file: ${resolved}`);
        }
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "custom",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }

      // 2. AGENT_REMOTE_BIN environment variable
      const envBin = this.env.AGENT_REMOTE_BIN?.trim();
      if (envBin) {
        const resolved = path.resolve(envBin);
        if (!isUsableBinaryFile(resolved)) {
          throw new Error(`AGENT_REMOTE_BIN does not exist or is not a file: ${resolved}`);
        }
        this.updateStatus({
          state: "ready",
          binaryPath: resolved,
          source: "env",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return resolved;
      }

      // 3. Cached binary under $DSH_HOME/cache/agent-remote/<version>/agent-remote[.exe]
      const cachePath = getCachedBinaryPath(this.dshHome, this.version, this.platform);
      if (isUsableBinaryFile(cachePath)) {
        this.updateStatus({
          state: "ready",
          binaryPath: cachePath,
          source: "cache",
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
          error: null,
        });
        return cachePath;
      }

      const asset = mapPlatformAssetName(this.platform, this.arch);
      const version = this.version === "latest" ? DEFAULT_BINARY_VERSION : this.version.replace(/^v/, "");
      const official = this.releaseBaseUrl.replace(/\/+$/, "") === DEFAULT_RELEASE_BASE_URL;
      const pin = official && version === DEFAULT_BINARY_VERSION ? this.releaseHashes[asset] : undefined;
      const github = DEFAULT_RELEASE_BASE_URL.replace(/latest\/download$/, `download/v${encodeURIComponent(version)}`);
      const zstd = typeof zlib.createZstdDecompress === "function";
      const sources = [
        ...(pin && zstd ? [{ url: `${CDN}/v${version}`, compressedOnly: true }] : []),
        { url: official ? github : this.releaseBaseUrl, compressedOnly: false },
      ];
      for (const { url, compressedOnly } of sources) {
        this.updateStatus({ state: "downloading", downloadedBytes: 0, totalBytes: null, percent: 0 });
        try {
          const sums = await this.request(joinUrl(url, "SHA256SUMS"), async (res) => {
            const text = await res.text().catch((cause) => {
              throw new Unavailable("Interrupted SHA256SUMS download", { cause });
            });
            return parseSha256Sums(text);
          });
          const rawHash = sums.get(asset);
          if (!rawHash) throw new Error(`SHA256SUMS does not contain an entry for "${asset}"`);
          if (pin && pin !== rawHash) throw new Error(`SHA-256 checksum mismatch with plugin for ${asset}`);
          const zstdHash = sums.get(`${asset}.zst`);
          if (zstd && zstdHash) {
            try {
              return await this.download(url, asset, cachePath, rawHash, version, zstdHash);
            } catch (error) {
              if (!(error instanceof Unavailable)) throw error;
            }
          }
          if (!compressedOnly) return await this.download(url, asset, cachePath, rawHash, version);
        } catch (error) {
          if (!compressedOnly || !(error instanceof Unavailable)) throw error;
        }
      }
      throw new Unavailable(`No available download for ${asset}`);
    } catch (err) {
      this.updateStatus({ state: "error", error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  private async request<T>(url: string, consume: (response: Response, progress: () => void) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, { signal: controller.signal });
      } catch (cause) {
        throw new Unavailable(`Failed to download ${url}`, { cause });
      }
      if (!response.ok || !response.body) {
        throw new Unavailable(`Failed to download ${url} (HTTP ${response.status})`);
      }
      return await consume(response, () => timeout.refresh());
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }

  private async download(
    base: string, asset: string, cachePath: string, rawHash: string, version: string, zstdHash?: string,
  ): Promise<string> {
    const name = zstdHash ? `${asset}.zst` : asset;
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o755 });
    const tmpPath = `${cachePath}.${randomUUID()}.tmp${this.platform === "win32" ? ".exe" : ""}`;
    try {
      await this.request(joinUrl(base, name), async (res, progress) => {
        const length = Number(res.headers.get("content-length"));
        const totalBytes = Number.isFinite(length) && length > 0 ? length : null;
        const hash = createHash("sha256");
        const compressed = zstdHash ? createHash("sha256") : null;
        let downloadedBytes = 0;
        const report = (chunk: Uint8Array) => {
          progress();
          compressed?.update(chunk);
          downloadedBytes += chunk.byteLength;
          const percent = totalBytes ? Math.min(100, Math.round(downloadedBytes / totalBytes * 100)) : null;
          this.updateStatus({ state: "downloading", downloadedBytes, totalBytes, percent });
        };
        async function* read() {
          const reader = res.body!.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read().catch((cause) => {
                throw new Unavailable(`Interrupted download of ${name}`, { cause });
              });
              if (done) break;
              report(value);
              yield value;
            }
          } finally {
            reader.releaseLock();
          }
        }
        async function* verify(source: AsyncIterable<Uint8Array>) {
          for await (const chunk of source) {
            hash.update(chunk);
            yield chunk;
          }
        }
        const file = fs.createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
        // An early read failure may arrive before the async open completes.
        // Wait for the handle before cleanup or rename, particularly on Windows.
        const closed = new Promise<void>((resolve) => file.once("close", resolve));
        try {
          if (zstdHash) await pipeline(read(), zlib.createZstdDecompress(), verify, file);
          else await pipeline(read(), verify, file);
        } finally {
          file.destroy();
          await closed;
        }
        this.updateStatus({ state: "verifying", downloadedBytes, totalBytes: totalBytes ?? downloadedBytes, percent: 100 });
        if (compressed && compressed.digest("hex") !== zstdHash) {
          throw new Error(`SHA-256 checksum mismatch for ${name}`);
        }
        if (hash.digest("hex") !== rawHash) {
          throw new Error(`SHA-256 checksum mismatch for ${asset}`);
        }
      });
      if (this.platform !== "win32") fs.chmodSync(tmpPath, 0o755);
      const { stdout } = await execFileAsync(tmpPath, ["--version"], { timeout: 10_000, windowsHide: true });
      if (stdout.trim().replace(/^v/, "") !== version) {
        throw new Error(`Downloaded agent-remote does not match requested version ${version}`);
      }
      fs.renameSync(tmpPath, cachePath);
      this.updateStatus({ state: "ready", binaryPath: cachePath, source: "download", error: null });
      return cachePath;
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }
}
