import * as fs from "node:fs";
import * as path from "node:path";
import { containsShareCode } from "../shared/share-uri.ts";
import {
  type DshCredentialsService,
  type FingerprintMismatchInfo,
  type ProbedAgentInfo,
  type RemoteServerCard,
  type RemoteServerInput,
} from "../shared/types.ts";
import { execBinaryJson } from "./local-server.ts";
import { transportFor, type TransportContext } from "./remote-transport.ts";
export { formatRemoteHostAddress } from "./remote-transport.ts";

export interface RemoteAgentsCliOutput {
  host: string;
  username: string;
  hostKeyFingerprint: string;
  agents: ProbedAgentInfo[];
}

export interface RemoteServersManagerOptions extends TransportContext {
  dshHome: string;
  ensureBinary: () => Promise<string>;
  /** Returns true when a local binary is already cached/configured (so background refresh never triggers a download). */
  hasExistingBinary?: () => boolean;
  credentials?: DshCredentialsService;
  initialCards?: RemoteServerCard[];
  onChange?: (cards: RemoteServerCard[]) => void | Promise<void>;
}

const HOST_KEY_MISMATCH_RE =
  /SSH host key mismatch for [^\s!]+!\s*Expected\s+(SHA256:[A-Za-z0-9+/=_-]+),\s*got\s+(SHA256:[A-Za-z0-9+/=_-]+)/i;

export function sanitizeIdSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "server";
}

export function getRemotePasswordCredentialKey(serverId: string): string {
  const upper = serverId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `AGENT_REMOTE_PASSWORD_${upper || "SERVER"}`;
}

function canonicalizeClientConfigHostKey(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (/^wss?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.pathname || parsed.pathname === "/") {
        parsed.pathname = "/api/ws-ssh";
      }
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return trimmed.toLowerCase();
    }
  }
  return trimmed.toLowerCase();
}

export function parseFingerprintMismatch(message: string): FingerprintMismatchInfo | null {
  const match = HOST_KEY_MISMATCH_RE.exec(message);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return {
    expected: match[1],
    observed: match[2],
  };
}

export function sanitizeCardForStorage(card: RemoteServerCard): RemoteServerCard {
  return {
    id: card.id,
    name: card.name,
    enabled: Boolean(card.enabled),
    ...transportFor(card).fields(card, "restore"),
    ...(card.fingerprint ? { fingerprint: card.fingerprint } : {}),
    agents: card.agents.map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.installed !== undefined ? { installed: a.installed } : {}),
      via: a.via,
      version: a.version,
      ...(Array.isArray(a.allowedModels)
        ? { allowedModels: [...a.allowedModels] }
        : {}),
    })),
    ...(card.lastProbedAt ? { lastProbedAt: card.lastProbedAt } : {}),
    ...(card.lastError !== undefined ? { lastError: card.lastError } : {}),
    ...(card.fingerprintMismatch !== undefined
      ? { fingerprintMismatch: card.fingerprintMismatch }
      : {}),
  };
}

export async function resolveCredentialSecret(
  credentials: DshCredentialsService | undefined,
  ref: string,
): Promise<string | undefined> {
  if (!credentials) return undefined;
  if (typeof credentials.resolve === "function") {
    const resolved = await credentials.resolve(ref);
    return resolved?.value;
  }
  if (typeof credentials.get === "function") {
    const val = await credentials.get(ref);
    return val ?? undefined;
  }
  return undefined;
}

export async function unsetCredentialSecret(
  credentials: DshCredentialsService | undefined,
  ref: string,
): Promise<void> {
  if (!credentials) return;
  if (typeof credentials.unset === "function") {
    await credentials.unset(ref);
  } else if (typeof credentials.delete === "function") {
    await credentials.delete(ref);
  } else if (typeof credentials.remove === "function") {
    await credentials.remove(ref);
  }
}

