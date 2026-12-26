import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { PrivacyAction } from "@model-proxy/contracts/schemas/privacy.ts";
import {
  deriveCredentialSubkey,
  openCredentialWithAad,
  sealCredentialWithAad,
} from "../accounts/secret-box.ts";
import { getOperationalDb } from "../storage/operational-db.ts";
import type {
  PrivacyVaultEntry,
  PrivacyVaultSnapshot,
  PrivacyVaultSnapshotEntry,
} from "./types.ts";

const TOKEN_RE = /^mpv1_([a-z]{2,6})_([0-9a-f]{16})_([0-9a-f]{4})$/i;
const STATELESS_TOKEN_RE = /^mpv1s_([a-z]{2,6})_([A-Za-z0-9_-]+)_([0-9a-f]{4})$/i;
const TOKEN_SCAN_RE = /mpv1s?_[a-z]{2,6}_[A-Za-z0-9_-]+_[0-9a-f]{4}/gi;
const STATELESS_MAX_VALUE_BYTES = 64;
const STATELESS_MAX_TOKEN_LENGTH = 512;

const KIND_CODES: Record<string, string> = {
  "secret.credential": "cred",
  "secret.api_key": "cred",
  "secret.aws_access_key": "cred",
  "secret.github_token": "cred",
  "secret.openai_key": "cred",
  "secret.anthropic_key": "cred",
  "secret.slack_token": "cred",
  "secret.stripe_key": "cred",
  "secret.google_api_key": "cred",
  "secret.bearer_token": "cred",
  "secret.connection_string": "cred",
  "secret.jwt": "cred",
  "secret.private_key": "pkey",
  "secret.crypto_seed": "seed",
  "pii.person": "person",
  "pii.email": "mail",
  "pii.phone": "phone",
  "pii.address": "addr",
  "pii.government_id": "gov",
  "pii.username": "user",
  "fin.account": "fin",
  "fin.card": "fin",
  "fin.iban": "fin",
  "net.ip": "net",
  "net.mac": "net",
  "net.url": "url",
  "net.hostname": "host",
  custom: "cust",
};

const SURROGATE_NAME_POOL = [
  "Alex Morgan",
  "Jordan Lee",
  "Taylor Brooks",
  "Casey Rivera",
  "Morgan Patel",
  "Riley Chen",
  "Avery Thompson",
  "Quinn Martinez",
  "Cameron Wright",
  "Drew Nakamura",
  "Emery Collins",
  "Finley Okafor",
  "Harper Singh",
  "Indigo Foster",
  "Jamie Alvarez",
  "Kai Brennan",
  "Logan Petrov",
  "Marlow Diaz",
  "Nico Haddad",
  "Oakley Jensen",
  "Parker Mensah",
  "Reese Kowalski",
  "Sage Ibrahim",
  "Tatum Novak",
  "Umber Castillo",
  "Vale Osei",
  "Wren Takahashi",
  "Xen Kim",
  "Yael Cohen",
  "Zion Adeyemi",
];

export function kindCode(kind: string): string {
  return KIND_CODES[kind] ?? "tok";
}

export function derivePrivacySession(
  principalId: string | undefined,
  sessionSeed: string | undefined,
  requestId: string,
): { sessionKey: Buffer; sessionHash: string; seedUsed: string } {
  const master = deriveCredentialSubkey("privacy-shield-master-v1");
  const seedUsed =
    sessionSeed !== undefined && sessionSeed.trim().length > 0 ? sessionSeed.trim() : requestId;
  const sessionKey = createHmac("sha256", master)
    .update("privacy-session\0")
    .update(principalId ?? "anonymous")
    .update("\0")
    .update(seedUsed)
    .digest();
  const sessionHash = createHmac("sha256", master)
    .update("privacy-session-id\0")
    .update(principalId ?? "anonymous")
    .update("\0")
    .update(seedUsed)
    .digest("hex")
    .slice(0, 32);
  return { sessionKey, sessionHash, seedUsed };
}

function extractConversationText(value: unknown, depth = 0): string {
  if (depth > 6 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => extractConversationText(item, depth + 1))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["text", "content", "input_text", "output_text"]) {
      if (obj[key] !== undefined) {
        const extracted = extractConversationText(obj[key], depth + 1);
        if (extracted.length > 0) return extracted;
      }
    }
  }
  return "";
}

