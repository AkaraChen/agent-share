import { execFile } from "node:child_process";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { renameOverwrite } from "rename-overwrite";
import { symlinkDir } from "symlink-dir";
import { compareSemver, parseSemver } from "./acp-version.ts";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_RELEASE_BASE_URL,
  type BinaryStatus,
} from "../shared/types.ts";
import { mapPlatformAssetName, parseSha256Sums } from "./runtime-assets.ts";

export { mapPlatformAssetName, parseSha256Sums };

declare const __AGENT_REMOTE_HASHES__: Record<string, string> | undefined;
const bundledHashes = typeof __AGENT_REMOTE_HASHES__ === "undefined" ? {} : __AGENT_REMOTE_HASHES__;
const CDN = "https://agent-share-cdn.akr.moe/agent-remote";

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
  /** Inject release checksums when running from source. */
  releaseHashes?: Readonly<Record<string, string>>;
  downloadTimeoutMs?: number;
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

export function getCachedBinaryPath(
  dshHome: string,
  version: string = DEFAULT_BINARY_VERSION,
  platform: NodeJS.Platform = process.platform,
): string {
  const safeVersion = version.trim().replace(/[^a-zA-Z0-9._-]+/g, "_") || DEFAULT_BINARY_VERSION;
  const filename = platform === "win32" ? "agent-remote.exe" : "agent-remote";
  return path.join(dshHome, "cache", "agent-remote", safeVersion, filename);
}

