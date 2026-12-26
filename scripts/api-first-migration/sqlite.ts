import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { basename, join } from "node:path";
import { fail } from "./errors.ts";
import { requireRegularFile } from "./fs-utils.ts";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");
const SQLITE_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db"]);
const SIDECAR_PATTERN = /-(?:wal|shm|journal)$/;

function hasSqliteExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const extension of SQLITE_EXTENSIONS) {
    if (lower.endsWith(extension)) return true;
  }
  return false;
}

function hasSqliteHeader(path: string): boolean {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink())
    fail(`SQLite candidate is not a regular file: ${path}`);
  if (stat.size < SQLITE_HEADER.length) {
    if (hasSqliteExtension(path)) fail(`Malformed or empty SQLite database: ${path}`);
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const bytes = readSync(fd, header, 0, header.length, 0);
    const matches = bytes === header.length && header.equals(SQLITE_HEADER);
    if (!matches && hasSqliteExtension(path)) fail(`Malformed SQLite header: ${path}`);
    return matches;
  } catch (error) {
    if (error instanceof Error && error.name === "MigrationError") throw error;
    fail(`Cannot inspect SQLite candidate: ${path}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  fail(`Cannot inspect SQLite candidate: ${path}`);
}

export function discoverSqliteFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      fail(`Cannot scan storage directory: ${directory}`);
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) fail(`Refusing symbolic link in SQLite/backup source: ${path}`);
      if (stat.isDirectory()) {
        visit(path);
      } else if (stat.isFile()) {
        if (SIDECAR_PATTERN.test(entry.name)) continue;
        if (hasSqliteHeader(path)) files.push(path);
      } else {
        fail(`Unsupported file type in SQLite/backup source: ${path}`);
      }
    }
  };
  visit(root);
  return files.sort((a, b) => a.localeCompare(b));
}

function openReadOnly(path: string): Database {
  try {
    const database = new Database(path, { readonly: true, create: false });
    database.exec("PRAGMA busy_timeout = 10000");
    return database;
  } catch {
    fail(`Cannot open SQLite database read-only (details suppressed): ${path}`);
  }
}

function providerAccountsTableExists(database: Database): boolean {
  const row = database
    .query(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'provider_accounts'",
    )
    .get() as { present: number } | null;
  return row?.present === 1;
}

export interface SqliteInspection {
  path: string;
  providerAccountsPresent: boolean;
  providerAccountsCount: number;
}

/** Reads schema metadata and a count only; never selects account/token columns. */
export function inspectSqlite(path: string): SqliteInspection {
  const database = openReadOnly(path);
  try {
    const present = providerAccountsTableExists(database);
    let count = 0;
    if (present) {
      const row = database.query("SELECT COUNT(*) AS count FROM provider_accounts").get() as {
        count: number;
      } | null;
      count = row?.count ?? 0;
    }
    return { path, providerAccountsPresent: present, providerAccountsCount: count };
  } catch {
    fail(`Cannot inspect SQLite schema/count (details suppressed): ${path}`);
  } finally {
    database.close();
  }
}

function sqlString(path: string): string {
  return `'${path.replaceAll("'", "''")}'`;
}

function sqlIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function assertIntegrity(database: Database, path: string): void {
  const rows = database.query("PRAGMA integrity_check").all() as Array<{
    integrity_check?: string;
  }>;
  if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
    fail(`SQLite integrity check failed: ${path}`);
  }
}

/**
 * VACUUM INTO takes a consistent SQLite snapshot, including committed WAL
 * frames. Sidecar files are deliberately not copied as a substitute.
 */
export function backupSqlite(source: string, destination: string): number {
  if (existsSync(destination)) fail(`Refusing to overwrite SQLite backup: ${destination}`);
  const database = openReadOnly(source);
  try {
    database.exec(`VACUUM INTO ${sqlString(destination)}`);
  } catch {
    fail(`SQLite VACUUM INTO backup failed (details suppressed): ${source}`);
  } finally {
    database.close();
  }
  try {
    chmodSync(destination, 0o600);
    const backup = openReadOnly(destination);
    try {
      assertIntegrity(backup, destination);
    } finally {
      backup.close();
    }
    return lstatSync(destination).size;
  } catch (error) {
    if (error instanceof Error && error.name === "MigrationError") throw error;
    fail(`Cannot validate SQLite backup: ${destination}`);
  }
}

export interface FinalizeResult {
  path: string;
  dropped: boolean;
  unrelatedTables: number;
}

/** provider_accounts and the subscription-pool state that hangs off it. */
const ACCOUNT_TABLES = new Set(["provider_accounts", "provider_account_quota"]);

interface TableState {
  name: string;
  count: number;
}

function userTableState(database: Database): TableState[] {
  const rows = database
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map(({ name }) => {
    if (ACCOUNT_TABLES.has(name)) return { name, count: -1 };
    const row = database.query(`SELECT COUNT(*) AS count FROM ${sqlIdentifier(name)}`).get() as {
      count: number;
    } | null;
    return { name, count: row?.count ?? 0 };
  });
}

function sameTableState(a: TableState[], b: TableState[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Drop exactly provider_accounts (and provider_account_quota), with pre-commit preservation checks. With
 * `dryRun`, every check runs inside the transaction and it is then rolled back.
 */
export function finalizeSqlite(path: string, options: { dryRun?: boolean } = {}): FinalizeResult {
  requireRegularFile(path, "SQLite database");
  let database: Database;
  try {
    // Bun requires readwrite:true explicitly when create:false (otherwise SQLITE_MISUSE).
    // The source can never be created implicitly, including in a filesystem race.
    database = new Database(path, { readwrite: true, create: false });
    database.exec("PRAGMA busy_timeout = 10000");
    database.exec("PRAGMA foreign_keys = ON");
  } catch {
    fail(`Cannot open SQLite database for finalize (details suppressed): ${path}`);
  }
  let inTransaction = false;
  try {
    database.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    const present = providerAccountsTableExists(database);
    if (!present) {
      database.exec("ROLLBACK");
      inTransaction = false;
      return { path, dropped: false, unrelatedTables: userTableState(database).length };
    }
    const before = userTableState(database);
    // provider_account_quota (subscription pool state) cascades from
    // provider_accounts, so it goes first.
    database.exec("DROP TABLE IF EXISTS provider_account_quota");
    database.exec("DROP TABLE provider_accounts");
    const after = userTableState(database);
    const expected = before.filter((table) => !ACCOUNT_TABLES.has(table.name));
    if (!sameTableState(after, expected)) {
      fail(`Refusing finalize because unrelated table state changed: ${path}`);
    }
    assertIntegrity(database, path);
    database.exec(options.dryRun === true ? "ROLLBACK" : "COMMIT");
    inTransaction = false;
    return { path, dropped: true, unrelatedTables: expected.length };
  } catch (error) {
    if (inTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // The original safe error is more useful; rollback failure is fatal anyway.
      }
    }
    if (error instanceof Error && error.name === "MigrationError") throw error;
    fail(`SQLite finalize failed; transaction rolled back where possible: ${path}`);
  } finally {
    database.close();
  }
}

export function isSqliteSidecar(path: string): boolean {
  return SIDECAR_PATTERN.test(basename(path));
}