function writePrivateClientConfigFile(
  configPath: string,
  entry: {
    host: string;
    username: string;
    hostKeyFingerprint?: string;
    bridgeKey?: string;
    password?: string;
    identityPath?: string;
  },
): void {
  const canonical = canonicalizeClientConfigHostKey(entry.host);
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort
    }
  }

  const payload = {
    version: 1,
    hosts: {
      [canonical]: {
        host: canonical,
        username: entry.username,
        ...(entry.bridgeKey ? { bridgeKey: entry.bridgeKey } : {}),
        hostKeyFingerprint: entry.hostKeyFingerprint ?? "",
        ...(entry.password ? { password: entry.password } : {}),
        ...(entry.identityPath ? { identityPath: entry.identityPath } : {}),
        updatedAt: new Date().toISOString(),
      },
    },
  };

  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, configPath);
}

const DEFAULT_BACKGROUND_REFRESH_INTERVAL_MS = 5_000;
const MIN_FORCED_REFRESH_INTERVAL_MS = 2_000;

function serializeCardProbeSignature(card: RemoteServerCard): string {
  return JSON.stringify({
    agents: card.agents.map((a) => ({
      id: a.id,
      version: a.version ?? null,
      allowedModels: Array.isArray(a.allowedModels)
        ? [...a.allowedModels].sort()
        : null,
    })),
    fingerprint: card.fingerprint ?? null,
    fingerprintMismatch: card.fingerprintMismatch ?? null,
    lastError: card.lastError ?? null,
  });
}

export class RemoteServersManager {
  private readonly transportContext: TransportContext;
  private readonly dshHome: string;
  private readonly ensureBinary: () => Promise<string>;
  private readonly hasExistingBinary?: () => boolean;
  private readonly credentials?: DshCredentialsService;
  private readonly onChange?: (cards: RemoteServerCard[]) => void | Promise<void>;
  private cards: RemoteServerCard[];
  private lastBackgroundRefreshAt = 0;
  private inFlightRefresh: Promise<{ refreshed: boolean; changed: boolean }> | null = null;

  constructor(options: RemoteServersManagerOptions) {
    this.transportContext = options;
    this.dshHome = options.dshHome;
    this.ensureBinary = options.ensureBinary;
    this.hasExistingBinary = options.hasExistingBinary;
    this.credentials = options.credentials;
    this.onChange = options.onChange;
    this.cards = (options.initialCards ?? []).map(sanitizeCardForStorage);
  }

  getClientsDir(): string {
    return path.join(this.dshHome, "agent-remote", "clients");
  }

  getCardClientConfigPath(serverId: string): string {
    const safeId = sanitizeIdSlug(serverId);
    return path.join(this.getClientsDir(), `${safeId}.json`);
  }

  listCards(): RemoteServerCard[] {
    return this.cards.map(sanitizeCardForStorage);
  }

  getCard(id: string): RemoteServerCard | undefined {
    const card = this.cards.find((c) => c.id === id);
    return card ? sanitizeCardForStorage(card) : undefined;
  }

  /** Only the per-card private file receives secrets. Never put them in ACP entries. */
  async materializeCardClientConfig(card: RemoteServerCard): Promise<string> {
    const configPath = this.getCardClientConfigPath(card.id);
    const transport = transportFor(card);
    const hostAddr = await transport.resolve(card, this.transportContext, false);
    if (!hostAddr) {
      this.removeCardClientConfig(card.id);
      return configPath;
    }
    const auth = await transport.auth(card, this.transportContext, {
      password: () => resolveCredentialSecret(this.credentials, getRemotePasswordCredentialKey(card.id)),
    });
    writePrivateClientConfigFile(configPath, {
      host: hostAddr,
      username: card.username,
      hostKeyFingerprint: card.fingerprint,
      ...auth,
    });
    return configPath;
  }

  async materializeAllCardClientConfigs(): Promise<void> {
    for (const card of this.cards) {
      await this.materializeCardClientConfig(card);
    }
  }

  private removeCardClientConfig(serverId: string): void {
    const configPath = this.getCardClientConfigPath(serverId);
    try {
      if (fs.existsSync(configPath)) {
        fs.unlinkSync(configPath);
      }
    } catch {
      // Best-effort cleanup
    }
  }

  private generateUniqueId(seed: string): string {
    const base = sanitizeIdSlug(seed);
    if (!this.cards.some((c) => c.id === base)) {
      return base;
    }
    let idx = 2;
    while (this.cards.some((c) => c.id === `${base}-${idx}`)) {
      idx += 1;
    }
    return `${base}-${idx}`;
  }

