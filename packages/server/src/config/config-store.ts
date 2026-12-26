import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { openCredential, sealCredential } from "../accounts/secret-box.ts";
import { createLogger } from "../observability/logger.ts";
import { isObject } from "../shared/utils.ts";
import { getWritableConfigDir } from "./paths.ts";

const log = createLogger("config.store");

/**
 * UI-managed runtime configuration, replacing the old `.env` editor.
 *
 * Two JSON files under `<dataDir>/config/`:
 *   - settings.json  plain key/value settings (host, ports, tuning knobs)
 *   - secrets.json   secret values (API keys, tokens) sealed with AES-256-GCM,
 *                    optionally SOPS (age) encrypted as a whole; see
 *                    `docs/secrets-sops.md`.
 *
 * Values are hydrated into `process.env` at boot so every existing consumer
 * keeps working. Real environment variables set by the operator always win —
 * hydration never overwrites a variable that is already set, which keeps
 * Docker/CI overrides working with zero extra code.
 */

const SETTINGS_FILE = "settings.json";
const SECRETS_FILE = "secrets.json";

const SECRET_KEY_PATTERNS: RegExp[] = [
  /KEY$/i,
  /_KEY_/i,
  /SECRET$/i,
  /TOKEN$/i,
  /PASSWORD$/i,
  /PROXY_\d+$/i,
];

export function isSecretKey(name: string): boolean {
  return SECRET_KEY_PATTERNS.some((re) => re.test(name));
}

interface SettingsFileShape {
  version: 1;
  settings: Record<string, string>;
}

interface SecretsFileShape {
  version: 1;
  secrets: Record<string, string>;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function settingsPath(): string {
  return join(getWritableConfigDir(), SETTINGS_FILE);
}

function secretsPath(): string {
  return join(getWritableConfigDir(), SECRETS_FILE);
}

function readJson(path: string, fallback: unknown): unknown {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    log.error("unreadable config store file; failing closed", {
      path,
      err: String(err),
    });
    throw new Error(`Cannot read config store file ${path}: ${(err as Error).message}`, {
      cause: err,
    });
  }
}

function writeJson(path: string, value: unknown, mode = 0o600): void {
  writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n", mode);
}

/** Temp file + fsync + rename, so a crash never leaves a torn config file. */
function writeFileAtomic(path: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, text, {
      encoding: "utf8",
      mode,
      flag: "wx",
    });
    const fd = openSync(tempPath, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, path);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function readSettingsFile(): Record<string, string> {
  const file = readJson(settingsPath(), { version: 1, settings: {} });
  if (!isObject(file) || file["version"] !== 1 || !isStringRecord(file["settings"])) {
    throw new Error(`Invalid settings config store shape in ${settingsPath()}`);
  }
  return { ...file["settings"] };
}

// ---------- Optional SOPS (age) encryption of secrets.json ----------
// Values inside secrets.json are always AES-256-GCM sealed; SOPS adds a second,
// file-level layer whose key never touches the proxy's own data directory.

const SOPS_BIN = (): string => process.env["MODEL_PROXY_SOPS_BIN"]?.trim() || "sops";

/** True when a parsed JSON document carries SOPS metadata. */
export function isSopsDocument(value: unknown): boolean {
  return isObject(value) && isObject(value["sops"]);
}

function sopsRequired(): boolean {
  const v = process.env["MODEL_PROXY_SECRETS_SOPS"]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "required";
}

const SOPS_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "SOPS_AGE_KEY_FILE",
  "SOPS_AGE_KEY",
  "SOPS_AGE_KEY_CMD",
  "SOPS_AGE_SSH_PRIVATE_KEY_FILE",
];

