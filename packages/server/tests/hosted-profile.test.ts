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
import { createApp } from "../src/server/app.ts";
import {
  apiKeyHash,
  authenticateApiKey,
  createUser,
  createUserApiKey,
  deleteUserApiKey,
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

  test("first sign-in becomes the owner, gets a session and a generated key", async () => {
    const app = createApp();
    const first = await exchange(
      app,
      clerkToken({ sub: "user_owner", email: "Owner@Example.test" }),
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
      clerkToken({ sub: "user_owner", email: "owner@example.test" }),
    );
    const againBody = (await again.json()) as { created: boolean; api_key: unknown };
    expect(againBody.created).toBe(false);
    expect(againBody.api_key).toBeNull();
  });

  test("later sign-ups follow the proxy's signup policy", async () => {
    const app = createApp();
    await exchange(app, clerkToken({ sub: "user_owner", email: "owner@example.test" }));
    const stranger = await exchange(app, clerkToken({ sub: "user_x", email: "x@example.test" }));
    expect(stranger.status).toBe(403);
    expect(((await stranger.json()) as { code: string }).code).toBe("signup_closed");

    process.env.MODEL_PROXY_OWNER_EMAILS = "cofounder@example.test";
    const listed = await exchange(
      app,
      clerkToken({ sub: "user_y", email: "cofounder@example.test" }),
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
      clerkToken({ sub: "user_legacy", email: "legacy@example.test" }),
    );
    const body = (await response.json()) as { user: { id: string }; api_key: unknown };
    expect(body.user.id).toBe(existing.id);
    expect(body.api_key).toBeNull();
  });

  test("rejects expired, forged and foreign-origin tokens", async () => {
    const app = createApp();
    expect(
      (
        await exchange(
          app,
          clerkToken({ sub: "user_a", email: "a@example.test" }, { expired: true }),
        )
      ).status,
    ).toBe(401);
    const forged = clerkToken({ sub: "user_a", email: "a@example.test" }).replace(
      /\.[^.]+$/,
      ".AAAA",
    );
    expect((await exchange(app, forged)).status).toBe(401);
    const foreign = clerkToken({
      sub: "user_a",
      email: "a@example.test",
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
  const calls: string[] = [];
  const client: ControlPlaneClient = {
    async query(name, args) {
      calls.push(name);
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

  test("stays off when CONVEX_URL is not set", () => {
    expect(startControlPlane()).toBe(false);
  });
});
