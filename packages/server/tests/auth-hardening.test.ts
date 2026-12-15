import { rmWithRetry } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  allowAccountMail,
  announceOwnerSetup,
  loginRetryAfter,
  recordLoginFailure,
  resetLoginThrottleForTests,
} from "../src/auth/account-flows.ts";
import { setMailSenderForTests, type MailMessage } from "../src/auth/mailer.ts";
import { AnthropicProvider } from "../src/providers/anthropic-provider.ts";
import type { ProviderCallContext } from "../src/providers/base.ts";
import { ClaudeSubscriptionProvider } from "../src/providers/claude-subscription-provider.ts";
import { createApp } from "../src/server/app.ts";
import { clientAddress } from "../src/server/auth.ts";
import { createUser } from "../src/storage/identity-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-auth-hardening-${process.pid}-${Date.now()}`);
let mail: MailMessage[] = [];
const quiet = console.log;

beforeEach(() => {
  delete process.env.CLIENT_API_KEY;
  delete process.env.SMTP_URL;
  delete process.env.MODEL_PROXY_PUBLIC_URL;
  delete process.env.MODEL_PROXY_ANTHROPIC_PREMIUM;
  process.env.MODEL_PROXY_AUTH = "on";
  process.env.MODEL_PROXY_PUBLIC_URL = "http://127.0.0.1:9876";
  setStorageRootForTests(root);
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
  resetLoginThrottleForTests();
  mail = [];
  setMailSenderForTests(async (message) => {
    mail.push(message);
  });
  console.log = () => undefined;
});

