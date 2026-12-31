import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { compareSemver, parseSemver } from "./acp-version.ts";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_RELEASE_BASE_URL,
  type BinaryStatus,
} from "../shared/types.ts";

export interface BinaryManagerOptions {
  dshHome?: string;
  binaryPath?: string;
  version?: string;
  releaseBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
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

// The ACP adapter fingerprints the command string. Publish a directory alias
// only after version verification, leaving the versioned download untouched.
function publishAcpCommand(file: string): string {
  const target = path.dirname(file);
  const current = path.join(path.dirname(target), "current");
  const command = path.join(current, path.basename(file));
  const previous = fs.lstatSync(current, { throwIfNoEntry: false });
  if (previous) {
    if (!previous.isSymbolicLink()) {
      throw new Error(`Cannot update ACP command: ${current} is not a cache link`);
    }
    if (path.resolve(path.dirname(current), fs.readlinkSync(current)) === target) return command;
  }

  const staged = `${current}.${randomUUID()}`;
  const windows = process.platform === "win32";
  fs.symlinkSync(target, staged, windows ? "junction" : "dir");
  try {
    if (windows && previous) {
      // Windows cannot rename over a directory junction. Preserve the old
      // junction until the new one is in place, and roll back on failure.
      const backup = `${staged}.previous`;
      fs.renameSync(current, backup);
      try {
        fs.renameSync(staged, current);
      } catch (error) {
        fs.renameSync(backup, current);
        throw error;
      }
      fs.unlinkSync(backup);
    } else {
      fs.renameSync(staged, current);
    }
  } catch (error) {
    // If a Windows backup could not be removed, the staged link
    // has already moved. Preserve the original filesystem error.
    fs.rmSync(staged, { force: true });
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

const runBinary = promisify(execFile);

function targetVersion(version?: string): string {
  const value = version?.trim();
  return !value || value === "latest" ? DEFAULT_BINARY_VERSION : value;
}

function downloadBase(base: string, version: string): string {
  // Existing plugin-settings.json files may contain the old /latest/download URL.
  if (base.replace(/\/+$/, "") !== DEFAULT_RELEASE_BASE_URL) return base;
  return DEFAULT_RELEASE_BASE_URL.replace(
    /latest\/download$/, `download/v${encodeURIComponent(version.replace(/^v/, ""))}`,
  );
}

// First runtime supporting the borrower workspace used by managed ACP entries.
// The release pin can advance without raising this compatibility floor.
const MIN_RUNTIME_VERSION = "0.3.0-dev.0";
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

function supportsZstdDecompress(): boolean {
  return typeof (zlib as unknown as { createZstdDecompress?: unknown }).createZstdDecompress === "function";
}

function createZstdStream(): zlib.ZstdDecompress {
  const fn = (zlib as unknown as { createZstdDecompress: () => zlib.ZstdDecompress })
    .createZstdDecompress;
  return fn();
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

  private async checkCache(cachePath: string): Promise<boolean> {
    const identity = fileIdentity(cachePath);
    if (!identity) return false;
    if (identity === this.verifiedCache) return true;
    try {
      await verifyVersion(cachePath, this.version);
    } catch {
      // Older versions could cache a /latest binary under the wrong version.
      // Keep the old file until a verified replacement is ready.
      return false;
    }
    if (identity !== fileIdentity(cachePath)) return false;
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
  activateAcpBinary(): string | null {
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

      // Download from GitHub Release and verify SHA256SUMS (Fail-Closed).
      // Prefer `.zst` compressed asset when available and supported, with transparent
      // fallback to the uncompressed binary for older releases.
      const assetName = mapPlatformAssetName(this.platform, this.arch);
      const zstAssetName = `${assetName}.zst`;
      const base = downloadBase(this.releaseBaseUrl, version);
      const sumsUrl = joinUrl(base, "SHA256SUMS");

      this.updateStatus({
        state: "downloading",
        downloadedBytes: 0,
        totalBytes: null,
        percent: 0,
        error: null,
      });

      const sumsRes = await this.fetchImpl(sumsUrl);
      if (!sumsRes.ok) {
        throw new Error(
          `Failed to download SHA256SUMS from ${sumsUrl} (HTTP ${sumsRes.status})`,
        );
      }
      const sumsText = await sumsRes.text();
      const checksums = parseSha256Sums(sumsText);
      const expectedRawHash = checksums.get(assetName);
      const expectedZstHash = checksums.get(zstAssetName);
      if (!expectedRawHash && !expectedZstHash) {
        throw new Error(`SHA256SUMS does not contain an entry for "${assetName}"`);
      }

      let useZstd = Boolean(expectedZstHash && supportsZstdDecompress());
      let downloadAssetName = useZstd ? zstAssetName : assetName;
      let expectedDownloadHash = (useZstd ? expectedZstHash : expectedRawHash)!;
      let binaryUrl = joinUrl(base, downloadAssetName);

      let binRes = await this.fetchImpl(binaryUrl);
      if (!binRes.ok && useZstd && expectedRawHash && binRes.status === 404) {
        // Fallback to raw binary if `.zst` asset is missing on mirror/release
        useZstd = false;
        downloadAssetName = assetName;
        expectedDownloadHash = expectedRawHash;
        binaryUrl = joinUrl(base, downloadAssetName);
        binRes = await this.fetchImpl(binaryUrl);
      }
      if (!binRes.ok) {
        throw new Error(
          `Failed to download ${downloadAssetName} from ${binaryUrl} (HTTP ${binRes.status})`,
        );
      }

      const contentLengthHeader = binRes.headers.get("content-length");
      const parsedTotal = contentLengthHeader ? Number(contentLengthHeader) : NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;

      const cacheDir = path.dirname(cachePath);
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
      const suffix = this.platform === "win32" ? ".tmp.exe" : ".tmp";
      const tmpPath = `${cachePath}.${process.pid}.${Date.now()}${suffix}`;

      const downloadHasher = createHash("sha256");
      const rawHasher = useZstd && expectedRawHash ? createHash("sha256") : null;
      let downloadedBytes = 0;

      let activeDecompressor: zlib.ZstdDecompress | null = null;
      let activeOutStream: fs.WriteStream | null = null;

      try {
        if (useZstd) {
          const decompressor = createZstdStream();
          const outStream = fs.createWriteStream(tmpPath, { mode: 0o600 });
          activeDecompressor = decompressor;
          activeOutStream = outStream;

          let streamFailure: Error | null = null;
          const streamDone = new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
              if (!streamFailure) streamFailure = err;
              decompressor.destroy();
              outStream.destroy();
              reject(err);
            };
            decompressor.once("error", onError);
            outStream.once("error", onError);
            // --version must run only after the writable file handle is closed.
            outStream.once("close", () => resolve());
          });
          // Prevent unhandled rejection if the read loop fails before `await streamDone`.
          streamDone.catch(() => {});

          decompressor.on("data", (chunk: Buffer) => {
            rawHasher?.update(chunk);
            if (!outStream.write(chunk)) {
              decompressor.pause();
              outStream.once("drain", () => decompressor.resume());
            }
          });
          decompressor.once("end", () => {
            outStream.end();
          });

          const writeChunk = async (chunk: Uint8Array): Promise<void> => {
            if (streamFailure) {
              throw streamFailure;
            }
            downloadHasher.update(chunk);
            downloadedBytes += chunk.byteLength;
            const percent =
              totalBytes !== null
                ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
                : null;
            this.updateStatus({
              state: "downloading",
              downloadedBytes,
              totalBytes,
              percent,
            });
            if (!decompressor.write(chunk)) {
              await new Promise<void>((resolve, reject) => {
                const onDrain = () => {
                  decompressor.off("error", onErr);
                  resolve();
                };
                const onErr = (e: Error) => {
                  decompressor.off("drain", onDrain);
                  reject(e);
                };
                decompressor.once("drain", onDrain);
                decompressor.once("error", onErr);
              });
            }
          };

          if (binRes.body) {
            const reader = binRes.body.getReader();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                  await writeChunk(value);
                }
              }
            } finally {
              reader.releaseLock();
            }
          } else {
            const buf = new Uint8Array(await binRes.arrayBuffer());
            if (buf.byteLength > 0) {
              await writeChunk(buf);
            }
          }

          decompressor.end();
          await streamDone;
          activeDecompressor = null;
          activeOutStream = null;
        } else {
          const fd = fs.openSync(tmpPath, "w", 0o600);
          try {
            if (binRes.body) {
              const reader = binRes.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                  fs.writeSync(fd, value);
                  downloadHasher.update(value);
                  downloadedBytes += value.byteLength;
                  const percent =
                    totalBytes !== null
                      ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
                      : null;
                  this.updateStatus({
                    state: "downloading",
                    downloadedBytes,
                    totalBytes,
                    percent,
                  });
                }
              }
            } else {
              const buf = new Uint8Array(await binRes.arrayBuffer());
              fs.writeSync(fd, buf);
              downloadHasher.update(buf);
              downloadedBytes = buf.byteLength;
              this.updateStatus({
                state: "downloading",
                downloadedBytes,
                totalBytes: totalBytes ?? downloadedBytes,
                percent: 100,
              });
            }
          } finally {
            fs.closeSync(fd);
          }
        }

        this.updateStatus({
          state: "verifying",
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          percent: 100,
        });

        const actualDownloadHash = downloadHasher.digest("hex").toLowerCase();
        if (actualDownloadHash !== expectedDownloadHash) {
          throw new Error(
            `SHA-256 checksum mismatch for ${downloadAssetName}: expected ${expectedDownloadHash}, got ${actualDownloadHash}`,
          );
        }
        if (rawHasher && expectedRawHash) {
          const actualRawHash = rawHasher.digest("hex").toLowerCase();
          if (actualRawHash !== expectedRawHash) {
            throw new Error(
              `SHA-256 checksum mismatch for decompressed ${assetName}: expected ${expectedRawHash}, got ${actualRawHash}`,
            );
          }
        }

        if (this.platform !== "win32") {
          fs.chmodSync(tmpPath, 0o755);
        }
        await verifyVersion(tmpPath, version);
        fs.renameSync(tmpPath, cachePath);
        this.verifiedCache = fileIdentity(cachePath);

        this.updateStatus({
          state: "ready",
          binaryPath: cachePath,
          source: "download",
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          percent: 100,
          error: null,
        });
        return cachePath;
      } catch (err) {
        if (activeDecompressor && !activeDecompressor.destroyed) {
          activeDecompressor.destroy();
        }
        if (activeOutStream) {
          const streamToClose = activeOutStream;
          activeOutStream = null;
          if (!streamToClose.closed) {
            await new Promise<void>((resolve) => {
              streamToClose.once("close", () => resolve());
              streamToClose.destroy();
            });
          }
        }
        try {
          if (fs.existsSync(tmpPath)) {
            fs.unlinkSync(tmpPath);
          }
        } catch {
          // Best-effort cleanup of temp file
        }
        throw err;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.updateStatus({
        state: "error",
        error: message,
      });
      throw err;
    }
  }
}
