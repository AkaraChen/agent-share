import type { Migration } from "@agent-share/migrator";
import { z } from "zod";
import { containsShareCode } from "../../shared/share-uri.ts";
import {
  LocalServerConfigSchema,
  PluginSettingsStateSchema,
  ProbedAgentInfoSchema,
  RemoteServerCardSchema,
} from "../../shared/settings-v1.ts";

// 0.1.x and 0.2.x share an unversioned format. Their binaryVersion is a
// runtime preference, not the version of the plugin which wrote the file.
// Strip retired fields at each level, but never coerce a malformed known field.
const card = RemoteServerCardSchema.strip().extend({
  agents: z.array(ProbedAgentInfoSchema.strip()),
});
const legacy = PluginSettingsStateSchema.partial().strip().extend({
  localServer: LocalServerConfigSchema.partial().strip().optional(),
  remoteServers: z.array(card).optional(),
});

export const unversioned: Migration = {
  to: 1,
  up(input) {
    const data = legacy.parse(input);
    if (data.localServer?.enabled && data.localServer.configured === undefined) {
      data.localServer.configured = true;
    }
    // Old clients could mistake a one-time invitation for a saved host.
    // Drop those rows before any client files or ACP entries can be created.
    if (data.remoteServers) {
      data.remoteServers = data.remoteServers
        .filter(server => !Object.values(server).some(containsShareCode));
    }
    return data;
  },
};