// The ACP adapter fingerprints the command string. Keep its entry stable and
// let symlink-dir choose the native link type (including Windows junctions).
async function publishAcpCommand(file: string): Promise<string> {
  const target = path.dirname(file);
  const root = path.dirname(target);
  const current = path.join(root, "current");
  const command = path.join(current, path.basename(file));
  const existing = fs.lstatSync(current, { throwIfNoEntry: false });
  if (!existing) {
    await symlinkDir(target, current, { overwrite: false });
    return command;
  }
  if (!existing.isSymbolicLink()) {
    throw new Error(`Cannot update ACP command: ${current} is not a cache link`);
  }
  const previous = path.resolve(root, fs.readlinkSync(current));
  if (path.relative(previous, target) === "") return command;

  // Direct overwrite in symlink-dir unlinks first. Stage beside current so the
  // normal rename is atomic. Never move a user's directory out of the way.
  const staged = `${current}.${randomUUID()}`;
  await symlinkDir(target, staged, { overwrite: false });
  try {
    await renameOverwrite(staged, current);
  } catch (error) {
    // A failed Windows replacement can leave the destination missing.
    await symlinkDir(previous, current, { overwrite: false }).catch(() => {});
    await fs.promises.rm(staged, { force: true });
    throw error;
  }
  return command;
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

function isUsableBinaryFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

const runBinary = promisify(execFile);

function targetVersion(version?: string): string {
  const value = version?.trim();
  return !value || value === "latest" ? DEFAULT_BINARY_VERSION : value;
}

// First stable runtime supporting the borrower workspace used by managed ACP entries.
// The release pin can advance without raising this compatibility floor.
const MIN_RUNTIME_VERSION = "0.3.0";
const minimumVersion = parseSemver(MIN_RUNTIME_VERSION)!;

function assertCompatible(version: string, source: string): void {
  const parsed = parseSemver(version);
  if (!parsed || compareSemver(parsed, minimumVersion) < 0) {
    throw new Error(
      `Incompatible agent-remote ${version} (${source}). Upgrade to ${MIN_RUNTIME_VERSION} or later.`,
    );
  }
}

async function readVersion(file: string): Promise<string> {
  const { stdout } = await runBinary(file, ["--version"], {
    cwd: path.dirname(file), timeout: 10_000, maxBuffer: 16_384, windowsHide: true,
  });
  return stdout.trim().replace(/^v/, "");
}

async function verifyVersion(file: string, version: string): Promise<void> {
  const actual = await readVersion(file);
  if (actual !== version.replace(/^v/, "")) {
    throw new Error(`agent-remote version mismatch: expected ${version}, got ${actual.slice(0, 64)}`);
  }
}

// Avoid starting a process for each settings refresh. Never reuse a previous
// version check after a cache file has been replaced.
function fileIdentity(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size > 0) {
      return [file, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
    }
  } catch {
    // An empty cache is normal on first install.
  }
  return undefined;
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
  private readonly downloadTimeoutMs: number;
  private onStatusChange?: (status: BinaryStatus) => void;

  private verifiedCache?: string;
  private verifiedOverride?: { identity: string; version: string };
  private status: BinaryStatus;
  private inflight: Promise<string> | null = null;

  constructor(options: BinaryManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.dshHome = resolveDshHome(options.dshHome, this.env);
    this.customBinaryPath = options.binaryPath?.trim() || undefined;
    this.version = targetVersion(options.version);
    this.releaseBaseUrl = options.releaseBaseUrl?.trim() || DEFAULT_RELEASE_BASE_URL;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.releaseHashes = { ...options.releaseHashes, ...bundledHashes };
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 15_000;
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
    if (this.status.state === "ready" && !this.resolveExistingBinaryPath()) {
      return { ...this.status, state: "idle", binaryPath: null, percent: null };
    }
    return { ...this.status };
  }

  private get official(): boolean {
    // Includes existing settings with the old /latest/download URL.
    return this.releaseBaseUrl.replace(/\/+$/, "") === DEFAULT_RELEASE_BASE_URL;
  }

  private releasePin(): string | undefined {
    if (!this.official || this.version.replace(/^v/, "") !== DEFAULT_BINARY_VERSION) return;
    return this.releaseHashes[mapPlatformAssetName(this.platform, this.arch)];
  }

  private async checkCache(cachePath: string): Promise<boolean> {
    const identity = fileIdentity(cachePath);
    if (!identity) return false;
    if (identity === this.verifiedCache) return true;
    const source = this.releaseBaseUrl;
    const version = this.version;
    try {
      // A custom mirror may have populated the same version directory. Verify
      // pinned bytes before running even --version on a cold or replaced cache.
      const pin = this.releasePin();
      if (pin) {
        const hash = createHash("sha256");
        for await (const chunk of fs.createReadStream(cachePath)) hash.update(chunk);
        if (hash.digest("hex") !== pin || identity !== fileIdentity(cachePath)) return false;
      }
      await verifyVersion(cachePath, version);
    } catch {
      // Older versions could cache a /latest binary under the wrong version.
      // Keep the old file until a verified replacement is ready.
      return false;
    }
    if (identity !== fileIdentity(cachePath) || source !== this.releaseBaseUrl || version !== this.version) return false;
    this.verifiedCache = identity;
    return true;
  }

  private override() {
    const candidate = this.customBinaryPath || this.env.AGENT_REMOTE_BIN?.trim();
    if (!candidate) return null;
    const source = this.customBinaryPath ? "custom" : "env";
    return { file: path.resolve(candidate), source } as const;
  }

  /** Never expose an unchecked or replaced executable to scans or ACP sync. */
  resolveExistingBinaryPath(): string | null {
    if (this.status.state !== "ready") return null;
    const override = this.override();
    const file = override?.file ?? getCachedBinaryPath(this.dshHome, this.version, this.platform);
    const verified = override ? this.verifiedOverride?.identity : this.verifiedCache;
    return verified && file === this.status.binaryPath && fileIdentity(file) === verified ? file : null;
  }

  /** ACP registrations use a stable path. Explicit user commands stay verbatim. */
  async activateAcpBinary(): Promise<string | null> {
    const file = this.resolveExistingBinaryPath();
    return file && !this.override() ? publishAcpCommand(file) : file;
  }

  /** Restore a local binary without triggering any network call. */
  async restoreExistingBinary(): Promise<string | null> {
    if (this.override()) return this.ensureBinary().catch(() => null);
    try {
      assertCompatible(this.version, "binaryVersion");
    } catch (error) {
      this.updateStatus({ state: "error", binaryPath: null, error: (error as Error).message });
      return null;
    }
    const cachePath = getCachedBinaryPath(this.dshHome, this.version, this.platform);
    if (await this.checkCache(cachePath)) {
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
      this.version = targetVersion(patch.version);
    }
    if (patch.releaseBaseUrl !== undefined) {
      this.verifiedCache = undefined;
      this.releaseBaseUrl = patch.releaseBaseUrl.trim() || DEFAULT_RELEASE_BASE_URL;
    }
    this.updateStatus({
      state: "idle",
      binaryPath: null,
      source: null,
      version: this.version,
      error: null,
      percent: null,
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
    const override = this.override();
    this.updateStatus({
      state: "checking",
      binaryPath: null,
      source: override?.source ?? null,
      error: null,
      percent: null,
      version: override ? "unknown" : this.version,
    });

    try {
      if (override) {
        const { file, source } = override;
        const label = source === "custom" ? "binaryPath" : "AGENT_REMOTE_BIN";
        const identity = fileIdentity(file);
        if (!identity) throw new Error(`${label} does not exist or is not a file: ${file}`);
        const reported = this.verifiedOverride?.identity === identity
          ? this.verifiedOverride.version
          : await readVersion(file).catch(() => "");
        if (identity !== fileIdentity(file) || this.override()?.file !== file) {
          throw new Error(`${label} changed during verification. Retry the runtime check.`);
        }
        const version = /^\d+\.\d+\.\d+/.test(reported) && parseSemver(reported) ? reported : "unknown";
        this.updateStatus({ version });
        assertCompatible(version, label);
        this.verifiedOverride = { identity, version };
        this.updateStatus({
          state: "ready",
          binaryPath: file,
          downloadedBytes: 0,
          totalBytes: null,
          percent: 100,
        });
        return file;
      }

      assertCompatible(this.version, "binaryVersion");
      const version = this.version;
      const source = this.releaseBaseUrl;
      const cachePath = getCachedBinaryPath(this.dshHome, version, this.platform);
      if (await this.checkCache(cachePath)) {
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
      const tag = `v${encodeURIComponent(version.replace(/^v/, ""))}`;
      const base = this.official
        ? DEFAULT_RELEASE_BASE_URL.replace(/latest\/download$/, `download/${tag}`)
        : this.releaseBaseUrl.replace(/\/+$/, "");
      const pin = this.releasePin();
      const zstd = typeof zlib.createZstdDecompress === "function";
      const cdn = pin && zstd ? `${CDN}/${tag}` : undefined;

      // Each source supplies its own transport checksum, but both must
      // agree with the plugin's raw pin. Never request raw bytes from the CDN.
      for (const url of cdn ? [cdn, base] : [base]) {
        this.updateStatus({ state: "downloading", downloadedBytes: 0, totalBytes: null, percent: 0 });
        let sums;
        try {
          sums = parseSha256Sums(await this.request(`${url}/SHA256SUMS`, text), { official: this.official });
        } catch (error) {
          if (url === cdn && error instanceof Unavailable) continue;
          throw error;
        }
        const rawHash = sums.get(asset);
        if (!rawHash) throw new Error(`SHA256SUMS does not contain an entry for "${asset}"`);
        if (pin && pin !== rawHash) throw new Error(`SHA-256 checksum mismatch with plugin for ${asset}`);
        const target = { url, asset, cachePath, rawHash, version, source };
        const zstdHash = sums.get(`${asset}.zst`);
        if (zstd && zstdHash) {
          try {
            return await this.download(target, zstdHash);
          } catch (error) {
            if (!(error instanceof Unavailable)) throw error;
          }
        }
        if (url === base) return await this.download(target);
      }
      throw new Unavailable(`No available download for ${asset}`);
    } catch (err) {
      this.updateStatus({ state: "error", error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  private async request<T>(
    url: string,
    consume: (chunks: AsyncIterable<Uint8Array>, totalBytes: number | null) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = Promise.withResolvers<never>();
    const timeout = setTimeout(() => {
      const error = new Unavailable(`Timed out downloading ${url}`);
      controller.abort(error);
      deadline.reject(error);
    }, this.downloadTimeoutMs);
    try {
      let response: Response;
      try {
        response = await Promise.race([this.fetchImpl(url, { signal }), deadline.promise]);
      } catch (cause) {
        throw new Unavailable(`Failed to download ${url}`, { cause });
      }
      if (!response.ok) throw new Unavailable(`Failed to download ${url} (HTTP ${response.status})`);
      if (!response.body) throw new Error(`Empty response from ${url}`);
      const length = Number(response.headers.get("content-length"));
      const reader = response.body.getReader();
      // A custom fetch implementation may not propagate abort to the body.
      const cancel = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", cancel, { once: true });
      timeout.refresh();
      async function* read() {
        try {
          while (true) {
            const { done, value } = await reader.read().catch((cause) => {
              throw new Unavailable(`Interrupted download of ${url}`, { cause });
            });
            signal.throwIfAborted();
            if (done) break;
            timeout.refresh();
            yield value;
          }
        } finally {
          signal.removeEventListener("abort", cancel);
          reader.releaseLock();
        }
      }
      return await consume(read(), Number.isFinite(length) && length > 0 ? length : null);
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }

  private async download(
    target: { url: string; asset: string; cachePath: string; rawHash: string; version: string; source: string },
    zstdHash?: string,
  ): Promise<string> {
    const { url, asset, cachePath, rawHash, version } = target;
    const name = zstdHash ? `${asset}.zst` : asset;
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o755 });
    const tmpPath = `${cachePath}.${randomUUID()}.tmp${this.platform === "win32" ? ".exe" : ""}`;
    try {
      await this.request(`${url}/${name}`, async (chunks, totalBytes) => {
        const hash = createHash("sha256");
        const compressed = zstdHash ? createHash("sha256") : null;
        let downloadedBytes = 0;
        const report = (chunk: Uint8Array) => {
          compressed?.update(chunk);
          downloadedBytes += chunk.byteLength;
          const percent = totalBytes ? Math.min(100, Math.round(downloadedBytes / totalBytes * 100)) : null;
          this.updateStatus({ state: "downloading", downloadedBytes, totalBytes, percent });
        };
        async function* read() {
          for await (const chunk of chunks) {
            report(chunk);
            yield chunk;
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
      await verifyVersion(tmpPath, version);
      if (version !== this.version || target.source !== this.releaseBaseUrl || this.override()) {
        throw new Error("Runtime settings changed during download. Retry the runtime check.");
      }
      fs.renameSync(tmpPath, cachePath);
      this.verifiedCache = fileIdentity(cachePath);
      this.updateStatus({ state: "ready", binaryPath: cachePath, source: "download", error: null });
      return cachePath;
    } catch (error) {
      fs.rmSync(tmpPath, { force: true });
      throw error;
    }
  }
}
