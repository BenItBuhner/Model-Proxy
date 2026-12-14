import { createLogger } from "../observability/logger.ts";
import { envInt } from "../shared/utils.ts";
import { listAccounts, type ProviderAccount } from "../storage/account-store.ts";
import { refreshAccountOnce, resolveAccountContext } from "./account-auth.ts";
import { recordSnapshot } from "./pool.ts";
import { parseCodexUsagePayload, type QuotaSnapshot } from "./quota.ts";

const log = createLogger("accounts.usage");

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const POLL_INTERVAL_MS = envInt("POOL_USAGE_POLL_SECONDS", 600) * 1000;
/** Refresh access tokens this long before they expire. */
const REFRESH_LEAD_MS = envInt("POOL_TOKEN_REFRESH_LEAD_SECONDS", 3600) * 1000;
/** Retry accounts parked in `error` (failed refresh) at most this often. */
const ERROR_RETRY_MS = 30 * 60 * 1000;

export function accountFamily(
  account: Pick<ProviderAccount, "provider" | "metadata">,
): "codex" | "claude" {
  const family = account.metadata["family"];
  if (family === "claude" || account.provider === "claude-subscription") return "claude";
  return "codex";
}

/**
 * Read a Codex account's 5-hour / weekly windows directly. Claude has no
 * equivalent the proxy may call; its windows are learned from Claude Code's
 * own responses.
 */
export async function pollAccountUsage(
  account: ProviderAccount,
  fetcher: typeof fetch = fetch,
): Promise<QuotaSnapshot | undefined> {
  if (accountFamily(account) !== "codex") return undefined;
  const ctx = await resolveAccountContext({
    apiKey: `account:${account.id}`,
    baseUrlOverride: undefined,
    timeoutSeconds: 20,
    signal: AbortSignal.timeout(20_000),
  });
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.apiKey}`,
    Accept: "application/json",
    "OpenAI-Beta": "codex-1",
    originator: "codex_cli_rs",
  };
  if (account.accountId !== undefined) headers["Chatgpt-Account-Id"] = account.accountId;
  const response = await fetcher(CODEX_USAGE_URL, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    throw new Error(`Codex usage request failed (${response.status})`);
  }
  const snapshot = parseCodexUsagePayload(await response.json());
  if (snapshot !== undefined) recordSnapshot(account.id, snapshot);
  return snapshot;
}

/**
 * Background upkeep: refresh Codex tokens ahead of expiry, give errored
 * accounts a periodic second chance, and keep Codex usage windows current so
 * idle accounts are scheduled on real numbers.
 */
export async function runPoolMaintenance(nowMs = Date.now()): Promise<void> {
  for (const account of listAccounts()) {
    if (account.status === "disabled" || accountFamily(account) !== "codex") continue;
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
      if (account.status === "active" || due) await pollAccountUsage(account);
    } catch (error) {
      log.warn("pool maintenance failed for account", {
        accountId: account.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined;

export function startPoolMaintenance(): void {
  if (timer !== undefined || POLL_INTERVAL_MS <= 0) return;
  const tick = () => {
    void runPoolMaintenance().catch((error: unknown) =>
      log.warn("pool maintenance tick failed", { error: String(error) }),
    );
  };
  timer = setInterval(tick, POLL_INTERVAL_MS);
  timer.unref?.();
  setTimeout(tick, 15_000).unref?.();
}

export function stopPoolMaintenance(): void {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
}
