/**
 * Subscription usage windows (5-hour, weekly, per-model weekly caps) for
 * pooled accounts, learned three ways:
 *
 * - passively from every upstream response's headers
 *   (Codex `x-codex-*`, Claude `anthropic-ratelimit-unified-*`);
 * - from usage-limit errors (429 bodies / headers carry the reset time);
 * - actively, for Codex only, from the ChatGPT usage endpoint.
 *
 * Header names and semantics follow CLIProxyAPI's observers (quota_signals.go,
 * claude_ratelimit.go, codex_executor_terminal.go). None of these surfaces are
 * documented by the providers, so every parser here is defensive: unknown or
 * malformed values are dropped, never guessed.
 */

export type PoolFamily = "codex" | "claude";

export interface QuotaWindow {
  /** Stable id: "5h", "7d", "7d_opus", "primary", "secondary", ... */
  id: string;
  /** 0–100. */
  usedPercent: number;
  /** Epoch ms when this window resets, when known. */
  resetsAtMs: number | undefined;
  /** Window length in minutes, when known. */
  windowMinutes: number | undefined;
  /** The provider reported this window as rejecting requests. */
  rejected: boolean;
}

export interface QuotaSnapshot {
  windows: QuotaWindow[];
  plan: string | undefined;
  /** Provider says the account is currently over a limit. */
  limitReached: boolean;
  observedAtMs: number;
  source: "headers" | "poll";
}

export interface QuotaExhaustion {
  /** Epoch ms when the account should be usable again, when known. */
  resetAtMs: number | undefined;
  reason: string;
  /** "model" when the limit is scoped to one model (e.g. a per-model weekly cap). */
  scope: "account" | "model";
}

const FIVE_HOURS_MIN = 300;
const ONE_WEEK_MIN = 7 * 24 * 60;
/** Resets further out than this are billing boundaries, not quota windows. */
const MAX_RESET_HORIZON_MS = (7 * 24 + 1) * 60 * 60 * 1000;

type HeaderBag = Headers | Record<string, string | undefined>;

