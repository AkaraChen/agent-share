import { randomUUID, randomBytes } from "node:crypto";
import { defaultRuntimes, type Runtime } from "@botiverse/oar";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { APIError } from "better-auth/api";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { discoverHostModels, formatModelLabel, hasMultipleProviders } from "../../acp/model-catalog.ts";
import { buildAdminAgentList, type AgentProbeFn } from "../../agents/index.ts";
import { hashPassword, type AppAuth } from "../../auth/index.ts";
import type { HostApiKeyResolverFn } from "../../credentials/index.ts";
import {
  CreateSshKeyInputSchema,
  CreateUserInputSchema,
  type AllowedModels,
  parseOpenSshPublicKey,
  ResetPasswordInputSchema,
  SetDisabledAgentsInputSchema,
  SetUserBanInputSchema,
  UpdateServerSettingsInputSchema,
} from "../../contracts/index.ts";
import { account, session, user, userSshKeys, type AppDatabase } from "../../db/index.ts";
import {
  getServerSettingsRaw,
  parseAllowedModels,
  toServerSettingsDto,
  updateServerSettings,
} from "../../db/settings.ts";
import { disabledForMember, ExternalGrantSchema, issueExternalGrant, pruneExpiredGrants } from "../../db/members.ts";
import { toSshKeyDto, toUserDto, type UserRow } from "../mappers.ts";
import { requireAdminMiddleware, type AuthVariables } from "../middleware.ts";

export interface AdminRoutesDeps {
  db: AppDatabase;
  auth: AppAuth;
  probeAgents: AgentProbeFn;
  dataDir?: string;
  runtimes?: readonly Runtime[];
  resolveHostApiKey?: HostApiKeyResolverFn;
}

function mapAuthError(err: unknown): { status: ContentfulStatusCode; message: string } {
  if (err instanceof APIError) {
    const status = (
      err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 400
    ) as ContentfulStatusCode;
    return { status, message: err.message };
  }
  return {
    status: 500,
    message: err instanceof Error ? err.message : "Internal server error",
  };
}

const issueSecret = z.strictObject({ generateSecret: z.literal(true) });
const createMember = CreateUserInputSchema.omit({ password: true, role: true }).extend({
  generateSecret: z.literal(true),
  username: z.string().trim().regex(/^[a-zA-Z0-9_-]{2,32}$/).refine(name => name.toLowerCase() !== "admin"),
}).strict();
const generateSecret = () => randomBytes(18).toString("base64url");

