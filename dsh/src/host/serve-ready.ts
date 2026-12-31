import { z } from "zod";
import type { LocalServerConfig } from "../shared/types.ts";

const port = z.int().min(1).max(65535);
const readyEvent = z.object({
  event: z.literal("ready"),
  version: z.literal(1),
  webPort: port,
  sshPort: port.nullable(),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  externalPort: port.nullable(),
});

// Only trust the ports requested by the parent. Never take a URL or credentials
// from a child process. The private listener alone has an OS-assigned port.
export function createReadyReader(config: LocalServerConfig) {
  const { webPort, sshPort, enabled } = config;
  return (line: string) => {
    if (!line.startsWith("{")) return;
    let candidate: unknown;
    try { candidate = JSON.parse(line); } catch { return; }
    const result = readyEvent.safeParse(candidate);
    if (result.success && result.data.webPort === webPort &&
        result.data.sshPort === (enabled ? sshPort : null)) return result.data;
  };
}