export function deriveConversationSeed(
  model: string,
  request: Record<string, unknown>,
): string | undefined {
  const messages = Array.isArray(request["messages"]) ? request["messages"] : undefined;
  const input = request["input"];
  const firstSystem = messages?.find(
    (m) =>
      typeof m === "object" && m !== null && (m as Record<string, unknown>)["role"] === "system",
  ) as Record<string, unknown> | undefined;
  const firstUser = messages?.find(
    (m) => typeof m === "object" && m !== null && (m as Record<string, unknown>)["role"] === "user",
  ) as Record<string, unknown> | undefined;
  const systemText = extractConversationText(firstSystem?.["content"]);
  const userText =
    extractConversationText(firstUser?.["content"]) || extractConversationText(input);
  if (systemText.length === 0 && userText.length === 0) return undefined;
  const master = deriveCredentialSubkey("privacy-shield-master-v1");
  return createHmac("sha256", master)
    .update("privacy-conversation\0")
    .update(model)
    .update("\0")
    .update(systemText.slice(0, 2000))
    .update("\0")
    .update(userText.slice(0, 2000))
    .digest("hex")
    .slice(0, 32);
}

export interface PrivacyVaultBackend {
  get(tokenId: string, sessionHash: string): PrivacyVaultEntry | undefined;
  getBySurrogate(sessionHash: string, surrogate: string): PrivacyVaultEntry | undefined;
  listSurrogates(sessionHash: string): PrivacyVaultEntry[];
  listSession(sessionHash: string): PrivacyVaultEntry[];
  countSession(sessionHash: string): number;
  has(tokenId: string, sessionHash: string): boolean;
  touch(tokenId: string, sessionHash: string): void;
  set(entry: PrivacyVaultEntry): void;
  delete(tokenId: string, sessionHash: string): void;
  evictOldest(sessionHash: string, count: number): void;
  enforceMaxSessions(maxSessions: number, keepSessionHash: string): void;
  cleanup(now: number): void;
  size(): number;
}

function zeroizeEntry(entry: PrivacyVaultEntry): void {
  try {
    entry.value.fill(0);
  } catch {
    // best effort
  }
}

export class MemoryVaultBackend implements PrivacyVaultBackend {
  private readonly entries = new Map<string, PrivacyVaultEntry>();
  private readonly surrogates = new Map<string, PrivacyVaultEntry>();

  private key(sessionHash: string, tokenId: string): string {
    return `${sessionHash}:${tokenId}`;
  }

  get(tokenId: string, sessionHash: string): PrivacyVaultEntry | undefined {
    const key = this.key(sessionHash, tokenId);
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.delete(tokenId, sessionHash);
      return undefined;
    }
    entry.lastUsedAt = Date.now();
    return entry;
  }

  getBySurrogate(sessionHash: string, surrogate: string): PrivacyVaultEntry | undefined {
    const entry = this.surrogates.get(`${sessionHash}:${surrogate}`);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.delete(entry.tokenId, sessionHash);
      return undefined;
    }
    entry.lastUsedAt = Date.now();
    return entry;
  }

  listSurrogates(sessionHash: string): PrivacyVaultEntry[] {
    const now = Date.now();
    return [...this.surrogates.entries()]
      .filter(([key, entry]) => key.startsWith(`${sessionHash}:`) && entry.expiresAt > now)
      .map(([, entry]) => entry);
  }

  listSession(sessionHash: string): PrivacyVaultEntry[] {
    const now = Date.now();
    return [...this.entries.entries()]
      .filter(([key, entry]) => key.startsWith(`${sessionHash}:`) && entry.expiresAt > now)
      .map(([, entry]) => entry);
  }

  countSession(sessionHash: string): number {
    const now = Date.now();
    let count = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (key.startsWith(`${sessionHash}:`) && entry.expiresAt > now) count++;
    }
    return count;
  }

  has(tokenId: string, sessionHash: string): boolean {
    const entry = this.entries.get(this.key(sessionHash, tokenId));
    if (entry === undefined) return false;
    if (entry.expiresAt <= Date.now()) {
      this.delete(tokenId, sessionHash);
      return false;
    }
    return true;
  }

  touch(tokenId: string, sessionHash: string): void {
    const entry = this.entries.get(this.key(sessionHash, tokenId));
    if (entry !== undefined) entry.lastUsedAt = Date.now();
  }

  set(entry: PrivacyVaultEntry): void {
    const key = this.key(entry.sessionHash, entry.tokenId);
    const existing = this.entries.get(key);
    if (existing !== undefined && existing !== entry) {
      if (existing.surrogate !== undefined) {
        this.surrogates.delete(`${entry.sessionHash}:${existing.surrogate}`);
      }
      zeroizeEntry(existing);
    }
    this.entries.set(key, entry);
    if (entry.surrogate !== undefined) {
      this.surrogates.set(`${entry.sessionHash}:${entry.surrogate}`, entry);
    }
  }

  delete(tokenId: string, sessionHash: string): void {
    const key = this.key(sessionHash, tokenId);
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    if (entry.surrogate !== undefined) this.surrogates.delete(`${sessionHash}:${entry.surrogate}`);
    this.entries.delete(key);
    zeroizeEntry(entry);
  }

  evictOldest(sessionHash: string, count: number): void {
    const candidates = this.listSession(sessionHash).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const entry of candidates.slice(0, count)) this.delete(entry.tokenId, sessionHash);
  }

  enforceMaxSessions(maxSessions: number, keepSessionHash: string): void {
    if (maxSessions <= 0) return;
    const sessions = new Map<string, number>();
    for (const [key, entry] of this.entries.entries()) {
      const session = key.slice(0, key.indexOf(":"));
      const lastUsed = sessions.get(session) ?? 0;
      if (entry.lastUsedAt > lastUsed) sessions.set(session, entry.lastUsedAt);
    }
    if (sessions.size <= maxSessions) return;
    const ordered = [...sessions.entries()].sort((a, b) => a[1] - b[1]);
    let count = ordered.length;
    for (const [session] of ordered) {
      if (count <= maxSessions) break;
      if (session === keepSessionHash) continue;
      for (const [key, entry] of [...this.entries.entries()]) {
        if (!key.startsWith(`${session}:`)) continue;
        this.entries.delete(key);
        if (entry.surrogate !== undefined) {
          this.surrogates.delete(`${session}:${entry.surrogate}`);
        }
        zeroizeEntry(entry);
      }
      count--;
    }
  }

  cleanup(now: number): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        if (entry.surrogate !== undefined)
          this.surrogates.delete(`${entry.sessionHash}:${entry.surrogate}`);
        zeroizeEntry(entry);
      }
    }
  }

  size(): number {
    return this.entries.size;
  }
}

