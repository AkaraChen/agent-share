/** A step upgrades one data format. Unversioned objects start at zero. */
export interface Migration {
  readonly to: number;
  up(data: Record<string, unknown>): object;
}

export interface Migrator<T extends object> {
  readonly version: number;
  migrate(document: unknown): { data: T; changed: boolean };
  encode(data: T): T & { schemaVersion: number };
}

function checkObject(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new Error("Expected a JSON object");
  }
}

/** schemaVersion belongs to the storage format, never the application's data. */
export function createMigrator<T extends object>(options: {
  schema: { parse(input: unknown): T };
  migrations: readonly Migration[];
}): Migrator<T> {
  const steps = [...options.migrations];
  for (const [index, step] of steps.entries()) {
    if (step.to !== index + 1) throw new Error(`Expected migration to version ${index + 1}`);
  }
  const version = steps.length;

  // Schema libraries and migrations may put actual values in error messages.
  function validate(input: unknown): T {
    try {
      const data = options.schema.parse(input);
      checkObject(data);
      if (Object.hasOwn(data, "schemaVersion")) throw new Error();
      return data;
    } catch {
      throw new Error(`Invalid data for schema version ${version}`);
    }
  }

  return {
    version,
    migrate(document) {
      checkObject(document);
      const { schemaVersion = 0, ...payload } = document;
      if (typeof schemaVersion !== "number" || !Number.isSafeInteger(schemaVersion) || schemaVersion < 0) {
        throw new Error("Invalid schemaVersion");
      }
      if (schemaVersion > version) {
        throw new Error(`Schema version ${schemaVersion} is newer than supported version ${version}`);
      }

      let data = structuredClone(payload);
      for (const step of steps.slice(schemaVersion)) {
        try {
          const next = step.up(data);
          checkObject(next);
          data = next;
        } catch {
          throw new Error(`Migration to schema version ${step.to} failed`);
        }
      }
      return { data: validate(data), changed: schemaVersion !== version };
    },
    encode(data) {
      return { schemaVersion: version, ...validate(data) };
    },
  };
}
