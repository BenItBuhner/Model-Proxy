import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { createAdminRoutes } from "../src/server/routes/admin.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { rmWithRetry } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "mp-session-cookie-"));
const originalClientKey = process.env.CLIENT_API_KEY;
const originalSecureSetting = process.env.MODEL_PROXY_SECURE_COOKIES;
const app = createAdminRoutes();

beforeEach(() => {
  process.env.CLIENT_API_KEY = "session-cookie-test-key";
  delete process.env.MODEL_PROXY_SECURE_COOKIES;
  setStorageRootForTests(root);
});

afterAll(() => {
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  if (originalClientKey === undefined) delete process.env.CLIENT_API_KEY;
  else process.env.CLIENT_API_KEY = originalClientKey;
  if (originalSecureSetting === undefined) delete process.env.MODEL_PROXY_SECURE_COOKIES;
  else process.env.MODEL_PROXY_SECURE_COOKIES = originalSecureSetting;
  rmWithRetry(root, { recursive: true, force: true });
});

describe("session cookie Secure attribute", () => {
  test("local HTTP stays non-Secure even with a spoofed forwarded protocol", async () => {
    const cookie = await login("http://localhost:9876", { "x-forwarded-proto": "https" });
    expect(cookie).toContain("HttpOnly");
    expect(cookie).not.toMatch(/(?:^|;\s*)Secure(?:;|$)/i);
  });

  test("an actual HTTPS request issues a Secure cookie", async () => {
    expect(await login("https://proxy.example.com")).toMatch(/(?:^|;\s*)Secure(?:;|$)/i);
  });

  test("an explicit deployment setting supports TLS proxies and can be overridden safely", async () => {
    process.env.MODEL_PROXY_SECURE_COOKIES = "true";
    expect(await login("http://127.0.0.1:9876")).toMatch(/(?:^|;\s*)Secure(?:;|$)/i);

    process.env.MODEL_PROXY_SECURE_COOKIES = "false";
    expect(await login("https://proxy.example.com")).not.toMatch(/(?:^|;\s*)Secure(?:;|$)/i);
  });
});

async function login(base: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await app.request(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ api_key: "session-cookie-test-key" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie") ?? "";
}
