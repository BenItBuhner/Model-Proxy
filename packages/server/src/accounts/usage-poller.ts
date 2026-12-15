import { providerConfigLoader } from "../config/provider-loader.ts";
import { createLogger } from "../observability/logger.ts";
import { envInt } from "../shared/utils.ts";
import { listAccounts, patchAccount, type ProviderAccount } from "../storage/account-store.ts";
import { refreshAccountOnce, resolveAccountContext } from "./account-auth.ts";
import { leaseHolder, PROCESS_LEASE_HOLDER, releaseLease, tryAcquireLease } from "./lease.ts";
import { poolFamilyOf, recordSnapshot } from "./pool.ts";
import {
  parseClaudeProfilePlan,
  parseClaudeUsagePayload,
  parseCodexUsagePayload,
  type PoolFamily,
  type QuotaSnapshot,
} from "./quota.ts";

const log = createLogger("accounts.usage");

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CLAUDE_API_ORIGIN = "https://api.anthropic.com";
const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
const POLL_INTERVAL_MS = envInt("POOL_USAGE_POLL_SECONDS", 600) * 1000;
/** Refresh access tokens this long before they expire. */
const REFRESH_LEAD_MS = envInt("POOL_TOKEN_REFRESH_LEAD_SECONDS", 3600) * 1000;
/** Retry accounts parked in `error` (failed refresh) at most this often. */
const ERROR_RETRY_MS = 30 * 60 * 1000;

/** Only one process sharing the database runs background maintenance. */
export const MAINTENANCE_LEASE = "pool-maintenance";

/**
 * The pool family an account belongs to, or undefined for accounts that are
 * not pooled subscriptions (e.g. SuperGrok). Only pooled accounts have a usage
 * endpoint; anything else must never have its token sent to chatgpt.com or
 * the Claude OAuth endpoints.
 */
export function accountFamily(
  account: Pick<ProviderAccount, "provider" | "metadata">,
): PoolFamily | undefined {
  let type: string | undefined;
  try {
    type = providerConfigLoader.loadProvider(account.provider).type;
  } catch {
    type = undefined;
  }
  const byProvider = poolFamilyOf(type, account.provider);
  if (byProvider !== undefined) return byProvider;
  // A provider config can be gone or renamed; the family recorded at attach
  // time still identifies the account, but only for known pool families.
  const family = account.metadata["family"];
  if (type === undefined && (family === "codex" || family === "claude")) return family;
  return undefined;
}

/**
 * Where a Claude account's provider talks to Anthropic. The OAuth usage and
 * profile endpoints live on the same origin as `/v1/messages`, so a provider
 * pointed at a relay (or a test upstream) is polled there too.
 */
function claudeApiOrigin(account: ProviderAccount): string {
  try {
    const base = providerConfigLoader.loadProvider(account.provider).endpoints.base_url;
    if (typeof base === "string" && base.length > 0)
      return base.replace(/\/v1\/?$/, "").replace(/\/$/, "");
  } catch {
    // fall through to the public API
  }
  return CLAUDE_API_ORIGIN;
}

/**
 * Read an account's usage windows from the provider's own usage endpoint —
 * the one its CLI shows (Codex `/status`, Claude Code `/usage`). Every window
 * the endpoint reports is kept, so plans with different bars (no 5-hour bar,
 * a separate per-model weekly bar, ...) need no code change.
 */
export async function pollAccountUsage(
  account: ProviderAccount,
  fetcher: typeof fetch = fetch,
): Promise<QuotaSnapshot | undefined> {
  const family = accountFamily(account);
  if (family === undefined) return undefined;
  const ctx = await resolveAccountContext({
    apiKey: `account:${account.id}`,
    baseUrlOverride: undefined,
    timeoutSeconds: 20,
    signal: AbortSignal.timeout(20_000),
  });
  const snapshot =
    family === "codex"
      ? await pollCodex(account, ctx.apiKey, fetcher)
      : await pollClaude(account, ctx.apiKey, fetcher);
  if (snapshot !== undefined) {
    recordSnapshot(account.id, snapshot);
    if (snapshot.plan !== undefined && snapshot.plan !== account.plan) {
      patchAccount(account.id, { plan: snapshot.plan });
    }
  }
  return snapshot;
}

