import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getStorageDir } from "../storage/storage-paths.ts";

const PREFIX = "enc:v1:";

/**
 * Encrypts provider credentials with AES-256-GCM.
 *
 * Production should set MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY. For local and
 * single-node installs, a random 256-bit key is generated once beside the
 * operational database with mode 0600.
 */
export function sealCredential(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const key = credentialKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${Buffer.concat([iv, tag, ciphertext]).toString("base64url")}`;
}

export function deriveCredentialSubkey(label: string): Buffer {
  return createHmac("sha256", credentialKey()).update(label, "utf8").digest();
}

/** AES-256-GCM seal with additional authenticated data (binds ciphertext to context). */
export function sealCredentialWithAad(value: string, aad: string): string {
  const key = credentialKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${Buffer.concat([iv, tag, ciphertext]).toString("base64url")}`;
}

export function openCredentialWithAad(value: string, aad: string): string {
  if (!value.startsWith(PREFIX)) {
    throw new Error("Stored credential ciphertext is missing the encryption prefix");
  }
  const packed = Buffer.from(value.slice(PREFIX.length), "base64url");
  if (packed.length < 28) throw new Error("Stored credential ciphertext is malformed");
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", credentialKey(), iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function openCredential(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  // Backward compatibility for credentials written before migration v7.
  if (!value.startsWith(PREFIX)) return value;
  const packed = Buffer.from(value.slice(PREFIX.length), "base64url");
  if (packed.length < 28) throw new Error("Stored credential ciphertext is malformed");
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", credentialKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

let cachedFileKey: Buffer | undefined;
let cachedFileKeyPath: string | undefined;
let cachedEnvKey: Buffer | undefined;
let cachedEnvKeySource: string | undefined;

function credentialKey(): Buffer {
  const configured = process.env["MODEL_PROXY_CREDENTIAL_ENCRYPTION_KEY"]?.trim();
  if (configured !== undefined && configured.length > 0) {
    if (cachedEnvKeySource !== configured) {
      cachedEnvKey = normalizeKey(configured);
      cachedEnvKeySource = configured;
    }
    return cachedEnvKey!;
  }
  const path = join(getStorageDir("operational"), ".credential-key");
  if (cachedFileKey !== undefined && cachedFileKeyPath === path) return cachedFileKey;
  if (!existsSync(path)) {
    try {
      writeFileSync(path, randomBytes(32).toString("base64url"), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best effort on filesystems that do not support POSIX modes.
  }
  const rawKey = readFileSync(path, "utf8").trim();
  if (rawKey.length === 0) {
    throw new Error("Credential encryption key file is empty");
  }
  cachedFileKey = normalizeKey(rawKey);
  cachedFileKeyPath = path;
  return cachedFileKey;
}

function normalizeKey(value: string): Buffer {
  if (value.length === 0) throw new Error("Credential encryption key must not be empty");
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9_-]+$/.test(value)) {
    try {
      const decoded = Buffer.from(value, "base64url");
      if (decoded.length === 32) return decoded;
    } catch {
      // Fall through to passphrase derivation.
    }
  }
  return createHash("sha256").update(value, "utf8").digest();
}