  async saveCard(input: RemoteServerInput): Promise<RemoteServerCard> {
    if (Object.values(input).some(containsShareCode)) {
      throw new Error("Use Agent Share codes only when adding a Remote connection.");
    }
    const existingIdx = input.id ? this.cards.findIndex((c) => c.id === input.id) : -1;
    const existing = existingIdx >= 0 ? this.cards[existingIdx]! : undefined;
    const id = existing
      ? existing.id
      : input.id?.trim()
        ? sanitizeIdSlug(input.id)
        : this.generateUniqueId(input.name || input.host);

    const transport = transportFor(input);
    const fields = transport.fields(input, "save");
    const { host, username, authMode } = fields;
    const credKey = getRemotePasswordCredentialKey(id);

    // Security iron rule: passwords ONLY live in ctx.credentials (and 0600 runtime client file),
    // never on card metadata, YAML, settings, or argv.
    if (authMode === "password") {
      if (input.password && input.password.length > 0) {
        if (!this.credentials) {
          throw new Error("ctx.credentials service is unavailable; cannot store remote password");
        }
        await this.credentials.set(credKey, input.password);
      }
    } else if (existing || authMode === "identity") {
      await unsetCredentialSecret(this.credentials, credKey);
    }

    const hostChanged = existing &&
      (transportFor(existing) !== transport || !transport.sameTarget(existing, fields));
    const resetCatalog = hostChanged || existing?.username !== username;
    const card: RemoteServerCard = sanitizeCardForStorage({
      id,
      name: input.name.trim() || host,
      enabled: Boolean(input.enabled),
      ...fields,
      ...(input.fingerprint?.trim()
        ? { fingerprint: input.fingerprint.trim() }
        : !hostChanged && existing?.fingerprint
          ? { fingerprint: existing.fingerprint }
          : {}),
      agents: resetCatalog ? [] : existing?.agents ?? [],
      lastProbedAt: resetCatalog ? undefined : existing?.lastProbedAt,
      lastError: hostChanged ? null : existing?.lastError,
      fingerprintMismatch: hostChanged ? null : existing?.fingerprintMismatch,
    });

    if (existingIdx >= 0) {
      this.cards[existingIdx] = card;
    } else {
      this.cards.push(card);
    }

    await this.materializeCardClientConfig(card);
    await this.onChange?.(this.listCards());
    return card;
  }

