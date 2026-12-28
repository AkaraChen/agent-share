import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle, SQLiteBunSession } from "drizzle-orm/bun-sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { AllowedModelsSchema } from "../src/contracts/index.ts";
import { EMBEDDED_MIGRATIONS, runEmbeddedMigrations } from "../src/db/migrate.ts";
import { schema, user } from "../src/db/schema.ts";

test("model IDs are deduplicated per agent and empty selections are preserved", () => {
  const id = "provider/team/model";
  const selection = AllowedModelsSchema.parse({
    enabled: true,
    models: { pi: [id, id], codex: [id], claude: [] },
  });
  expect(selection.models).toEqual({ pi: [id], codex: [id], claude: [] });
  const invalid = AllowedModelsSchema.safeParse({ enabled: true, models: { pi: [" "] } });
  expect(invalid.success).toBe(false);
});

test("0006 preserves existing member permissions and defaults model filtering to off", () => {
  const sqlite = new Database(":memory:");
  try {
    // Seed a member at 0005, before the allowed_models column exists.
    const dialect = new SQLiteSyncDialect();
    const session = new SQLiteBunSession(sqlite, dialect, undefined);
    dialect.migrate(EMBEDDED_MIGRATIONS.slice(0, 6), session);
    sqlite.exec(`
      INSERT INTO user (id, name, email, email_verified, created_at, updated_at, disabled_agents)
      VALUES ('legacy', 'Legacy', 'legacy@example.com', 1, 1, 1, '["codex"]')
    `);

    const db = drizzle(sqlite, { schema });
    runEmbeddedMigrations(db);
    const defaults = { enabled: false, models: {} };
    const legacy = db.select().from(user).get()!;
    expect(legacy.disabledAgents).toBe('["codex"]');
    expect(JSON.parse(legacy.allowedModels)).toEqual(defaults);

    const saved = JSON.stringify({ enabled: true, models: { pi: ["provider/team/model"] } });
    db.update(user).set({ allowedModels: saved }).run();
    runEmbeddedMigrations(db);
    expect(db.select().from(user).get()?.allowedModels).toBe(saved);

    const now = new Date();
    const member = db
      .insert(user)
      .values({ id: "new", name: "New", email: "new@example.com", createdAt: now, updatedAt: now })
      .returning()
      .get();
    expect(JSON.parse(member.allowedModels)).toEqual(defaults);
  } finally {
    sqlite.close();
  }
});