function runSops(args: string[]): string {
  // Only the variables sops needs: hydrated provider keys never reach the child.
  const env: Record<string, string> = {};
  for (const k of SOPS_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return execFileSync(SOPS_BIN(), ["--disable-version-check", ...args], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** age recipients for re-encryption: env override, else the ones already on the file. */
function sopsRecipients(existing: unknown): string[] {
  const env = process.env["MODEL_PROXY_SOPS_AGE_RECIPIENTS"]?.trim();
  if (env) return env.split(/[\s,]+/).filter((r) => r.length > 0);
  const age = (existing as { sops?: { age?: Array<{ recipient?: string }> } } | undefined)?.sops
    ?.age;
  return (age ?? []).map((a) => a.recipient ?? "").filter((r) => r.length > 0);
}

let sopsManaged = false;
let sopsKnownRecipients: string[] = [];

function validSecretsShape(file: unknown, origin: string): Record<string, string> {
  if (!isObject(file) || file["version"] !== 1 || !isStringRecord(file["secrets"])) {
    throw new Error(`Invalid secrets config store shape in ${origin}`);
  }
  return { ...file["secrets"] };
}

/** Sealed (still AES-encrypted) secret values. Fails closed on anything unreadable. */
function readSealedSecrets(): Record<string, string> {
  const path = secretsPath();
  if (!existsSync(path)) {
    sopsManaged = sopsRequired();
    return {};
  }
  const raw = readJson(path, undefined);
  if (!isSopsDocument(raw)) {
    if (sopsRequired()) {
      throw new Error("MODEL_PROXY_SECRETS_SOPS is set but secrets.json is not SOPS-encrypted");
    }
    sopsManaged = false;
    return validSecretsShape(raw, path);
  }
  sopsManaged = true;
  sopsKnownRecipients = sopsRecipients(raw);
  // A SOPS file that cannot be decrypted must not boot with zero keys.
  let plain: string;
  try {
    plain = runSops(["--decrypt", "--input-type", "json", "--output-type", "json", path]);
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").split("\n")[0];
    throw new Error(
      `failed to decrypt SOPS secrets.json (is SOPS_AGE_KEY_FILE mounted?): ${stderr || String(err)}`,
    );
  }
  return validSecretsShape(JSON.parse(plain) as unknown, `${path} (decrypted)`);
}

function writeSecretsDocument(doc: SecretsFileShape): void {
  const path = secretsPath();
  if (!sopsManaged && !sopsRequired()) {
    writeJson(path, doc, 0o600);
    return;
  }
  const recipients =
    sopsKnownRecipients.length > 0 ? sopsKnownRecipients : sopsRecipients(undefined);
  if (recipients.length === 0) {
    throw new Error(
      "secrets.json is SOPS-managed but no age recipients are known (set MODEL_PROXY_SOPS_AGE_RECIPIENTS)",
    );
  }
  mkdirSync(dirname(path), { recursive: true });
  // Values in the plaintext temp file are already AES-256-GCM sealed; it lives
  // for one sops call only.
  const tmp = `${path}.${process.pid}.${randomUUID()}.plain.json`;
  try {
    writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    const args = ["--encrypt", "--input-type", "json", "--output-type", "json"];
    for (const r of recipients) args.push("--age", r);
    writeFileAtomic(path, runSops([...args, tmp]), 0o600);
    sopsManaged = true;
    sopsKnownRecipients = recipients;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readSecretsFile(): Record<string, string> {
  const sealed = readSealedSecrets();
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(sealed)) {
    try {
      const opened = openCredential(value);
      if (opened !== undefined) out[name] = opened;
    } catch (err) {
      log.warn("failed to unseal secret; skipping", { name, err: String(err) });
    }
  }
  return out;
}

function persistSettings(settings: Record<string, string>): void {
  writeJson(settingsPath(), { version: 1, settings } satisfies SettingsFileShape);
  invalidateConfigCache();
}

function persistSecrets(secrets: Record<string, string>): void {
  const sealed: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    const sealedValue = sealCredential(value);
    if (sealedValue !== undefined) sealed[name] = sealedValue;
  }
  writeSecretsDocument({ version: 1, secrets: sealed } satisfies SecretsFileShape);
  invalidateConfigCache();
}

let cachedValues: Record<string, string> | undefined;
let cachedConfigDir: string | undefined;

function invalidateConfigCache(): void {
  cachedValues = undefined;
}

/** Force the next readConfigValues to hit disk. Used by tests. */
export function resetConfigCacheForTests(): void {
  invalidateConfigCache();
  cachedConfigDir = undefined;
}

/** Merged view of every stored value (secrets decrypted). Returns a copy so
 * callers can never mutate the cache in place. */
export function readConfigValues(): Record<string, string> {
  const dir = getWritableConfigDir();
  if (cachedValues === undefined || cachedConfigDir !== dir) {
    cachedConfigDir = dir;
    cachedValues = { ...readSettingsFile(), ...readSecretsFile() };
  }
  return { ...cachedValues };
}

export interface ConfigEntry {
  key: string;
  value: string;
  masked: boolean;
}

function maskValue(value: string): string {
  if (value.length <= 4) return "****";
  return `${value.slice(0, 2)}***${value.slice(-4)}`;
}

/** Entries for the admin UI. Secret values are masked unless requested. */
export function listConfigEntries(options: { includeValues?: boolean } = {}): ConfigEntry[] {
  const merged = readConfigValues();
  return Object.entries(merged)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      const masked = isSecretKey(key);
      return {
        key,
        value: options.includeValues === true || !masked ? value : maskValue(value),
        masked,
      };
    });
}

const VALID_KEY = /^[A-Z_][A-Z0-9_]*$/;

// Track values written by this module separately from the operator's process
// environment. A UI write or delete must never overwrite an operator override,
// including when the override appeared after this module was imported.
const operatorEnvKeys = new Set(Object.keys(process.env));
const managedEnvValues = new Map<string, string>();

function refreshOperatorEnv(): void {
  for (const [key, managedValue] of managedEnvValues) {
    if (process.env[key] !== managedValue) {
      operatorEnvKeys.add(key);
      managedEnvValues.delete(key);
    }
  }
  for (const key of Object.keys(process.env)) {
    if (!managedEnvValues.has(key)) operatorEnvKeys.add(key);
  }
}

function setManagedEnv(key: string, value: string): void {
  if (operatorEnvKeys.has(key)) return;
  process.env[key] = value;
  managedEnvValues.set(key, value);
}

function deleteManagedEnv(key: string): void {
  managedEnvValues.delete(key);
  if (!operatorEnvKeys.has(key)) delete process.env[key];
}

/**
 * Replace the full stored config with `entries` (the admin editor semantics —
 * same as the old whole-file `.env` write). Empty values delete the key.
 */
/**
 * One entry of a full replacement. `keepFrom` names a currently stored key
 * whose value is carried over unchanged: the admin UI only ever sees masked
 * secret values, so untouched secrets are sent by reference rather than by
 * their (masked) display text.
 */
export type ConfigEntryInput = { key: string; value: string } | { key: string; keepFrom: string };

export function replaceConfigValues(entries: ConfigEntryInput[]): {
  applied: number;
  skipped: string[];
} {
  const skipped: string[] = [];
  const settings: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const before = readConfigValues();
  for (const entry of entries) {
    const { key } = entry;
    const value = "keepFrom" in entry ? before[entry.keepFrom] : entry.value;
    if (!VALID_KEY.test(key) || value === undefined) {
      skipped.push(key);
      continue;
    }
    if (value.length === 0) continue;
    if (isSecretKey(key)) secrets[key] = value;
    else settings[key] = value;
  }

  persistSettings(settings);
  persistSecrets(secrets);

  // Apply live so key rotation picks up changes immediately. Operator-owned
  // variables remain authoritative even when the same stored key is replaced
  // or deleted through the UI.
  refreshOperatorEnv();
  const after = { ...settings, ...secrets };
  for (const key of Object.keys(before)) {
    if (!(key in after)) deleteManagedEnv(key);
  }
  for (const [key, value] of Object.entries(after)) {
    setManagedEnv(key, value);
  }

  log.info("config store persisted", {
    settings: Object.keys(settings).length,
    secrets: Object.keys(secrets).length,
  });
  return { applied: Object.keys(after).length, skipped };
}

/**
 * Merge `updates` into the store without touching unrelated keys. Keys whose
 * names start with one of `removePrefixes` and are not part of `updates` are
 * deleted (used by proxy discovery to replace the shared proxy pool).
 */
export function upsertConfigValues(
  updates: Record<string, string>,
  options: { removePrefixes?: string[] } = {},
): { applied: number; removed: string[] } {
  const removePrefixes = options.removePrefixes ?? [];
  const settings = readSettingsFile();
  const secrets = readSecretsFile();
  const removed: string[] = [];

  for (const bucket of [settings, secrets]) {
    for (const key of Object.keys(bucket)) {
      if (removePrefixes.some((prefix) => key.startsWith(prefix)) && !(key in updates)) {
        delete bucket[key];
        removed.push(key);
      }
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!VALID_KEY.test(key)) continue;
    delete settings[key];
    delete secrets[key];
    if (value.length === 0) {
      removed.push(key);
      continue;
    }
    if (isSecretKey(key)) secrets[key] = value;
    else settings[key] = value;
  }

  persistSettings(settings);
  persistSecrets(secrets);

  refreshOperatorEnv();
  for (const [key, value] of Object.entries(updates)) {
    if (value.length === 0) deleteManagedEnv(key);
    else setManagedEnv(key, value);
  }
  for (const key of removed) {
    if (!(key in updates)) deleteManagedEnv(key);
  }

  log.info("config store updated in place", {
    applied: Object.keys(updates).length,
    removed: removed.length,
  });
  return { applied: Object.keys(updates).length, removed };
}

/**
 * Hydrate stored values into `process.env`. Called once at boot, before any
 * module reads env-derived constants. Never overwrites variables the operator
 * already set — real environment variables are overrides by design.
 */
export function hydrateProcessEnv(): number {
  let applied = 0;
  const values = readConfigValues();
  refreshOperatorEnv();
  for (const [key, value] of Object.entries(values)) {
    if (operatorEnvKeys.has(key)) continue;
    if (process.env[key] !== undefined) {
      operatorEnvKeys.add(key);
      continue;
    }
    setManagedEnv(key, value);
    applied += 1;
  }
  return applied;
}
