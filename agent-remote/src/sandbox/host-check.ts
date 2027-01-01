import { spawnSync } from "node:child_process";

let cachedLinuxBwrapCheck: { ok: boolean; reason: string } | null = null;
let cachedHostSandboxAvailable: boolean | null = null;

export function resetSandboxProbeCacheForTests(): void {
  cachedLinuxBwrapCheck = null;
  cachedHostSandboxAvailable = null;
}

export function setCachedHostSandboxAvailable(available: boolean): void {
  cachedHostSandboxAvailable = available;
}

export function checkLinuxBubblewrapExecution(): { ok: boolean; reason: string } {
  if (cachedLinuxBwrapCheck) return cachedLinuxBwrapCheck;
  try {
    const res = spawnSync(
      "bwrap",
      ["--unshare-all", "--ro-bind", "/", "/", "true"],
      { timeout: 2_000, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
    );
    if (res.status === 0) {
      cachedLinuxBwrapCheck = { ok: true, reason: "" };
    } else {
      const stderr = (res.stderr ?? "").trim();
      const errMsg = res.error ? res.error.message : `exit code ${String(res.status)}`;
      cachedLinuxBwrapCheck = {
        ok: false,
        reason: stderr || `Bubblewrap namespace check failed (${errMsg}).`,
      };
    }
  } catch (err) {
    cachedLinuxBwrapCheck = {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return cachedLinuxBwrapCheck;
}

/**
 * Returns cached host sandbox availability without statically importing MXC/Koffi,
 * so single-file `$bunfs` binaries can evaluate agent placement safely before or
 * after `ensureKoffiAddonExtracted()`.
 */
export function isHostSandboxAvailable(): boolean {
  if (cachedHostSandboxAvailable !== null) {
    return cachedHostSandboxAvailable;
  }
  if (process.platform === "linux") {
    cachedHostSandboxAvailable = checkLinuxBubblewrapExecution().ok;
    return cachedHostSandboxAvailable;
  }
  // Windows needs a confirmed ProcessContainer before advertising inside.
  return process.platform !== "win32";
}