export function createAdminRoutes(deps: AdminRoutesDeps) {
  const { db, auth, probeAgents, resolveHostApiKey } = deps;

  const runtimes = deps.runtimes ?? defaultRuntimes.list();
  const memberDto = (row: UserRow) => ({
    ...toUserDto(row),
    disabledAgents: disabledForMember(row, runtimes),
    ...(row.externalSource ? {
      external: { source: row.externalSource, subject: row.externalSubject, expiresAt: row.claimExpiresAt },
    } : {}),
  });

  const modelsFor = async (agentId: string) => {
    const runtime = runtimes.find((rt) => rt.id === agentId);
    return runtime ? discoverHostModels(runtime, deps.dataDir) : [];
  };

  const serializeAllowedModels = async (allowed: AllowedModels, previous?: AllowedModels) => {
    const entries = await Promise.all(Object.entries(allowed).map(async ([agent, ids]) => {
      // An unrelated edit must not lift a restriction if the catalog has since shrunk.
      const saved = previous?.[agent];
      if (saved?.length !== ids.length || !ids.every(id => saved.includes(id))) {
        const available = new Set((await modelsFor(agent)).map((model) => model.id));
        if (available.size === ids.length && ids.every((id) => available.has(id))) return null;
      }
      return [agent, ids] as const;
    }));
    return JSON.stringify(Object.fromEntries(entries.filter((entry) => entry !== null)));
  };

  return new Hono<{ Variables: AuthVariables }>()
    .use("*", requireAdminMiddleware)
    .get("/users", (c) => {
      pruneExpiredGrants(db);
      const rows = db.select().from(user).orderBy(asc(user.createdAt)).all();
      return c.json({ users: rows.map(memberDto), memberSecrets: true });
    })
    .post("/external-grants", zValidator("json", ExternalGrantSchema), (c) => {
      if (!c.get("isControlTokenAuth")) return c.json({ error: "Local control token required" }, 403);
      const input = c.req.valid("json");
      if (input.expiresAt <= Date.now()) return c.json({ error: "Invitation expired" }, 400);
      if (input.allowedAgents.some(id => !runtimes.some(rt => rt.id === id))) {
        return c.json({ error: "Unknown Agent" }, 400);
      }
      c.header("Cache-Control", "no-store");
      return c.json(issueExternalGrant(db, input), 201);
    })
    .post("/users", zValidator("json", CreateUserInputSchema.or(createMember)), async (c) => {
      const input = c.req.valid("json");
      const password = "password" in input ? input.password : generateSecret();
      const secret = "generateSecret" in input ? password : undefined;
      if (secret) c.header("Cache-Control", "no-store");
      const normalizedUsername = input.username.toLowerCase();
      const email = (input.email ?? `${normalizedUsername}@agent-remote.local`).toLowerCase();

      const existingByUsername = db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.username, normalizedUsername))
        .get();
      if (existingByUsername) {
        return c.json({ error: "Username already exists" }, 409);
      }

      try {
        const result = await auth.api.createUser({
          ...(c.get("isControlTokenAuth") ? {} : { headers: c.req.raw.headers }),
          body: {
            name: input.name ?? input.username,
            email,
            password,
            role: "role" in input ? input.role : "user",
            data: {
              username: normalizedUsername,
              displayUsername: input.username,
              allowedModels: await serializeAllowedModels(input.allowedModels),
              disabledAgents: JSON.stringify([...new Set(input.disabledAgents)]),
            },
          },
        });

        const created = db.select().from(user).where(eq(user.id, result.user.id)).get();
        if (!created) {
          return c.json({ error: "Failed to load created user" }, 500);
        }
        return c.json({ user: memberDto(created), secret }, 201);
      } catch (err) {
        const mapped = mapAuthError(err);
        return c.json({ error: mapped.message }, mapped.status);
      }
    })
    .post(
      "/users/:userId/password",
      zValidator("json", ResetPasswordInputSchema.or(issueSecret)),
      async (c) => {
        const userId = c.req.param("userId");
        const input = c.req.valid("json");
        const password = "password" in input ? input.password : generateSecret();
        const secret = "generateSecret" in input ? password : undefined;
        if (secret) c.header("Cache-Control", "no-store");

        const target = db.select({ id: user.id, source: user.externalSource, role: user.role }).from(user).where(eq(user.id, userId)).get();
        if (!target) {
          return c.json({ error: "User not found" }, 404);
        }

        if (target.source || (secret && target.role !== "user")) {
          return c.json({ error: "Not a password member" }, 400);
        }
        try {
          if (c.get("isControlTokenAuth")) {
            const hashed = await hashPassword(password);
            const now = new Date();
            const existingAccount = db
              .select({ id: account.id })
              .from(account)
              .where(
                and(
                  eq(account.userId, userId),
                  eq(account.providerId, "credential"),
                ),
              )
              .get();
            if (existingAccount) {
              db.update(account)
                .set({ password: hashed, updatedAt: now })
                .where(eq(account.id, existingAccount.id))
                .run();
            } else {
              db.insert(account)
                .values({
                  id: randomUUID(),
                  accountId: userId,
                  providerId: "credential",
                  userId,
                  password: hashed,
                  createdAt: now,
                  updatedAt: now,
                })
                .run();
            }
          } else {
            await auth.api.setUserPassword({
              headers: c.req.raw.headers,
              body: {
                userId,
                newPassword: password,
              },
            });
          }
          return c.json({ ok: true, secret });
        } catch (err) {
          const mapped = mapAuthError(err);
          return c.json({ error: mapped.message }, mapped.status);
        }
      },
    )
    .patch("/users/:userId/ban", zValidator("json", SetUserBanInputSchema), async (c) => {
      const userId = c.req.param("userId");
      const currentUser = c.get("currentUser");
      const { banned, banReason } = c.req.valid("json");

      if (userId === currentUser.id && banned) {
        return c.json({ error: "Cannot ban your own admin account" }, 400);
      }

      const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }

      try {
        if (c.get("isControlTokenAuth")) {
          const now = new Date();
          db.update(user)
            .set({
              banned,
              banReason: banned ? (banReason ?? null) : null,
              banExpires: null,
              updatedAt: now,
            })
            .where(eq(user.id, userId))
            .run();
          if (banned) {
            db.delete(session).where(eq(session.userId, userId)).run();
          }
        } else if (banned) {
          await auth.api.banUser({
            headers: c.req.raw.headers,
            body: {
              userId,
              ...(banReason ? { banReason } : {}),
            },
          });
        } else {
          await auth.api.unbanUser({
            headers: c.req.raw.headers,
            body: { userId },
          });
        }
      } catch (err) {
        const mapped = mapAuthError(err);
        return c.json({ error: mapped.message }, mapped.status);
      }

      const updated = db.select().from(user).where(eq(user.id, userId)).get();
      if (!updated) {
        return c.json({ error: "User not found" }, 404);
      }
      return c.json({ user: memberDto(updated) });
    })
    .delete("/users/:userId", async (c) => {
      const userId = c.req.param("userId");
      const currentUser = c.get("currentUser");

      if (userId === currentUser.id) {
        return c.json({ error: "Cannot delete your own admin account" }, 400);
      }

      const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }

      try {
        if (c.get("isControlTokenAuth")) {
          db.delete(user).where(eq(user.id, userId)).run();
        } else {
          await auth.api.removeUser({
            headers: c.req.raw.headers,
            body: { userId },
          });
        }
        return c.json({ ok: true });
      } catch (err) {
        const mapped = mapAuthError(err);
        return c.json({ error: mapped.message }, mapped.status);
      }
    })
    .put(
      "/users/:userId/disabled-agents",
      zValidator("json", SetDisabledAgentsInputSchema),
      async (c) => {
        const userId = c.req.param("userId");
        const { disabledAgents, allowedModels } = c.req.valid("json");

        const target = db.select().from(user).where(eq(user.id, userId)).get();
        if (!target) {
          return c.json({ error: "User not found" }, 404);
        }

        let previousAllowed: AllowedModels | undefined;
        if (allowedModels) {
          try {
            previousAllowed = parseAllowedModels(target.allowedModels);
          } catch {
            // Allow admins to repair a corrupted stored policy with a valid save.
            previousAllowed = undefined;
          }
        }

        db.update(user)
          .set({
            ...(disabledAgents && (target.allowedAgents === null
              ? { disabledAgents: JSON.stringify([...new Set(disabledAgents)]) }
              : { allowedAgents: JSON.stringify(runtimes.map(rt => rt.id).filter(id => !disabledAgents.includes(id))) })),
            allowedModels: allowedModels && await serializeAllowedModels(
              allowedModels, previousAllowed,
            ),
            updatedAt: new Date(),
          })
          .where(eq(user.id, userId))
          .run();

        const updated = db.select().from(user).where(eq(user.id, userId)).get();
        if (!updated) {
          return c.json({ error: "User not found" }, 404);
        }
        return c.json({ user: memberDto(updated) });
      },
    )
    .get("/users/:userId/ssh-keys", (c) => {
      const userId = c.req.param("userId");
      const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
      if (!target) {
        return c.json({ error: "User not found" }, 404);
      }
      const rows = db
        .select()
        .from(userSshKeys)
        .where(eq(userSshKeys.userId, userId))
        .orderBy(asc(userSshKeys.createdAt))
        .all();
      return c.json({ sshKeys: rows.map(toSshKeyDto) });
    })
    .post(
      "/users/:userId/ssh-keys",
      zValidator("json", CreateSshKeyInputSchema),
      (c) => {
        const userId = c.req.param("userId");
        const { label, publicKey } = c.req.valid("json");

        const target = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
        if (!target) {
          return c.json({ error: "User not found" }, 404);
        }

        const parsed = parseOpenSshPublicKey(publicKey);
        if (!parsed) {
          return c.json({ error: "Invalid OpenSSH public key format" }, 400);
        }

        const duplicate = db
          .select({ id: userSshKeys.id })
          .from(userSshKeys)
          .where(
            and(
              eq(userSshKeys.userId, userId),
              eq(userSshKeys.fingerprint, parsed.fingerprint),
            ),
          )
          .get();
        if (duplicate) {
          return c.json({ error: "SSH public key already registered for this user" }, 409);
        }

        const keyId = randomUUID();
        const now = new Date();
        db.insert(userSshKeys)
          .values({
            id: keyId,
            userId,
            label,
            publicKey: parsed.normalized,
            fingerprint: parsed.fingerprint,
            createdAt: now,
          })
          .run();

        const created = db.select().from(userSshKeys).where(eq(userSshKeys.id, keyId)).get();
        if (!created) {
          return c.json({ error: "Failed to save SSH key" }, 500);
        }
        return c.json({ sshKey: toSshKeyDto(created) }, 201);
      },
    )
    .delete("/users/:userId/ssh-keys/:keyId", (c) => {
      const userId = c.req.param("userId");
      const keyId = c.req.param("keyId");

      const existing = db
        .select({ id: userSshKeys.id })
        .from(userSshKeys)
        .where(and(eq(userSshKeys.id, keyId), eq(userSshKeys.userId, userId)))
        .get();
      if (!existing) {
        return c.json({ error: "SSH key not found" }, 404);
      }

      db.delete(userSshKeys).where(eq(userSshKeys.id, keyId)).run();
      return c.json({ ok: true });
    })
    .get("/agents/:agentId/models", async (c) => {
      const models = await modelsFor(c.req.param("agentId"));
      const showProvider = hasMultipleProviders(models);
      return c.json({
        models: models.map((model) => ({
          id: model.id, name: formatModelLabel(model, showProvider),
        })),
      });
    })
    .get("/agents", async (c) => {
      const [probed, settings] = await Promise.all([
        probeAgents(),
        Promise.resolve(getServerSettingsRaw(db)),
      ]);
      return c.json({
        agents: buildAdminAgentList(probed, settings, resolveHostApiKey),
        globalDisabledAgents: settings.globalDisabledAgents,
      });
    })
    .get("/settings", (c) => {
      const settings = getServerSettingsRaw(db);
      return c.json({ settings: toServerSettingsDto(settings) });
    })
    .patch("/settings", zValidator("json", UpdateServerSettingsInputSchema), (c) => {
      const patch = c.req.valid("json");
      const updated = updateServerSettings(db, patch);
      return c.json({ settings: toServerSettingsDto(updated) });
    });
}
