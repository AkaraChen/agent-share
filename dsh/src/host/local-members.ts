import { randomBytes } from "node:crypto";
import { REMOTE_SOURCE, type InvitePermissions } from "../shared/types.ts";
import type {
  CreateSharedMemberInput,
  DshCredentialsService,
  SharedMemberInfo,
  SharedAgentModel,
  AllowedModels,
  UpdateSharedMemberInput,
} from "../shared/types.ts";
import {
  resolveCredentialSecret,
  unsetCredentialSecret,
} from "./remote-servers.ts";

const USERNAME_RE = /^[a-zA-Z0-9_-]{2,32}$/;
const OUTDATED_MODEL_WHITELIST_BINARY_ERROR =
  "Local agent-remote binary is outdated and does not support per-agent model restrictions. Please update agent-remote.";

function hasModelRestrictions(allowedModels?: AllowedModels): boolean {
  return Boolean(allowedModels && Object.keys(allowedModels).length > 0);
}

export function getSharedMemberSecretCredentialKey(userId: string): string {
  const upper = userId
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `AGENT_REMOTE_MEMBER_SECRET_${upper || "MEMBER"}`;
}

export function validateSharedMemberUsername(raw: string): string {
  const trimmed = raw.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new Error(
      "Username must be 2-32 characters using letters, numbers, underscores, or hyphens.",
    );
  }
  if (trimmed.toLowerCase() === "admin") {
    throw new Error(
      'Username "admin" is reserved and cannot be used for shared members.',
    );
  }
  return trimmed;
}

export function generateShareSecret(): string {
  // 18 bytes -> exact 24 base64url characters (144 bits of entropy)
  return randomBytes(18).toString("base64url");
}

interface AdminUserDto {
  external?: { source: string; subject: string | null; expiresAt: number | null };
  id: string;
  username: string | null;
  name?: string;
  role: string;
  banned: boolean;
  disabledAgents: string[];
  allowedModels?: AllowedModels;
}

export interface LocalMembersManagerOptions {
  getWebPort: () => number | null;
  getControlToken: () => string | null;
  getAdminPassword?: () => Promise<string | null>;
  credentials?: DshCredentialsService;
  fetchImpl?: typeof fetch;
}

