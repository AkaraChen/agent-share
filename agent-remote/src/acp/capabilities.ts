import * as path from "node:path";
import type {
  AvailableCommand,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationPropertySchema,
} from "@agentclientprotocol/sdk/unstable";
import type {
  CommandEntry,
  UserQuestionAnswer,
  UserQuestionPrompt,
} from "@botiverse/oar";

function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/**
 * Resolves a Bash `cwd` argument against the ACP client's workspace `sessionCwd`,
 * preserving POSIX vs Windows path conventions on the client machine.
 */
export function resolveClientTerminalCwd(
  sessionCwd: string,
  requestedCwd?: string,
): string {
  const trimmed = requestedCwd?.trim();
  if (!trimmed || trimmed === ".") {
    return sessionCwd;
  }
  if (isWindowsPath(sessionCwd) || isWindowsPath(trimmed)) {
    return path.win32.isAbsolute(trimmed)
      ? path.win32.normalize(trimmed)
      : path.win32.resolve(sessionCwd, trimmed);
  }
  return path.posix.isAbsolute(trimmed)
    ? path.posix.normalize(trimmed)
    : path.posix.resolve(sessionCwd, trimmed);
}

/**
 * Translates an OAR `UserQuestionPrompt` into an ACP v1 `elicitation/create`
 * request in `form` mode.
 */
export function buildAcpFormElicitationRequest(
  sessionId: string,
  prompt: UserQuestionPrompt,
): CreateElicitationRequest {
  const properties: Record<string, ElicitationPropertySchema> = {};
  const required: string[] = [];

  for (const item of prompt.questions) {
    const key = item.id;
    const title = item.header?.trim() || item.question;
    const options = item.options && item.options.length > 0 ? item.options : undefined;

    if (options && item.multiSelect) {
      properties[key] = {
        type: "array",
        title,
        description: item.question,
        items: {
          type: "string",
          enum: options.map((opt) => opt.label),
        },
      };
    } else if (options && !item.allowOther) {
      properties[key] = {
        type: "string",
        title,
        description: item.question,
        oneOf: options.map((opt) => ({
          const: opt.label,
          title: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
        })),
      };
    } else {
      const optionHints = options
        ? `\nOptions: ${options
            .map((opt) => (opt.description ? `${opt.label} (${opt.description})` : opt.label))
            .join(", ")}`
        : "";
      properties[key] = {
        type: "string",
        title,
        description: `${item.question}${optionHints}`,
      };
    }
    required.push(key);
  }

  const message =
    prompt.questions.length === 1
      ? prompt.questions[0]!.question
      : prompt.questions.map((q) => q.question).join("\n");

  return {
    mode: "form",
    sessionId,
    message,
    requestedSchema: {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  };
}

/**
 * Translates an ACP `elicitation/create` response back into an OAR `UserQuestionAnswer`.
 */
export function mapAcpElicitationResponseToOarAnswer(
  prompt: UserQuestionPrompt,
  response: CreateElicitationResponse,
): UserQuestionAnswer {
  if (response.action !== "accept") {
    return {
      kind: "declined",
      reason:
        response.action === "cancel"
          ? "Question cancelled by user"
          : "Question declined by user",
    };
  }

  const content: Record<string, unknown> =
    "content" in response && response.content && typeof response.content === "object"
      ? (response.content as Record<string, unknown>)
      : {};
  const answers: Record<string, { selected?: readonly string[]; text?: string }> = {};

  for (const item of prompt.questions) {
    const raw = content[item.id];
    if (raw === undefined || raw === null) continue;

    if (Array.isArray(raw)) {
      answers[item.id] = { selected: raw.map((v) => String(v)) };
      continue;
    }

    const str = String(raw);
    if (item.options?.some((opt) => opt.label === str)) {
      answers[item.id] = { selected: [str] };
    } else {
      answers[item.id] = { text: str };
    }
  }

  return {
    kind: "answered",
    answers,
  };
}

/**
 * Maps OAR runtime inventory `CommandEntry[]` into ACP `AvailableCommand[]`.
 */
export function mapOarCommandsToAcp(
  entries: readonly CommandEntry[],
): AvailableCommand[] {
  const seen = new Set<string>();
  const result: AvailableCommand[] = [];
  for (const entry of entries) {
    const name = entry.name.trim().replace(/^\/+/, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = entry.description?.trim() || `Run /${name}`;
    const hint = entry.argumentHint?.trim();
    result.push({
      name,
      description,
      ...(hint ? { input: { hint } } : {}),
    });
  }
  return result;
}
