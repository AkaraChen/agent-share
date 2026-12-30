import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNull, lte } from "drizzle-orm";
import { z } from "zod";
import { AllowedModelsSchema } from "../contracts/index.ts";
import { user, type AppDatabase } from "./index.ts";
import { getOrCreateSshHostPrivateKeyPem, getSshHostKeyFingerprint, parseJsonStringArray } from "./settings.ts";

export const ExternalSourceSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
export const ExternalGrantSchema = z.strictObject({
  source: ExternalSourceSchema,
  expiresAt: z.number().int().positive(),
  allowedAgents: z.array(z.string().min(1)).min(1),
  allowedModels: AllowedModelsSchema,
}).refine(input => Object.keys(input.allowedModels).every(id => input.allowedAgents.includes(id)));

export type ExternalIdentity = { source: string; subject: string };

export function disabledForMember(
  row: Pick<typeof user.$inferSelect, "allowedAgents" | "disabledAgents">,
  agents: readonly { id: string }[],
) {
  if (row.allowedAgents === null) return parseJsonStringArray(row.disabledAgents);
  const allowed = new Set(parseJsonStringArray(row.allowedAgents));
  return agents.map(a => a.id).filter(id => !allowed.has(id));
}

function digest(fingerprint: string, token: string) {
  return createHash("sha256").update(fingerprint).update("\0").update(token).digest("hex");
}

export function pruneExpiredGrants(db: AppDatabase) {
  db.delete(user).where(and(isNull(user.externalSubject), lte(user.claimExpiresAt, Date.now()))).run();
}

export function issueExternalGrant(db: AppDatabase, input: z.infer<typeof ExternalGrantSchema>) {
  const fingerprint = getSshHostKeyFingerprint(getOrCreateSshHostPrivateKeyPem(db));
  const now = new Date();
  const expiresAt = Math.min(input.expiresAt, now.getTime() + 15 * 60_000);
  if (expiresAt <= now.getTime()) throw new Error("Invitation expired");
  const token = randomBytes(32).toString("base64url");
  const id = randomUUID();
  pruneExpiredGrants(db);
  db.insert(user).values({
    id, name: `External · ${id.slice(0, 8)}`, email: `${id}@external.invalid`,
    role: "user", createdAt: now, updatedAt: now, externalSource: input.source,
    allowedAgents: JSON.stringify([...new Set(input.allowedAgents)]),
    allowedModels: JSON.stringify(input.allowedModels),
    claimHash: digest(fingerprint, token), claimExpiresAt: expiresAt,
  }).run();
  return { id, token, fingerprint, expiresAt };
}

// The local adapter authenticates the identity. SSH may supply a bearer token,
// never the subject, source, member ID or policy. No fallback on a failed claim.
export function authenticateExternal(
  db: AppDatabase, identity: ExternalIdentity, fingerprint: string, token?: string,
) {
  const match = and(eq(user.externalSource, identity.source), eq(user.externalSubject, identity.subject));
  if (token === undefined) {
    return db.select().from(user).where(and(match, eq(user.role, "user"), eq(user.banned, false))).get();
  }
  if (!/^[\w-]{43}$/.test(token)) return;
  return db.transaction(tx => {
    // Includes disabled members. A new invitation cannot replace their rules.
    if (tx.select({ id: user.id }).from(user).where(match).get()) return;
    return tx.update(user).set({
      externalSubject: identity.subject, claimHash: null, claimExpiresAt: null, updatedAt: new Date(),
    }).where(and(
      eq(user.externalSource, identity.source), isNull(user.externalSubject),
      eq(user.claimHash, digest(fingerprint, token)), gt(user.claimExpiresAt, Date.now()),
      eq(user.role, "user"), eq(user.banned, false),
    )).returning().get();
  }, { behavior: "immediate" });
}
