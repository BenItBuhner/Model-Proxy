import { rmWithRetry } from "./support.ts";

import { createSign, generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  enqueueUsage,
  flushUsage,
  queuedUsageForTests,
  startControlPlane,
  stopControlPlane,
  syncRevocations,
  type ControlPlaneClient,
} from "../src/hosted/control-plane.ts";
import { setClerkForTests } from "../src/hosted/clerk.ts";
import { createApp } from "../src/server/app.ts";
import {
  apiKeyHash,
  authenticateApiKey,
  createUser,
  createUserApiKey,
  deleteUserApiKey,
  findUserByExternalId,
} from "../src/storage/identity-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-hosted-${process.pid}-${Date.now()}`);
const quiet = console.log;

// A Clerk-shaped signing key: tokens below are real RS256 JWTs verified by
// @clerk/backend's networkless path (CLERK_JWT_KEY), not a stubbed verifier.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWT_KEY = publicKey.export({ type: "spki", format: "pem" }).toString();
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";

function clerkToken(claims: Record<string, unknown>, options: { expired?: boolean } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = b64({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: SESSION_TOKEN_CATEGORY });
  const payload = b64({
    iss: "https://clerk.example.test",
    sid: "sess_test",
    azp: "http://localhost:9876",
    iat: now - 10,
    nbf: now - 10,
    exp: options.expired === true ? now - 5 : now + 60,
    ...claims,
  });
  const signature = createSign("RSA-SHA256")
    .update(`${header}.${payload}`)
    .sign(privateKey)
    .toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function exchange(app: ReturnType<typeof createApp>, token: string) {
  return app.request("/v1/auth/clerk/exchange", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
}

function cookieOf(response: Response): string {
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

beforeEach(() => {
  delete process.env.CLIENT_API_KEY;
  process.env.MODEL_PROXY_AUTH = "on";
  setStorageRootForTests(root);
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
  console.log = () => undefined;
});

afterEach(async () => {
  console.log = quiet;
  await stopControlPlane();
  for (const name of [
    "MODEL_PROXY_AUTH",
    "CLERK_PUBLISHABLE_KEY",
    "CLERK_JWT_KEY",
    "CLERK_SECRET_KEY",
    "CLERK_AUTHORIZED_PARTIES",
    "MODEL_PROXY_OWNER_EMAILS",
  ]) {
    delete process.env[name];
  }
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

describe("hosted profile: Clerk sign-in", () => {
  beforeEach(() => {
    process.env.CLERK_PUBLISHABLE_KEY = "pk_test_placeholder";
    process.env.CLERK_JWT_KEY = JWT_KEY;
    process.env.CLERK_AUTHORIZED_PARTIES = "http://localhost:9876";
  });

  test("status tells the UI to use Clerk and hands it the publishable key", async () => {
    const app = createApp();
    const body = (await (await app.request("/v1/auth/status")).json()) as Record<string, unknown>;
    expect(body["auth_provider"]).toBe("clerk");
    expect(body["clerk_publishable_key"]).toBe("pk_test_placeholder");
  });

  test("a listed owner email becomes the owner, gets a session and a generated key", async () => {
    process.env.MODEL_PROXY_OWNER_EMAILS = "owner@example.test";
    const app = createApp();
    const first = await exchange(
      app,
      clerkToken({ sub: "user_owner", email: "Owner@Example.test", email_verified: true }),
    );
    expect(first.status).toBe(200);
    const body = (await first.json()) as {
      created: boolean;
      user: { email: string; role: string };
      api_key: { key: string } | null;
    };
    expect(body.created).toBe(true);
    expect(body.user.email).toBe("owner@example.test");
    expect(body.user.role).toBe("owner");
    expect(body.api_key?.key.startsWith("mpu_")).toBe(true);

    const me = await app.request("/v1/auth/me", { headers: { cookie: cookieOf(first) } });
    expect(me.status).toBe(200);
    // The generated key authenticates inference-style calls.
    const viaKey = await app.request("/v1/auth/me", {
      headers: { authorization: `Bearer ${body.api_key!.key}` },
    });
    expect(viaKey.status).toBe(200);

    // Signing in again maps to the same row and does not mint another key.
    const again = await exchange(
      app,
      clerkToken({ sub: "user_owner", email: "owner@example.test", email_verified: true }),
    );
    const againBody = (await again.json()) as { created: boolean; api_key: unknown };
    expect(againBody.created).toBe(false);
    expect(againBody.api_key).toBeNull();
  });

  test("later sign-ups follow the proxy's signup policy", async () => {
    process.env.MODEL_PROXY_OWNER_EMAILS = "owner@example.test";
    const app = createApp();
    await exchange(
      app,
      clerkToken({ sub: "user_owner", email: "owner@example.test", email_verified: true }),
    );
    const stranger = await exchange(
      app,
      clerkToken({ sub: "user_x", email: "x@example.test", email_verified: true }),
    );
    expect(stranger.status).toBe(403);
    expect(((await stranger.json()) as { code: string }).code).toBe("signup_closed");

    process.env.MODEL_PROXY_OWNER_EMAILS = "owner@example.test,cofounder@example.test";
    const listed = await exchange(
      app,
      clerkToken({ sub: "user_y", email: "cofounder@example.test", email_verified: true }),
    );
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { user: { role: string } }).user.role).toBe("owner");
  });

  test("an account that predates Clerk is linked by email and keeps its keys", async () => {
    const app = createApp();
    const existing = createUser({ email: "legacy@example.test", password: "password123" });
    createUserApiKey({ userId: existing.id, label: "old key" });
    const response = await exchange(
      app,
      clerkToken({ sub: "user_legacy", email: "legacy@example.test", email_verified: true }),
    );
    const body = (await response.json()) as { user: { id: string }; api_key: unknown };
    expect(body.user.id).toBe(existing.id);
    expect(body.api_key).toBeNull();
  });

  test("with no owner list, the first sign-in is not promoted to owner", async () => {
    const app = createApp();
    const first = await exchange(
      app,
      clerkToken({ sub: "user_first", email: "first@example.test", email_verified: true }),
    );
    expect(first.status).toBe(403);
    expect(((await first.json()) as { code: string }).code).toBe("signup_closed");
  });

  test("an unverified email never links to an existing account or signs up", async () => {
    process.env.MODEL_PROXY_OWNER_EMAILS = "owner@example.test";
    const app = createApp();
    const owner = createUser({ email: "owner@example.test", password: "password123" });
    // Email claim present but not verified, and the Backend API agrees.
    setClerkForTests({ email: async () => undefined });
    try {
      for (const claims of [
        { sub: "user_evil", email: "owner@example.test" },
        { sub: "user_evil", email: "owner@example.test", email_verified: false },
        { sub: "user_evil", email: "owner@example.test", email_verified: "unverified" },
      ]) {
        const response = await exchange(app, clerkToken(claims));
        expect(response.status).toBe(403);
        expect(((await response.json()) as { code: string }).code).toBe("email_unverified");
      }
      expect(findUserByExternalId("user_evil")).toBeUndefined();

      // A verified address from the Backend API is accepted.
      setClerkForTests({ email: async () => "owner@example.test" });
      const ok = await exchange(app, clerkToken({ sub: "user_real", email: "owner@example.test" }));
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { user: { id: string } }).user.id).toBe(owner.id);
    } finally {
      setClerkForTests();
    }
  });

  test("a Clerk outage during the email lookup is a 502, not a link", async () => {
    const app = createApp();
    setClerkForTests({
      email: async () => {
        throw new Error("clerk down");
      },
    });
    try {
      const response = await exchange(app, clerkToken({ sub: "user_z" }));
      expect(response.status).toBe(502);
      expect(((await response.json()) as { code: string }).code).toBe("clerk_unavailable");
    } finally {
      setClerkForTests();
    }
  });

  test("rejects expired, forged and foreign-origin tokens", async () => {
    const app = createApp();
    expect(
      (
        await exchange(
          app,
          clerkToken(
            { sub: "user_a", email: "a@example.test", email_verified: true },
            { expired: true },
          ),
        )
      ).status,
    ).toBe(401);
    const forged = clerkToken({
      sub: "user_a",
      email: "a@example.test",
      email_verified: true,
    }).replace(/\.[^.]+$/, ".AAAA");
    expect((await exchange(app, forged)).status).toBe(401);
    const foreign = clerkToken({
      sub: "user_a",
      email: "a@example.test",
      email_verified: true,
      azp: "https://evil.test",
    });
    expect((await exchange(app, foreign)).status).toBe(401);
    expect((await app.request("/v1/auth/clerk/exchange", { method: "POST" })).status).toBe(401);
  });

  test("local email/password flows are closed while Clerk manages sign-in", async () => {
    const app = createApp();
    for (const path of ["/v1/auth/signup", "/v1/auth/password/forgot", "/v1/auth/verify"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "a@example.test", password: "password123" }),
      });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { code: string }).code).toBe("managed_by_clerk");
    }
    const login = await app.request("/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@example.test", password: "password123" }),
    });
    expect(login.status).toBe(409);
  });
});

