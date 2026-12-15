/**
 * Subscription usage windows for pooled accounts, learned three ways:
 *
 * - passively from every upstream response's headers
 *   (Codex `x-<limit>-*`, Claude `anthropic-ratelimit-unified-<claim>-*`);
 * - from usage-limit errors (429 bodies / headers carry the reset time);
 * - actively from each provider's own usage endpoint (the one its CLI reads).
 *
 * Nothing here knows which plans or windows exist. Plans change (Claude
 * dropped its 5-hour bar on some tiers; ChatGPT keeps adding Pro variants) and
 * new per-model bars appear (Fable has its own). So every parser discovers
 * windows from whatever the upstream sends:
 *
 * - a window's length comes from its name ("5h", "seven_day") or the
 *   upstream's own `window-minutes`;
 * - a window's scope is whatever trails the length ("7d_fable" → "fable",
 *   a Codex additional limit's `limit_name`). A scoped window gates only
 *   models whose id contains that scope; unscoped windows gate everything;
 * - the plan is the upstream's own plan string, shown as reported.
 *
 * Codex parsing mirrors codex-rs/codex-api/src/rate_limits.rs.
 */

export type PoolFamily = "codex" | "claude";

export interface QuotaWindow {
  /** Stable id, e.g. "5h", "7d", "7d_fable", "codex_bengalfox:5h". */
  id: string;
  /** Human label derived from the id / upstream limit name. */
  label: string;
  /** Model scope this window applies to; undefined = every model. */
  scope: string | undefined;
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
  /** The upstream's own plan identifier (e.g. "plus", "prolite", "default_claude_max_5x"). */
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
  /** "model" when the limit is scoped to one model family (e.g. a per-model weekly bar). */
  scope: "account" | "model";
}

/** Resets further out than this are billing boundaries, not quota windows. */
const MAX_RESET_HORIZON_MS = 32 * 24 * 60 * 60 * 1000;

type HeaderBag = Headers | Record<string, string | undefined>;