interface VaultRow {
  token_id: string;
  session_hash: string;
  kind: string;
  action: string;
  value_ciphertext: string;
  surrogate: string | null;
  created_at: number;
  expires_at: number;
  last_used_at: number;
}

export class SqliteVaultBackend implements PrivacyVaultBackend {
  private aad(
    sessionHash: string,
    tokenId: string,
    kind: string,
    action: string,
    surrogate: string | null,
    expiresAt: number,
  ): string {
    return `${sessionHash}|${tokenId}|${kind}|${action}|${surrogate ?? ""}|${expiresAt}`;
  }

  private rowToEntry(row: VaultRow): PrivacyVaultEntry {
    const value = openCredentialWithAad(
      row.value_ciphertext,
      this.aad(row.session_hash, row.token_id, row.kind, row.action, row.surrogate, row.expires_at),
    );
    return {
      tokenId: row.token_id,
      sessionHash: row.session_hash,
      kind: row.kind,
      action: row.action as PrivacyAction,
      value: Buffer.from(value, "utf8"),
      ...(row.surrogate !== null ? { surrogate: row.surrogate } : {}),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
    };
  }

  get(tokenId: string, sessionHash: string): PrivacyVaultEntry | undefined {
    const db = getOperationalDb();
    const now = Date.now();
    const row = db
      .query(
        `SELECT token_id, session_hash, kind, action, value_ciphertext, surrogate, created_at, expires_at, last_used_at
         FROM privacy_vault WHERE token_id = $token_id AND session_hash = $session_hash AND expires_at > $now`,
      )
      .get({ $token_id: tokenId, $session_hash: sessionHash, $now: now }) as VaultRow | null;
    if (row === null) return undefined;
    db.query(
      "UPDATE privacy_vault SET last_used_at = $now WHERE token_id = $token_id AND session_hash = $session_hash",
    ).run({
      $now: now,
      $token_id: tokenId,
      $session_hash: sessionHash,
    });
    return this.rowToEntry({ ...row, last_used_at: now });
  }

  getBySurrogate(sessionHash: string, surrogate: string): PrivacyVaultEntry | undefined {
    const db = getOperationalDb();
    const now = Date.now();
    const row = db
      .query(
        `SELECT token_id, session_hash, kind, action, value_ciphertext, surrogate, created_at, expires_at, last_used_at
         FROM privacy_vault WHERE session_hash = $session_hash AND surrogate = $surrogate AND expires_at > $now
         ORDER BY last_used_at DESC LIMIT 1`,
      )
      .get({ $session_hash: sessionHash, $surrogate: surrogate, $now: now }) as VaultRow | null;
    if (row === null) return undefined;
    db.query(
      "UPDATE privacy_vault SET last_used_at = $now WHERE token_id = $token_id AND session_hash = $session_hash",
    ).run({
      $now: now,
      $token_id: row.token_id,
      $session_hash: sessionHash,
    });
    return this.rowToEntry({ ...row, last_used_at: now });
  }

  listSurrogates(sessionHash: string): PrivacyVaultEntry[] {
    const db = getOperationalDb();
    const now = Date.now();
    const rows = db
      .query(
        `SELECT token_id, session_hash, kind, action, value_ciphertext, surrogate, created_at, expires_at, last_used_at
         FROM privacy_vault WHERE session_hash = $session_hash AND surrogate IS NOT NULL AND expires_at > $now`,
      )
      .all({ $session_hash: sessionHash, $now: now }) as VaultRow[];
    return rows.map((row) => this.rowToEntry(row));
  }

