// Test runtimes use the same spawn seam as OAR's Claude/Codex adapters.
import { spawnLineProcess } from "../node_modules/@botiverse/oar/dist/shared/executable/process.js";

export async function runOarCommand(command: string, args: string[], cwd: string, input = "") {
  const child = spawnLineProcess(command, args, { cwd, killTree: true });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  await child.spawned;
  child.stdin.end(input);
  const code = await child.exited;
  if (code !== 0) throw new Error(`OAR child exited ${code}: ${child.diagnostics().stderr}`);
  return Buffer.concat(chunks).toString("utf8");
}