  async toggleCard(id: string, enabled: boolean): Promise<RemoteServerCard> {
    const idx = this.cards.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error(`Remote server "${id}" not found`);
    }
    const updated = sanitizeCardForStorage({
      ...this.cards[idx]!,
      enabled: Boolean(enabled),
    });
    this.cards[idx] = updated;
    await this.onChange?.(this.listCards());
    return updated;
  }

  async deleteCard(id: string): Promise<boolean> {
    const idx = this.cards.findIndex((c) => c.id === id);
    if (idx === -1) {
      return false;
    }
    this.cards.splice(idx, 1);
    const credKey = getRemotePasswordCredentialKey(id);
    await unsetCredentialSecret(this.credentials, credKey);
    this.removeCardClientConfig(id);
    await this.onChange?.(this.listCards());
    return true;
  }

  async probeCard(
    id: string,
    options: { trustNewFingerprint?: boolean } = {},
  ): Promise<RemoteServerCard> {
    const card = this.cards.find(c => c.id === id);
    if (!card) throw new Error(`Remote server "${id}" not found`);
    // A different row may be deleted during the probe. Resolve the original
    // object again at write time and discard results for replaced connections.
    const commit = (updated: RemoteServerCard) => {
      const index = this.cards.indexOf(card);
      if (index < 0) return false;
      this.cards[index] = updated;
      return true;
    };
    const binaryPath = await this.ensureBinary();
    const clientConfigPath = this.getCardClientConfigPath(card.id);

    const transport = transportFor(card);
    try {
      const hostAddr = await transport.resolve(card, this.transportContext, true);
      if (!hostAddr) {
        throw new Error(`Unable to resolve host address for remote server "${card.name}"`);
      }
      const args = ["remote-agents", "--host", hostAddr, "--user", card.username, "--json", "--catalog"];
      const credKey = getRemotePasswordCredentialKey(card.id);
      const auth = await transport.auth(card, this.transportContext, {
        password: () => resolveCredentialSecret(this.credentials, credKey),
        probeBinary: binaryPath,
      });
      if (this.cards.indexOf(card) < 0) throw new Error("Connection changed during probe.");
      if (auth.bridgeKey) {
        writePrivateClientConfigFile(clientConfigPath, {
          host: hostAddr, username: card.username, hostKeyFingerprint: card.fingerprint, bridgeKey: auth.bridgeKey,
        });
      }
      if (card.authMode === "password") {
        if (!auth.password) throw new Error(`Missing stored password credential (${credKey}) for remote server "${card.name}"`);
        args.push("--password-stdin");
      } else if (auth.identityPath) {
        args.push("--identity", auth.identityPath);
      }

      if (options.trustNewFingerprint) {
        args.push("--trust-new-host-key");
      } else if (card.fingerprint) {
        args.push("--fingerprint", card.fingerprint);
      } else {
        args.push("--accept-tofu");
      }

      const result = await execBinaryJson<RemoteAgentsCliOutput>(binaryPath, args, {
        env: { AGENT_REMOTE_CONFIG: clientConfigPath },
        stdinData: auth.password,
        timeoutMs: 20_000,
      });
      const updated = sanitizeCardForStorage({
        ...card,
        fingerprint: result.hostKeyFingerprint || card.fingerprint,
        agents: result.agents ?? [],
        lastProbedAt: new Date().toISOString(),
        lastError: null,
        fingerprintMismatch: null,
      });
      if (!commit(updated)) throw new Error("Connection changed during probe.");
      await this.materializeCardClientConfig(updated);
      await this.onChange?.(this.listCards());
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (commit(sanitizeCardForStorage({
        ...card,
        lastError: message,
        ...(transport.revoked?.(message) ? { agents: [] } : {}),
        fingerprintMismatch: parseFingerprintMismatch(message),
      }))) await this.onChange?.(this.listCards());
      throw err;
    } finally {
      const current = this.getCard(id);
      if (transport.release && !current?.enabled) {
        await transport.release(card, this.transportContext);
        if (!current || transportFor(current) === transport) this.removeCardClientConfig(id);
      }
    }
  }

  /**
   * Silently re-probes all enabled remote server cards in the background with
   * cooldown throttling and in-flight deduplication. Never triggers a binary
   * download when no binary is installed yet, and never throws on probe errors.
   */
  async refreshEnabledCards(
    options: { force?: boolean; minIntervalMs?: number; now?: number } = {},
  ): Promise<{ refreshed: boolean; changed: boolean }> {
    const enabledCards = this.cards.filter((c) => c.enabled);
    if (enabledCards.length === 0) {
      return { refreshed: false, changed: false };
    }
    if (this.hasExistingBinary && !this.hasExistingBinary()) {
      return { refreshed: false, changed: false };
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const now = options.now ?? Date.now();
    const minInterval =
      options.minIntervalMs !== undefined
        ? options.minIntervalMs
        : options.force
          ? MIN_FORCED_REFRESH_INTERVAL_MS
          : DEFAULT_BACKGROUND_REFRESH_INTERVAL_MS;
    if (
      this.lastBackgroundRefreshAt > 0 &&
      now - this.lastBackgroundRefreshAt < minInterval
    ) {
      return { refreshed: false, changed: false };
    }

    this.lastBackgroundRefreshAt = now;
    const before = new Map<string, string>(
      enabledCards.map((c) => [c.id, serializeCardProbeSignature(c)]),
    );

    const run = (async (): Promise<{ refreshed: boolean; changed: boolean }> => {
      await Promise.allSettled(
        enabledCards.map((c) => this.probeCard(c.id)),
      );
      let changed = false;
      for (const [id, prevSig] of before) {
        const afterCard = this.getCard(id);
        if (!afterCard || serializeCardProbeSignature(afterCard) !== prevSig) {
          changed = true;
          break;
        }
      }
      return { refreshed: true, changed };
    })().finally(() => {
      if (this.inFlightRefresh === run) {
        this.inFlightRefresh = null;
      }
    });

    this.inFlightRefresh = run;
    return run;
  }
}