  listSession(sessionHash: string): PrivacyVaultEntry[] {
    const db = getOperationalDb();
    const now = Date.now();
    const rows = db
      .query(
        `SELECT token_id, session_hash, kind, action, value_ciphertext, surrogate, created_at, expires_at, last_used_at
         FROM privacy_vault WHERE session_hash = $session_hash AND expires_at > $now`,
      )
      .all({ $session_hash: sessionHash, $now: now }) as VaultRow[];
    return rows.map((row) => this.rowToEntry(row));
  }

  countSession(sessionHash: string): number {
    const db = getOperationalDb();
    const row = db
      .query(
        "SELECT COUNT(*) AS count FROM privacy_vault WHERE session_hash = $session_hash AND expires_at > $now",
      )
      .get({ $session_hash: sessionHash, $now: Date.now() }) as { count: number } | null;
    return row?.count ?? 0;
  }

  has(tokenId: string, sessionHash: string): boolean {
    const row = getOperationalDb()
      .query(
        "SELECT 1 AS present FROM privacy_vault WHERE token_id = $token_id AND session_hash = $session_hash AND expires_at > $now",
      )
      .get({ $token_id: tokenId, $session_hash: sessionHash, $now: Date.now() }) as {
      present: number;
    } | null;
    return row !== null;
  }

  touch(tokenId: string, sessionHash: string): void {
    getOperationalDb()
      .query(
        "UPDATE privacy_vault SET last_used_at = $now WHERE token_id = $token_id AND session_hash = $session_hash",
      )
      .run({ $now: Date.now(), $token_id: tokenId, $session_hash: sessionHash });
  }

  set(entry: PrivacyVaultEntry): void {
    const db = getOperationalDb();
    const ciphertext = sealCredentialWithAad(
      entry.value.toString("utf8"),
      this.aad(
        entry.sessionHash,
        entry.tokenId,
        entry.kind,
        entry.action,
        entry.surrogate ?? null,
        entry.expiresAt,
      ),
    );
    db.query(
      `INSERT INTO privacy_vault (
         token_id, session_hash, kind, action, value_ciphertext, surrogate, created_at, expires_at, last_used_at
       ) VALUES (
         $token_id, $session_hash, $kind, $action, $value_ciphertext, $surrogate, $created_at, $expires_at, $last_used_at
       ) ON CONFLICT(token_id) DO UPDATE SET
         kind = excluded.kind,
         action = excluded.action,
         value_ciphertext = excluded.value_ciphertext,
         surrogate = excluded.surrogate,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at,
         last_used_at = excluded.last_used_at
       WHERE privacy_vault.session_hash = excluded.session_hash`,
    ).run({
      $token_id: entry.tokenId,
      $session_hash: entry.sessionHash,
      $kind: entry.kind,
      $action: entry.action,
      $value_ciphertext: ciphertext,
      $surrogate: entry.surrogate ?? null,
      $created_at: entry.createdAt,
      $expires_at: entry.expiresAt,
      $last_used_at: entry.lastUsedAt,
    });
  }

  delete(tokenId: string, sessionHash: string): void {
    getOperationalDb()
      .query(
        "DELETE FROM privacy_vault WHERE token_id = $token_id AND session_hash = $session_hash",
      )
      .run({ $token_id: tokenId, $session_hash: sessionHash });
  }

  evictOldest(sessionHash: string, count: number): void {
    const db = getOperationalDb();
    const rows = db
      .query(
        `SELECT token_id FROM privacy_vault WHERE session_hash = $session_hash
         ORDER BY last_used_at ASC LIMIT $limit`,
      )
      .all({ $session_hash: sessionHash, $limit: count }) as Array<{ token_id: string }>;
    for (const row of rows) this.delete(row.token_id, sessionHash);
  }

  enforceMaxSessions(maxSessions: number, keepSessionHash: string): void {
    if (maxSessions <= 0) return;
    const db = getOperationalDb();
    const rows = db
      .query(
        `SELECT session_hash, MAX(last_used_at) AS last_used
         FROM privacy_vault GROUP BY session_hash ORDER BY last_used ASC`,
      )
      .all() as Array<{ session_hash: string; last_used: number }>;
    let count = rows.length;
    for (const row of rows) {
      if (count <= maxSessions) break;
      if (row.session_hash === keepSessionHash) continue;
      db.query("DELETE FROM privacy_vault WHERE session_hash = $session_hash").run({
        $session_hash: row.session_hash,
      });
      count--;
    }
  }

  cleanup(now: number): void {
    getOperationalDb()
      .query("DELETE FROM privacy_vault WHERE expires_at <= $now")
      .run({ $now: now });
  }

  size(): number {
    const row = getOperationalDb().query("SELECT COUNT(*) AS count FROM privacy_vault").get() as {
      count: number;
    } | null;
    return row?.count ?? 0;
  }
}

