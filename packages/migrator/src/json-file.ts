import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import writeFileAtomic from "write-file-atomic";
import type { Migrator } from "./index.ts";

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function decode(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    // Syntax errors can include the surrounding bytes of a private document.
    throw new Error("Invalid JSON");
  }
}

/**
 * For small, single-writer documents. A missing file stays absent until save.
 * Commit once after the entire chain validates. Refuse stale in-memory saves.
 */
export function openJsonFile<T extends object>(
  path: string,
  migrator: Migrator<T>,
  options: { privateDirectory?: boolean } = {},
) {
  let original = read(path);

  function save(data: T): void {
    const next = JSON.stringify(migrator.encode(data), null, 2) + "\n";
    if (read(path) !== original) throw new Error(`File changed externally, reload before saving: ${path}`);
    if (next === original) return;
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (options.privateDirectory && process.platform !== "win32") chmodSync(parent, 0o700);
    writeFileAtomic.sync(path, next, { mode: 0o600 });
    original = next;
  }

  if (original === undefined) return { initial: undefined, save };
  try {
    const { data, changed } = migrator.migrate(decode(original));
    if (changed) save(data);
    return { initial: data, save };
  } catch (error) {
    throw new Error(`Cannot open ${path}: ${(error as Error).message}`);
  }
}
