import { rmWithRetry } from "./support.ts";

import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { closeOperationalDbForTests, getOperationalDb } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";

const root = join(tmpdir(), `mp-operational-db-${process.pid}-${Date.now()}`);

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

function tableExists(name: string): boolean {
  return (
    getOperationalDb()
      .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = $name")
      .get({ $name: name }) !== null
  );
}

function columns(table: string): string[] {
  return (
    getOperationalDb().query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  ).map((row) => row.name);
}

describe("operational database subscription account pool (v10)", () => {
  test("fresh installs create the account pool tables", () => {
    expect(tableExists("users")).toBe(true);
    expect(tableExists("provider_accounts")).toBe(true);
    expect(tableExists("provider_account_quota")).toBe(true);
    expect(columns("provider_accounts")).toEqual(
      expect.arrayContaining(["priority", "plan_weight"]),
    );
  });

  test("an older build's provider_accounts table keeps its rows and is made private", () => {
    const db = getOperationalDb();
    db.exec(`
      DROP TABLE provider_account_quota;
      DROP TABLE provider_accounts;
      CREATE TABLE provider_accounts (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
        email TEXT, account_id TEXT, plan TEXT, access_token TEXT NOT NULL, refresh_token TEXT,
        id_token TEXT, expires_at TEXT, owner_user_id TEXT, shared INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active', last_error TEXT, last_used_at TEXT,
        last_refreshed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO provider_accounts (id, provider, kind, access_token, shared, created_at, updated_at)
        VALUES ('legacy', 'codex', 'oauth', 'sealed-test-marker', 1, 'x', 'x');
      DELETE FROM schema_migrations WHERE version >= 9;
    `);
    closeOperationalDbForTests();

    const row = getOperationalDb()
      .query(
        "SELECT access_token, shared, priority, plan_weight FROM provider_accounts WHERE id = 'legacy'",
      )
      .get() as {
      access_token: string;
      shared: number;
      priority: number;
      plan_weight: number | null;
    };
    expect(row).toEqual({
      access_token: "sealed-test-marker",
      shared: 0,
      priority: 0,
      plan_weight: null,
    });
    expect(tableExists("provider_account_quota")).toBe(true);
    expect(tableExists("provider_accounts_legacy_pre_v10")).toBe(false);
  });

  test("a table of an unknown shape is renamed aside, never dropped", () => {
    getOperationalDb().exec(`
      DROP TABLE provider_account_quota;
      DROP TABLE provider_accounts;
      CREATE TABLE provider_accounts (id TEXT PRIMARY KEY, access_token TEXT NOT NULL);
      INSERT INTO provider_accounts (id, access_token) VALUES ('legacy', 'sealed-test-marker');
      DELETE FROM schema_migrations WHERE version >= 10;
    `);
    closeOperationalDbForTests();

    const kept = getOperationalDb()
      .query("SELECT access_token FROM provider_accounts_legacy_pre_v10 WHERE id = 'legacy'")
      .get() as { access_token: string };
    expect(kept.access_token).toBe("sealed-test-marker");
    expect(columns("provider_accounts")).toEqual(
      expect.arrayContaining(["kind", "priority", "plan_weight"]),
    );
  });
});
