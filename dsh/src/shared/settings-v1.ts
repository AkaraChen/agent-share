import { z } from "zod";

// Shared with the first disk format. Keep these shapes stable when introducing
// a successor so an older migration never parses its input with a newer schema.
export const RemoteAuthModeSchema = z.enum(["password", "identity", "device"]);
export const RemoteTransportModeSchema = z.enum(["direct", "dsh-remote-p2p"]);

export const LocalServerConfigSchema = z.strictObject({
  enabled: z.boolean(),
  configured: z.boolean().optional(),
  remoteEnabled: z.boolean().optional(),
  baseIp: z.string(),
  sshPort: z.number(),
  webPort: z.number(),
  exposeLocalRuntime: z.boolean(),
  enabledLocalAgents: z.array(z.string()).optional(),
});

export const ProbedAgentInfoSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  installed: z.boolean().optional(),
  via: z.enum(["executable", "bundled"]).nullable(),
  version: z.string().nullable(),
  allowedModels: z.array(z.string()).optional(),
});

export const FingerprintMismatchSchema = z.strictObject({
  expected: z.string(),
  observed: z.string(),
});

export const RemoteServerCardSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  transport: RemoteTransportModeSchema.optional(),
  host: z.string(),
  port: z.number().optional(),
  dshRemoteDeviceId: z.string().optional(),
  dshRemoteWebPort: z.number().optional(),
  username: z.string(),
  authMode: RemoteAuthModeSchema,
  identityPath: z.string().optional(),
  fingerprint: z.string().optional(),
  agents: z.array(ProbedAgentInfoSchema),
  lastProbedAt: z.string().optional(),
  lastError: z.string().nullable().optional(),
  fingerprintMismatch: FingerprintMismatchSchema.nullable().optional(),
});

export const PluginSettingsStateSchema = z.strictObject({
  binaryPath: z.string().optional(),
  binaryVersion: z.string().optional(),
  releaseBaseUrl: z.string().optional(),
  localServer: LocalServerConfigSchema,
  remoteServers: z.array(RemoteServerCardSchema),
});
