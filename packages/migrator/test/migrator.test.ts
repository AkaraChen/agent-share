import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigrator } from "../src/index.ts";
import { openJsonFile } from "../src/json-file.ts";

const dirs: string[] = [];
function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "migrator-"));
  dirs.push(dir);
  return join(dir, "example.json");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const schema = {
  parse(input: unknown) {
    const { names } = input as { names?: unknown };
    if (!Array.isArray(names) || !names.every(name => typeof name === "string")) {
      throw new Error(JSON.stringify(input));
    }
    return { names: names as string[] };
  },
};

const plan = createMigrator({
  schema,
  migrations: [
    { to: 1, up: old => ({ label: old.title }) },
    { to: 2, up: old => ({ names: [old.label] }) },
  ],
});

it("upgrades from every supported format, leaving the version out of business data", () => {
  for (const input of [{ title: "A" }, { schemaVersion: 0, title: "A" }, { schemaVersion: 1, label: "A" }]) {
    const first = plan.migrate(input);
    expect(first).toEqual({ changed: true, data: { names: ["A"] } });
    const saved = plan.encode(first.data);
    expect(saved).toEqual({ schemaVersion: 2, names: ["A"] });
    expect(plan.migrate(saved)).toEqual({ ...first, changed: false });
  }
});

it("rejects gaps, reordering and duplicate steps before opening any document", () => {
  for (const versions of [[2], [1, 3], [2, 1], [1, 1]]) {
    expect(() => createMigrator({ schema, migrations: versions.map(to => ({ to, up: x => x })) }))
      .toThrow("Expected migration");
  }
});

it("rejects malformed or future data and preserves the exact bytes without reporting input", () => {
  const file = tempFile();
  for (const text of [
    "private-data", "null", "[]", "false", '{"title":5}', '{"schemaVersion":2,"names":"private-data"}',
    ...[null, -1, 0.1, "1", false, 3, 1e30].map(schemaVersion => JSON.stringify({ schemaVersion, title: "A" })),
  ]) {
    writeFileSync(file, text);
    expect(() => openJsonFile(file, plan)).toThrow(/^Cannot open (?!.*private-data)/);
    expect(readFileSync(file, "utf8")).toBe(text);
  }
});

it("does not commit an intermediate step or leak the error if a subsequent migration fails", () => {
  const file = tempFile();
  const raw = { nested: { n: 1 } };
  const broken = createMigrator({
    schema,
    migrations: [
      { to: 1, up(data) { (data.nested as { n: number }).n++; return data; } },
      { to: 2, up() { throw new Error("private-data"); } },
    ],
  });
  expect(() => broken.migrate(raw)).toThrow("Migration to schema version 2 failed");
  expect(raw.nested.n).toBe(1);
  writeFileSync(file, JSON.stringify(raw));
  expect(() => openJsonFile(file, broken)).toThrow(/Migration to schema version 2 failed$/);
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify(raw));
  expect(readdirSync(dirs[0]!)).toEqual(["example.json"]);
});

it("leaves fresh installs alone, validates saves and refuses stale writers", () => {
  const file = tempFile();
  const first = openJsonFile(file, plan);
  expect(first.initial).toBeUndefined();
  expect(existsSync(file)).toBe(false);
  first.save({ names: ["initial"] });
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(() => first.save({ names: [123 as unknown as string] })).toThrow("Invalid data");
  expect(openJsonFile(file, plan).initial).toEqual({ names: ["initial"] });
  const future = '{"schemaVersion":3}';
  writeFileSync(file, future);
  expect(() => first.save({ names: [] })).toThrow("changed externally");
  expect(readFileSync(file, "utf8")).toBe(future);
});

it("commits once after all steps and leaves current documents byte-identical", () => {
  const file = tempFile();
  writeFileSync(file, '{"title":"hello"}');
  expect(openJsonFile(file, plan).initial).toEqual({ names: ["hello"] });
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved).toEqual({ schemaVersion: 2, names: ["hello"] });
  writeFileSync(file, JSON.stringify(saved));
  expect(openJsonFile(file, plan).initial).toEqual({ names: ["hello"] });
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify(saved));
});
