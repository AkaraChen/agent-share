import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "../src/auth/index.ts";
import { ensureDefaultAdmin } from "../src/db/bootstrap.ts";
import { openDatabase } from "../src/db/index.ts";
import { authenticateExternal, issueExternalGrant } from "../src/db/members.ts";
import { EMBEDDED_MIGRATIONS } from "../src/db/migrate.ts";
import { externalAdapters } from "../src/ssh/server.ts";
import { createWebApp } from "../src/web/index.ts";

const identity = { source: "provider", subject: "a".repeat(64) };
const policy = { source: identity.source, allowedAgents: ["pi"], allowedModels: { pi: ["one"] } };

test("0007 upgrades real-format legacy devices in place without promoting lookalikes", () => {
  const dir = mkdtempSync(join(tmpdir(), "legacy-grants-"));
  const file = join(dir, "server.db");
  try {
    const legacy = new Database(file, { create: true });
    try {
      legacy.exec("CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at INTEGER)");
      for (const migration of EMBEDDED_MIGRATIONS.slice(0, 7)) {
        for (const sql of migration.sql) legacy.exec(sql);
        legacy.run("INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?,?)", [
          migration.hash, migration.folderMillis,
        ]);
      }
      for (const digit of ["a", "b", "c"]) {
        const id = "dsh-" + digit.repeat(64);
        legacy.run(`INSERT INTO user(id,name,email,username,role,banned,created_at,updated_at,disabled_agents,allowed_models)
          VALUES (?, 'DSH', ?, ?, 'user', ?, 1, 1, '["codex"]', '{"pi":["one"]}')`,
          [id, id + "@device.invalid", digit === "c" ? "password-user" : null, digit === "b" ? 1 : 0]);
      }
    } finally { legacy.close(); }
    for (let i = 0; i < 2; i++) {
      const storage = openDatabase(file);
      try {
        const lookup = (digit: string) => authenticateExternal(storage.db,
          { source: "ds-harness-remote", subject: digit.repeat(64) }, "fingerprint");
        expect(lookup("a")).toMatchObject({
          id: "dsh-" + "a".repeat(64), disabledAgents: '["codex"]', allowedModels: '{"pi":["one"]}',
        });
        expect(lookup("b")).toBeFalsy();
        expect(lookup("c")).toBeFalsy();
        expect(authenticateExternal(storage.db, identity, "fingerprint")).toBeFalsy();
        expect(storage.sqlite.query("SELECT count(*) AS n FROM user").get()).toEqual({ n: 3 });
      } finally { storage.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only loopback control can issue a bounded grant; the admin list never returns a token or hash", async () => {
  const storage = openDatabase(":memory:");
  try {
    const { db, sqlite } = storage;
    const auth = createAuth({ db });
    await ensureDefaultAdmin(db, auth, { adminPassword: "test-password" });
    const controlToken = crypto.randomUUID();
    let local = false;
    const app = createWebApp({ db, auth, controlToken, isLoopbackRequest: () => local });
    const request = (path: string, method: string, body?: unknown) => app.request("/api/admin/" + path, {
      method, headers: { authorization: `Bearer ${controlToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const input = { ...policy, expiresAt: Date.now() + 3600000 };
    const issue = (patch = {}) => request("external-grants", "POST", { ...input, ...patch });
    expect((await issue()).status).toBe(401);
    local = true;
    for (const patch of [
      { subject: "self-reported" }, { allowedAgents: [] }, { expiresAt: Date.now() - 1 },
      { allowedModels: { pi: [] } }, { allowedModels: { codex: ["two"] } }, { source: "" },
    ]) expect((await issue(patch)).status).toBe(400);
    const res = await issue();
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const grant = await res.json();
    expect(grant.expiresAt).toBeLessThanOrEqual(Date.now() + 900000);
    expect(grant.token).toMatch(/^[\w-]{43}$/);
    const stored = sqlite.query("SELECT * FROM user WHERE id = ?").get(grant.id) as { claim_hash: string };
    expect(stored.claim_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(grant.token);
    const list = await (await request("users", "GET")).text();
    expect(list).not.toContain(grant.token);
    expect(list).not.toContain(stored.claim_hash);
    expect((await request(`users/${grant.id}/password`, "POST", { generateSecret: true })).status).toBe(400);
    expect((await request(`users/${grant.id}`, "DELETE")).ok).toBe(true);
    expect(authenticateExternal(db, identity, grant.fingerprint, grant.token)).toBeFalsy();
  } finally { storage.close(); }
});

test("claims require the right source and gateway; expiry, disabled members and replays fail closed", () => {
  const storage = openDatabase(":memory:");
  try {
    const { db, sqlite } = storage;
    const issue = () => issueExternalGrant(db, { ...policy, expiresAt: Date.now() + 60000 });
    const first = issue();
    const other = { ...identity, source: "another" };
    const claim = (token?: string) => authenticateExternal(db, identity, first.fingerprint, token);
    expect(claim()).toBeFalsy();
    expect(authenticateExternal(db, other, first.fingerprint, first.token)).toBeFalsy();
    expect(authenticateExternal(db, identity, "wrong", first.token)).toBeFalsy();
    sqlite.run("UPDATE user SET claim_expires_at = 1");
    expect(claim(first.token)).toBeFalsy();
    const second = issue();
    expect(claim(second.token)).toMatchObject({ id: second.id, claimHash: null, claimExpiresAt: null });
    expect(claim(second.token)).toBeFalsy();
    expect(claim()?.id).toBe(second.id);
    const third = issue();
    expect(claim(third.token)).toBeFalsy();
    sqlite.run("UPDATE user SET banned = 1 WHERE id = ?", [second.id]);
    expect(claim()).toBeFalsy();
    expect(claim(third.token)).toBeFalsy();
    const independent = issueExternalGrant(db, { ...policy, source: other.source, expiresAt: Date.now() + 60000 });
    expect(authenticateExternal(db, other, first.fingerprint, independent.token)?.id).toBe(independent.id);
    sqlite.run("DELETE FROM user WHERE id = ?", [second.id]);
    expect(claim()).toBeFalsy();
    expect(claim(second.token)).toBeFalsy();
  } finally { storage.close(); }
});

test("adapter configuration rejects ambiguous sources or keys without printing credentials", () => {
  const first = { source: "provider", key: "a".repeat(64) };
  const second = { source: "other", key: "b".repeat(64) };
  expect(externalAdapters([first, second])).toEqual([first, second]);
  for (const bad of [null, {}, [first, { ...second, key: first.key }],
    [first, { ...first, key: second.key }], [{ ...first, key: "too short" }], [{ ...first, source: "?" }]]) {
    expect(() => externalAdapters(bad)).toThrow(/^Expected unique external sources with distinct 32-byte hex keys$/);
  }
});
