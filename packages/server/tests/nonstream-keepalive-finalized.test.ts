import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { respondNonStreamWithKeepalive } from "../src/server/routes/openai.ts";

describe("respondNonStreamWithKeepalive after the context is finalized", () => {
  test("late c.json (without touching headers) is delivered after the whitespace drip", async () => {
    const app = new Hono();
    // Any middleware makes Hono compose set c.res (=> c.finalized) when the
    // handler returns, which is the production path.
    app.use("*", async (_c, next) => {
      await next();
    });
    app.get("/x", (c) =>
      respondNonStreamWithKeepalive(
        async () => {
          await new Promise((r) => setTimeout(r, 60));
          if (!c.finalized) c.header("x-late", "1");
          return c.json({ ok: true, choices: [{ message: { content: "pong" } }] });
        },
        true,
        {},
        10,
      ),
    );
    const res = await app.request("/x");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-nonstream-keepalive")).toBe("1");
    const text = await res.text();
    expect(text.length).toBeGreaterThan(text.trim().length); // whitespace drip
    expect(JSON.parse(text)).toEqual({ ok: true, choices: [{ message: { content: "pong" } }] });
  });
});
