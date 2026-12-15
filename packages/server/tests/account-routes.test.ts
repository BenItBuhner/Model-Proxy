import { rmWithRetry, signupAndVerify } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createApp } from "../src/server/app.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-account-routes-${process.pid}-${Date.now()}`);

beforeEach(() => {
  process.env.CLIENT_API_KEY = "account-admin-key";
  setStorageRootForTests(root);
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.CLIENT_API_KEY;
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

describe("provider account routes", () => {
  test("pooled subscriptions are private to the person who attached them", async () => {
    const app = createApp();
    const owner = await signup(app, "owner@example.com", {
      authorization: "Bearer account-admin-key",
    });

    const settings = await app.request("/v1/admin/signup-settings", {
      method: "PUT",
      headers: jsonHeaders(owner),
      body: JSON.stringify({
        multi_user_enabled: true,
        invite_signup_enabled: true,
      }),
    });
    expect(settings.status).toBe(200);
    const inviteResponse = await app.request("/v1/admin/invites", {
      method: "POST",
      headers: jsonHeaders(owner),
      body: JSON.stringify({ email: "user@example.com" }),
    });
    const invite = (await inviteResponse.json()) as { token: string };
    const user = await signup(app, "user@example.com", {}, invite.token);

    const rejected = await app.request("/v1/accounts/claude/token", {
      method: "POST",
      headers: jsonHeaders(owner),
      body: JSON.stringify({ access_token: "sk-ant-api03-not-a-subscription-token" }),
    });
    expect(rejected.status).toBe(400);

    const secret = `sk-ant-oat01-${"x".repeat(40)}`;
    const created = await app.request("/v1/accounts/claude/token", {
      method: "POST",
      headers: jsonHeaders(owner),
      body: JSON.stringify({ label: "Claude", access_token: secret }),
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain(secret);
    const createdBody = JSON.parse(createdText) as {
      account: {
        id: string;
        family: string;
        plan: string | null;
        usage: unknown;
        can_use: boolean;
      };
    };
    expect(createdBody.account).toMatchObject({
      family: "claude",
      // Detected from Anthropic later, never taken from the request.
      plan: null,
      usage: null,
      can_use: true,
    });

    const listed = await app.request("/v1/accounts", { headers: { cookie: user } });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { accounts: Array<{ id: string }> };
    expect(listedBody.accounts.map((a) => a.id)).not.toContain(createdBody.account.id);

    const denied = await app.request(`/v1/accounts/${createdBody.account.id}`, {
      method: "DELETE",
      headers: { cookie: user },
    });
    expect(denied.status).toBe(403);

    const badPriority = await app.request(`/v1/accounts/${createdBody.account.id}`, {
      method: "PATCH",
      headers: jsonHeaders(owner),
      body: JSON.stringify({ priority: 1.5 }),
    });
    expect(badPriority.status).toBe(400);

    const patched = await app.request(`/v1/accounts/${createdBody.account.id}`, {
      method: "PATCH",
      headers: jsonHeaders(owner),
      body: JSON.stringify({ priority: 2 }),
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { account: Record<string, unknown> }).account).toMatchObject({
      priority: 2,
    });

    // Usage reads go to the provider; covered with a fake upstream in subscription-pool.test.ts.
    const usage = await app.request(`/v1/accounts/${createdBody.account.id}/usage`, {
      method: "POST",
      headers: { cookie: user, "content-type": "application/json" },
    });
    expect(usage.status).toBe(403);
  });
});

async function signup(
  app: ReturnType<typeof createApp>,
  email: string,
  extraHeaders: Record<string, string> = {},
  inviteToken?: string,
): Promise<string> {
  const response = await signupAndVerify(app, {
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({
      email,
      password: "correct-horse",
      invite_token: inviteToken,
    }),
  });
  // The owner signs up directly (201); invited users confirm their email (200).
  expect([200, 201]).toContain(response.status);
  return response.headers.get("set-cookie") ?? "";
}

function jsonHeaders(cookie: string): Record<string, string> {
  return { cookie, "content-type": "application/json" };
}
