import { rmWithRetry } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  accountRef,
  createAccount,
  getAccount,
  listActiveAccounts,
  principalCanManageAccount,
  principalCanUseAccount,
} from "../src/storage/account-store.ts";
import { createUser, type Principal } from "../src/storage/identity-store.ts";
import { getOperationalDb, closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-provider-accounts-${process.pid}-${Date.now()}`);

beforeEach(() => {
  setStorageRootForTests(root);
  closeOperationalDbForTests();
  rmWithRetry(root, { recursive: true, force: true });
});

afterEach(() => {
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
  rmWithRetry(root, { recursive: true, force: true });
});

describe("provider account store", () => {
  test("encrypts credentials at rest and decrypts only when read", () => {
    const account = createAccount({
      provider: "codex",
      kind: "oauth",
      label: "Work ChatGPT",
      accessToken: "access-super-secret",
      refreshToken: "refresh-super-secret",
    });
    const row = getOperationalDb()
      .query("SELECT access_token, refresh_token FROM provider_accounts WHERE id = $id")
      .get({ $id: account.id }) as {
      access_token: string;
      refresh_token: string;
    };
    expect(row.access_token).toStartWith("enc:v1:");
    expect(row.refresh_token).toStartWith("enc:v1:");
    expect(row.access_token).not.toContain("access-super-secret");
    expect(getAccount(account.id)?.accessToken).toBe("access-super-secret");
    expect(accountRef(account.id)).toBe(`account:${account.id}`);
  });

  test("pooled accounts are private to their owner", () => {
    const storedUserA = createUser({
      email: "user-a@example.com",
      password: "correct-horse",
    });
    const personal = createAccount({
      provider: "codex",
      kind: "token",
      accessToken: "personal",
      ownerUserId: storedUserA.id,
    });
    const serverLevel = createAccount({
      provider: "codex",
      kind: "token",
      accessToken: "server",
    });
    const userA = principal(storedUserA.id, "user");
    const userB = principal("user-b", "user");
    const owner = principal("owner", "owner");

    expect(principalCanUseAccount(userA, personal)).toBe(true);
    expect(principalCanUseAccount(userB, personal)).toBe(false);
    // Not even the deployment owner routes through someone else's subscription.
    expect(principalCanUseAccount(owner, personal)).toBe(false);
    expect(principalCanUseAccount(owner, serverLevel)).toBe(true);
    expect(principalCanUseAccount(userA, serverLevel)).toBe(false);
    expect(principalCanUseAccount(undefined, serverLevel)).toBe(false);
    // Admins can still manage (revoke) any account.
    expect(principalCanManageAccount(owner, personal)).toBe(true);
    expect(principalCanManageAccount(userB, personal)).toBe(false);
    expect(listActiveAccounts("codex")).toHaveLength(2);

    // The user-less admin key is the deployment owner: it may use what the
    // owner-role user attached, and still nobody else's.
    const storedOwner = createUser({
      email: "owner@example.com",
      password: "correct-horse",
      role: "owner",
    });
    const ownersOwn = createAccount({
      provider: "codex",
      kind: "token",
      accessToken: "owners-own",
      ownerUserId: storedOwner.id,
    });
    const adminKey = {
      ...principal("unused", "owner"),
      userId: undefined,
      authMethod: "admin-key" as const,
    };
    expect(principalCanUseAccount(adminKey, ownersOwn)).toBe(true);
    expect(principalCanUseAccount(adminKey, personal)).toBe(false);
    expect(principalCanUseAccount(userA, ownersOwn)).toBe(false);
  });
});

function principal(userId: string, role: "owner" | "user"): Principal {
  return {
    id: userId,
    userId,
    apiKeyId: undefined,
    email: `${userId}@example.com`,
    role,
    isOwner: role === "owner",
    scopes: ["*"],
    authMethod: "session",
    ownerBypass: role === "owner",
    completionLoggingEnabled: false,
  };
}
