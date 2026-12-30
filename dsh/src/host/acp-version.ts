import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import coerce from "semver/functions/coerce.js";
import compareSemver from "semver/functions/compare.js";
import parse from "semver/functions/parse.js";
import satisfies from "semver/functions/satisfies.js";
import type { SemVer as ParsedSemver } from "semver";
import { ACP_ADAPTER_PACKAGE } from "../shared/types.ts";

export const NPM_REGISTRY_ACP_URL =
  "https://registry.npmjs.org/@zaimokuza%2Fdsh-acp-adapter";
export const NPMMIRROR_REGISTRY_ACP_URL =
  "https://registry.npmmirror.com/@zaimokuza%2Fdsh-acp-adapter";

const DEFAULT_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 10 * 60 * 1_000;

export { compareSemver, type ParsedSemver };

export function parseSemver(raw: string): ParsedSemver | null {
  const value = raw.trim();
  // Preserve old settings that pinned only a major or major.minor. Never
  // coerce arbitrary CLI text or drop the prerelease portion of an invalid tag.
  return /^v?\d+(?:\.\d+)?$/.test(value) ? coerce(value) : parse(value);
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  const target = parseSemver(version);
  return target !== null && range.trim() !== "" && satisfies(target, range);
}

const DSH_HOST_PACKAGE_NAMES = new Set([
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-plugin-manager",
]);

function readPackageVersionFromDirWalk(startPath: string): string | null {
  try {
    let dir = path.resolve(startPath);
    try {
      if (fs.statSync(dir).isFile()) {
        dir = path.dirname(dir);
      }
    } catch {
      dir = path.dirname(dir);
    }
    for (let depth = 0; depth < 8; depth += 1) {
      const pkgPath = path.join(dir, "package.json");
      if (fs.existsSync(pkgPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
            name?: unknown;
            version?: unknown;
          };
          if (
            typeof parsed.name === "string" &&
            DSH_HOST_PACKAGE_NAMES.has(parsed.name) &&
            typeof parsed.version === "string" &&
            parsed.version.trim()
          ) {
            return parsed.version.trim();
          }
        } catch {
          // Ignore unreadable package.json
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Ignore
  }
  return null;
}

export function detectDshRuntimeVersion(options?: {
  dshRuntimeVersion?: string | null;
  argv1?: string;
}): string | null {
  if (options && "dshRuntimeVersion" in options) {
    const trimmed = options.dshRuntimeVersion?.trim();
    return trimmed ? trimmed : null;
  }

  const argv1 = options?.argv1 ?? process.argv[1];
  if (argv1) {
    const fromArgv = readPackageVersionFromDirWalk(argv1);
    if (fromArgv) return fromArgv;
  }

  const requireBases = [
    ...(argv1 ? [argv1] : []),
    import.meta.url,
  ];
  for (const base of requireBases) {
    try {
      const req = createRequire(base);
      for (const pkgName of [
        "@deepseek-ai/dsh/package.json",
        "@deepseek-ai/dsh-plugin-manager/package.json",
      ]) {
        try {
          const pkg = req(pkgName) as { version?: unknown };
          if (typeof pkg?.version === "string" && pkg.version.trim()) {
            return pkg.version.trim();
          }
        } catch {
          // Try next package
        }
      }
    } catch {
      // Try next require base
    }
  }

  return null;
}

interface NpmRegistryDocument {
  versions?: Record<
    string,
    {
      version?: string;
      engines?: {
        dsh?: string;
      };
    }
  >;
}

export function selectMatchingAcpAdapterVersion(
  registryDoc: NpmRegistryDocument,
  dshRuntimeVersion: string,
): string | null {
  if (!registryDoc?.versions || typeof registryDoc.versions !== "object") {
    return null;
  }
  let bestVersion: string | null = null;
  let bestParsed: ParsedSemver | null = null;

  for (const [verKey, meta] of Object.entries(registryDoc.versions)) {
    const dshRange = meta?.engines?.dsh;
    if (typeof dshRange !== "string" || !dshRange.trim()) continue;
    if (!satisfiesSemverRange(dshRuntimeVersion, dshRange)) continue;
    const parsed = parseSemver(verKey);
    if (!parsed) continue;
    if (!bestParsed || compareSemver(parsed, bestParsed) > 0) {
      bestParsed = parsed;
      bestVersion = verKey;
    }
  }

  return bestVersion;
}

interface CacheEntry {
  spec: string;
  expiresAt: number;
}

const specCache = new Map<string, CacheEntry>();

export function clearAcpAdapterVersionCache(): void {
  specCache.clear();
}

export interface ResolveAcpAdapterSpecOptions {
  dshRuntimeVersion?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  bypassCache?: boolean;
}

async function fetchRegistryJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<NpmRegistryDocument | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      headers: {
        accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as NpmRegistryDocument;
    if (!json || typeof json !== "object") return null;
    return json;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveRecommendedAcpAdapterSpec(
  options: ResolveAcpAdapterSpecOptions = {},
): Promise<string> {
  const dshVersion = detectDshRuntimeVersion(
    "dshRuntimeVersion" in options
      ? { dshRuntimeVersion: options.dshRuntimeVersion }
      : undefined,
  );
  if (!dshVersion) {
    return ACP_ADAPTER_PACKAGE;
  }

  if (!options.bypassCache && !options.fetchImpl) {
    const cached = specCache.get(dshVersion);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.spec;
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const doc =
    (await fetchRegistryJson(NPM_REGISTRY_ACP_URL, fetchImpl, timeoutMs)) ??
    (await fetchRegistryJson(NPMMIRROR_REGISTRY_ACP_URL, fetchImpl, timeoutMs));

  const bestVersion = doc
    ? selectMatchingAcpAdapterVersion(doc, dshVersion)
    : null;
  const spec = bestVersion
    ? `${ACP_ADAPTER_PACKAGE}@${bestVersion}`
    : ACP_ADAPTER_PACKAGE;

  if (!options.fetchImpl) {
    specCache.set(dshVersion, {
      spec,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
  }

  return spec;
}
