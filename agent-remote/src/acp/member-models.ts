import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { ModelEntry, RefusedSessionOptions } from "@botiverse/oar";
import { eq } from "drizzle-orm";
import { AllowedModelsSchema, type AllowedModels } from "../contracts/index.ts";
import { user, type AppDatabase } from "../db/index.ts";

// Only the runtime catalog is shared. Re-read the member's policy on each request
// so open sessions see permission changes without invalidating the discovery cache.
export function createMemberModelFilter(
  db: AppDatabase,
  userId: string,
  agentId: string,
  refusedOptions: RefusedSessionOptions | undefined,
) {
  return (catalog: readonly ModelEntry[], currentModel?: string) => {
    const member = db
      .select({ allowedModels: user.allowedModels })
      .from(user)
      .where(eq(user.id, userId))
      .get();
    if (!member) throw RequestError.authRequired();
    let policy: AllowedModels;
    try {
      policy = AllowedModelsSchema.parse(JSON.parse(member.allowedModels));
    } catch {
      // The ACP error must not include the stored JSON or other agents' model IDs.
      throw RequestError.internalError("Invalid model configuration for this member.");
    }
    if (!policy.enabled) return catalog;

    // buildOarSessionOptions omits options the runtime refuses, including model.
    if (refusedOptions && "model" in refusedOptions && refusedOptions.model) {
      throw RequestError.invalidParams("This agent cannot enforce a specific model.");
    }
    const allowed = new Set(policy.models[agentId] ?? []);
    const usable = catalog.filter((model) => allowed.has(model.id));
    // An empty catalog ordinarily lets the runtime choose its own default.
    if (!usable.length) {
      throw RequestError.invalidParams("No permitted models are available for this agent.");
    }
    if (currentModel !== undefined && !allowed.has(currentModel)) {
      throw RequestError.invalidParams("Model access changed. Select another model or reload the session.");
    }
    return usable;
  };
}