/** In-memory stand-in with the same semantics as packages/control-plane/convex. */
function fakeConvex() {
  const keys = new Map<string, Record<string, unknown>>();
  const users = new Map<string, Record<string, unknown>>();
  const usage: Array<Record<string, unknown>> = [];
  let failNext = 0;
  let failQueries = 0;
  let pageSize = Number.POSITIVE_INFINITY;
  const calls: string[] = [];
  const client: ControlPlaneClient = {
    async query(name, args) {
      calls.push(name);
      if (failQueries > 0) {
        failQueries -= 1;
        throw new Error("convex unreachable");
      }
      if (name === "apiKeys:byHash") {
        const key = [...keys.values()].find((row) => row["keyHash"] === args["keyHash"]);
        if (key === undefined) return null;
        return { key: { ...key, id: key["id"] }, user: users.get(key["userId"] as string) };
      }
      if (name === "apiKeys:revokedSince") {
        return [...keys.values()]
          .filter(
            (row) => typeof row["revokedAt"] === "string" && row["revokedAt"] >= args["since"]!,
          )
          .sort((a, b) => String(a["revokedAt"]).localeCompare(String(b["revokedAt"])))
          .slice(0, pageSize)
          .map((row) => ({ keyId: row["id"], revokedAt: row["revokedAt"] }));
      }
      throw new Error(`unexpected query ${name}`);
    },
    async mutation(name, args) {
      calls.push(name);
      if (failNext > 0) {
        failNext -= 1;
        throw new Error("convex unreachable");
      }
      if (name === "usage:ingest") {
        usage.push(...(args["events"] as Array<Record<string, unknown>>));
        return { inserted: (args["events"] as unknown[]).length };
      }
      if (name === "apiKeys:upsert") {
        const key = args["key"] as Record<string, unknown>;
        const user = args["user"] as Record<string, unknown>;
        users.set(user["id"] as string, user);
        keys.set(key["id"] as string, { ...key, status: "active", userId: user["id"] });
        return { created: true };
      }
      if (name === "apiKeys:revoke") {
        const key = keys.get(args["keyId"] as string);
        if (key !== undefined) {
          key["status"] = "revoked";
          key["revokedAt"] = new Date().toISOString();
        }
        return { revoked: key !== undefined };
      }
      throw new Error(`unexpected mutation ${name}`);
    },
  };
  return {
    client,
    keys,
    users,
    usage,
    calls,
    failNextMutations: (n: number) => (failNext = n),
    failNextQueries: (n: number) => (failQueries = n),
    setPageSize: (n: number) => (pageSize = n),
  };
}

