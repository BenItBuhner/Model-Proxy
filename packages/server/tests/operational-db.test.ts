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

describe("operational database provider-account cleanup", () => {
  test("fresh installs do not create the removed provider account table", () => {
    expect(tableExists("users")).toBe(true);
    expect(tableExists("provider_accounts")).toBe(false);
  });

  test("reopening an upgraded database preserves a legacy provider account table and rows", () => {
    getOperationalDb().exec(`
      CREATE TABLE provider_accounts (
        id TEXT PRIMARY KEY,
        access_token TEXT NOT NULL
      );
      INSERT INTO provider_accounts (id, access_token) VALUES ('legacy', 'sealed-test-marker');
      DELETE FROM schema_migrations WHERE version >= 7;
    `);
    closeOperationalDbForTests();

    const row = getOperationalDb()
      .query("SELECT access_token FROM provider_accounts WHERE id = 'legacy'")
      .get() as { access_token: string };
    expect(row.access_token).toBe("sealed-test-marker");
  });
});
