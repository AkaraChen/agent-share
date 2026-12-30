export const WORKSPACE_TOOL_NAMES = ["Read", "Write", "Edit", "Glob", "Grep", "Bash"] as const;
export type WorkspaceToolName = (typeof WORKSPACE_TOOL_NAMES)[number];

export function parseDisabledTools(raw?: string): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("--disable-tools requires a non-empty list of workspace tool names.");
  }
  const names = new Set<string>();
  for (const value of raw.split(",")) {
    const name = value.trim();
    if (!WORKSPACE_TOOL_NAMES.some(tool => tool === name)) {
      throw new Error(
        `Invalid --disable-tools entry ${JSON.stringify(name)}. Expected comma-separated names from ${WORKSPACE_TOOL_NAMES.join(", ")}.`,
      );
    }
    names.add(name);
  }
  return names;
}