function header(headers: HeaderBag, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function headerNames(headers: HeaderBag): string[] {
  if (headers instanceof Headers) {
    const names: string[] = [];
    headers.forEach((_value, key) => names.push(key.toLowerCase()));
    return names;
  }
  return Object.keys(headers).map((k) => k.toLowerCase());
}

function num(value: string | undefined | unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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

// -- Window naming ---------------------------------------------------------------

const UNIT_MINUTES: Record<string, number> = {
  m: 1,
  min: 1,
  minute: 1,
  h: 60,
  hour: 60,
  d: 1440,
  day: 1440,
  w: 10080,
  week: 10080,
};

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twelve: 12,
  fourteen: 14,
  twenty: 20,
  thirty: 30,
};

interface WindowName {
  minutes: number;
  scope: string | undefined;
}

/**
 * Split a window name into length + scope. Accepts the compact header form
 * ("5h", "7d", "7d_fable", "7d-opus") and the spelled-out usage-endpoint form
 * ("five_hour", "seven_day_fable"). Anything else is not a time window.
 */
export function parseWindowName(raw: string): WindowName | undefined {
  const name = raw.trim().toLowerCase().replace(/-/g, "_");
  const compact = /^(\d+)(m|min|h|d|w)(?:_(.+))?$/.exec(name);
  if (compact !== null) {
    return {
      minutes: Number(compact[1]) * UNIT_MINUTES[compact[2]!]!,
      scope: compact[3],
    };
  }
  const spelled = /^(\d+|[a-z]+)_(minute|hour|day|week)s?(?:_(.+))?$/.exec(name);
  if (spelled !== null) {
    const count = /^\d+$/.test(spelled[1]!) ? Number(spelled[1]) : NUMBER_WORDS[spelled[1]!];
    if (count === undefined) return undefined;
    return { minutes: count * UNIT_MINUTES[spelled[2]!]!, scope: spelled[3] };
  }
  return undefined;
}

export function durationId(minutes: number | undefined, fallback: string): string {
  if (minutes === undefined || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function durationLabel(minutes: number | undefined): string | undefined {
  if (minutes === undefined) return undefined;
  if (minutes === 10080) return "weekly";
  if (minutes === 1440) return "daily";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

function scopeLabel(scope: string): string {
  return scope.replace(/[_-]+/g, " ").trim();
}

function windowLabel(
  minutes: number | undefined,
  scope: string | undefined,
  fallback: string,
): string {
  const length = durationLabel(minutes) ?? fallback;
  return scope !== undefined ? `${length} · ${scopeLabel(scope)}` : length;
}

/** Lowercase alphanumerics only, so "GPT-5.3-Codex-Spark" ≈ "gpt-5.3-codex-spark". */
function squash(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Whether a scoped window applies to a model. Unscoped windows apply to all. */
export function scopeMatchesModel(scope: string | undefined, model: string | undefined): boolean {
  if (scope === undefined) return true;
  if (model === undefined) return false;
  const s = squash(scope);
  return s.length > 0 && squash(model).includes(s);
}

/**
 * Display form of an upstream plan id. Purely cosmetic: "default_claude_max_5x"
 * → "Max 5x", "prolite" → "Pro Lite", "plus" → "Plus". Unknown ids pass through
 * title-cased, so a new plan shows up as whatever the upstream calls it.
 */
export function planLabel(plan: string | undefined): string | undefined {
  if (plan === undefined || plan.trim().length === 0) return undefined;
  const cleaned = plan
    .trim()
    .toLowerCase()
    .replace(/^default_/, "")
    .replace(/^claude_/, "")
    .replace(/^([a-z]+?)(lite|max|plus|pro)$/, "$1_$2")
    .replace(/[_-]+/g, " ")
    .trim();
  return cleaned
    .split(" ")
    .map((word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

// -- Codex (ChatGPT subscription) ---------------------------------------------

function normalizeLimitId(name: string): string {
  return name.trim().toLowerCase().replace(/-/g, "_");
}

function codexWindow(
  headers: HeaderBag,
  prefix: string,
  slot: "primary" | "secondary",
  limitId: string,
  scope: string | undefined,
  nowMs: number,
): QuotaWindow | undefined {
  const used = num(header(headers, `${prefix}-${slot}-used-percent`));
  if (used === undefined) return undefined;
  const minutes = num(header(headers, `${prefix}-${slot}-window-minutes`));
  const resetAt = epochMs(header(headers, `${prefix}-${slot}-reset-at`), nowMs);
  const resetAfter = num(header(headers, `${prefix}-${slot}-reset-after-seconds`));
  const base = durationId(minutes, slot);
  return {
    id: limitId === "codex" ? base : `${limitId}:${base}`,
    label: windowLabel(minutes, scope, slot),
    scope,
    usedPercent: clampPercent(used),
    resetsAtMs: resetAt ?? (resetAfter !== undefined ? nowMs + resetAfter * 1000 : undefined),
    windowMinutes: minutes,
    rejected: used >= 100,
  };
}

/**
 * Every `x-<limit>-primary-used-percent` header names a limit; "codex" is the
 * account-wide one, anything else is an additional (per-model) limit whose
 * display name comes from `x-<limit>-limit-name`.
 */
export function parseCodexQuotaHeaders(
  headers: HeaderBag,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const limitIds = new Set<string>(["codex"]);
  for (const name of headerNames(headers)) {
    const match = /^x-(.+)-primary-used-percent$/.exec(name);
    if (match !== null) limitIds.add(match[1]!);
  }
  const windows: QuotaWindow[] = [];
  for (const raw of limitIds) {
    const limitId = normalizeLimitId(raw);
    const prefix = `x-${raw}`;
    const scope =
      limitId === "codex"
        ? undefined
        : (str(header(headers, `${prefix}-limit-name`)) ?? limitId.replace(/^codex_/, ""));
    for (const slot of ["primary", "secondary"] as const) {
      const w = codexWindow(headers, prefix, slot, limitId, scope, nowMs);
      if (w !== undefined) windows.push(w);
    }
  }
  const limitReached = /^(1|true)$/i.test(header(headers, "x-codex-limit-reached") ?? "");
  if (windows.length === 0 && !limitReached) return undefined;
  return {
    windows,
    plan: str(header(headers, "x-codex-plan-type")),
    limitReached: limitReached || windows.some((w) => w.rejected && w.scope === undefined),
    observedAtMs: nowMs,
    source: "headers",
  };
}

function codexPayloadWindows(
  rateLimit: Record<string, unknown> | undefined,
  limitId: string,
  scope: string | undefined,
  nowMs: number,
): QuotaWindow[] {
  if (rateLimit === undefined) return [];
  const windows: QuotaWindow[] = [];
  for (const [key, slot] of [
    ["primary_window", "primary"],
    ["secondary_window", "secondary"],
  ] as const) {
    const w = obj(rateLimit[key]);
    if (w === undefined) continue;
    const used = num(w["used_percent"]);
    if (used === undefined) continue;
    const seconds = num(w["limit_window_seconds"]);
    const minutes = seconds !== undefined && seconds > 0 ? Math.ceil(seconds / 60) : undefined;
    const resetAfter = num(w["reset_after_seconds"]);
    const base = durationId(minutes, slot);
    windows.push({
      id: limitId === "codex" ? base : `${limitId}:${base}`,
      label: windowLabel(minutes, scope, slot),
      scope,
      usedPercent: clampPercent(used),
      resetsAtMs:
        epochMs(w["reset_at"], nowMs) ??
        (resetAfter !== undefined ? nowMs + resetAfter * 1000 : undefined),
      windowMinutes: minutes,
      rejected: used >= 100,
    });
  }
  return windows;
}

/**
 * `GET https://chatgpt.com/backend-api/wham/usage` →
 * `{ plan_type, rate_limit: { primary_window, secondary_window, limit_reached },
 *    additional_rate_limits: [{ limit_name, metered_feature, rate_limit }] }`.
 */
export function parseCodexUsagePayload(
  payload: unknown,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const root = obj(payload);
  if (root === undefined) return undefined;
  const main = obj(root["rate_limit"]);
  const windows = codexPayloadWindows(main, "codex", undefined, nowMs);
  const additional = Array.isArray(root["additional_rate_limits"])
    ? (root["additional_rate_limits"] as unknown[])
    : [];
  for (const entry of additional) {
    const details = obj(entry);
    if (details === undefined) continue;
    const feature = str(details["metered_feature"]);
    const name = str(details["limit_name"]);
    const limitId = normalizeLimitId(feature ?? name ?? "additional");
    windows.push(
      ...codexPayloadWindows(obj(details["rate_limit"]), limitId, name ?? limitId, nowMs),
    );
  }
  if (windows.length === 0) return undefined;
  const limitReached =
    main !== undefined && (main["limit_reached"] === true || main["allowed"] === false);
  return {
    windows,
    plan: str(root["plan_type"]),
    limitReached: limitReached || windows.some((w) => w.rejected && w.scope === undefined),
    observedAtMs: nowMs,
    source: "poll",
  };
}

// -- Claude (subscription) -----------------------------------------------------

const CLAUDE_PREFIX = "anthropic-ratelimit-unified-";

/** Claim names the unified headers currently carry, e.g. "5h", "7d", "7d_fable". */
function claudeClaims(headers: HeaderBag): string[] {
  const claims = new Set<string>();
  for (const name of headerNames(headers)) {
    if (!name.startsWith(CLAUDE_PREFIX)) continue;
    const match = /^(.+)-(utilization|reset|status)$/.exec(name.slice(CLAUDE_PREFIX.length));
    if (match === null) continue;
    // Only time windows: overage / grace / fallback headers are not quotas.
    if (parseWindowName(match[1]!) !== undefined) claims.add(match[1]!);
  }
  return [...claims];
}

function claudeWindowId(claim: string): string {
  return claim.toLowerCase().replace(/-/g, "_");
}

function claudeHeaderWindow(
  headers: HeaderBag,
  claim: string,
  nowMs: number,
): QuotaWindow | undefined {
  const parsed = parseWindowName(claim);
  if (parsed === undefined) return undefined;
  const utilization = num(header(headers, `${CLAUDE_PREFIX}${claim}-utilization`));
  const status = (header(headers, `${CLAUDE_PREFIX}${claim}-status`) ?? "").trim().toLowerCase();
  if (utilization === undefined && status.length === 0) return undefined;
  const rejected = status === "rejected";
  return {
    id: claudeWindowId(claim),
    label: windowLabel(parsed.minutes, parsed.scope, claim),
    scope: parsed.scope,
    // Utilization is a 0–1 fraction.
    usedPercent: clampPercent(utilization !== undefined ? utilization * 100 : rejected ? 100 : 0),
    resetsAtMs: epochMs(header(headers, `${CLAUDE_PREFIX}${claim}-reset`), nowMs),
    windowMinutes: parsed.minutes,
    rejected,
  };
}

export function parseClaudeQuotaHeaders(
  headers: HeaderBag,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const windows = claudeClaims(headers)
    .map((claim) => claudeHeaderWindow(headers, claim, nowMs))
    .filter((w): w is QuotaWindow => w !== undefined);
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
 * `GET https://api.anthropic.com/api/oauth/usage` (what Claude Code's /usage
 * reads). Every top-level key holding `{ utilization, resets_at }` is a window
 * — `five_hour`, `seven_day`, `seven_day_<model>` — and windows the plan does
 * not have come back null, so they simply do not appear.
 */
export function parseClaudeUsagePayload(
  payload: unknown,
  nowMs = Date.now(),
): QuotaSnapshot | undefined {
  const root = obj(payload);
  if (root === undefined) return undefined;
  const windows: QuotaWindow[] = [];
  for (const [key, value] of Object.entries(root)) {
    const w = obj(value);
    if (w === undefined) continue;
    const utilization = num(w["utilization"]);
    if (utilization === undefined) continue;
    const parsed = parseWindowName(key);
    if (parsed === undefined) continue;
    const scope = str(w["window_model"]) ?? str(w["model"]) ?? parsed.scope;
    // The endpoint reports percent (0–100); tolerate a 0–1 fraction too.
    const percent =
      utilization <= 1 && !Number.isInteger(utilization) ? utilization * 100 : utilization;
    windows.push({
      id: `${durationId(parsed.minutes, key)}${scope !== undefined ? `_${scope.toLowerCase()}` : ""}`,
      label: windowLabel(parsed.minutes, scope, key),
      scope,
      usedPercent: clampPercent(percent),
      resetsAtMs: epochMs(w["resets_at"], nowMs),
      windowMinutes: parsed.minutes,
      rejected: percent >= 100,
    });
  }
  if (windows.length === 0) return undefined;
  return {
    windows,
    plan: undefined,
    limitReached: windows.some((w) => w.rejected && w.scope === undefined),
    observedAtMs: nowMs,
    source: "poll",
  };
}

/**
 * `GET https://api.anthropic.com/api/oauth/profile` → the plan as Anthropic
 * names it: the organization's `rate_limit_tier` (e.g. "default_claude_max_5x"),
 * else its `organization_type`. Needs a token with the profile scope; setup
 * tokens usually lack it, in which case the plan stays unknown.
 */
export function parseClaudeProfilePlan(payload: unknown): string | undefined {
  const root = obj(payload);
  if (root === undefined) return undefined;
  const org = obj(root["organization"]);
  const account = obj(root["account"]);
  return (
    str(org?.["rate_limit_tier"]) ??
    str(org?.["organization_type"]) ??
    str(account?.["subscription_type"]) ??
    str(root["subscription_type"])
  );
}

/**
 * Subscription-limit rejection: an unscoped window rejected, or the overall
 * status rejected without paid overage absorbing it.
 */
function claudeRejected(headers: HeaderBag): boolean {
  const s = (name: string) =>
    (header(headers, `${CLAUDE_PREFIX}${name}`) ?? "").trim().toLowerCase();
  for (const claim of claudeClaims(headers)) {
    if (parseWindowName(claim)?.scope === undefined && s(`${claim}-status`) === "rejected") {
      return true;
    }
  }
  if (s("status") !== "rejected") return false;
  // The representative claim names the limit that bit; a per-model bar
  // (e.g. "7d_fable") does not take the whole account out.
  const representative = s("representative-claim");
  if (representative.length > 0 && parseWindowName(representative)?.scope !== undefined) {
    return false;
  }
  const overage = s("overage-status");
  return overage !== "allowed" && overage !== "allowed_warning";
}

/** The overall status rejected because a per-model (scoped) window is spent. */
function claudeScopedRejection(headers: HeaderBag): boolean {
  const s = (name: string) =>
    (header(headers, `${CLAUDE_PREFIX}${name}`) ?? "").trim().toLowerCase();
  if (s("status") !== "rejected") return false;
  return parseWindowName(s("representative-claim"))?.scope !== undefined;
}

function claudeResetMs(headers: HeaderBag, nowMs: number): number | undefined {
  const rejectedClaims = claudeClaims(headers).filter(
    (claim) =>
      (header(headers, `${CLAUDE_PREFIX}${claim}-status`) ?? "").trim().toLowerCase() ===
      "rejected",
  );
  const candidates = [...rejectedClaims.map((c) => `${c}-reset`), "reset"]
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
  if (headers !== undefined && (claudeRejected(headers) || claudeScopedRejection(headers))) {
    const representative = (
      header(headers, `${CLAUDE_PREFIX}representative-claim`) ?? ""
    ).toLowerCase();
    return {
      resetAtMs: claudeResetMs(headers, nowMs),
      reason: representative.length > 0 ? `claude_${representative}_limit` : "claude_usage_limit",
      scope: parseWindowName(representative)?.scope !== undefined ? "model" : "account",
    };
  }
  return undefined;
}

// -- Snapshot helpers ----------------------------------------------------------

/**
 * Bring a persisted snapshot written by an older build up to the current
 * shape (windows gained `label` and `scope`).
 */
export function normalizeSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
  return {
    ...snapshot,
    windows: (snapshot.windows ?? []).map((w) => {
      if (typeof w.label === "string") return w;
      const parsed = parseWindowName(w.id.includes(":") ? w.id.split(":")[1]! : w.id);
      const scope = w.id.includes(":") ? w.id.split(":")[0] : parsed?.scope;
      const minutes = w.windowMinutes ?? parsed?.minutes;
      return { ...w, scope, windowMinutes: minutes, label: windowLabel(minutes, scope, w.id) };
    }),
  };
}

/** Windows that gate the given model: unscoped ones, plus bars scoped to it. */
export function governingWindows(
  snapshot: QuotaSnapshot,
  model: string | undefined,
): QuotaWindow[] {
  return snapshot.windows.filter((w) => scopeMatchesModel(w.scope, model));
}

/**
 * How long a spent window with no reported reset time keeps an account out.
 * Without a bound such an account would stay benched forever: it gets no
 * traffic, so no fresh headers ever arrive to clear the reading. After this
 * the account is retried; a still-spent upstream answers with new headers
 * (and the error path benches it again with exponential backoff).
 */
export const NO_RESET_RETRY_MS = 10 * 60 * 1000;

/**
 * A window that is spent and has not reset yet. `observedAtMs` is when the
 * reading was taken; with it, a spent window lacking a reset time counts as
 * spent only for {@link NO_RESET_RETRY_MS} after the reading.
 */
export function isWindowSpent(w: QuotaWindow, nowMs: number, observedAtMs?: number): boolean {
  if (!(w.rejected || w.usedPercent >= 100)) return false;
  if (w.resetsAtMs !== undefined) return w.resetsAtMs > nowMs;
  return observedAtMs === undefined || nowMs < observedAtMs + NO_RESET_RETRY_MS;
}

/** When a spent window stops gating: its reset, or the no-reset retry point. */
export function windowSpentUntil(w: QuotaWindow, observedAtMs: number): number {
  return w.resetsAtMs ?? observedAtMs + NO_RESET_RETRY_MS;
}

/** The shortest window that gates the model (the session-style bar, if the plan has one). */
export function shortWindow(snapshot: QuotaSnapshot, model?: string): QuotaWindow | undefined {
  return [...governingWindows(snapshot, model)].sort(
    (a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity),
  )[0];
}

/** The longest window that gates the model (usually the weekly bar). */
export function longWindow(snapshot: QuotaSnapshot, model?: string): QuotaWindow | undefined {
  return [...governingWindows(snapshot, model)].sort(
    (a, b) => (b.windowMinutes ?? 0) - (a.windowMinutes ?? 0),
  )[0];
}

/** The tightest gating window: the most used, ties broken by the later reset. */
export function tightestWindow(snapshot: QuotaSnapshot, model?: string): QuotaWindow | undefined {
  return [...governingWindows(snapshot, model)].sort(
    (a, b) => b.usedPercent - a.usedPercent || (b.resetsAtMs ?? 0) - (a.resetsAtMs ?? 0),
  )[0];
}
