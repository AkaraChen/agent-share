import { z } from "zod";

export const LocalAgentModelsSchema = z.array(z.strictObject({
  id: z.string().min(1),
  name: z.string(),
}));
export type LocalAgentModel = z.infer<typeof LocalAgentModelsSchema>[number];

// Typert serializes this schema to JSON Schema. The admin API normalizes the IDs.
export const AllowedModelsSchema = z.strictObject({
  enabled: z.boolean(),
  models: z.record(z.string().trim().min(1), z.array(z.string().trim().min(1))),
});
export type AllowedModels = z.infer<typeof AllowedModelsSchema>;
