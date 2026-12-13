/**
 * Minimal structured stdout logger with secret redaction, matching the shape
 * of the server logger closely enough for a watcher to tail both. Never pass
 * tokens/cookies as values — this is a defence-in-depth scrub, not a licence
 * to log secrets.
 */

const SECRET_KEY_RE = /(token|cookie|secret|authorization|api[_-]?key|password)/i;

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[deep]";
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k) && typeof v === "string") {
        out[k] = v.length > 0 ? `[redacted:${v.length}]` : "[empty]";
      } else {
        out[k] = scrub(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

type Level = "debug" | "info" | "warn" | "error";

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  const record = {
    ts: new Date().toISOString(),
    level,
    scope: "prism-agent",
    msg,
    ...(fields !== undefined ? (scrub(fields) as Record<string, unknown>) : {}),
  };
  const line = JSON.stringify(record);
  if (level === "error" || level === "warn") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit("error", msg, fields),
};
