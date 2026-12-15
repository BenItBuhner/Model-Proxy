import { describe, expect, test } from "bun:test";
import { readSSELines } from "../src/providers/openai-provider.ts";
import { ProviderTimeoutError } from "../src/providers/errors.ts";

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

describe("readSSELines independent first-token vs mid-stream idle windows", () => {
  test("first-token budget longer than idle window is honored before the first payload", async () => {
    const t0 = Date.now();
    let err: unknown;
    try {
      // idle 100 ms, first-token 500 ms: old code capped the pre-payload wait at the idle window.
      for await (const _ of readSSELines(stalledAfter([": keep-alive\n\n"]), 100, 500)) {
        /* drain */
      }
    } catch (e) {
      err = e;
    }
    const elapsed = Date.now() - t0;
    expect(err).toBeInstanceOf(ProviderTimeoutError);
    expect((err as ProviderTimeoutError).stallPhase).toBe("first_token");
    expect(String(err)).toContain("no first token");
    expect(elapsed).toBeGreaterThanOrEqual(450);
  });

  test("after the first payload only the idle window applies, and the phase is mid_stream", async () => {
    const t0 = Date.now();
    let err: unknown;
    const got: string[] = [];
    try {
      for await (const l of readSSELines(stalledAfter(['data: {"x":1}\n\n']), 200, 5_000))
        got.push(l);
    } catch (e) {
      err = e;
    }
    expect(got[0]).toBe('data: {"x":1}');
    expect((err as ProviderTimeoutError).stallPhase).toBe("mid_stream");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});