afterEach(() => {
  console.log = quiet;
  setMailSenderForTests(undefined);
  delete process.env.MODEL_PROXY_AUTH;
  delete process.env.MODEL_PROXY_PUBLIC_URL;
  delete process.env.MODEL_PROXY_ANTHROPIC_PREMIUM;
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

function post(app: ReturnType<typeof createApp>, path: string, body: unknown, cookie = "") {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

async function login(app: ReturnType<typeof createApp>, email: string, password: string) {
  const res = await post(app, "/v1/auth/login", { email, password });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie") ?? "";
}

describe("owner setup code", () => {
  test("a taken email does not spend the one-time setup code", async () => {
    const app = createApp();
    createUser({ email: "taken@example.com", password: "password-1", role: "user" });
    const code = announceOwnerSetup("http://127.0.0.1:9876")!;
    const taken = await post(app, "/v1/auth/signup", {
      email: "taken@example.com",
      password: "password-2",
      setup_code: code,
    });
    expect(taken.status).toBe(409);
    const retry = await post(app, "/v1/auth/signup", {
      email: "owner@example.com",
      password: "owner-password",
      setup_code: code,
    });
    expect(retry.status).toBe(201);
    const reuse = await post(app, "/v1/auth/signup", {
      email: "second@example.com",
      password: "owner-password",
      setup_code: code,
    });
    expect(reuse.status).not.toBe(201);
  });
});

describe("mail outbox", () => {
  test("only the owner can read it; an admin cannot fish out the owner's reset link", async () => {
    const app = createApp();
    createUser({ email: "owner@example.com", password: "owner-password", role: "owner" });
    createUser({ email: "admin@example.com", password: "admin-password", role: "admin" });
    const admin = await login(app, "admin@example.com", "admin-password");
    await post(app, "/v1/auth/password/forgot", { email: "owner@example.com" });
    expect(
      (await app.request("/v1/admin/mail-outbox", { headers: { cookie: admin } })).status,
    ).toBe(403);
    const owner = await login(app, "owner@example.com", "owner-password");
    expect(
      (await app.request("/v1/admin/mail-outbox", { headers: { cookie: owner } })).status,
    ).toBe(200);
  });
});

describe("throttling", () => {
  test("password spraying from one address is capped across emails", () => {
    for (let i = 0; i < 50; i++) recordLoginFailure("203.0.113.9", `user${i}@example.com`);
    expect(loginRetryAfter("203.0.113.9", "fresh@example.com")).toBeGreaterThan(0);
    expect(loginRetryAfter("198.51.100.1", "fresh@example.com")).toBe(0);
  });

  test("one address cannot lock another address out of an account", () => {
    for (let i = 0; i < 10; i++) recordLoginFailure("203.0.113.9", "owner@example.com");
    expect(loginRetryAfter("203.0.113.9", "owner@example.com")).toBeGreaterThan(0);
    expect(loginRetryAfter("198.51.100.1", "owner@example.com")).toBe(0);
  });

  test("account mail has a per-recipient and per-address hourly budget", () => {
    for (let i = 0; i < 5; i++) expect(allowAccountMail("203.0.113.9", "a@example.com")).toBe(true);
    expect(allowAccountMail("198.51.100.1", "a@example.com")).toBe(false);
    for (let i = 0; i < 15; i++) allowAccountMail("203.0.113.9", `b${i}@example.com`);
    expect(allowAccountMail("203.0.113.9", "new@example.com")).toBe(false);
    expect(allowAccountMail("203.0.113.9", "new@example.com", Date.now() + 61 * 60 * 1000)).toBe(
      true,
    );
  });

  test("password-forgot stops mailing one inbox after the budget, and still answers ok", async () => {
    const app = createApp();
    createUser({ email: "victim@example.com", password: "password-1", role: "user" });
    for (let i = 0; i < 8; i++) {
      const res = await post(app, "/v1/auth/password/forgot", { email: "victim@example.com" });
      expect(res.status).toBe(200);
    }
    expect(mail.filter((m) => m.to === "victim@example.com").length).toBe(5);
  });
});

describe("clientAddress", () => {
  function addressFor(peer: string | undefined, headers: Record<string, string>) {
    const app = new Hono();
    app.get("/", (c) => c.text(clientAddress(c)));
    const env = peer === undefined ? undefined : { requestIP: () => ({ address: peer, port: 1 }) };
    return Promise.resolve(app.request("/", { headers }, env)).then((r) => r.text());
  }

  test("believes Cloudflare/forwarded headers only behind a private frontdoor", async () => {
    expect(await addressFor("172.18.0.3", { "cf-connecting-ip": "203.0.113.7" })).toBe(
      "203.0.113.7",
    );
    expect(await addressFor("127.0.0.1", { "x-forwarded-for": "198.51.100.2, 10.0.0.1" })).toBe(
      "198.51.100.2",
    );
    // A public peer cannot spoof its address with a header.
    expect(await addressFor("198.51.100.50", { "cf-connecting-ip": "1.2.3.4" })).toBe(
      "198.51.100.50",
    );
    expect(await addressFor("172.18.0.3", {})).toBe("172.18.0.3");
  });
});

describe("Anthropic premium options on a metered key", () => {
  class Probe extends AnthropicProvider {
    protected override authHeaders(): Record<string, string> {
      return { "x-api-key": "k", "anthropic-version": "2023-06-01" };
    }
    headers(betas: string) {
      return this.anthropicHeaders(
        { clientHeaders: { "anthropic-beta": betas } } as unknown as ProviderCallContext,
        "application/json",
      );
    }
    restrict(body: Record<string, unknown>) {
      return this.restrictPremium(body);
    }
  }
  class SubProbe extends ClaudeSubscriptionProvider {
    restrict(body: Record<string, unknown>) {
      return this.restrictPremium(body);
    }
  }

  test("drops 1M-context betas and service_tier by default", () => {
    const p = new Probe();
    expect(
      p.headers("context-1m-2025-08-07,interleaved-thinking-2025-05-14")["anthropic-beta"],
    ).toBe("interleaved-thinking-2025-05-14");
    expect(p.restrict({ model: "m", service_tier: "auto" })).toEqual({ model: "m" });
    expect(p.restrict({ model: "m", service_tier: "standard_only" })).toEqual({
      model: "m",
      service_tier: "standard_only",
    });
  });

  test("the operator can allow them, and subscriptions pass them through", () => {
    process.env.MODEL_PROXY_ANTHROPIC_PREMIUM = "allow";
    const p = new Probe();
    expect(p.headers("context-1m-2025-08-07")["anthropic-beta"]).toBe("context-1m-2025-08-07");
    delete process.env.MODEL_PROXY_ANTHROPIC_PREMIUM;
    expect(new SubProbe().restrict({ service_tier: "auto" })).toEqual({ service_tier: "auto" });
  });
});
