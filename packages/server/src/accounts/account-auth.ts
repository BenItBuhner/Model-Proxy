import { createLogger } from "../observability/logger.ts";
import type { ProviderCallContext } from "../providers/base.ts";
import {
  getAccount,
  markAccountError,
  parseAccountRef,
  touchAccountUsed,
  type ProviderAccount,
} from "../storage/account-store.ts";
import { refreshSuperGrokAccount } from "./supergrok-oauth.ts";
import { refreshCodexAccount } from "./codex-oauth.ts";
import { releaseLease, tryAcquireLease } from "./lease.ts";

const log = createLogger("accounts.auth");
/** Refresh well before expiry so a request never waits on a token exchange. */
const REFRESH_SKEW_MS = 10 * 60 * 1000;
const refreshes = new Map<string, Promise<ProviderAccount>>();
/** How long one process may hold an account's refresh lease. */
const REFRESH_LEASE_MS = 60_000;
/** How long to wait for another process's in-flight refresh before giving up. */
const REFRESH_WAIT_MS = 20_000;
const REFRESH_POLL_MS = 250;

/** Another process (the other blue/green color) is refreshing this account right now. */
export class RefreshInProgressElsewhereError extends Error {
  constructor() {
    super("Another instance is refreshing this account; try again shortly");
    this.name = "RefreshInProgressElsewhereError";
  }
}

export function isAccountCredential(value: string): boolean {
  return parseAccountRef(value) !== undefined;
}

/**
 * Turns a router-safe account reference into an access token immediately
 * before the upstream call. Refresh tokens and access tokens never enter route
 * configs, logs, cooldown maps, or observability records.
 */
export async function resolveAccountContext(
  ctx: ProviderCallContext,
  options: { forceRefresh?: boolean } = {},
): Promise<ProviderCallContext> {
  const id = parseAccountRef(ctx.accountRef ?? ctx.apiKey);
  if (id === undefined) return ctx;
  let account = getAccount(id);
  if (account === undefined) throw new Error("Attached provider account no longer exists");
  if (account.status === "disabled") throw new Error("Attached provider account is disabled");
  if (options.forceRefresh === true || shouldRefresh(account)) {
    account = await refreshAccountOnce(account);
  }
  touchAccountUsed(account.id);
  return {
    ...ctx,
    apiKey: account.accessToken,
    extraHeaders: {
      ...(ctx.extraHeaders ?? {}),
      ...(account.accountId !== undefined && account.metadata["family"] !== "claude"
        ? { "ChatGPT-Account-Id": account.accountId }
        : {}),
    },
    accountRef: ctx.accountRef ?? ctx.apiKey,
  };
}

export async function forceRefreshAccountContext(
  ctx: ProviderCallContext,
): Promise<ProviderCallContext | undefined> {
  if (!isAccountCredential(ctx.accountRef ?? ctx.apiKey)) return undefined;
  const referenced = ctx.accountRef ?? ctx.apiKey;
  return resolveAccountContext({ ...ctx, apiKey: referenced }, { forceRefresh: true });
}

function shouldRefresh(account: ProviderAccount): boolean {
  if (account.kind !== "oauth" || account.refreshToken === undefined) return false;
  if (account.status === "error") return true;
  if (account.expiresAt === undefined) return false;
  return Date.parse(account.expiresAt) <= Date.now() + REFRESH_SKEW_MS;
}

/**
 * The only refresh entry point. Codex refresh tokens rotate on use, so two
 * concurrent refreshes of one account would invalidate each other: every
 * caller (requests, background upkeep, the admin button) shares one in-flight
 * exchange per account in this process, and processes sharing the database
 * (blue/green) take a per-account lease and re-read the row first, so a token
 * another process already rotated is used instead of being refreshed again.
 */
export async function refreshAccountOnce(account: ProviderAccount): Promise<ProviderAccount> {
  const existing = refreshes.get(account.id);
  if (existing !== undefined) return existing;
  const promise = refreshAcrossProcesses(account)
    .catch((error: unknown) => {
      if (!(error instanceof RefreshInProgressElsewhereError)) {
        const message = error instanceof Error ? error.message : String(error);
        markAccountError(account.id, message);
      }
      throw error;
    })
    .finally(() => refreshes.delete(account.id));
  refreshes.set(account.id, promise);
  return promise;
}

/**
 * True when the stored row carries newer tokens than the copy the caller
 * decided to refresh from, i.e. someone else already refreshed it.
 */
export function refreshedSince(seen: ProviderAccount, current: ProviderAccount): boolean {
  if (current.status !== "active") return false;
  if (current.refreshToken !== seen.refreshToken || current.accessToken !== seen.accessToken) {
    return true;
  }
  const before = seen.lastRefreshedAt !== undefined ? Date.parse(seen.lastRefreshedAt) : NaN;
  const after = current.lastRefreshedAt !== undefined ? Date.parse(current.lastRefreshedAt) : NaN;
  return Number.isFinite(after) && (!Number.isFinite(before) || after > before);
}

function reread(id: string): ProviderAccount {
  const current = getAccount(id);
  if (current === undefined) throw new Error("Attached provider account no longer exists");
  return current;
}

async function refreshAcrossProcesses(seen: ProviderAccount): Promise<ProviderAccount> {
  const lease = `account-refresh:${seen.id}`;
  let current = reread(seen.id);
  if (refreshedSince(seen, current)) return current;
  const deadline = Date.now() + REFRESH_WAIT_MS;
  while (!tryAcquireLease(lease, REFRESH_LEASE_MS)) {
    if (Date.now() >= deadline) throw new RefreshInProgressElsewhereError();
    await Bun.sleep(REFRESH_POLL_MS);
    current = reread(seen.id);
    if (refreshedSince(seen, current)) return current;
  }
  try {
    // The other process may have finished between our read and the lease.
    current = reread(seen.id);
    if (refreshedSince(seen, current)) return current;
    return await refreshAttachedAccount(current);
  } finally {
    releaseLease(lease);
  }
}

async function refreshAttachedAccount(account: ProviderAccount): Promise<ProviderAccount> {
  log.info("refreshing provider account", {
    accountId: account.id,
    provider: account.provider,
  });
  if (account.metadata["family"] === "codex" || account.provider === "codex") {
    return refreshCodexAccount(account);
  }
  if (account.provider === "supergrok") return refreshSuperGrokAccount(account);
  throw new Error(`OAuth refresh is not implemented for provider '${account.provider}'`);
}
