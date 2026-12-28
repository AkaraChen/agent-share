import { defaultRuntimes, installedSessionCapabilities, type Runtime } from "@botiverse/oar";
import { zValidator } from "@hono/zod-validator";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { discoverRuntimeModels, formatModelLabel } from "../../acp/model-catalog.ts";
import { AllowedModelsSchema } from "../../contracts/index.ts";
import { user, type AppDatabase } from "../../db/index.ts";
import type { AuthVariables } from "../middleware.ts";

export function createAdminModelRoutes(
  db: AppDatabase,
  dataDir?: string,
  runtimes: readonly Runtime[] = defaultRuntimes.list(),
) {
  return new Hono<{ Variables: AuthVariables }>()
    .get("/agents/:agentId/models", async (c) => {
      const agentId = c.req.param("agentId");
      const runtime = runtimes.find((rt) => rt.id === agentId);
      const installation = await runtime?.installation?.({ timeoutMs: 5000 });
      if (!runtime || installation?.kind !== "available") {
        return c.json({ error: "Agent not found or not installed" }, 404);
      }

      const refused = installedSessionCapabilities(runtime, installation).refusedSessionOptions;
      if (refused && "model" in refused && refused.model) {
        return c.json({ models: [] });
      }
      // Use the shared ACP gateway's host directory and catalog, before member filtering.
      const models = await discoverRuntimeModels({
        runtime,
        installation,
        agentId,
        placement: "outside",
        cwd: dataDir,
      });
      return c.json({
        models: models.map((model) => ({ id: model.id, name: formatModelLabel(model, true) })),
      });
    })
    .get("/users/:userId/allowed-models", (c) => {
      const member = db
        .select({ allowedModels: user.allowedModels })
        .from(user)
        .where(eq(user.id, c.req.param("userId")))
        .get();
      if (!member) return c.json({ error: "User not found" }, 404);
      try {
        const allowedModels = AllowedModelsSchema.parse(JSON.parse(member.allowedModels));
        return c.json({ allowedModels });
      } catch {
        return c.json({ error: "Invalid model configuration for this member" }, 500);
      }
    })
    .put("/users/:userId/allowed-models", zValidator("json", AllowedModelsSchema), (c) => {
      const allowedModels = c.req.valid("json");
      const updated = db
        .update(user)
        .set({ allowedModels: JSON.stringify(allowedModels), updatedAt: new Date() })
        .where(eq(user.id, c.req.param("userId")))
        .returning({ id: user.id })
        .get();
      if (!updated) return c.json({ error: "User not found" }, 404);
      return c.json({ allowedModels });
    });
}
