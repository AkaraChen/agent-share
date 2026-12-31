# @agent-share/migrator

A private workspace package for small, versioned JSON documents. Each plugin owns its schema, ordered steps, defaults and fixtures. The core has no filesystem or host dependency. Import the JSON adapter in the host process and the fixture reader in tests only.

```ts
import { createMigrator } from "@agent-share/migrator";
import { openJsonFile } from "@agent-share/migrator/json-file";
import { z } from "zod";

const plan = createMigrator({
  schema: z.strictObject({ name: z.string() }),
  migrations: [
    { to: 1, up: old => ({ name: old.label }) },
  ],
});

const file = openJsonFile(settingsPath, plan);
const settings = file.initial ?? { name: "Example" };
file.save({ ...settings, name: "Updated" });
```

## Adding a format

- A missing `schemaVersion` means version 0. Keep format numbers independent of package, host and binary releases.
- Append one step for each format change. Its `to` is the next integer. Keep earlier input definitions stable. Steps run synchronously on a copy and must return plain objects without side effects.
- Supply a synchronous `parse(unknown)` validator for the latest payload. It must accept its own JSON output. The migrator owns the root `schemaVersion` key. Use `plan.migrate(document)` and `plan.encode(data)` directly with other storage backends.
- Apply environment defaults and reconcile credentials, processes and derived registrations in the plugin after a successful load. Database owners keep their own migration tooling.

## JSON files

`openJsonFile` upgrades an existing file in one atomic replacement after validation. It leaves missing files absent and skips rewrites on current reads. Invalid JSON, unsupported versions and failed steps throw without saving. Keep the error visible and do not retry with defaults.

The adapter uses `write-file-atomic` with mode 0600. Set `privateDirectory: true` only for an exclusively owned directory, as it sets mode 0700 on the parent on Unix. Saves check for intervening edits. Use one writer per file. Concurrent writers need separate coordination.

## Upgrade tests

Keep a synthetic `current.json` in the plugin's fixture directory and update it when its format changes. Each Git release tag retains that snapshot, including releases on maintenance branches. Put older samples from before this convention alongside it. Never copy a real user profile.

Use `releaseFixtures(directory, { includeTags: process.env.MIGRATOR_TAGS === "1" })` from `@agent-share/migrator/testing` in a `settings-migrations.test.ts` file. Check the latest sample loads without migration, every earlier sample preserves plugin-specific invariants, and a second load makes no writes.

Run `bun run test:migrations` from the repository root. CI checks out all tags. Local runs can only see locally available tags. See [Agent Share](../../dsh/test/settings-migrations.test.ts) for the first consumer.
