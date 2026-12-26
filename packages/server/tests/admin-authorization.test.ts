import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { SESSION_COOKIE } from "../src/server/auth.ts";
import { createApp } from "../src/server/app.ts";
import {
  createSession,
  createUser,
  createUserApiKey,
  type StoredUser,
} from "../src/storage/identity-store.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { rmWithRetry } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "mp-admin-authorization-"));
const originalClientKey = process.env.CLIENT_API_KEY;
let app: ReturnType<typeof createApp>;

const adminRoutes = [
  { name: "logs", method: "GET", path: "/v1/admin/logs", allowedStatus: 200 },
  { name: "analytics", method: "GET", path: "/v1/admin/analytics", allowedStatus: 200 },
  {
    name: "storage",
    method: "GET",
    path: "/v1/admin/storage/completions/missing",
    allowedStatus: 404,
  },
  { name: "models", method: "GET", path: "/v1/admin/config/models", allowedStatus: 200 },
  { name: "providers", method: "GET", path: "/v1/admin/config/providers", allowedStatus: 200 },
  { name: "env", method: "GET", path: "/v1/admin/config/env", allowedStatus: 200 },
  { name: "export", method: "GET", path: "/v1/admin/config/export", allowedStatus: 200 },
  {
    name: "import",
    method: "POST",
    path: "/v1/admin/config/import",
    allowedStatus: 400,
    body: "{}",
  },
  { name: "proxies", method: "GET", path: "/v1/admin/proxies", allowedStatus: 200 },
  { name: "signup", method: "GET", path: "/v1/admin/signup-settings", allowedStatus: 200 },
  { name: "users", method: "GET", path: "/v1/admin/users", allowedStatus: 200 },
  { name: "events", method: "GET", path: "/v1/admin/events/missing", allowedStatus: 404 },
  {
    name: "future wildcard route",
    method: "GET",
    path: "/v1/admin/future-route",
    allowedStatus: 404,
  },
] as const;

const userRoutes = [
  "/v1/user/api-keys",
  "/v1/user/limits",
  "/v1/user/analytics",
  "/v1/user/analytics/timeseries",
  "/v1/user/logs",
] as const;

const principals: Record<
  string,
  { headers: Record<string, string>; expected: number | "allowed" }
> = {};

beforeAll(() => {
  process.env.CLIENT_API_KEY = "admin-authorization-owner-key";
  mkdirSync(join(root, "models"), { recursive: true });
  mkdirSync(join(root, "providers"), { recursive: true });
  setPrimaryConfigDirForTests(root);
  setStorageRootForTests(join(root, "storage"));
  closeOperationalDbForTests();

  const owner = createUser({
    email: "owner@example.com",
    password: "correct-horse",
    role: "owner",
  });
  const admin = createUser({
    email: "admin@example.com",
    password: "correct-horse",
    role: "admin",
  });
  const user = createUser({ email: "user@example.com", password: "correct-horse", role: "user" });

  principals["anonymous"] = { headers: {}, expected: 401 };
  principals["user session"] = { headers: session(user), expected: 403 };
  principals["user inference key"] = { headers: apiKey(user, ["inference"]), expected: 403 };
  principals["user admin-scope key"] = { headers: apiKey(user, ["admin"]), expected: 403 };
  principals["admin session"] = { headers: session(admin), expected: "allowed" };
  principals["admin insufficient-scope key"] = {
    headers: apiKey(admin, ["inference"]),
    expected: 403,
  };
  principals["admin-scope key"] = { headers: apiKey(admin, ["admin"]), expected: "allowed" };
  principals["admin wildcard-scope key"] = { headers: apiKey(admin, ["*"]), expected: "allowed" };
  principals["owner session"] = { headers: session(owner), expected: "allowed" };
  principals["owner insufficient-scope key"] = {
    headers: apiKey(owner, ["inference"]),
    expected: 403,
  };
  principals["owner admin-scope key"] = { headers: apiKey(owner, ["admin"]), expected: "allowed" };
  principals["owner bypass key"] = {
    headers: { authorization: "Bearer admin-authorization-owner-key" },
    expected: "allowed",
  };

  app = createApp();
});

afterAll(() => {
  closeOperationalDbForTests();
  setPrimaryConfigDirForTests(undefined);
  setStorageRootForTests(undefined);
  if (originalClientKey === undefined) delete process.env.CLIENT_API_KEY;
  else process.env.CLIENT_API_KEY = originalClientKey;
  rmWithRetry(root, { recursive: true, force: true });
});

describe("admin authorization", () => {
  const labels = [
    "anonymous",
    "user session",
    "user inference key",
    "user admin-scope key",
    "admin session",
    "admin insufficient-scope key",
    "admin-scope key",
    "admin wildcard-scope key",
    "owner session",
    "owner insufficient-scope key",
    "owner admin-scope key",
    "owner bypass key",
  ];
  for (const label of labels) {
    test(`${label} receives the expected decision for every admin resource`, async () => {
      const entry = principals[label]!;
      for (const route of adminRoutes) {
        const headers = { ...entry.headers };
        if ("body" in route) headers["content-type"] = "application/json";
        const response = await app.request(route.path, {
          method: route.method,
          headers,
          ...("body" in route ? { body: route.body } : {}),
        });
        const expected = entry.expected === "allowed" ? route.allowedStatus : entry.expected;
        expect(response.status, `${label}: ${route.name}`).toBe(expected);
      }
    });
  }

  test("anonymous callers cannot use self-service endpoints", async () => {
    for (const path of userRoutes) {
      expect((await app.request(path)).status, path).toBe(401);
    }
  });

  test("normal user sessions and inference keys retain all self-service access", async () => {
    for (const label of ["user session", "user inference key", "admin insufficient-scope key"]) {
      const headers = principals[label]!.headers;
      for (const path of userRoutes) {
        expect((await app.request(path, { headers })).status, `${label}: ${path}`).toBe(200);
      }
    }
  });

  test("owner bootstrap remains owner-only even for an authenticated admin session", async () => {
    closeOperationalDbForTests();
    setStorageRootForTests(join(root, "bootstrap-only"));
    closeOperationalDbForTests();
    const admin = createUser({
      email: "bootstrap-admin@example.com",
      password: "correct-horse",
      role: "admin",
    });

    const response = await app.request("/v1/auth/signup", {
      method: "POST",
      headers: { ...session(admin), "content-type": "application/json" },
      body: JSON.stringify({ email: "new-owner@example.com", password: "correct-horse" }),
    });
    expect(response.status).toBe(401);
  });
});

function session(user: StoredUser): Record<string, string> {
  return { cookie: `${SESSION_COOKIE}=${createSession(user.id).token}` };
}

function apiKey(user: StoredUser, scopes: string[]): Record<string, string> {
  return { authorization: `Bearer ${createUserApiKey({ userId: user.id, scopes }).key}` };
}
