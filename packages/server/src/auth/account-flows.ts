import { createLogger } from "../observability/logger.ts";
import { issueAuthToken } from "../storage/auth-token-store.ts";
import { ownerUserExists, type StoredUser } from "../storage/identity-store.ts";
import { mailDelivery, sendMail, type MailResult } from "./mailer.ts";

/**
 * Email-and-password account lifecycle for the local profile: verification
 * links, password-reset links and the first-run owner setup code.
 */

const log = createLogger("auth.flows");

/**
 * Base URL for links in mail. `MODEL_PROXY_PUBLIC_URL` when set. Without it,
 * the request's own origin is used only for console delivery: putting a
 * client-supplied Host into an email would let anyone aim a reset link at
 * their own server.
 */
export function linkBase(requestUrl: string): string | undefined {
  const configured = process.env.MODEL_PROXY_PUBLIC_URL?.trim();
  if (configured !== undefined && configured.length > 0) return configured.replace(/\/+$/, "");
  if (mailDelivery() === "smtp") return undefined;
  return new URL(requestUrl).origin;
}

function missingBase(): MailResult {
  const error = "Set MODEL_PROXY_PUBLIC_URL so emailed links point at this server.";
  log.error("refusing to send account mail without a public URL", { error });
  return { delivery: mailDelivery(), ok: false, error };
}

export async function sendVerificationEmail(
  user: Pick<StoredUser, "id" | "email">,
  requestUrl: string,
): Promise<MailResult> {
  const base = linkBase(requestUrl);
  if (base === undefined) return missingBase();
  const token = issueAuthToken("verify_email", user.id);
  return await sendMail({
    to: user.email,
    subject: "Confirm your Model Proxy email",
    text: [
      "Confirm this address to finish creating your Model Proxy account:",
      "",
      `${base}/verify?token=${encodeURIComponent(token)}`,
      "",
      "The link works once and expires in 24 hours. If you did not sign up, ignore this email.",
    ].join("\n"),
  });
}

export async function sendPasswordResetEmail(
  user: Pick<StoredUser, "id" | "email">,
  requestUrl: string,
): Promise<MailResult> {
  const base = linkBase(requestUrl);
  if (base === undefined) return missingBase();
  const token = issueAuthToken("reset_password", user.id);
  return await sendMail({
    to: user.email,
    subject: "Reset your Model Proxy password",
    text: [
      "Someone asked to reset the password for this Model Proxy account.",
      "",
      `${base}/reset-password?token=${encodeURIComponent(token)}`,
      "",
      "The link works once and expires in 1 hour. If it was not you, ignore this email;",
      "your password stays the same.",
    ].join("\n"),
  });
}

/**
 * On a server with no owner yet, mint a one-time setup code and print the
 * link that claims ownership. Proving access to the server console is what
 * makes the first account the owner — there is no shared admin key to type.
 * Re-run on every boot until an owner exists (the newest code wins).
 */
export function announceOwnerSetup(baseUrl: string): string | undefined {
  if (ownerUserExists()) return undefined;
  const code = issueAuthToken("owner_setup", undefined);
  const base = process.env.MODEL_PROXY_PUBLIC_URL?.trim() || baseUrl;
  console.log("");
  console.log("========================================================");
  console.log("  Model Proxy has no owner account yet. Create it here:");
  console.log(`  ${base.replace(/\/+$/, "")}/owner-setup?code=${code}`);
  console.log("  The link works once and expires in 7 days; a new one is");
  console.log("  printed on every start until the owner exists.");
  console.log("========================================================");
  console.log("");
  return code;
}

// -- Login throttling ------------------------------------------------------------

const WINDOW_MS = 15 * 60 * 1000;
/** Wrong passwords for one email from one address. */
const MAX_FAILURES = 10;
/** Wrong passwords from one address across all emails (password spraying). */
const MAX_ADDRESS_FAILURES = 50;
const failures = new Map<string, { count: number; firstAtMs: number }>();

function throttleKey(ip: string, email: string): string {
  return `${ip}|${email.trim().toLowerCase()}`;
}

function addressKey(ip: string): string {
  return `${ip}|*`;
}

function retryFor(key: string, max: number, nowMs: number): number {
  const entry = failures.get(key);
  if (entry === undefined || nowMs - entry.firstAtMs > WINDOW_MS) return 0;
  if (entry.count < max) return 0;
  return Math.ceil((entry.firstAtMs + WINDOW_MS - nowMs) / 1000);
}

function bump(
  map: Map<string, { count: number; firstAtMs: number }>,
  key: string,
  nowMs: number,
  windowMs: number,
): void {
  const entry = map.get(key);
  if (entry === undefined || nowMs - entry.firstAtMs > windowMs) {
    map.set(key, { count: 1, firstAtMs: nowMs });
  } else {
    entry.count += 1;
  }
  if (map.size > 50_000) {
    for (const [k, v] of map) if (nowMs - v.firstAtMs > windowMs) map.delete(k);
  }
}

/** Seconds until another attempt is allowed, or 0. */
export function loginRetryAfter(ip: string, email: string, nowMs = Date.now()): number {
  return Math.max(
    retryFor(throttleKey(ip, email), MAX_FAILURES, nowMs),
    retryFor(addressKey(ip), MAX_ADDRESS_FAILURES, nowMs),
  );
}

export function recordLoginFailure(ip: string, email: string, nowMs = Date.now()): void {
  bump(failures, throttleKey(ip, email), nowMs, WINDOW_MS);
  bump(failures, addressKey(ip), nowMs, WINDOW_MS);
}

export function clearLoginFailures(ip: string, email: string): void {
  failures.delete(throttleKey(ip, email));
}

// -- Mail throttling -------------------------------------------------------------

const MAIL_WINDOW_MS = 60 * 60 * 1000;
const MAIL_PER_EMAIL = 5;
const MAIL_PER_ADDRESS = 20;
const mailSends = new Map<string, { count: number; firstAtMs: number }>();

/**
 * Reserve one outgoing account email (verification or reset) for this
 * address and recipient. Returns false when either is over its hourly budget,
 * so signup/resend/forgot cannot be used to spam an inbox or the mail server.
 */
export function allowAccountMail(ip: string, email: string, nowMs = Date.now()): boolean {
  const recipient = `mail|${email.trim().toLowerCase()}`;
  const address = `mail-ip|${ip}`;
  const over = (key: string, max: number) => {
    const entry = mailSends.get(key);
    return entry !== undefined && nowMs - entry.firstAtMs <= MAIL_WINDOW_MS && entry.count >= max;
  };
  if (over(recipient, MAIL_PER_EMAIL) || over(address, MAIL_PER_ADDRESS)) return false;
  bump(mailSends, recipient, nowMs, MAIL_WINDOW_MS);
  bump(mailSends, address, nowMs, MAIL_WINDOW_MS);
  return true;
}

export function resetLoginThrottleForTests(): void {
  failures.clear();
  mailSends.clear();
}