async function pollCodex(
  account: ProviderAccount,
  token: string,
  fetcher: typeof fetch,
): Promise<QuotaSnapshot | undefined> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "OpenAI-Beta": "codex-1",
    originator: "codex_cli_rs",
  };
  if (account.accountId !== undefined) headers["Chatgpt-Account-Id"] = account.accountId;
  const response = await fetcher(CODEX_USAGE_URL, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    throw new Error(`Codex usage request failed (${response.status})`);
  }
  return parseCodexUsagePayload(await response.json());
}

async function pollClaude(
  account: ProviderAccount,
  token: string,
  fetcher: typeof fetch,
): Promise<QuotaSnapshot | undefined> {
  const origin = claudeApiOrigin(account);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "anthropic-beta": CLAUDE_OAUTH_BETA,
  };
  const get = (path: string) =>
    fetcher(`${origin}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
  const usage = await get("/api/oauth/usage");
  if (!usage.ok) {
    // Setup tokens are inference-only on some plans; the windows are then
    // learned from response headers instead.
    if (usage.status === 401 || usage.status === 403) return undefined;
    throw new Error(`Claude usage request failed (${usage.status})`);
  }
  const snapshot = parseClaudeUsagePayload(await usage.json());
  if (snapshot === undefined) return undefined;
  let plan: string | undefined;
  try {
    const profile = await get("/api/oauth/profile");
    if (profile.ok) plan = parseClaudeProfilePlan(await profile.json());
  } catch {
    // plan stays unknown
  }
  return { ...snapshot, plan: plan ?? snapshot.plan };
}

/**
 * Background upkeep: refresh OAuth tokens ahead of expiry, give errored
 * accounts a periodic second chance, and keep usage windows current so idle
 * accounts are scheduled on real numbers.
 */
export async function runPoolMaintenance(nowMs = Date.now()): Promise<void> {
  for (const account of listAccounts()) {
    if (account.status === "disabled") continue;
    try {
      const expiresAt = account.expiresAt !== undefined ? Date.parse(account.expiresAt) : undefined;
      const lastAttempt = Date.parse(account.updatedAt);
      const due =
        account.kind === "oauth" &&
        account.refreshToken !== undefined &&
        ((account.status === "error" && nowMs - lastAttempt >= ERROR_RETRY_MS) ||
          (account.status === "active" &&
            expiresAt !== undefined &&
            expiresAt - nowMs <= REFRESH_LEAD_MS));
      if (due) {
        await refreshAccountOnce(account);
      }
      if ((account.status === "active" || due) && accountFamily(account) !== undefined) {
        await pollAccountUsage(account);
      }
    } catch (error) {
      log.warn("pool maintenance failed for account", {
        accountId: account.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Lease TTL: comfortably longer than a tick so the holder keeps it between ticks. */
function maintenanceLeaseMs(): number {
  return Math.max(POLL_INTERVAL_MS * 2, 60_000) + 60_000;
}

/**
 * One maintenance tick, run only by the process holding the maintenance
 * lease. Returns whether this process ran it.
 */
export async function runPoolMaintenanceIfLeader(
  holder: string = PROCESS_LEASE_HOLDER,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!tryAcquireLease(MAINTENANCE_LEASE, maintenanceLeaseMs(), holder, nowMs)) {
    log.debug("pool maintenance skipped: another instance holds the lease", {
      holder: leaseHolder(MAINTENANCE_LEASE, nowMs),
    });
    return false;
  }
  await runPoolMaintenance(nowMs);
  return true;
}

export function startPoolMaintenance(): void {
  if (timer !== undefined || POLL_INTERVAL_MS <= 0) return;
  const tick = () => {
    void runPoolMaintenanceIfLeader().catch((error: unknown) =>
      log.warn("pool maintenance tick failed", { error: String(error) }),
    );
  };
  timer = setInterval(tick, POLL_INTERVAL_MS);
  timer.unref?.();
  setTimeout(tick, 15_000).unref?.();
}

/**
 * Read a newly attached account's plan and windows now rather than at the
 * next tick. Only while background maintenance runs (so tests and
 * maintenance-off deployments never call out).
 */
export function pollSoon(account: ProviderAccount): void {
  if (timer === undefined || accountFamily(account) === undefined) return;
  void pollAccountUsage(account).catch((error: unknown) =>
    log.warn("initial usage read failed", {
      accountId: account.id,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

export function stopPoolMaintenance(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    // Hand maintenance to the other color right away instead of after the TTL.
    releaseLease(MAINTENANCE_LEASE);
  }
  timer = undefined;
}
