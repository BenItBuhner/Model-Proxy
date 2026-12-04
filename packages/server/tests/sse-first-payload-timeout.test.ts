import { describe, expect, test } from "bun:test";
import { readSSELines } from "../src/providers/openai-provider.ts";

function stalledAfter(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      // never close: simulates an upstream that stalls
    },
  });
}

describe("readSSELines first-payload timeout", () => {
  test("headers-only stall fails fast with first-token timeout", async () => {
    const t0 = Date.now();
    const lines: string[] = [];
    let err: unknown;
    try {
      for await (const l of readSSELines(stalledAfter([": keep-alive\n\n"]), 5_000, 150))
        lines.push(l);
    } catch (e) {
      err = e;
    }
    expect(String(err)).toContain("no first token");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  test("after first payload, inactivity window applies", async () => {
    const t0 = Date.now();
    let err: unknown;
    const got: string[] = [];
    try {
      for await (const l of readSSELines(stalledAfter(['data: {"x":1}\n\n']), 400, 100))
        got.push(l);
    } catch (e) {
      err = e;
    }
    expect(got[0]).toBe('data: {"x":1}');
    expect(String(err)).toContain("stalled");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
  });
});
