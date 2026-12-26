import { isIP } from "node:net";

import type { PrivacyValidator } from "@model-proxy/contracts/schemas/privacy.ts";

export function shannonEntropy(value: string): number {
  const chars = [...value];
  if (chars.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of chars) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / chars.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function luhnValid(value: string): boolean {
  if (/[^0-9\s-]/.test(value)) return false;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^0+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

export function ibanValid(value: string): boolean {
  const compact = value.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const digits = code >= 65 && code <= 90 ? String(code - 55) : ch;
    for (const digit of digits) {
      remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
    }
  }
  return remainder === 1;
}

export function jwtValid(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 3) return false;
  if (parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as unknown;
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    return (
      typeof header === "object" &&
      header !== null &&
      !Array.isArray(header) &&
      typeof payload === "object" &&
      payload !== null &&
      !Array.isArray(payload)
    );
  } catch {
    return false;
  }
}

export function pemValid(value: string): boolean {
  return /-----BEGIN (?:PGP PRIVATE KEY BLOCK|(?:[A-Z0-9 ]+ )?PRIVATE KEY)-----/.test(value);
}

export function ipv4Valid(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every(
    (part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) >= 0 && Number(part) <= 255,
  );
}

export function ipv6Valid(value: string): boolean {
  return isIP(value) === 6;
}

export function macValid(value: string): boolean {
  const match = /^([0-9A-Fa-f]{2})([:-])(?:[0-9A-Fa-f]{2}\2){4}[0-9A-Fa-f]{2}$/.exec(value);
  return match !== null;
}

export function ssnValid(value: string): boolean {
  const match = /^(\d{3})-(\d{2})-(\d{4})$/.exec(value);
  if (match === null) return false;
  const area = Number(match[1]);
  const group = Number(match[2]);
  const serial = Number(match[3]);
  if (area === 0 || area === 666 || area >= 900) return false;
  if (group === 0 || serial === 0) return false;
  return true;
}

export function runValidator(name: PrivacyValidator | undefined, value: string): boolean {
  if (name === undefined) return true;
  switch (name) {
    case "luhn":
      return luhnValid(value);
    case "iban":
      return ibanValid(value);
    case "jwt":
      return jwtValid(value);
    case "pem":
      return pemValid(value);
    case "ipv4":
      return ipv4Valid(value);
    case "ipv6":
      return ipv6Valid(value);
    case "mac":
      return macValid(value);
    case "ssn":
      return ssnValid(value);
    default:
      return true;
  }
}