export class StatelessVaultBackend implements PrivacyVaultBackend {
  get(): PrivacyVaultEntry | undefined {
    return undefined;
  }

  getBySurrogate(): PrivacyVaultEntry | undefined {
    return undefined;
  }

  listSurrogates(): PrivacyVaultEntry[] {
    return [];
  }

  listSession(): PrivacyVaultEntry[] {
    return [];
  }

  countSession(): number {
    return 0;
  }

  has(): boolean {
    return false;
  }

  touch(): void {}

  set(): void {}

  delete(): void {}

  evictOldest(): void {}

  enforceMaxSessions(): void {}

  cleanup(): void {}

  size(): number {
    return 0;
  }
}

export function createVaultBackend(
  backend: "memory" | "shared-sqlite" | "stateless",
): PrivacyVaultBackend {
  if (backend === "shared-sqlite") return new SqliteVaultBackend();
  if (backend === "stateless") return new StatelessVaultBackend();
  return new MemoryVaultBackend();
}

export interface PrivacyVaultOptions {
  sessionKey: Buffer;
  sessionHash: string;
  backend: PrivacyVaultBackend;
  ttlSeconds: number;
  maxEntriesPerSession: number;
  maxSessions?: number;
}

interface ParsedToken {
  stateless: boolean;
  code: string;
  tokenId?: string;
  payload?: string;
  checksum: string;
  body: string;
}

export class PrivacyVault {
  private readonly sessionKey: Buffer;
  private readonly sessionHash: string;
  private readonly backend: PrivacyVaultBackend;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxSessions: number;
  private readonly surrogateMap = new Map<string, PrivacyVaultEntry>();

  constructor(options: PrivacyVaultOptions) {
    this.sessionKey = options.sessionKey;
    this.sessionHash = options.sessionHash;
    this.backend = options.backend;
    this.ttlMs = options.ttlSeconds * 1000;
    this.maxEntries = options.maxEntriesPerSession;
    this.maxSessions = options.maxSessions ?? 1_000;
    this.backend.enforceMaxSessions(this.maxSessions, this.sessionHash);
    for (const entry of this.backend.listSurrogates(this.sessionHash)) {
      if (entry.surrogate !== undefined) this.surrogateMap.set(entry.surrogate, entry);
    }
  }

  get backendKind(): string {
    if (this.backend instanceof SqliteVaultBackend) return "shared-sqlite";
    if (this.backend instanceof StatelessVaultBackend) return "stateless";
    return "memory";
  }

  private tokenIdFor(kind: string, value: string, counter = 0): string {
    return createHmac("sha256", this.sessionKey)
      .update(kind)
      .update("\0")
      .update(value)
      .update("\0")
      .update(String(counter))
      .digest("hex")
      .slice(0, 16);
  }

  private checksumFor(body: string): string {
    return createHmac("sha256", this.sessionKey)
      .update("chk\0")
      .update(body)
      .digest("hex")
      .slice(0, 4);
  }

  private makeToken(kind: string, tokenId: string): string {
    const body = `mpv1_${kindCode(kind)}_${tokenId}`;
    return `${body}_${this.checksumFor(body)}`;
  }

  private parseToken(token: string): ParsedToken | undefined {
    const stateful = TOKEN_RE.exec(token);
    if (stateful !== null) {
      const code = stateful[1]!.toLowerCase();
      const tokenId = stateful[2]!.toLowerCase();
      const checksum = stateful[3]!.toLowerCase();
      return { stateless: false, code, tokenId, checksum, body: `mpv1_${code}_${tokenId}` };
    }
    const stateless = STATELESS_TOKEN_RE.exec(token);
    if (stateless !== null) {
      const code = stateless[1]!.toLowerCase();
      const payload = stateless[2]!;
      const checksum = stateless[3]!.toLowerCase();
      return {
        stateless: true,
        code,
        payload,
        checksum,
        body: `mpv1s_${code}_${payload}`,
      };
    }
    return undefined;
  }

