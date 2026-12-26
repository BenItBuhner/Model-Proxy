import { describe, expect, test } from "bun:test";
import {
  respondNonStreamWithKeepalive,
  wantsNonStreamKeepalive,
} from "../src/server/routes/openai.ts";

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const later = <T>(ms: number, v: () => T) => new Promise<T>((r) => setTimeout(() => r(v()), ms));

describe("non-stream keepalive", () => {
  test("fast responses pass through untouched (real status)", async () => {
    const res = await respondNonStreamWithKeepalive(
      async () => json({ error: { message: "nope" } }, 404),
      true,
      {},
      200,
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Nonstream-Keepalive")).toBeNull();
  });
  test("disabled: never wraps even if slow", async () => {
    const res = await respondNonStreamWithKeepalive(
      () => later(150, () => json({ ok: 1 })),
      false,
      {},
      20,
    );
    expect(res.headers.get("X-Nonstream-Keepalive")).toBeNull();
  });
  test("slow success: early 200 JSON headers, whitespace drip, then parseable body", async () => {
    const t0 = Date.now();
    const res = await respondNonStreamWithKeepalive(
      () => later(260, () => json({ id: "x", choices: [{ message: { content: "hi" } }] })),
      true,
      { "X-Ctx": "1" },
      50,
    );
    expect(Date.now() - t0).toBeLessThan(200);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("X-Ctx")).toBe("1");
    const text = await res.text();
    expect(text.length - text.trimStart().length).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(text).choices[0].message.content).toBe("hi");
  });
  test("slow upstream error after headers -> OpenAI error JSON with real status", async () => {
    const res = await respondNonStreamWithKeepalive(
      () =>
        later(120, () =>
          json({ error: { message: "kimi down", type: "service_unavailable" } }, 503),
        ),
      true,
      {},
      30,
    );
    const body = JSON.parse(await res.text());
    expect(res.status).toBe(200);
    expect(body.error.message).toBe("kimi down");
    expect(body.error.status).toBe(503);
  });
  test("slow thrown error -> internal_server_error JSON", async () => {
    const res = await respondNonStreamWithKeepalive(
      () => new Promise<Response>((_, rej) => setTimeout(() => rej(new Error("boom")), 80)),
      true,
      {},
      20,
    );
    const body = JSON.parse(await res.text());
    expect(body.error.message).toContain("boom");
  });
  test("off by default and explicitly configurable per model", () => {
    const base = {
      logical_name: "m",
      model_routings: [{ provider: "fake-openai", model: "k" }],
    } as unknown as Parameters<typeof wantsNonStreamKeepalive>[0];
    expect(wantsNonStreamKeepalive(base)).toBe(false);
    expect(wantsNonStreamKeepalive({ ...base, nonstream_keepalive: false })).toBe(false);
    expect(wantsNonStreamKeepalive({ ...base, nonstream_keepalive: true })).toBe(true);
  });
});
