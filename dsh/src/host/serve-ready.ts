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
  const { webPort, sshPort, baseIp, enabled } = config;
  const legacy = legacyReadyReader(webPort, enabled ? `${baseIp}:${sshPort}` : null);
  return (line: string) => {
    let candidate: unknown;
    if (line.startsWith("{")) {
      try { candidate = JSON.parse(line); } catch { return; }
    } else {
      candidate = legacy(line);
      if (!candidate) return;
    }
    const result = readyEvent.safeParse(candidate);
    if (result.success && result.data.webPort === webPort &&
        result.data.sshPort === (enabled ? sshPort : null)) return result.data;
  };
}

// Early 0.2.3 binaries ignore --ready-json. Keep that fixed format here only.
function legacyReadyReader(webPort: number, address: string | null) {
  let externalPort: number | null = null;
  let webReady = false;
  return (line: string) => {
    if (line.startsWith(`[agent-remote] Control plane listening on http://127.0.0.1:${webPort} (`)) {
      webReady = true;
    }
    const memberPort = /^External member listener v1 (\d+)$/.exec(line);
    if (memberPort) externalPort = Number(memberPort[1]);
    if (!webReady) return;
    const direct = /^\[agent-remote\] SSH ACP gateway listening on (\S+) \(fingerprint: (\S+)\)$/.exec(line);
    const off = /^(?:DSH direct|Direct) SSH off \((\S+)\)$/.exec(line);
    const fingerprint = address ? (direct?.[1] === address && direct[2]) : off?.[1];
    if (fingerprint) return {
      event: "ready", version: 1, webPort, fingerprint, externalPort,
      sshPort: address ? Number(address.slice(address.lastIndexOf(":") + 1)) : null,
    };
  };
}