function header(headers: HeaderBag, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function num(value: string | undefined | unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Accept unix seconds, unix ms, or ISO-8601; reject anything implausible. */
export function epochMs(value: unknown, nowMs: number): number | undefined {
  if (
    typeof value === "string" &&
    /[a-z:-]/i.test(value.trim()) &&
    !/^\d+(\.\d+)?$/.test(value.trim())
  ) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const n = num(value);
  if (n === undefined || n <= 0) return undefined;
  const ms = n > 1e12 ? n : n * 1000;
  // Older than a day or beyond the horizon: not a window reset.
  if (ms < nowMs - 24 * 60 * 60 * 1000 || ms > nowMs + MAX_RESET_HORIZON_MS) return undefined;
  return ms;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function windowIdForMinutes(minutes: number | undefined, fallback: string): string {
  if (minutes === undefined) return fallback;
  if (Math.abs(minutes - FIVE_HOURS_MIN) <= 5) return "5h";
  if (Math.abs(minutes - ONE_WEEK_MIN) <= 60) return "7d";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

// -- Codex (ChatGPT subscription) ---------------------------------------------

function codexWindowFromHeaders(
  headers: HeaderBag,
  prefix: "primary" | "secondary",
  nowMs: number,
): QuotaWindow | undefined {
  const used = num(header(headers, `x-codex-${prefix}-used-percent`));
  if (used === undefined) return undefined;
  const minutes = num(header(headers, `x-codex-${prefix}-window-minutes`));
  const resetAt = epochMs(header(headers, `x-codex-${prefix}-reset-at`), nowMs);
  const resetAfter = num(header(headers, `x-codex-${prefix}-reset-after-seconds`));
  return {
    id: windowIdForMinutes(minutes, prefix),
    usedPercent: clampPercent(used),
    resetsAtMs: resetAt ?? (resetAfter !== undefined ? nowMs + resetAfter * 1000 : undefined),
    windowMinutes: minutes,
    rejected: used >= 100,
  };
}

export function parseCodexQuotaHeaders(
  headers: HeaderBag,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const windows = (["primary", "secondary"] as const)
    .map((prefix) => codexWindowFromHeaders(headers, prefix, nowMs))
    .filter((w): w is QuotaWindow => w !== undefined);
  const limitReached = /^(1|true)$/i.test(header(headers, "x-codex-limit-reached") ?? "");
  if (windows.length === 0 && !limitReached) return undefined;
  return {
    windows,
    plan: header(headers, "x-codex-plan-type") ?? undefined,
    limitReached: limitReached || windows.some((w) => w.rejected),
    observedAtMs: nowMs,
    source: "headers",
  };
}

/**
 * `GET https://chatgpt.com/backend-api/wham/usage` →
 * `{ plan_type, rate_limit: { primary_window, secondary_window } }` where each
 * window is `{ used_percent, reset_at, limit_window_seconds }`.
 */
export function parseCodexUsagePayload(
  payload: unknown,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const root = payload as Record<string, unknown>;
  const rateLimit = root["rate_limit"];
  if (typeof rateLimit !== "object" || rateLimit === null) return undefined;
  const rl = rateLimit as Record<string, unknown>;
  const windows: QuotaWindow[] = [];
  for (const [key, fallback] of [
    ["primary_window", "primary"],
    ["secondary_window", "secondary"],
  ] as const) {
    const raw = rl[key];
    if (typeof raw !== "object" || raw === null) continue;
    const w = raw as Record<string, unknown>;
    const used = num(w["used_percent"]);
    if (used === undefined) continue;
    const seconds = num(w["limit_window_seconds"]);
    const minutes = seconds !== undefined ? Math.round(seconds / 60) : undefined;
    const resetAfter = num(w["reset_after_seconds"]);
    windows.push({
      id: windowIdForMinutes(minutes, fallback),
      usedPercent: clampPercent(used),
      resetsAtMs:
        epochMs(w["reset_at"], nowMs) ??
        (resetAfter !== undefined ? nowMs + resetAfter * 1000 : undefined),
      windowMinutes: minutes,
      rejected: used >= 100,
    });
  }
  if (windows.length === 0) return undefined;
  const limitReached = rl["limit_reached"] === true || rl["allowed"] === false;
  return {
    windows,
    plan: typeof root["plan_type"] === "string" ? root["plan_type"] : undefined,
    limitReached: limitReached || windows.some((w) => w.rejected),
    observedAtMs: nowMs,
    source: "poll",
  };
}

// -- Claude (Pro / Max subscription) -----------------------------------------

const CLAUDE_PREFIX = "anthropic-ratelimit-unified-";

function claudeWindow(
  headers: HeaderBag,
  id: string,
  minutes: number,
  nowMs: number,
): QuotaWindow | undefined {
  const utilization = num(header(headers, `${CLAUDE_PREFIX}${id}-utilization`));
  const status = (header(headers, `${CLAUDE_PREFIX}${id}-status`) ?? "").trim().toLowerCase();
  if (utilization === undefined && status.length === 0) return undefined;
  const rejected = status === "rejected";
  return {
    id,
    // Utilization is a 0–1 fraction.
    usedPercent: clampPercent(utilization !== undefined ? utilization * 100 : rejected ? 100 : 0),
    resetsAtMs: epochMs(header(headers, `${CLAUDE_PREFIX}${id}-reset`), nowMs),
    windowMinutes: minutes,
    rejected,
  };
}

export function parseClaudeQuotaHeaders(
  headers: HeaderBag,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const windows = [
    claudeWindow(headers, "5h", FIVE_HOURS_MIN, nowMs),
    claudeWindow(headers, "7d", ONE_WEEK_MIN, nowMs),
    claudeWindow(headers, "7d_opus", ONE_WEEK_MIN, nowMs),
    claudeWindow(headers, "7d_sonnet", ONE_WEEK_MIN, nowMs),
  ].filter((w): w is QuotaWindow => w !== undefined);
  const overall = (header(headers, `${CLAUDE_PREFIX}status`) ?? "").trim().toLowerCase();
  if (windows.length === 0 && overall.length === 0) return undefined;
  return {
    windows,
    plan: undefined,
    limitReached: claudeRejected(headers),
    observedAtMs: nowMs,
    source: "headers",
  };
}

/**
 * Subscription-limit rejection: the 5h or 7d window rejected, or the overall
 * status rejected without paid overage absorbing it.
 */
function claudeRejected(headers: HeaderBag): boolean {
  const s = (name: string) =>
    (header(headers, `${CLAUDE_PREFIX}${name}`) ?? "").trim().toLowerCase();
  if (s("5h-status") === "rejected" || s("7d-status") === "rejected") return true;
  if (s("status") !== "rejected") return false;
  const overage = s("overage-status");
  return overage !== "allowed" && overage !== "allowed_warning";
}

function claudeResetMs(headers: HeaderBag, nowMs: number): number | undefined {
  const candidates = ["5h-reset", "7d-reset", "reset"]
    .filter((name) => {
      if (name === "reset") return true;
      const status = (
        header(headers, `${CLAUDE_PREFIX}${name.replace("-reset", "-status")}`) ?? ""
      ).toLowerCase();
      return status === "rejected";
    })
    .map((name) => epochMs(header(headers, `${CLAUDE_PREFIX}${name}`), nowMs))
    .filter((ms): ms is number => ms !== undefined && ms > nowMs);
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

// -- Usage-limit error classification ----------------------------------------

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined || text.length === 0) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function errorObjects(body: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [body];
  for (const path of [["error"], ["body", "error"], ["response", "error"]]) {
    let node: unknown = body;
    for (const key of path) {
      node =
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[key]
          : undefined;
    }
    if (typeof node === "object" && node !== null) out.push(node as Record<string, unknown>);
  }
  return out;
}

const CODEX_USAGE_LIMIT_TYPES = new Set(["usage_limit_reached", "usage_not_included"]);
const CODEX_USAGE_LIMIT_CODES = new Set(["subscription_sharing_usage_limit_exceeded"]);

/**
 * Decide whether an upstream error means "this subscription is out of quota"
 * and, if so, when it comes back. Plain transient rate limits return
 * undefined so ordinary retry/cooldown handling applies.
 */
export function classifyQuotaError(
  family: PoolFamily,
  status: number,
  headers: HeaderBag | undefined,
  bodyText: string | undefined,
  nowMs = Date.now(),
): QuotaExhaustion | undefined {
  if (status !== 429 && status !== 403) return undefined;
  const body = parseJson(bodyText);
  if (family === "codex") {
    if (body === undefined) return undefined;
    for (const err of errorObjects(body)) {
      const type = typeof err["type"] === "string" ? err["type"] : "";
      const code = typeof err["code"] === "string" ? err["code"] : "";
      if (!CODEX_USAGE_LIMIT_TYPES.has(type) && !CODEX_USAGE_LIMIT_CODES.has(code)) continue;
      const resetsIn = num(err["resets_in_seconds"]);
      return {
        resetAtMs:
          epochMs(err["resets_at"], nowMs) ??
          (resetsIn !== undefined ? nowMs + resetsIn * 1000 : undefined),
        reason: type || code,
        scope: "account",
      };
    }
    return undefined;
  }
  // Claude: the unified headers are authoritative.
  if (headers !== undefined && claudeRejected(headers)) {
    const representative = (
      header(headers, `${CLAUDE_PREFIX}representative-claim`) ?? ""
    ).toLowerCase();
    return {
      resetAtMs: claudeResetMs(headers, nowMs),
      reason: representative.length > 0 ? `claude_${representative}_limit` : "claude_usage_limit",
      scope: /opus|sonnet/.test(representative) ? "model" : "account",
    };
  }
  return undefined;
}

// -- Snapshot helpers ----------------------------------------------------------

/** Windows that gate the given model (per-model weekly caps apply only to that family). */
export function governingWindows(
  snapshot: QuotaSnapshot,
  model: string | undefined,
): QuotaWindow[] {
  const lower = (model ?? "").toLowerCase();
  return snapshot.windows.filter((w) => {
    if (w.id === "7d_opus") return lower.includes("opus");
    if (w.id === "7d_sonnet") return lower.includes("sonnet");
    return true;
  });
}

/** A window that is spent and has not reset yet. */
export function isWindowSpent(w: QuotaWindow, nowMs: number): boolean {
  if (!(w.rejected || w.usedPercent >= 100)) return false;
  return w.resetsAtMs === undefined || w.resetsAtMs > nowMs;
}

export function shortWindow(snapshot: QuotaSnapshot): QuotaWindow | undefined {
  return (
    snapshot.windows.find((w) => w.id === "5h") ??
    [...snapshot.windows].sort(
      (a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity),
    )[0]
  );
}

export function longWindow(snapshot: QuotaSnapshot): QuotaWindow | undefined {
  return (
    snapshot.windows.find((w) => w.id === "7d") ??
    [...snapshot.windows].sort((a, b) => (b.windowMinutes ?? 0) - (a.windowMinutes ?? 0))[0]
  );
}
