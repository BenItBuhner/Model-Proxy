import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { getOperationalDb } from "../storage/operational-db.ts";

/**
 * Cross-process leases in the shared operational SQLite DB.
 *
 * Blue/green containers share one database, and both would otherwise run pool
 * maintenance and refresh the same OAuth accounts. Codex refresh tokens rotate
 * on use, so two refreshes of one account invalidate each other. A lease makes
 * one process the writer: it is a row naming the holder and an expiry, taken
 * with a single conditional upsert (atomic in SQLite), renewed by its holder
 * and handed over once it lapses (holder crashed or was stopped).
 *
 * The table is created on first use rather than by a numbered migration so
 * it never collides with other schema work; it holds no durable data.
 */

/** This process. Stable for the process lifetime. */
export const PROCESS_LEASE_HOLDER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

let ensuredFor: unknown;

function db() {
  const database = getOperationalDb();
  if (ensuredFor !== database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS process_leases (
        name TEXT PRIMARY KEY,
        holder TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
    `);
    ensuredFor = database;
  }
  return database;
}

/**
 * Take or renew `name` for `holder` until `nowMs + ttlMs`. Succeeds when the
 * lease is free, already ours, or expired. Returns whether we hold it.
 */
export function tryAcquireLease(
  name: string,
  ttlMs: number,
  holder: string = PROCESS_LEASE_HOLDER,
  nowMs: number = Date.now(),
): boolean {
  const database = db();
  database
    .query(
      `INSERT INTO process_leases (name, holder, expires_at_ms)
       VALUES ($name, $holder, $expires)
       ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at_ms = excluded.expires_at_ms
       WHERE process_leases.holder = excluded.holder OR process_leases.expires_at_ms <= $now`,
    )
    .run({ $name: name, $holder: holder, $expires: nowMs + ttlMs, $now: nowMs });
  const row = database
    .query("SELECT holder FROM process_leases WHERE name = $name")
    .get({ $name: name }) as { holder: string } | null;
  return row?.holder === holder;
}

/** Give a lease up early (only if we hold it). */
export function releaseLease(name: string, holder: string = PROCESS_LEASE_HOLDER): void {
  try {
    db()
      .query("DELETE FROM process_leases WHERE name = $name AND holder = $holder")
      .run({ $name: name, $holder: holder });
  } catch {
    // DB already closed at shutdown; the lease simply expires.
  }
}

export function leaseHolder(name: string, nowMs: number = Date.now()): string | undefined {
  const row = db()
    .query("SELECT holder, expires_at_ms FROM process_leases WHERE name = $name")
    .get({ $name: name }) as { holder: string; expires_at_ms: number } | null;
  return row !== null && row.expires_at_ms > nowMs ? row.holder : undefined;
}
