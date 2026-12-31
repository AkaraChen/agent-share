import { expect, it } from "bun:test";
import { forkHistory } from "../src/acp/fork-history.ts";

it("keeps visible chunks in order and excludes private thoughts and tool data", () => {
  const history = forkHistory([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "secret" } },
    { sessionUpdate: "tool_call", toolCallId: "id", title: "secret", rawInput: { key: "secret" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } },
  ]);
  expect(JSON.parse(history!)).toEqual({ truncated: false, messages: [
    { role: "user", text: "hello" }, { role: "assistant", text: "onetwo" },
  ] });
  expect(forkHistory([])).toBeUndefined();
});

it("bounds the transcript and keeps the latest text", () => {
  const history = forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old" + "x".repeat(30000) + "recent" } },
  ]);
  expect(history).not.toContain("old");
  expect(history).toContain("recent");
  expect(JSON.parse(history!).truncated).toBe(true);
});

it("does not split UTF-16 surrogate pairs at the truncation boundary", () => {
  const emojiHistory = forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "😀" + "a".repeat(23999) } },
  ]);
  const emojiParsed = JSON.parse(emojiHistory!);
  expect(emojiParsed).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "a".repeat(23999) }],
  });
  expect(emojiParsed.messages[0].text.isWellFormed()).toBe(true);

  const cjkHistory = forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "𠮷" + "中".repeat(23999) } },
  ]);
  const cjkParsed = JSON.parse(cjkHistory!);
  expect(cjkParsed).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "中".repeat(23999) }],
  });
  expect(cjkParsed.messages[0].text.isWellFormed()).toBe(true);
});

it("preserves or drops complete emojis cleanly at the 24000-unit boundary", () => {
  const preserved = JSON.parse(forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" + "😀" + "a".repeat(23998) } },
  ])!);
  expect(preserved).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "😀" + "a".repeat(23998) }],
  });
  expect(preserved.messages[0].text.length).toBe(24_000);
  expect(preserved.messages[0].text.isWellFormed()).toBe(true);

  const dropped = JSON.parse(forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "😀" + "a".repeat(24000) } },
  ])!);
  expect(dropped).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "a".repeat(24000) }],
  });
  expect(dropped.messages[0].text.length).toBe(24_000);
  expect(dropped.messages[0].text.isWellFormed()).toBe(true);
});

it("handles surrogate pairs safely across message and chunk boundaries", () => {
  // Dropping a split surrogate pair leaves 1 unused code unit, which must not
  // pull characters from an earlier message.
  const noOlderLeak = JSON.parse(forkHistory([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "older" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "😀" + "a".repeat(23999) } },
  ])!);
  expect(noOlderLeak).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "a".repeat(23999) }],
  });

  // When only 1 code unit remains and the prior message ends with a surrogate pair,
  // skip it without pushing an empty message or reaching even older messages.
  const remainingOne = JSON.parse(forkHistory([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "very-old" } },
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello😀" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a".repeat(23999) } },
  ])!);
  expect(remainingOne).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "a".repeat(23999) }],
  });

  // When 2 code units remain, the trailing emoji of the prior message fits intact.
  const remainingTwo = JSON.parse(forkHistory([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello😀" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a".repeat(23998) } },
  ])!);
  expect(remainingTwo).toEqual({
    truncated: true,
    messages: [
      { role: "user", text: "😀" },
      { role: "assistant", text: "a".repeat(23998) },
    ],
  });
  expect(remainingTwo.messages.every((m: { text: string }) => m.text.isWellFormed())).toBe(true);

  // Same-role chunks merge cleanly when the earlier chunk is truncated at a surrogate pair.
  const mergedChunks = JSON.parse(forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "😀b" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a".repeat(23998) } },
  ])!);
  expect(mergedChunks).toEqual({
    truncated: true,
    messages: [{ role: "assistant", text: "b" + "a".repeat(23998) }],
  });
  expect(mergedChunks.messages[0].text.isWellFormed()).toBe(true);

  // If the only assistant message cannot fit into the remaining 1 code unit,
  // no empty assistant message is created and forkHistory returns undefined.
  expect(forkHistory([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "😀" } },
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "a".repeat(23999) } },
  ])).toBeUndefined();
});

it("does not split multi-code-point grapheme clusters (ZWJ, flags, combining marks)", () => {
  for (const cluster of ["👨‍👩‍👧‍👦", "🇨🇳", "e\u0301"]) {
    const history = JSON.parse(forkHistory([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: cluster + "a".repeat(23999) } },
    ])!);
    expect(history).toEqual({
      truncated: true,
      messages: [{ role: "assistant", text: "a".repeat(23999) }],
    });
    expect(history.messages[0].text.isWellFormed()).toBe(true);
  }
});