function extractCookieHeader(response: Response): string {
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const rawList =
    typeof getSetCookie === "function"
      ? getSetCookie.call(response.headers)
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  return rawList
    .map((raw) => raw.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
    .join("; ");
}

export class LocalMembersManager {
  private readonly getWebPort: () => number | null;
  private readonly getControlToken: () => string | null;
  private readonly getAdminPassword?: () => Promise<string | null>;
  private readonly credentials?: DshCredentialsService;
  private readonly fetchImpl: typeof fetch;

  private memberSecrets = false;
  readonly subjects = new Map<string, string>();
  private cachedMembers: SharedMemberInfo[] = [];
  private fallbackCookie: string | null = null;
  private fallbackCookiePort: number | null = null;

  constructor(options: LocalMembersManagerOptions) {
    this.getWebPort = options.getWebPort;
    this.getControlToken = options.getControlToken;
    this.getAdminPassword = options.getAdminPassword;
    this.credentials = options.credentials;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getCachedMembers(): SharedMemberInfo[] {
    return structuredClone(this.cachedMembers);
  }

  clearCache(): void {
    this.cachedMembers = [];
    this.subjects.clear();
    this.fallbackCookie = null;
    this.fallbackCookiePort = null;
  }

  private getBaseUrl(): { baseUrl: string; webPort: number } {
    const webPort = this.getWebPort();
    if (!webPort) {
      throw new Error("Local server is not running.");
    }
    return {
      baseUrl: `http://127.0.0.1:${webPort}`,
      webPort,
    };
  }

  private async signInLegacyCookie(
    baseUrl: string,
    webPort: number,
  ): Promise<string | null> {
    if (this.fallbackCookie && this.fallbackCookiePort === webPort) {
      return this.fallbackCookie;
    }
    const password = await this.getAdminPassword?.();
    if (!password) return null;

    const res = await this.fetchImpl(`${baseUrl}/api/auth/sign-in/username`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
      },
      body: JSON.stringify({ username: "admin", password }),
    });
    if (!res.ok) return null;
    const cookie = extractCookieHeader(res);
    if (!cookie) return null;
    this.fallbackCookie = cookie;
    this.fallbackCookiePort = webPort;
    return cookie;
  }

  private async requestAdminJson<T>(
    endpointPath: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const { baseUrl, webPort } = this.getBaseUrl();
    const url = `${baseUrl}${endpointPath}`;
    const bodyText =
      init.body !== undefined ? JSON.stringify(init.body) : undefined;
    const method = init.method ?? "GET";

    const doFetch = async (headers: Record<string, string>) =>
      await this.fetchImpl(url, {
        method,
        redirect: "error",
        headers: {
          ...(bodyText !== undefined
            ? { "content-type": "application/json" }
            : {}),
          ...headers,
        },
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });

    let res: Response;
    const controlToken = this.getControlToken();
    if (controlToken) {
      res = await doFetch({ authorization: `Bearer ${controlToken}` });
      if (res.status === 401 && this.getAdminPassword && endpointPath !== "/api/admin/external-grants") {
        // Fallback for older v0.1.0 agent-remote binary that doesn't support control token
        const cookie = await this.signInLegacyCookie(baseUrl, webPort);
        if (cookie) {
          res = await doFetch({ cookie, origin: baseUrl });
        }
      }
    } else {
      const cookie = await this.signInLegacyCookie(baseUrl, webPort);
      if (!cookie) {
        throw new Error("Local server control authentication is unavailable.");
      }
      res = await doFetch({ cookie, origin: baseUrl });
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (await res.json()) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const message =
        typeof parsed?.error === "string" && parsed.error.trim()
          ? parsed.error
          : `Local admin API failed (HTTP ${res.status})`;
      throw new Error(message);
    }

    return (parsed ?? {}) as T;
  }

  async listAgentModels(agentId: string): Promise<SharedAgentModel[]> {
    const { models } = await this.requestAdminJson<{ models: SharedAgentModel[] }>(
      `/api/admin/agents/${encodeURIComponent(agentId)}/models`,
    );
    if (!Array.isArray(models)) throw new Error("Local agent model discovery is unavailable.");
    return models;
  }

  private async readUsers(): Promise<AdminUserDto[]> {
    const res = await this.requestAdminJson<{ users?: AdminUserDto[]; memberSecrets?: boolean }>("/api/admin/users");
    this.memberSecrets = res.memberSecrets === true;
    return res.users ?? [];
  }

  async issueGrant(permissions: InvitePermissions, expiresAt: number) {
    if (!this.getControlToken()) throw new Error("INVITE_UPGRADE");
    return await this.requestAdminJson<{ id: string; token: string; expiresAt: number; fingerprint: string }>(
      "/api/admin/external-grants",
      { method: "POST", body: { ...permissions, source: REMOTE_SOURCE, expiresAt } },
    );
  }

  // Pre-0006 servers silently strip allowedModels but still apply disabledAgents.
  // Check a fresh DTO before the first write. The UI cache normalizes missing fields to {}.
  private async requireModelSupport(userId?: string): Promise<AdminUserDto> {
    const users = await this.readUsers();
    const user = userId === undefined ? users[0] : users.find((u) => u.id === userId);
    if (!user?.allowedModels || typeof user.allowedModels !== "object" || Array.isArray(user.allowedModels)) {
      throw new Error(OUTDATED_MODEL_WHITELIST_BINARY_ERROR);
    }
    return user;
  }

  async listMembers(): Promise<SharedMemberInfo[]> {
    const webPort = this.getWebPort();
    if (!webPort) {
      this.cachedMembers = [];
      return [];
    }

    const nonAdminUsers = (await this.readUsers()).filter((u) => u.role !== "admin");
    const members: SharedMemberInfo[] = [];
    const subjects = new Map<string, string>();

    for (const u of nonAdminUsers) {
      if (u.external && u.external.source !== REMOTE_SOURCE) continue;
      const isDevice = !!u.external || !u.username;
      if (u.external?.subject) subjects.set(u.id, u.external.subject);
      const displayUsername =
        (u.username && u.username.trim()) ||
        (u.name && u.name.trim()) ||
        u.id.slice(0, 16);
      const credKey = getSharedMemberSecretCredentialKey(u.id);
      const secret = isDevice
        ? undefined
        : await resolveCredentialSecret(this.credentials, credKey);
      members.push({
        id: u.id,
        username: displayUsername,
        ...(isDevice ? { isDevice: true } : {}),
        ...(u.external?.expiresAt ? { pendingUntil: u.external.expiresAt } : {}),
        banned: Boolean(u.banned),
        allowedModels: u.allowedModels ?? {},
        disabledAgents: Array.isArray(u.disabledAgents)
          ? [...u.disabledAgents]
          : [],
        shareSecret: isDevice ? null : (secret ?? null),
      });
    }

    this.subjects.clear();
    for (const [id, subject] of subjects) this.subjects.set(id, subject);
    this.cachedMembers = members;
    return this.getCachedMembers();
  }

  async createMember(
    input: CreateSharedMemberInput,
  ): Promise<SharedMemberInfo[]> {
    const username = validateSharedMemberUsername(input.username);
    if (hasModelRestrictions(input.allowedModels)) await this.requireModelSupport();
    else await this.readUsers();
    if (this.memberSecrets && !this.credentials) throw new Error("Member credential storage unavailable.");
    // Legacy direct-only servers require a client-generated password.
    const legacySecret = this.memberSecrets ? undefined : generateShareSecret();
    const disabledAgents = Array.isArray(input.disabledAgents)
      ? [...new Set(input.disabledAgents)]
      : [];

    const created = await this.requestAdminJson<{ user?: AdminUserDto; secret?: string }>(
      "/api/admin/users",
      {
        method: "POST",
        body: {
          username,
          ...(legacySecret ? { password: legacySecret, role: "user" } : { generateSecret: true }),
          disabledAgents,
          allowedModels: input.allowedModels,
        },
      },
    );

    const userId = created.user?.id;
    if (
      hasModelRestrictions(input.allowedModels) &&
      (!created.user ||
        !Object.prototype.hasOwnProperty.call(created.user, "allowedModels"))
    ) {
      if (userId) {
        await this.requestAdminJson(
          `/api/admin/users/${encodeURIComponent(userId)}`,
          { method: "DELETE" },
        ).catch(() => {});
      }
      throw new Error(OUTDATED_MODEL_WHITELIST_BINARY_ERROR);
    }

    const secret = created.secret ?? legacySecret;
    if (!userId || !secret) throw new Error("Member secret was not issued.");
    try {
      await this.credentials?.set(getSharedMemberSecretCredentialKey(userId), secret);
    } catch {
      await this.requestAdminJson(`/api/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
      throw new Error("Could not store the member secret. Member creation was cancelled.");
    }

    return await this.listMembers();
  }

  async updateMember(
    input: UpdateSharedMemberInput,
  ): Promise<SharedMemberInfo[]> {
    const userId = input.userId.trim();
    if (!userId) {
      throw new Error("userId is required");
    }

    if (input.disabledAgents !== undefined || input.allowedModels !== undefined) {
      const current = hasModelRestrictions(input.allowedModels)
        ? await this.requireModelSupport(userId)
        : undefined;
      const effectiveDisabled =
        input.disabledAgents ??
        current?.disabledAgents ??
        (await this.readUsers()).find((m) => m.id === userId)?.disabledAgents;
      if (!Array.isArray(effectiveDisabled)) throw new Error("Cannot determine current Agent permissions.");
      const updated = await this.requestAdminJson<{ user?: AdminUserDto }>(
        `/api/admin/users/${encodeURIComponent(userId)}/disabled-agents`,
        {
          method: "PUT",
          body: {
            disabledAgents: [...new Set(effectiveDisabled)],
            allowedModels: input.allowedModels,
          },
        },
      );
      if (
        hasModelRestrictions(input.allowedModels) &&
        (!updated.user ||
          !Object.prototype.hasOwnProperty.call(updated.user, "allowedModels"))
      ) {
        throw new Error(OUTDATED_MODEL_WHITELIST_BINARY_ERROR);
      }
    }

    if (input.enabled !== undefined) {
      await this.requestAdminJson(
        `/api/admin/users/${encodeURIComponent(userId)}/ban`,
        {
          method: "PATCH",
          body: {
            banned: !input.enabled,
          },
        },
      );
    }

    if (input.rotateSecret) {
      if (!this.credentials) throw new Error("Member credential storage unavailable.");
      const member = (await this.readUsers()).find(u => u.id === userId);
      if (!member?.username || member.role !== "user") throw new Error("Not a password member.");
      const legacySecret = this.memberSecrets ? undefined : generateShareSecret();
      const result = await this.requestAdminJson<{ secret?: string }>(
        `/api/admin/users/${encodeURIComponent(userId)}/password`,
        { method: "POST", body: legacySecret ? { password: legacySecret } : { generateSecret: true } },
      );
      const secret = result.secret ?? legacySecret;
      const credKey = getSharedMemberSecretCredentialKey(userId);
      try {
        if (!secret) throw new Error();
        await this.credentials.set(credKey, secret);
      } catch {
        await unsetCredentialSecret(this.credentials, credKey);
        throw new Error("Password changed but could not be stored. Reset it again.");
      }
    }

    return await this.listMembers();
  }

  async deleteMember(userIdRaw: string): Promise<SharedMemberInfo[]> {
    const userId = userIdRaw.trim();
    if (!userId) {
      throw new Error("userId is required");
    }

    await this.requestAdminJson(
      `/api/admin/users/${encodeURIComponent(userId)}`,
      {
        method: "DELETE",
      },
    );

    const credKey = getSharedMemberSecretCredentialKey(userId);
    await unsetCredentialSecret(this.credentials, credKey);

    return await this.listMembers();
  }
}
