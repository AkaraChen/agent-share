import { AcpSessionManager } from "../src/acp/session-manager.ts";
import { openDatabase } from "../src/db/index.ts";

/** Each in-memory server shares one manager across its test clients. */
export function createAcpTestContext() {
  return { ...openDatabase(":memory:"), sessionManager: new AcpSessionManager() };
}

export type AcpTestContext = ReturnType<typeof createAcpTestContext>;
