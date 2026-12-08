import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearGeminiSignatureCache,
  ensureGeminiToolCallSignatures,
  GEMINI_SIGNATURE_SKIP_SENTINEL,
  GeminiStreamSignatureRecorder,
  recordGeminiSignaturesFromResponse,
} from "../src/providers/gemini-thought-signatures.ts";

const tc = (id: string, sig?: string) => ({
  id,
  type: "function",
  function: { name: "f", arguments: "{}" },
  ...(sig ? { extra_content: { google: { thought_signature: sig } } } : {}),
});

interface SignedMessage {
  tool_calls: Array<{ extra_content: { google: { thought_signature: string } } }>;
}

describe("gemini thought signatures", () => {
  beforeEach(() => clearGeminiSignatureCache());

  test("re-attaches a remembered signature from a non-stream response", () => {
    recordGeminiSignaturesFromResponse({
      choices: [{ message: { tool_calls: [tc("a", "SIG_A")] } }],
    });
    const out = ensureGeminiToolCallSignatures([
      { role: "user", content: "hi" },
      { role: "assistant", content: null, tool_calls: [tc("a")] },
    ]) as SignedMessage[];
    expect(out[1].tool_calls[0].extra_content.google.thought_signature).toBe("SIG_A");
  });

  test("records streamed signature even when it arrives after the id", () => {
    const r = new GeminiStreamSignatureRecorder();
    r.observeSSE(
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "s1", function: { name: "f" } }] } }] })}\n\n`,
    );
    r.observeSSE(
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, extra_content: { google: { thought_signature: "SIG_S" } } }] } }] })}\n\n`,
    );
    const out = ensureGeminiToolCallSignatures([
      { role: "assistant", tool_calls: [tc("s1")] },
    ]) as SignedMessage[];
    expect(out[0].tool_calls[0].extra_content.google.thought_signature).toBe("SIG_S");
  });

  test("falls back to the skip sentinel and keeps existing signatures", () => {
    const out = ensureGeminiToolCallSignatures([
      { role: "assistant", tool_calls: [tc("x", "KEEP"), tc("unknown")] },
    ]) as SignedMessage[];
    expect(out[0].tool_calls[0].extra_content.google.thought_signature).toBe("KEEP");
    expect(out[0].tool_calls[1].extra_content.google.thought_signature).toBe(
      GEMINI_SIGNATURE_SKIP_SENTINEL,
    );
  });

  test("leaves messages without tool calls untouched", () => {
    const msgs = [
      { role: "assistant", content: "x" },
      { role: "tool", tool_call_id: "a", content: "y" },
    ];
    const out = ensureGeminiToolCallSignatures(msgs);
    expect(out[0]).toBe(msgs[0]);
    expect(out[1]).toBe(msgs[1]);
  });
});
