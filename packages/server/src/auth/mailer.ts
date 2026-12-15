import { randomUUID } from "node:crypto";

import { createLogger } from "../observability/logger.ts";
import { getOperationalDb } from "../storage/operational-db.ts";

/**
 * Outgoing account mail (verification, password reset).
 *
 * - With `SMTP_URL` set (e.g. `smtps://user:pass@smtp.example.com:465` or
 *   `smtp://user:pass@host:587`), mail goes out over SMTP from `MAIL_FROM`.
 * - Without it — the offline / local profile — the message is printed to the
 *   server console and kept in the outbox, where the owner can read it in the
 *   admin UI. Nothing leaves the machine.
 *
 * Every message is recorded in `mail_outbox` (the console delivery keeps the
 * body so the link can be read there; SMTP delivery keeps only the subject).
 */

const log = createLogger("auth.mailer");

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export type MailDelivery = "smtp" | "console";

export interface MailResult {
  delivery: MailDelivery;
  ok: boolean;
  error?: string;
}

export function mailDelivery(): MailDelivery {
  const url = process.env.SMTP_URL;
  return url !== undefined && url.trim().length > 0 ? "smtp" : "console";
}

type Sender = (message: MailMessage) => Promise<void>;
let senderOverride: Sender | undefined;

/** Tests: capture mail instead of using SMTP or the console. */
export function setMailSenderForTests(sender: Sender | undefined): void {
  senderOverride = sender;
}

async function sendSmtp(message: MailMessage): Promise<void> {
  const nodemailer = await import("nodemailer");
  const transport = nodemailer.createTransport(process.env.SMTP_URL!.trim());
  await transport.sendMail({
    from: process.env.MAIL_FROM?.trim() || "Model Proxy <no-reply@localhost>",
    to: message.to,
    subject: message.subject,
    text: message.text,
  });
}

function printToConsole(message: MailMessage): void {
  // Deliberately console.log: in the offline profile this is the delivery.
  console.log("");
  console.log("────────── mail (no SMTP_URL configured; printed instead) ──────────");
  console.log(`  To:      ${message.to}`);
  console.log(`  Subject: ${message.subject}`);
  console.log("");
  for (const line of message.text.split("\n")) console.log(`  ${line}`);
  console.log("────────────────────────────────────────────────────────────────────");
  console.log("");
}

function record(message: MailMessage, delivery: MailDelivery, error: string | undefined): void {
  try {
    const db = getOperationalDb();
    db.query(
      `INSERT INTO mail_outbox (id, recipient, subject, body, delivery, error, created_at)
       VALUES ($id, $to, $subject, $body, $delivery, $error, $now)`,
    ).run({
      $id: randomUUID(),
      $to: message.to,
      $subject: message.subject,
      $body: delivery === "console" ? message.text : "",
      $delivery: delivery,
      $error: error ?? null,
      $now: new Date().toISOString(),
    });
    db.query(
      `DELETE FROM mail_outbox WHERE id NOT IN
         (SELECT id FROM mail_outbox ORDER BY created_at DESC LIMIT 200)`,
    ).run();
  } catch (err) {
    log.warn("could not record outgoing mail", { error: String(err) });
  }
}

export async function sendMail(message: MailMessage): Promise<MailResult> {
  const delivery = mailDelivery();
  try {
    if (senderOverride !== undefined) await senderOverride(message);
    else if (delivery === "smtp") await sendSmtp(message);
    else printToConsole(message);
    record(message, delivery, undefined);
    return { delivery, ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.error("mail delivery failed", { delivery, error });
    record(message, delivery, error);
    return { delivery, ok: false, error };
  }
}

export interface OutboxEntry {
  id: string;
  recipient: string;
  subject: string;
  body: string;
  delivery: MailDelivery;
  error: string | null;
  createdAt: string;
}

export function listOutbox(limit = 50): OutboxEntry[] {
  const rows = getOperationalDb()
    .query(
      `SELECT id, recipient, subject, body, delivery, error, created_at
       FROM mail_outbox ORDER BY created_at DESC LIMIT $limit`,
    )
    .all({ $limit: limit }) as Array<{
    id: string;
    recipient: string;
    subject: string;
    body: string;
    delivery: MailDelivery;
    error: string | null;
    created_at: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    recipient: r.recipient,
    subject: r.subject,
    body: r.body,
    delivery: r.delivery,
    error: r.error,
    createdAt: r.created_at,
  }));
}