const SETTINGS = { url: "http://convex.invalid", secret: "x".repeat(32), instance: "test-a" };
const flushMirror = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("hosted profile: Convex control plane", () => {
  test("keys minted here are mirrored, revocations too", async () => {
    const convex = fakeConvex();
    startControlPlane({ client: convex.client, settings: SETTINGS, timer: false });
    const user = createUser({ email: "a@example.test", password: "password123" });
    const key = createUserApiKey({ userId: user.id, label: "laptop" });
    await flushMirror();
    const mirrored = convex.keys.get(key.id);
    expect(mirrored?.["keyHash"]).toBe(apiKeyHash(key.key));
    expect(JSON.stringify(mirrored)).not.toContain(key.key);
    expect(convex.users.get(user.id)?.["email"]).toBe("a@example.test");

    deleteUserApiKey(user.id, key.id);
    await flushMirror();
    expect(convex.keys.get(key.id)?.["status"]).toBe("revoked");
  });

  test("a key minted on another instance authenticates here after one lookup", async () => {
    const convex = fakeConvex();
    // Instance A's key, already in the directory.
    const raw = "mpu_" + "r".repeat(43);
    convex.users.set("remote-user", {
      id: "remote-user",
      email: "remote@example.test",
      role: "user",
    });
    convex.keys.set("remote-key", {
      id: "remote-key",
      keyHash: apiKeyHash(raw),
      keyPrefix: raw.slice(0, 12),
      keyLastFour: raw.slice(-4),
      label: "ci",
      scopes: ["inference"],
      createdAt: new Date().toISOString(),
      status: "active",
      userId: "remote-user",
    });
    startControlPlane({ client: convex.client, settings: SETTINGS, timer: false });
    const app = createApp();

    expect(authenticateApiKey(raw)).toBeUndefined();
    const first = await app.request("/v1/auth/me", { headers: { authorization: `Bearer ${raw}` } });
    expect(first.status).toBe(200);
    expect(authenticateApiKey(raw)?.userId).toBe("remote-user");

    // Served locally from now on: no further directory lookups.
    const lookups = convex.calls.filter((name) => name === "apiKeys:byHash").length;
    await app.request("/v1/auth/me", { headers: { authorization: `Bearer ${raw}` } });
    expect(convex.calls.filter((name) => name === "apiKeys:byHash").length).toBe(lookups);

    // Unknown keys are cached negatively.
    const bogus = "mpu_" + "b".repeat(43);
    expect(
      (await app.request("/v1/auth/me", { headers: { authorization: `Bearer ${bogus}` } })).status,
    ).toBe(401);
    await app.request("/v1/auth/me", { headers: { authorization: `Bearer ${bogus}` } });
    expect(convex.calls.filter((name) => name === "apiKeys:byHash").length).toBe(lookups + 1);

    // Revoked on instance A → revoked here at the next sync.
    convex.keys.get("remote-key")!["status"] = "revoked";
    convex.keys.get("remote-key")!["revokedAt"] = new Date(Date.now() + 1000).toISOString();
    expect(await syncRevocations()).toBe(1);
    expect(authenticateApiKey(raw)).toBeUndefined();
  });

  test("usage is batched, carries no content, and survives a Convex outage", async () => {
    const convex = fakeConvex();
    startControlPlane({ client: convex.client, settings: SETTINGS, timer: false });
    const record = {
      requestId: "req-1",
      timestamp: "2026-12-14T10:00:00.000Z",
      completedAt: "2026-12-14T10:00:01.000Z",
      endpoint: "/v1/chat/completions",
      method: "POST",
      requestedModel: "gpt-x",
      resolvedModel: "gpt-x",
      state: "completed",
      responseStatus: 200,
      promptTokens: 120,
      completionTokens: 30,
      userCostUsd: 0.002,
    } as unknown as Parameters<typeof enqueueUsage>[0];
    enqueueUsage(record);
    enqueueUsage({ ...record, requestId: "req-2" });

    convex.failNextMutations(1);
    await flushUsage();
    expect(convex.usage).toHaveLength(0);
    expect(queuedUsageForTests()).toHaveLength(2);

    await flushUsage();
    expect(convex.usage.map((row) => row["requestId"])).toEqual(["req-1", "req-2"]);
    expect(convex.usage[0]).toMatchObject({
      instance: "test-a",
      promptTokens: 120,
      completionTokens: 30,
      costUsd: 0.002,
      timestamp: "2026-12-14T10:00:01.000Z",
    });
    expect(queuedUsageForTests()).toHaveLength(0);
  });

  test("keys revoked while this instance was down are revoked on the first sync", async () => {
    const convex = fakeConvex();
    const user = createUser({ email: "a@example.test", password: "password123" });
    const keys = [0, 1, 2].map((i) => createUserApiKey({ userId: user.id, label: `k${i}` }));
    // Revoked elsewhere an hour ago, while this instance was offline.
    const past = Date.now() - 3_600_000;
    keys.forEach((key, i) => {
      convex.keys.set(key.id, {
        id: key.id,
        keyHash: apiKeyHash(key.key),
        status: "revoked",
        revokedAt: new Date(past + i).toISOString(),
        userId: user.id,
      });
    });
    convex.setPageSize(2); // forces paging through the feed
    startControlPlane({ client: convex.client, settings: SETTINGS, timer: false });
    for (const key of keys) expect(authenticateApiKey(key.key)).toBeDefined();
    expect(await syncRevocations()).toBe(3);
    for (const key of keys) expect(authenticateApiKey(key.key)).toBeUndefined();
  });

  test("a failed directory lookup is cached briefly instead of retried per request", async () => {
    const convex = fakeConvex();
    startControlPlane({ client: convex.client, settings: SETTINGS, timer: false });
    const app = createApp();
    const unknown = "mpu_" + "u".repeat(43);
    convex.failNextQueries(1);
    const headers = { authorization: `Bearer ${unknown}` };
    expect((await app.request("/v1/auth/me", { headers })).status).toBe(401);
    expect((await app.request("/v1/auth/me", { headers })).status).toBe(401);
    expect(convex.calls.filter((name) => name === "apiKeys:byHash")).toHaveLength(1);
  });

  test("shutdown flush keeps going past a failed batch", async () => {
    const convex = fakeConvex();
    startControlPlane({ client: convex.client, settings: SETTINGS, timer: false });
    const record = {
      requestId: "req",
      timestamp: "2026-12-14T10:00:00.000Z",
      endpoint: "/v1/chat/completions",
      method: "POST",
      requestedModel: "gpt-x",
      state: "completed",
    } as unknown as Parameters<typeof enqueueUsage>[0];
    // 450 rows = batches of 200, 200 and 50; the first batch fails.
    for (let i = 0; i < 450; i += 1) enqueueUsage({ ...record, requestId: `req-${i}` });
    convex.failNextMutations(1);
    await stopControlPlane();
    expect(convex.usage).toHaveLength(250);
    expect(convex.calls.filter((name) => name === "usage:ingest")).toHaveLength(3);
  });

  test("stays off when CONVEX_URL is not set", () => {
    expect(startControlPlane()).toBe(false);
  });
});
