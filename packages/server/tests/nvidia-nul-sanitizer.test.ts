import { describe, expect, test } from "bun:test";
import {
  providerRejectsNulCharacters,
  stripNulCharacters,
} from "../src/providers/nul-sanitizer.ts";

describe("NUL sanitizer for NVIDIA NIM", () => {
  test("removes U+0000 from nested strings (UTF-16 tool output)", () => {
    const input = {
      model: "thinkingmachines/inkling-2-small",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "shell", arguments: "{}" } },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call-1",
          content: " \u0000N\u0000A\u0000M\u0000E\u0000\r\u0000\n\u0000",
        },
      ],
    };
    const out = stripNulCharacters(input);
    expect(JSON.stringify(out)).not.toContain("\\u0000");
    expect((out.messages[2] as { content: string }).content).toBe(" NAME\r\n");
    // untouched branches keep identity
    expect(out.messages[0]).toBe(input.messages[0]);
  });

  test("returns the same object when there is nothing to strip", () => {
    const input = { messages: [{ role: "user", content: "plain" }] };
    expect(stripNulCharacters(input)).toBe(input);
  });

  test("only NVIDIA providers are sanitized", () => {
    expect(providerRejectsNulCharacters("nvidia")).toBe(true);
    expect(providerRejectsNulCharacters("openrouter")).toBe(false);
    expect(providerRejectsNulCharacters("groq")).toBe(false);
  });
});
