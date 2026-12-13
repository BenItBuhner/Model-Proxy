import { describe, expect, test } from "bun:test";

import {
  extractAllFunctionCalls,
  extractAssistantText,
  extractFunctionCalls,
  extractProgressToolCalls,
  extractReasoningSummaries,
  extractReasoningSummary,
  innerErrorReason,
  interpretWorkerResult,
  PrismError,
  type PrismErrorCode,
} from "../src/providers/prism/envelope.ts";
import {
  assistantContentFingerprint,
  collapseForFreshConversation,
  collapseForResumedTurn,
  compactItemsToBudget,
  contentToText,
  indexOfAssistantToolCall,
  indexOfLastAssistantText,
  mapChatMessagesToPrismInput,
  messagesContainToolResults,
  RESUME_DELTA_FINAL_MARKER,
  RESUME_DELTA_HEADER,
  serializedInputBytes,
  textMessage,
  toolResultIdsNewestFirst,
  TRANSCRIPT_FINAL_MARKER,
  TRANSCRIPT_HEADER,
  truncateMiddle,
  utf8Length,
  type PrismInputItem,
} from "../src/providers/prism/message-mapping.ts";

describe("resumed-turn delta helpers", () => {
  const LOOP = [
    { role: "system", content: "You are OpenCode." },
    { role: "user", content: "OBJECTIVE_1" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_a", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "call_a", content: "ra" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_b", type: "function", function: { name: "bash", arguments: "{}" } },
        { id: "call_c", type: "function", function: { name: "glob", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_b", content: "rb" },
    { role: "tool", tool_call_id: "call_c", content: "rc" },
    { role: "user", content: "and now?" },
  ];

  test("tool result ids newest first; anchor is the assistant message that requested the call", () => {
    expect(toolResultIdsNewestFirst(LOOP)).toEqual(["call_c", "call_b", "call_a"]);
    expect(indexOfAssistantToolCall(LOOP, "call_c")).toBe(4);
    expect(indexOfAssistantToolCall(LOOP, "call_a")).toBe(2);
    expect(indexOfAssistantToolCall(LOOP, "nope")).toBe(-1);
  });

  test("last assistant text is found only when it is a plain reply (not tool_calls) and not the final message", () => {
    expect(indexOfLastAssistantText(LOOP)).toBe(-1); // newest assistant has tool_calls
    const chat = [
      { role: "user", content: "a" },
      { role: "assistant", content: "b b b b b b" },
      { role: "user", content: "c" },
    ];
    expect(indexOfLastAssistantText(chat)).toBe(1);
    expect(indexOfLastAssistantText(chat.slice(0, 2))).toBe(-1);
  });

  test("assistant fingerprint is stable on whitespace, undefined for tiny/empty content", () => {
    expect(assistantContentFingerprint("The answer is 42.")).toBe(
      assistantContentFingerprint("  The answer is 42.\n"),
    );
    expect(assistantContentFingerprint("The answer is 42.")).not.toBe(
      assistantContentFingerprint("The answer is 43."),
    );
    expect(assistantContentFingerprint("ok")).toBeUndefined();
    expect(assistantContentFingerprint(null)).toBeUndefined();
    expect(assistantContentFingerprint([{ type: "text", text: "The answer is 42." }])).toBe(
      assistantContentFingerprint("The answer is 42."),
    );
  });

  test("collapseForResumedTurn: single new item passes through; several become one labelled block", () => {
    const single = collapseForResumedTurn([
      textMessage("system", "s"),
      textMessage("user", "only"),
    ]);
    expect(single.map((item) => item.role)).toEqual(["system", "user"]);
    expect(single[1]!.content[0]!.text).toBe("only");

    const delta = mapChatMessagesToPrismInput(LOOP.slice(5)); // rb, rc (merged), "and now?"
    const out = collapseForResumedTurn([textMessage("system", "reminder"), ...delta]);
    expect(out.map((item) => item.role)).toEqual(["system", "user"]);
    const text = out[1]!.content[0]!.text;
    expect(text.startsWith(RESUME_DELTA_HEADER)).toBe(true);
    expect(text).toContain("[Tool result for call_b]\nrb");
    expect(text).toContain("[Tool result for call_c]\nrc");
    expect(text).toContain(`${RESUME_DELTA_FINAL_MARKER}\n=== user ===\nand now?`);
    expect(text.split(RESUME_DELTA_FINAL_MARKER)).toHaveLength(2);
    expect(text).not.toContain(TRANSCRIPT_HEADER);
  });
});

describe("contentToText", () => {
  test("strings, parts, and image placeholders", () => {
    expect(contentToText("hi")).toBe("hi");
    expect(contentToText(null)).toBe("");
    expect(
      contentToText([{ type: "text", text: "a" }, { type: "input_text", text: "b" }, "c"]),
    ).toBe("abc");
    expect(contentToText([{ type: "image_url", image_url: { url: "data:..." } }])).toContain(
      "[image content omitted",
    );
  });
});

describe("mapChatMessagesToPrismInput", () => {
  test("simple conversation keeps roles and uses input_text parts", () => {
    const items = mapChatMessagesToPrismInput([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "developer", content: "dev" },
    ]);
    expect(items.map((item) => item.role)).toEqual(["system", "user", "assistant", "system"]);
    for (const item of items) {
      expect(item.type).toBe("message");
      expect(item.content[0]?.type).toBe("input_text");
    }
    expect(items[3]?.content[0]?.text).toBe("dev");
  });

  test("assistant tool_calls and tool results are replayed as text the model can follow", () => {
    const items = mapChatMessagesToPrismInput([
      { role: "user", content: "write hi to a.txt" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "write", arguments: '{"path":"a.txt","contents":"hi"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "write", content: "wrote ok" },
    ]);
    expect(items).toHaveLength(3);
    expect(items[1]?.role).toBe("assistant");
    const assistantText = items[1]?.content[0]?.text ?? "";
    expect(assistantText).toContain("requested client tool calls");
    expect(assistantText).toContain('"name":"write"');
    expect(assistantText).toContain('"path":"a.txt"');
    expect(assistantText).toContain("Continue the agent loop");

    expect(items[2]?.role).toBe("user");
    const toolText = items[2]?.content[0]?.text ?? "";
    expect(toolText.startsWith("[Tool result for call_1 / write]")).toBe(true);
    expect(toolText).toContain("wrote ok");
    expect(toolText).toContain("already executed");
  });

  test("consecutive tool results are merged into ONE user item (Prism only shows the last of back-to-back user items)", () => {
    const items = mapChatMessagesToPrismInput([
      { role: "user", content: "call foo and bar" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_f", type: "function", function: { name: "foo", arguments: '{"x":7}' } },
          { id: "call_b", type: "function", function: { name: "bar", arguments: '{"s":"hello"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_f", name: "foo", content: "FOO_RESULT=49" },
      { role: "tool", tool_call_id: "call_b", name: "bar", content: "BAR_RESULT=hello-echoed" },
      { role: "user", content: "now summarize" },
    ]);
    expect(items.map((item) => item.role)).toEqual(["user", "assistant", "user", "user"]);
    const merged = items[2]?.content[0]?.text ?? "";
    expect(merged).toContain("[Tool result for call_f / foo]\nFOO_RESULT=49");
    expect(merged).toContain("[Tool result for call_b / bar]\nBAR_RESULT=hello-echoed");
    expect(items[3]?.content[0]?.text).toBe("now summarize");
  });

  test("assistant text alongside tool_calls is preserved; malformed args become an empty object", () => {
    const items = mapChatMessagesToPrismInput([
      {
        role: "assistant",
        content: "Calling tool",
        tool_calls: [
          { id: "call_2", type: "function", function: { name: "f", arguments: "{oops" } },
        ],
      },
    ]);
    const text = items[0]?.content[0]?.text ?? "";
    expect(text.startsWith("Calling tool")).toBe(true);
    expect(text).toContain('"arguments":{}');
  });

  test("legacy function role and multipart tool output", () => {
    const items = mapChatMessagesToPrismInput([
      {
        role: "function",
        name: "lookup",
        tool_call_id: "c9",
        content: [{ type: "text", text: "result-ok" }],
      },
      42,
      { role: "weird", content: "x" },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]?.role).toBe("user");
    expect(items[0]?.content[0]?.text).toContain("[Tool result for c9 / lookup]");
    expect(items[0]?.content[0]?.text).toContain("result-ok");
    expect(items[1]?.role).toBe("user");
  });

  test("lean transcripts: the agent-loop boilerplate is spelled out once, later blocks are compact, content is intact", () => {
    const items = mapChatMessagesToPrismInput([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "read", arguments: '{"filePath":"/a"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", name: "read", content: "A_CONTENT" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c2", type: "function", function: { name: "grep", arguments: '{"pattern":"x"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c2", name: "grep", content: "B_CONTENT" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c3", type: "function", function: { name: "list", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c3", name: "list", content: "C_CONTENT" },
    ]);
    const texts = items.map((item) => item.content[0]?.text ?? "");
    // First assistant tool-call block explains the loop; the rest are compact.
    expect(texts[1]).toContain("Continue the agent loop");
    expect(texts[3]).not.toContain("Continue the agent loop");
    expect(texts[5]).not.toContain("Continue the agent loop");
    expect(texts[3]).toContain("[Requested client tool calls; results follow.]");
    // First tool result carries the trailer; later ones are label + output only.
    expect(texts[2]).toContain("already executed");
    expect(texts[4]).not.toContain("already executed");
    expect(texts[4]).toBe("[Tool result for c2 / grep]\nB_CONTENT");
    expect(texts[6]).toBe("[Tool result for c3 / list]\nC_CONTENT");
    // Nothing semantic was lost.
    for (const needle of [
      '"name":"read"',
      '"name":"grep"',
      '"name":"list"',
      "A_CONTENT",
      "B_CONTENT",
      "C_CONTENT",
    ]) {
      expect(texts.join("\n")).toContain(needle);
    }
    // Compact blocks are materially shorter than the verbose ones.
    expect(texts[3]!.length).toBeLessThan(texts[1]!.length - 150);
  });

  test("messagesContainToolResults", () => {
    expect(messagesContainToolResults([{ role: "user", content: "x" }])).toBe(false);
    expect(messagesContainToolResults([{ role: "tool", tool_call_id: "c", content: "r" }])).toBe(
      true,
    );
  });
});

describe("collapseForFreshConversation (Prism keeps system + LAST user item only)", () => {
  test("single-turn requests pass through unchanged", () => {
    const items = [textMessage("system", "sys"), textMessage("user", "hello")];
    expect(collapseForFreshConversation(items)).toEqual(items);
    expect(collapseForFreshConversation([textMessage("user", "solo")])).toEqual([
      textMessage("user", "solo"),
    ]);
    expect(collapseForFreshConversation([])).toEqual([]);
  });

  test("multi-turn history becomes ONE user transcript, in order, with the final message marked", () => {
    const items = mapChatMessagesToPrismInput([
      { role: "system", content: "client tool prompt" },
      { role: "user", content: "OBJECTIVE_ABC do the thing" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "remember", arguments: '{"note":"a"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", name: "remember", content: "STORED:a" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c2", type: "function", function: { name: "echo", arguments: '{"text":"b"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c2", name: "echo", content: "ECHO:b" },
      { role: "user", content: "STOP. Final answer now." },
    ]);
    const out = collapseForFreshConversation(items);
    expect(out.map((item) => item.role)).toEqual(["system", "user"]);
    expect(out[0]?.content[0]?.text).toBe("client tool prompt");
    const t = out[1]!.content[0]!.text;
    expect(t.startsWith(TRANSCRIPT_HEADER)).toBe(true);
    const order = [
      "OBJECTIVE_ABC do the thing",
      '"name":"remember"',
      "[Tool result for c1 / remember]\nSTORED:a",
      '"name":"echo"',
      "[Tool result for c2 / echo]\nECHO:b",
      `${TRANSCRIPT_FINAL_MARKER}\n=== user ===\nSTOP. Final answer now.`,
    ];
    let cursor = -1;
    for (const needle of order) {
      const idx = t.indexOf(needle);
      expect(idx).toBeGreaterThan(cursor);
      cursor = idx;
    }
    // Exactly one final marker, and it is the last block.
    expect(t.split(TRANSCRIPT_FINAL_MARKER)).toHaveLength(2);
    expect(t.trimEnd().endsWith("STOP. Final answer now.")).toBe(true);
  });

  test("multiple system items merge into one; empty blocks are labelled", () => {
    const out = collapseForFreshConversation([
      textMessage("system", "A"),
      textMessage("user", "u1"),
      textMessage("system", "B"),
      textMessage("assistant", ""),
      textMessage("user", "u2"),
    ]);
    expect(out.map((item) => item.role)).toEqual(["system", "user"]);
    expect(out[0]?.content[0]?.text).toBe("A\n\nB");
    expect(out[1]?.content[0]?.text).toContain("=== assistant ===\n(empty)");
  });
});

describe("compactItemsToBudget (crixet ~128 KB transport cliff)", () => {
  const objective = "OBJECTIVE_ZK9Q1: refactor the billing module and report every file touched.";
  const finalMsg = "Now summarise what you changed, quoting the objective token.";
  const bigTool = (i: number): PrismInputItem =>
    textMessage(
      "user",
      `[Tool result for call_${i} / read]\n${"line of file content ".repeat(600)}END_${i}`,
    );
  const assistantCall = (i: number): PrismInputItem =>
    textMessage(
      "assistant",
      `[Requested client tool calls; results follow.]\n{"tool_calls":[{"id":"call_${i}","name":"read","arguments":{"path":"f${i}.ts"}}],"content":null}`,
    );
  const session = (rounds: number): PrismInputItem[] => {
    const items: PrismInputItem[] = [
      textMessage("system", "You are a coding agent."),
      textMessage("user", objective),
    ];
    for (let i = 0; i < rounds; i += 1) items.push(assistantCall(i), bigTool(i));
    items.push(textMessage("user", finalMsg));
    return items;
  };
  const measureCollapsed = (items: PrismInputItem[]): number =>
    serializedInputBytes(collapseForFreshConversation(items));

  test("under budget: items untouched, report says not compacted", () => {
    const items = session(2);
    const { items: out, report } = compactItemsToBudget(items, 10_000_000, measureCollapsed);
    expect(out).toBe(items);
    expect(report.compacted).toBe(false);
    expect(report.afterBytes).toBe(report.beforeBytes);
  });

  test("a long tool loop is trimmed under budget with objective + final message + newest results intact", () => {
    const items = session(30); // ~380 KB collapsed — well past the live cliff
    const before = measureCollapsed(items);
    expect(before).toBeGreaterThan(300_000);
    const budget = 100_000;
    const { items: out, report } = compactItemsToBudget(items, budget, measureCollapsed);
    expect(report.compacted).toBe(true);
    expect(report.afterBytes).toBeLessThanOrEqual(budget);
    expect(measureCollapsed(out)).toBe(report.afterBytes);
    const wire = collapseForFreshConversation(out);
    expect(wire).toHaveLength(2);
    const transcript = wire[1]!.content[0]!.text;
    // Continuity anchors survive verbatim.
    expect(transcript).toContain(objective);
    expect(transcript).toContain(`${TRANSCRIPT_FINAL_MARKER}\n=== user ===\n${finalMsg}`);
    // The newest round is still readable end-to-end (its terminal marker is inside the kept tail).
    expect(transcript).toContain("END_29");
    // Something was elided and the model is told so.
    expect(transcript).toMatch(/elided by the proxy to fit the upstream transport limit/);
    expect(report.truncatedBlocks + report.droppedBlocks).toBeGreaterThan(0);
    // Order preserved: objective first, final last.
    expect(transcript.indexOf(objective)).toBeLessThan(transcript.indexOf(finalMsg));
  });

  test("truncation caps middle blocks before ever touching the first or last item", () => {
    const items = session(6);
    const budget = measureCollapsed(items) - 5_000; // needs a modest trim only
    const { items: out, report } = compactItemsToBudget(items, budget, measureCollapsed);
    expect(report.compacted).toBe(true);
    expect(report.afterBytes).toBeLessThanOrEqual(budget);
    expect(report.droppedBlocks).toBe(0);
    const rest = out.filter((item) => item.role !== "system");
    expect(rest[0]!.content[0]!.text).toBe(objective);
    expect(rest[rest.length - 1]!.content[0]!.text).toBe(finalMsg);
    expect(out[0]!.content[0]!.text).toBe("You are a coding agent.");
  });

  test("whole-block elision keeps the newest middle blocks and inserts one placeholder", () => {
    const items = session(40);
    const { items: out, report } = compactItemsToBudget(items, 40_000, measureCollapsed);
    expect(report.afterBytes).toBeLessThanOrEqual(40_000);
    expect(report.droppedBlocks).toBeGreaterThan(0);
    const texts = out.map((item) => item.content[0]!.text);
    expect(
      texts.filter(
        (t) => t.startsWith("[… ") && t.includes("earlier conversation block(s) elided"),
      ),
    ).toHaveLength(1);
    expect(texts.some((t) => t.includes("END_39"))).toBe(true);
    expect(texts[1]).toBe(objective);
  });

  test("single huge final message: last-resort head/tail truncation, never throws", () => {
    const items = [
      textMessage("system", "sys"),
      textMessage("user", "first"),
      textMessage("user", "Z".repeat(500_000)),
    ];
    const { items: out, report } = compactItemsToBudget(items, 50_000, measureCollapsed);
    expect(report.compacted).toBe(true);
    expect(report.afterBytes).toBeLessThanOrEqual(50_000);
    const last = out[out.length - 1]!.content[0]!.text;
    expect(last.startsWith("Z")).toBe(true);
    expect(last.endsWith("Z")).toBe(true);
    expect(last).toContain("chars elided by the proxy");
    // Budget-aware: keeps nearly the whole budget, not a fixed stump.
    expect(report.afterBytes).toBeGreaterThan(45_000);
  });

  test("a single oversized user message (no history) is trimmed to fit, keeping head and tail", () => {
    const items = [textMessage("user", "Reply with only: PONG\n" + "y".repeat(140_000))];
    const { items: out, report } = compactItemsToBudget(items, 100_000, measureCollapsed);
    expect(report.compacted).toBe(true);
    expect(report.afterBytes).toBeLessThanOrEqual(100_000);
    expect(report.afterBytes).toBeGreaterThan(95_000);
    expect(out).toHaveLength(1);
    expect(out[0]!.content[0]!.text.startsWith("Reply with only: PONG")).toBe(true);
  });

  test("measures the REAL wire shape: resumed (non-collapsed) items use the plain serializer", () => {
    const items = session(20);
    const plain = compactItemsToBudget(items, 60_000);
    expect(plain.report.afterBytes).toBeLessThanOrEqual(60_000);
    expect(serializedInputBytes(plain.items)).toBe(plain.report.afterBytes);
  });

  test("utf8Length counts bytes, not UTF-16 units", () => {
    expect(utf8Length("abc")).toBe(3);
    expect(utf8Length("→")).toBe(3);
    expect(utf8Length("😀")).toBe(4);
    expect(truncateMiddle("short", 10, 10)).toBe("short");
  });
});

describe("Prism envelope parsing", () => {
  const envelope = {
    status: "completed",
    request_id: "req_1",
    conversation_id: "conv_1",
    response: {
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
        {
          type: "function_call",
          call_id: "call_x",
          name: "exec_command",
          arguments: '{"cmd":"ls"}',
        },
        {
          type: "function_call",
          call_id: "call_y",
          name: "exec_command",
          arguments: { cmd: "pwd" },
        },
      ],
    },
  };

  test("extracts text and function calls (stringifying object arguments)", () => {
    expect(extractAssistantText(envelope)).toBe("hi");
    const calls = extractFunctionCalls(envelope);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.arguments).toBe('{"cmd":"pwd"}');
  });

  test("merges progress tool calls not already present", () => {
    const pending = {
      status: "pending",
      response: {
        output: [
          { type: "function_call", call_id: "call_x", name: "exec_command", arguments: "{}" },
        ],
      },
      codex_live_progress: {
        toolCalls: [
          { call_id: "call_x", name: "exec_command", arguments_preview: "{}" },
          { call_id: "call_p", name: "exec_command", arguments_preview: '{"cmd":"ls"}' },
        ],
      },
    };
    expect(extractProgressToolCalls(pending)).toHaveLength(2);
    expect(extractAllFunctionCalls(pending).map((call) => call.call_id)).toEqual([
      "call_x",
      "call_p",
    ]);
  });

  test("extracts reasoning summary_text and ignores encrypted-only chain of thought", () => {
    const withReasoning = {
      status: "completed",
      response: {
        output: [
          {
            type: "reasoning",
            id: "rs_1",
            summary: [
              { type: "summary_text", text: "Checked the file list." },
              { type: "summary_text", text: "Nothing matched." },
            ],
            encrypted_content: "ciphertext-not-for-clients",
          },
          { type: "reasoning", id: "rs_enc", encrypted_content: "only-secret" },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "No matches." }],
          },
        ],
      },
    };
    expect(extractAssistantText(withReasoning)).toBe("No matches.");
    expect(extractReasoningSummaries(withReasoning)).toEqual([
      "Checked the file list.",
      "Nothing matched.",
    ]);
    expect(extractReasoningSummary(withReasoning)).toBe(
      "Checked the file list.\n\nNothing matched.",
    );
    expect(extractReasoningSummary(withReasoning)).not.toContain("ciphertext");
    expect(extractReasoningSummary(withReasoning)).not.toContain("only-secret");
  });

  test("uses end-of-turn reasoningSummaries only when output has no summary text", () => {
    const envelope = {
      status: "completed",
      response: {
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
        ],
      },
      codex_live_progress: {
        reasoningSummaries: [{ text: "live summary" }, { text: "" }, { encrypted_content: "nope" }],
      },
    };
    expect(extractReasoningSummary(envelope)).toBe("live summary");
    const both = {
      status: "completed",
      response: {
        output: [
          { type: "reasoning", summary: [{ type: "summary_text", text: "final summary" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
        ],
      },
      codex_live_progress: { reasoningSummaries: [{ text: "live summary" }] },
    };
    expect(extractReasoningSummary(both)).toBe("final summary");
  });

  test("falls back to top-level text fields and handles empty envelopes", () => {
    expect(extractAssistantText({ response: { output_text: "fallback" } })).toBe("fallback");
    expect(extractAssistantText({})).toBe("");
    expect(extractFunctionCalls(undefined)).toEqual([]);
  });

  test("innerErrorReason finds sandbox_reconnecting in payload/error shapes", () => {
    expect(
      innerErrorReason({
        response: { status: "error", payload: { reason: "sandbox_reconnecting" } },
      }),
    ).toBe("sandbox_reconnecting");
    expect(innerErrorReason({ response: { error: { code: "rate_limited" } } })).toBe(
      "rate_limited",
    );
    expect(innerErrorReason({ response: { status: "error" } })).toBe("error");
    expect(innerErrorReason({ response: { output: [{ type: "error", reason: "boom" }] } })).toBe(
      "boom",
    );
    expect(innerErrorReason(envelope)).toBeUndefined();
  });
});

describe("interpretWorkerResult", () => {
  const completion = {
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "PONG" }, finish_reason: "stop" }],
  };

  test("accepts {ok:true, envelope}, raw envelopes, and wrapped completions", () => {
    const wrapped = interpretWorkerResult({
      ok: true,
      envelope: { status: "completed", response: { output: [] } },
    });
    expect(wrapped.kind).toBe("envelope");
    const raw = interpretWorkerResult({
      status: "completed",
      request_id: "r",
      response: { output: [] },
    });
    expect(raw.kind).toBe("envelope");
    const outputOnly = interpretWorkerResult({
      output: [{ type: "message", content: [{ type: "output_text", text: "x" }] }],
    });
    expect(outputOnly.kind).toBe("envelope");
    if (outputOnly.kind === "envelope") expect(extractAssistantText(outputOnly.envelope)).toBe("x");
    expect(interpretWorkerResult(completion).kind).toBe("completion");
    expect(interpretWorkerResult({ ok: true, response: completion }).kind).toBe("completion");
  });

  test("maps worker errors to PrismError codes and statuses", () => {
    const expectError = (input: unknown, code: PrismErrorCode, status: number) => {
      try {
        interpretWorkerResult(input);
        throw new Error("expected PrismError");
      } catch (err) {
        expect(err).toBeInstanceOf(PrismError);
        const prismErr = err as PrismError;
        expect(prismErr.code).toBe(code);
        expect(prismErr.status).toBe(status);
        const body = JSON.parse(prismErr.body ?? "{}") as {
          error: { code: string; message: string };
        };
        expect(body.error.code).toBe(code);
      }
    };
    expectError(
      { ok: false, error: { message: "reconnecting", code: "sandbox_reconnecting" } },
      "sandbox_reconnecting",
      503,
    );
    expectError(
      { ok: false, error: { message: "Prism start HTTP 401", status: 401 } },
      "prism_session_expired",
      401,
    );
    // Inner 403 classified as a usage cap by the worker → distinct 429, not a
    // misleading "sign in again" 401.
    expectError(
      {
        ok: false,
        error: {
          message: "We've had to limit AI use, temporarily",
          code: "prism_usage_limited",
          status: 403,
        },
      },
      "prism_usage_limited",
      429,
    );
    expectError(
      { ok: false, error: { message: "Worker job deadline exceeded", code: "deadline_exceeded" } },
      "prism_job_timeout",
      504,
    );
    expectError({ ok: false, error: "boom" }, "prism_worker_error", 502);
    expectError({ error: { message: "implicit failure" } }, "prism_worker_error", 502);
    expectError("nope", "prism_bad_envelope", 502);
    expectError({ unrelated: true }, "prism_bad_envelope", 502);
  });

  test("completed envelope carrying an inner sandbox_reconnecting error is a 503", () => {
    try {
      interpretWorkerResult({
        status: "completed",
        response: {
          status: "error",
          payload: { reason: "sandbox_reconnecting", message: "Reconnecting to sandbox..." },
        },
      });
      throw new Error("expected PrismError");
    } catch (err) {
      expect((err as PrismError).code).toBe("sandbox_reconnecting");
      expect((err as PrismError).status).toBe(503);
    }
  });
});