  private checksumValid(parsed: { checksum: string; body: string }): boolean {
    const expected = this.checksumFor(parsed.body);
    const a = Buffer.from(parsed.checksum, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private ensureCapacity(): void {
    this.backend.cleanup(Date.now());
    const current = this.backend.countSession(this.sessionHash);
    if (current >= this.maxEntries) {
      this.backend.evictOldest(this.sessionHash, Math.max(1, current - this.maxEntries + 1));
    }
  }

  private statelessTokenize(value: string, kind: string, action: PrivacyAction): string {
    if (Buffer.byteLength(value, "utf8") > STATELESS_MAX_VALUE_BYTES) {
      return `[REDACTED:${kind}]`;
    }
    const code = kindCode(kind);
    const payload = JSON.stringify({
      v: 1,
      kind,
      action,
      value,
      exp: Date.now() + this.ttlMs,
    });
    const sealed = sealCredentialWithAad(payload, `${this.sessionHash}|${code}`);
    const ciphertext = sealed.startsWith("enc:v1:") ? sealed.slice("enc:v1:".length) : sealed;
    const body = `mpv1s_${code}_${ciphertext}`;
    return `${body}_${this.checksumFor(body)}`;
  }

  private statelessLookup(parsed: ParsedToken): PrivacyVaultEntry | undefined {
    if (parsed.payload === undefined) return undefined;
    try {
      const raw = openCredentialWithAad(
        `enc:v1:${parsed.payload}`,
        `${this.sessionHash}|${parsed.code}`,
      );
      const obj = JSON.parse(raw) as unknown;
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
      const record = obj as Record<string, unknown>;
      if (
        record["v"] !== 1 ||
        typeof record["kind"] !== "string" ||
        typeof record["action"] !== "string" ||
        typeof record["value"] !== "string" ||
        typeof record["exp"] !== "number"
      ) {
        return undefined;
      }
      if (kindCode(record["kind"]) !== parsed.code) return undefined;
      const now = Date.now();
      if (record["exp"] <= now) return undefined;
      return {
        tokenId: `stateless_${parsed.checksum}`,
        sessionHash: this.sessionHash,
        kind: record["kind"],
        action: record["action"] as PrivacyAction,
        value: Buffer.from(record["value"], "utf8"),
        createdAt: now,
        expiresAt: record["exp"],
        lastUsedAt: now,
      };
    } catch {
      return undefined;
    }
  }

  tokenize(value: string, kind: string, action: PrivacyAction = "vault"): string {
    if (this.backend instanceof StatelessVaultBackend) {
      return this.statelessTokenize(value, kind, action);
    }
    for (let counter = 0; counter < 4; counter++) {
      const tokenId = this.tokenIdFor(kind, value, counter);
      const token = this.makeToken(kind, tokenId);
      const existing = this.backend.get(tokenId, this.sessionHash);
      if (existing !== undefined) {
        if (existing.value.toString("utf8") === value && existing.kind === kind) return token;
        continue;
      }
      this.ensureCapacity();
      const now = Date.now();
      this.backend.set({
        tokenId,
        sessionHash: this.sessionHash,
        kind,
        action,
        value: Buffer.from(value, "utf8"),
        createdAt: now,
        expiresAt: now + this.ttlMs,
        lastUsedAt: now,
      });
      return token;
    }
    throw new Error("Unable to allocate a unique privacy token");
  }

  surrogate(value: string, kind: string): string {
    if (this.backend instanceof StatelessVaultBackend) {
      return this.tokenize(value, kind, "vault");
    }
    for (let counter = 0; counter < 16; counter++) {
      const candidate = this.generateSurrogate(value, kind, counter);
      if (candidate === undefined) return this.tokenize(value, kind, "vault");
      const existing = this.backend.getBySurrogate(this.sessionHash, candidate);
      if (existing !== undefined) {
        if (existing.value.toString("utf8") === value && existing.kind === kind) return candidate;
        continue;
      }
      this.ensureCapacity();
      const tokenId = `sur_${createHmac("sha256", this.sessionKey)
        .update("surrogate-id\0")
        .update(kind)
        .update("\0")
        .update(value)
        .update("\0")
        .update(String(counter))
        .digest("hex")
        .slice(0, 16)}`;
      const now = Date.now();
      const entry: PrivacyVaultEntry = {
        tokenId,
        sessionHash: this.sessionHash,
        kind,
        action: "surrogate",
        value: Buffer.from(value, "utf8"),
        surrogate: candidate,
        createdAt: now,
        expiresAt: now + this.ttlMs,
        lastUsedAt: now,
      };
      try {
        this.backend.set(entry);
      } catch (err) {
        if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) continue;
        throw err;
      }
      this.surrogateMap.set(candidate, entry);
      return candidate;
    }
    return this.tokenize(value, kind, "vault");
  }

  private generateSurrogate(value: string, kind: string, counter: number): string | undefined {
    const digest = createHmac("sha256", this.sessionKey)
      .update("surrogate\0")
      .update(kind)
      .update("\0")
      .update(value)
      .update("\0")
      .update(String(counter))
      .digest();
    const hex = digest.toString("hex");
    if (kind === "pii.email") return `user_${hex.slice(0, 8)}@example.invalid`;
    if (kind === "pii.phone") {
      const n = digest[0]! % 100;
      return `+1 555 01${String(n).padStart(2, "0")}`;
    }
    if (kind === "net.ip") {
      const range = digest[0]! % 3;
      const last = 1 + (digest[1]! % 254);
      if (range === 0) return `192.0.2.${last}`;
      if (range === 1) return `198.51.100.${last}`;
      return `203.0.113.${last}`;
    }
    if (kind === "net.mac") {
      return `02:00:00:${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}`;
    }
    if (kind === "pii.person") {
      return SURROGATE_NAME_POOL[digest[0]! % SURROGATE_NAME_POOL.length]!;
    }
    if (kind === "pii.address") {
      return `${100 + (digest[0]! % 800)} Example St, Exampleville`;
    }
    if (kind === "net.url") {
      return `https://example.invalid/${hex.slice(0, 10)}`;
    }
    return undefined;
  }

  lookupToken(token: string): PrivacyVaultEntry | undefined {
    const parsed = this.parseToken(token);
    if (parsed === undefined || !this.checksumValid(parsed)) return undefined;
    if (parsed.stateless) return this.statelessLookup(parsed);
    if (parsed.tokenId === undefined) return undefined;
    const entry = this.backend.get(parsed.tokenId, this.sessionHash);
    if (entry === undefined) return undefined;
    if (kindCode(entry.kind) !== parsed.code) return undefined;
    return entry;
  }

  lookupSurrogate(surrogate: string): PrivacyVaultEntry | undefined {
    const cached = this.surrogateMap.get(surrogate);
    if (cached !== undefined) {
      if (cached.expiresAt <= Date.now()) {
        this.surrogateMap.delete(surrogate);
        return undefined;
      }
      if (!this.backend.has(cached.tokenId, this.sessionHash)) {
        this.surrogateMap.delete(surrogate);
        return undefined;
      }
      const now = Date.now();
      cached.lastUsedAt = now;
      this.backend.touch(cached.tokenId, this.sessionHash);
      return cached;
    }
    const entry = this.backend.getBySurrogate(this.sessionHash, surrogate);
    if (entry !== undefined && entry.surrogate !== undefined) {
      this.surrogateMap.set(entry.surrogate, entry);
    }
    return entry;
  }

  private looksLikeSurrogate(value: string): boolean {
    return (
      /@example\.invalid$/i.test(value) ||
      /^\+1 555 01\d{2}$/.test(value) ||
      /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(value) ||
      /^02:00:00:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}$/i.test(value) ||
      /Exampleville$/.test(value) ||
      /^https:\/\/example\.invalid\//.test(value) ||
      SURROGATE_NAME_POOL.includes(value)
    );
  }

