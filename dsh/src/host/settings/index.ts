import { createMigrator } from "@agent-share/migrator";
import { openJsonFile } from "@agent-share/migrator/json-file";
import { z } from "zod";
import { containsShareCode } from "../../shared/share-uri.ts";
import {
  DEFAULT_BINARY_VERSION,
  DEFAULT_LOCAL_SERVER_CONFIG,
  DEFAULT_RELEASE_BASE_URL,
  type PluginSettingsState,
} from "../../shared/types.ts";
import {
  LocalServerConfigSchema,
  PluginSettingsStateSchema,
  RemoteServerCardSchema,
} from "../../shared/settings-v1.ts";
import { compareSemver, parseSemver } from "../acp-version.ts";
import { sanitizeCardForStorage } from "../remote-servers.ts";
import { unversioned } from "./001-unversioned.ts";

// Only disk state is versioned. Absent settings still inherit host overrides.
const storedSettings = PluginSettingsStateSchema.partial().extend({
  localServer: LocalServerConfigSchema.partial().optional(),
  remoteServers: z.array(RemoteServerCardSchema
    .refine(card => !Object.values(card).some(containsShareCode))
    .transform(sanitizeCardForStorage)).optional(),
});

export const settingsMigrator = createMigrator({
  schema: storedSettings,
  migrations: [unversioned],
});

export function openPluginSettings(filePath: string, fallback?: Partial<PluginSettingsState>) {
  const file = openJsonFile(filePath, settingsMigrator, { privateDirectory: true });
  const fromDisk = file.initial;
  const merged = { ...fallback, ...fromDisk };

  // Re-evaluate the runtime policy on every load, even for an up-to-date file.
  const diskVersion = fromDisk?.binaryVersion;
  const pinned = diskVersion && parseSemver(diskVersion);
  const target = parseSemver(DEFAULT_BINARY_VERSION);
  const upgrade = fallback?.binaryVersion === undefined && !merged.binaryPath &&
    (diskVersion === "latest" || (pinned && target && compareSemver(pinned, target) < 0));
  const oldReleaseUrl = fallback?.releaseBaseUrl === undefined &&
    fromDisk?.releaseBaseUrl?.includes("github.com/AkaraChen/agent-remote/");

  const initial: PluginSettingsState = {
    ...(merged.binaryPath ? { binaryPath: merged.binaryPath } : {}),
    binaryVersion: upgrade ? DEFAULT_BINARY_VERSION : (merged.binaryVersion ?? DEFAULT_BINARY_VERSION),
    releaseBaseUrl: oldReleaseUrl ? DEFAULT_RELEASE_BASE_URL : (merged.releaseBaseUrl ?? DEFAULT_RELEASE_BASE_URL),
    localServer: { ...DEFAULT_LOCAL_SERVER_CONFIG, ...fallback?.localServer, ...fromDisk?.localServer },
    remoteServers: fromDisk?.remoteServers ?? (fallback?.remoteServers ?? [])
      .filter(card => !Object.values(card).some(containsShareCode))
      .map(sanitizeCardForStorage),
  };

  return { initial, save: file.save };
}
