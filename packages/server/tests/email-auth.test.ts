import { rmWithRetry } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { announceOwnerSetup, resetLoginThrottleForTests } from "../src/auth/account-flows.ts";
import { setMailSenderForTests, type MailMessage } from "../src/auth/mailer.ts";
import { createApp } from "../src/server/app.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-email-auth-${process.pid}-${Date.now()}`);
let mail: MailMessage[] = [];
const quiet = console.log;

beforeEach(() => {
  delete process.env.CLIENT_API_KEY;
  delete process.env.SMTP_URL;
  delete process.env.MODEL_PROXY_PUBLIC_URL;
  process.env.MODEL_PROXY_AUTH = "on";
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
  delete process.env.SMTP_URL;
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

const JSON_HEADERS = { "content-type": "application/json" };

function post(app: ReturnType<typeof createApp>, path: string, body: unknown, cookie = "") {
  return app.request(path, {
    method: "POST",
    headers: { ...JSON_HEADERS, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function linkToken(kind: "verify" | "reset-password"): string {
  const match = new RegExp(`/${kind}\\?token=([^\\s]+)`).exec(mail.at(-1)?.text ?? "");
  if (match === null) throw new Error(`no ${kind} link in the last mail`);
  return decodeURIComponent(match[1]!);
}

async function createOwner(app: ReturnType<typeof createApp>): Promise<string> {
  const code = announceOwnerSetup("http://127.0.0.1:9876")!;
  const res = await post(app, "/v1/auth/signup", {
    email: "owner@example.com",
    password: "owner-password",
    setup_code: code,
  });
  expect(res.status).toBe(201);
  return res.headers.get("set-cookie") ?? "";
}

describe("first run: owner setup code", () => {
  test("no admin key, auth on: nothing is open, and the owner needs the setup code", async () => {
    const app = createApp();
    const status = await app.request("/v1/auth/status");
    expect(status.status).toBe(401);
    expect(((await status.json()) as { needs_owner: boolean }).needs_owner).toBe(true);
    // No "auth disabled" fallback when there is no admin key.
    expect((await app.request("/v1/models")).status).toBe(401);

    const withoutCode = await post(app, "/v1/auth/signup", {
      email: "owner@example.com",
      password: "owner-password",
    });
    expect(withoutCode.status).toBe(401);
    expect(((await withoutCode.json()) as { code: string }).code).toBe("setup_code_required");

    const code = announceOwnerSetup("http://127.0.0.1:9876")!;
    const created = await post(app, "/v1/auth/signup", {
      email: "owner@example.com",
      password: "owner-password",
      setup_code: code,
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      user: { role: string; emailVerified: boolean };
      api_key: { key: string };
    };
    expect(body.user.role).toBe("owner");
    expect(body.user.emailVerified).toBe(true);
    // The first API key is generated, never typed.
    expect(body.api_key.key).toMatch(/^mpu_/);
    const me = await app.request("/v1/auth/me", {
      headers: { authorization: `Bearer ${body.api_key.key}` },
    });
    expect(me.status).toBe(200);

    // The code is single use, and an owner now exists.
    expect(announceOwnerSetup("http://127.0.0.1:9876")).toBeUndefined();
    const again = await post(app, "/v1/auth/signup", {
      email: "second@example.com",
      password: "owner-password",
      setup_code: code,
    });
    expect(again.status).toBe(403);
  });

  test("the admin-key login is not available when no admin key is configured", async () => {
    const app = createApp();
    await createOwner(app);
    expect((await post(app, "/v1/auth/login", { api_key: "anything" })).status).toBe(401);
  });
});

describe("email signup and verification", () => {
  test("signup → confirm → sign in, with a first API key generated on confirmation", async () => {
    const app = createApp();
    const owner = await createOwner(app);
    const settings = await app.request("/v1/admin/signup-settings", {
      method: "PUT",
      headers: { ...JSON_HEADERS, cookie: owner },
      body: JSON.stringify({ multi_user_enabled: true, open_signup_enabled: true }),
    });
    expect(settings.status).toBe(200);

    const signup = await post(app, "/v1/auth/signup", {
      email: "Ada@Example.com",
      password: "ada-password",
    });
    expect(signup.status).toBe(202);
    expect(signup.headers.get("set-cookie")).toBeNull();
    const signupBody = (await signup.json()) as {
      verification_required: boolean;
      delivery: string;
    };
    expect(signupBody).toMatchObject({ verification_required: true, delivery: "console" });
    expect(mail.at(-1)?.to).toBe("ada@example.com");
    expect(mail.at(-1)?.text).toContain("http://localhost/verify?token=");

    const early = await post(app, "/v1/auth/login", {
      email: "ada@example.com",
      password: "ada-password",
    });
    expect(early.status).toBe(403);
    expect(((await early.json()) as { code: string }).code).toBe("email_not_verified");

    const token = linkToken("verify");
    const verified = await post(app, "/v1/auth/verify", { token });
    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toContain("mp_session=");
    const verifiedBody = (await verified.json()) as { api_key: { key: string } | null };
    expect(verifiedBody.api_key?.key).toMatch(/^mpu_/);

    // Links are single use.
    expect((await post(app, "/v1/auth/verify", { token })).status).toBe(400);

    const login = await post(app, "/v1/auth/login", {
      email: "ada@example.com",
      password: "ada-password",
    });
    expect(login.status).toBe(200);

    const duplicate = await post(app, "/v1/auth/signup", {
      email: "ada@example.com",
      password: "other-password",
    });
    expect(duplicate.status).toBe(409);
  });

  test("resend answers the same for unknown emails and only mails unverified accounts", async () => {
    const app = createApp();
    await createOwner(app);
    const before = mail.length;
    const unknown = await post(app, "/v1/auth/verify/resend", { email: "nobody@example.com" });
    expect(unknown.status).toBe(200);
    const verifiedOwner = await post(app, "/v1/auth/verify/resend", { email: "owner@example.com" });
    expect(verifiedOwner.status).toBe(200);
    expect(mail.length).toBe(before);
  });

  test("the owner can read the offline outbox", async () => {
    setMailSenderForTests(undefined); // real console delivery (console.log is silenced)
    const app = createApp();
    const owner = await createOwner(app);
    await post(app, "/v1/auth/password/forgot", { email: "owner@example.com" });
    const outbox = await app.request("/v1/admin/mail-outbox", { headers: { cookie: owner } });
    expect(outbox.status).toBe(200);
    const body = (await outbox.json()) as {
      delivery: string;
      messages: Array<{ recipient: string; body: string }>;
    };
    expect(body.delivery).toBe("console");
    expect(body.messages[0]?.recipient).toBe("owner@example.com");
    expect(body.messages[0]?.body).toContain("/reset-password?token=");
  });

  test("with SMTP but no public URL, links are not built from the request's Host", async () => {
    const app = createApp();
    const owner = await createOwner(app);
    await app.request("/v1/admin/signup-settings", {
      method: "PUT",
      headers: { ...JSON_HEADERS, cookie: owner },
      body: JSON.stringify({ multi_user_enabled: true, open_signup_enabled: true }),
    });
    process.env.SMTP_URL = "smtp://user:pass@127.0.0.1:2525";
    const signup = await app.request("http://evil.example/v1/auth/signup", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ email: "bob@example.com", password: "bob-password" }),
    });
    expect(signup.status).toBe(202);
    expect(((await signup.json()) as { delivery_ok: boolean }).delivery_ok).toBe(false);
    expect(mail.some((m) => m.text.includes("evil.example"))).toBe(false);

    process.env.MODEL_PROXY_PUBLIC_URL = "https://proxy.example.com/";
    await app.request("http://evil.example/v1/auth/verify/resend", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ email: "bob@example.com" }),
    });
    expect(mail.at(-1)?.text).toContain("https://proxy.example.com/verify?token=");
  });
});

describe("password reset and throttling", () => {
  test("a reset link sets a new password once and signs out old sessions", async () => {
    const app = createApp();
    const owner = await createOwner(app);
    expect((await app.request("/v1/auth/me", { headers: { cookie: owner } })).status).toBe(200);

    const forgot = await post(app, "/v1/auth/password/forgot", { email: "owner@example.com" });
    expect(forgot.status).toBe(200);
    const token = linkToken("reset-password");
    expect((await post(app, "/v1/auth/password/reset", { token, password: "short" })).status).toBe(
      400,
    );
    const reset = await post(app, "/v1/auth/password/reset", {
      token,
      password: "brand-new-password",
    });
    expect(reset.status).toBe(200);
    expect(
      (await post(app, "/v1/auth/password/reset", { token, password: "again-new-password" }))
        .status,
    ).toBe(400);

    expect((await app.request("/v1/auth/me", { headers: { cookie: owner } })).status).toBe(401);
    expect(
      (
        await post(app, "/v1/auth/login", {
          email: "owner@example.com",
          password: "owner-password",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await post(app, "/v1/auth/login", {
          email: "owner@example.com",
          password: "brand-new-password",
        })
      ).status,
    ).toBe(200);

    // Unknown emails get the same answer and no mail.
    const before = mail.length;
    expect((await post(app, "/v1/auth/password/forgot", { email: "x@example.com" })).status).toBe(
      200,
    );
    expect(mail.length).toBe(before);
  });

  test("repeated wrong passwords are throttled", async () => {
    const app = createApp();
    await createOwner(app);
    for (let i = 0; i < 10; i += 1) {
      const res = await post(app, "/v1/auth/login", {
        email: "owner@example.com",
        password: `wrong-${i}`,
      });
      expect(res.status).toBe(401);
    }
    const blocked = await post(app, "/v1/auth/login", {
      email: "owner@example.com",
      password: "owner-password",
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