  isKnownTokenOrSurrogate(value: string): boolean {
    if (this.surrogateMap.has(value)) return true;
    if (this.looksLikeSurrogate(value) && this.lookupSurrogate(value) !== undefined) return true;
    return this.lookupToken(value) !== undefined;
  }

  findTokensInText(text: string): Array<{ token: string; entry: PrivacyVaultEntry }> {
    const out: Array<{ token: string; entry: PrivacyVaultEntry }> = [];
    TOKEN_SCAN_RE.lastIndex = 0;
    for (const match of text.matchAll(TOKEN_SCAN_RE)) {
      const token = match[0]!;
      const entry = this.lookupToken(token);
      if (entry !== undefined) out.push({ token, entry });
    }
    return out;
  }

  private surrogateOccursIn(text: string, surrogate: string): boolean {
    const escaped = surrogate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text);
  }

  findSurrogatesInText(text: string): Array<{ surrogate: string; entry: PrivacyVaultEntry }> {
    const out: Array<{ surrogate: string; entry: PrivacyVaultEntry }> = [];
    if (this.surrogateMap.size === 0 && this.backend instanceof SqliteVaultBackend) {
      for (const entry of this.backend.listSurrogates(this.sessionHash)) {
        if (entry.surrogate !== undefined) this.surrogateMap.set(entry.surrogate, entry);
      }
    }
    for (const surrogate of [...this.surrogateMap.keys()]) {
      if (this.surrogateOccursIn(text, surrogate)) {
        const entry = this.lookupSurrogate(surrogate);
        if (entry !== undefined) out.push({ surrogate, entry });
      }
    }
    return out;
  }

  rehydrateText(text: string): { text: string; rehydrated: number } {
    const surrogates = [...this.surrogateMap.keys()].sort((a, b) => b.length - a.length);
    if (surrogates.length === 0) {
      let rehydrated = 0;
      const out = text.replace(TOKEN_SCAN_RE, (token) => {
        const entry = this.lookupToken(token);
        if (entry === undefined) return token;
        rehydrated++;
        return entry.value.toString("utf8");
      });
      return { text: out, rehydrated };
    }
    const tokenPattern = "mpv1s?_[a-z]{2,6}_[A-Za-z0-9_-]+_[0-9a-f]{4}";
    const surrogatePatterns = surrogates.map((surrogate) => {
      const escaped = surrogate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`;
    });
    const combined = new RegExp([tokenPattern, ...surrogatePatterns].join("|"), "gi");
    let rehydrated = 0;
    const out = text.replace(combined, (match) => {
      if (/^mpv1s?_/i.test(match)) {
        const entry = this.lookupToken(match);
        if (entry === undefined) return match;
        rehydrated++;
        return entry.value.toString("utf8");
      }
      const entry = this.lookupSurrogate(match);
      if (entry === undefined) return match;
      rehydrated++;
      return entry.value.toString("utf8");
    });
    return { text: out, rehydrated };
  }

  maxSurrogateLength(): number {
    let max = 0;
    for (const surrogate of this.surrogateMap.keys()) max = Math.max(max, surrogate.length);
    return max;
  }

  usesStatelessBackend(): boolean {
    return this.backend instanceof StatelessVaultBackend;
  }

  maxTokenLength(): number {
    return this.usesStatelessBackend() ? STATELESS_MAX_TOKEN_LENGTH : 0;
  }

  /**
   * Return a safe prefix length that does not split a token or surrogate.
   */
  adjustSafePrefix(text: string, safeLen: number): number {
    if (safeLen <= 0) return 0;
    if (safeLen >= text.length) return text.length;
    let limit = safeLen;
    if (
      limit > 0 &&
      limit < text.length &&
      text.charCodeAt(limit - 1) >= 0xd800 &&
      text.charCodeAt(limit - 1) <= 0xdbff &&
      text.charCodeAt(limit) >= 0xdc00 &&
      text.charCodeAt(limit) <= 0xdfff
    ) {
      limit--;
    }
    const prefix = text.slice(0, limit);
    const partialToken = /(?:^|[^A-Za-z0-9_])(mpv1s?(?:_[A-Za-z0-9_-]*)?|mpv|mp|m)$/i.exec(prefix);
    if (partialToken !== null) {
      const tokenPart = partialToken[1]!;
      const start = partialToken.index + (partialToken[0].length - tokenPart.length);
      const rest = text.slice(limit);
      const lower = tokenPart.toLowerCase();
      const expected =
        lower === "m"
          ? /^p/i
          : lower === "mp"
            ? /^v/i
            : lower === "mpv"
              ? /^1/i
              : lower === "mpv1"
                ? /^[_s]/i
                : lower === "mpv1s"
                  ? /^_/i
                  : /^[A-Za-z0-9_-]/;
      if (this.parseToken(tokenPart) === undefined && expected.test(rest)) {
        limit = Math.min(limit, start);
      }
    }
    for (const surrogate of this.surrogateMap.keys()) {
      const start = text.lastIndexOf(surrogate, limit + surrogate.length);
      if (start >= 0 && start < limit && start + surrogate.length > limit) {
        limit = Math.min(limit, start);
      }
      const tail = text.slice(Math.max(0, limit - surrogate.length + 1), limit);
      for (let k = Math.min(tail.length, surrogate.length - 1); k > 0; k--) {
        if (tail.endsWith(surrogate.slice(0, k))) {
          limit = Math.min(limit, limit - k);
          break;
        }
      }
    }
    return Math.max(0, limit);
  }

  size(): number {
    return this.backend.countSession(this.sessionHash);
  }

  snapshot(): PrivacyVaultSnapshot {
    const entries: PrivacyVaultSnapshotEntry[] = this.backend
      .listSession(this.sessionHash)
      .map((entry) => ({
        tokenId: entry.tokenId,
        kind: entry.kind,
        action: entry.action,
        value: entry.value.toString("base64"),
        ...(entry.surrogate !== undefined ? { surrogate: entry.surrogate } : {}),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      }));
    return { version: 1, entries };
  }

  restore(snapshot: PrivacyVaultSnapshot): number {
    let restored = 0;
    const now = Date.now();
    for (const entry of snapshot.entries) {
      if (entry.expiresAt <= now) continue;
      const value = Buffer.from(entry.value, "base64");
      const restoredEntry: PrivacyVaultEntry = {
        tokenId: entry.tokenId,
        sessionHash: this.sessionHash,
        kind: entry.kind,
        action: entry.action,
        value,
        ...(entry.surrogate !== undefined ? { surrogate: entry.surrogate } : {}),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        lastUsedAt: now,
      };
      this.ensureCapacity();
      this.backend.set(restoredEntry);
      if (entry.surrogate !== undefined) this.surrogateMap.set(entry.surrogate, restoredEntry);
      restored++;
    }
    return restored;
  }

  cleanup(): void {
    this.backend.cleanup(Date.now());
    const now = Date.now();
    for (const [surrogate, entry] of [...this.surrogateMap.entries()]) {
      if (entry.expiresAt <= now || !this.backend.has(entry.tokenId, this.sessionHash)) {
        this.surrogateMap.delete(surrogate);
      }
    }
  }

  destroy(): void {
    this.sessionKey.fill(0);
    for (const entry of this.surrogateMap.values()) zeroizeEntry(entry);
    this.surrogateMap.clear();
  }
}

export function randomSessionNonce(): string {
  return randomBytes(16).toString("hex");
}
