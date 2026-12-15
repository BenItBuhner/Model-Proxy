import { Hono } from "hono";

import { refreshAccountOnce } from "../../accounts/account-auth.ts";
import {
  beginCodexBrowserFlow,
  beginCodexDeviceFlow,
  completeCodexBrowserFlow,
  importCodexAuthFile,
  pollCodexDeviceFlow,
  type CodexDeviceFlow,
} from "../../accounts/codex-oauth.ts";
import { accountPoolView, clearAccountCooldown, forgetAccount } from "../../accounts/pool.ts";
import {
  beginSuperGrokDeviceFlow,
  pollSuperGrokDeviceFlow,
  type SuperGrokDeviceFlow,
} from "../../accounts/supergrok-oauth.ts";
import { accountFamily, pollAccountUsage } from "../../accounts/usage-poller.ts";
import { providerRegistry } from "../../providers/registry.ts";
import { providerConfigLoader } from "../../config/provider-loader.ts";
import {
  createAccount,
  deleteAccount,
  getAccount,
  listAccounts,
  patchAccount,
  principalCanManageAccount,
  principalCanUseAccount,
  type ProviderAccount,
} from "../../storage/account-store.ts";
import { recordAuditEvent, type Principal } from "../../storage/identity-store.ts";
import { principal, requireAuth } from "../auth.ts";
import { readJsonObject } from "../read-json-object.ts";
import { isSameOriginMutation } from "../same-origin.ts";

/**
 * Subscription account pool management. Accounts are private to the person
 * who attached them: nobody else's traffic is ever routed through them.
 */

const codexDeviceFlows = new Map<string, CodexDeviceFlow>();
const superGrokDeviceFlows = new Map<string, SuperGrokDeviceFlow>();

function pruneExpiredDeviceFlows(): void {
  const now = Date.now();
  for (const [id, flow] of codexDeviceFlows) {
    if (Date.parse(flow.expiresAt) <= now) codexDeviceFlows.delete(id);
  }
  for (const [id, flow] of superGrokDeviceFlows) {
    if (Date.parse(flow.expiresAt) <= now) superGrokDeviceFlows.delete(id);
  }
}

/** Provider name for a pool family: the first enabled provider of that type. */
function poolProviderFor(
  type: "codex" | "claude-subscription",
  requested: string | undefined,
): string | undefined {
  const candidates =
    requested !== undefined ? [requested] : providerConfigLoader.getAvailableProviders();
  for (const name of candidates) {
    try {
      if (providerConfigLoader.loadProvider(name).type === type) return name;
    } catch {
      // unknown provider
    }
  }
  return undefined;
}

export function createAccountRoutes(): Hono {
  const app = new Hono();
  const gate: Parameters<Hono["use"]>[1] = async (c, next) => {
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    return requireAuth({ allowSession: true })(c, next);
  };
  app.use("/v1/accounts", gate);
  app.use("/v1/accounts/*", gate);

  app.get("/v1/accounts", (c) => {
    const actor = principal(c);
    return c.json({
      accounts: listAccounts()
        .filter(
          (account) =>
            principalCanUseAccount(actor, account) || principalCanManageAccount(actor, account),
        )
        .map((account) => publicAccount(account, actor)),
    });
  });

  app.get("/v1/accounts/status", (c) =>
    c.json({
      credential_encryption: "aes-256-gcm",
      families: {
        codex: poolProviderFor("codex", undefined) ?? null,
        claude: poolProviderFor("claude-subscription", undefined) ?? null,
      },
    }),
  );

  // Claude: paste the long-lived token printed by `claude setup-token`. The
  // proxy never runs Anthropic's login flow itself.
  app.post("/v1/accounts/claude/token", async (c) => {
    const actor = principal(c);
    if (actor === undefined) return c.json({ error: "Unauthorized" }, 401);
    const body = await readJsonObject(c);
    const token = optionalString(body["access_token"]);
    if (token === undefined || !/^sk-ant-oat\d*-[A-Za-z0-9_-]{20,}$/.test(token)) {
      return c.json(
        { error: "Paste the token printed by `claude setup-token` (starts with sk-ant-oat)." },
        400,
      );
    }
    const provider = poolProviderFor("claude-subscription", optionalString(body["provider"]));
    if (provider === undefined) {
      return c.json({ error: "No provider with type 'claude-subscription' is configured" }, 400);
    }
    const account = createAccount({
      provider,
      kind: "token",
      label: optionalString(body["label"]) ?? "Claude subscription",
      plan: optionalString(body["plan"]),
      accessToken: token,
      ownerUserId: actor.userId,
      ...optionalWeight(body["plan_weight"]),
      metadata: { family: "claude", source: "setup-token" },
    });
    audit(actor, "provider_account.created", account);
    return c.json({ account: publicAccount(account, actor) }, 201);
  });

  // Paste a bearer token for any account-backed provider (e.g. a SuperGrok or
  // Codex access token). Claude setup-tokens use /claude/token instead.
  app.post("/v1/accounts/token", async (c) => {
    const actor = principal(c);
    if (actor === undefined) return c.json({ error: "Unauthorized" }, 401);
    const body = await readJsonObject(c);
    const provider = optionalString(body["provider"]);
    const accessToken = optionalString(body["access_token"]);
    if (provider === undefined || accessToken === undefined) {
      return c.json({ error: "provider and access_token are required" }, 400);
    }
    if (!providerRegistry.isValidProvider(provider)) {
      return c.json({ error: `Unknown provider '${provider}'` }, 400);
    }
    const account = createAccount({
      provider,
      kind: "token",
      label: optionalString(body["label"]),
      email: optionalString(body["email"]),
      accessToken,
      ownerUserId: actor.userId,
      metadata: { source: "manual-token" },
    });
    audit(actor, "provider_account.created", account);
    return c.json({ account: publicAccount(account, actor) }, 201);
  });

  app.patch("/v1/accounts/:accountId", async (c) => {
    const actor = principal(c);
    const account = getAccount(c.req.param("accountId"));
    if (account === undefined) return c.json({ error: "Account not found" }, 404);
    if (!principalCanManageAccount(actor, account)) return c.json({ error: "Forbidden" }, 403);
    const body = await readJsonObject(c);
    const priority = body["priority"];
    if (
      priority !== undefined &&
      (typeof priority !== "number" || !Number.isInteger(priority) || Math.abs(priority) > 1000)
    ) {
      return c.json({ error: "priority must be an integer between -1000 and 1000" }, 400);
    }
    const weight = body["plan_weight"];
    if (
      weight !== undefined &&
      weight !== null &&
      (typeof weight !== "number" || !(weight > 0) || weight > 1000)
    ) {
      return c.json(
        { error: "plan_weight must be a positive number (or null to derive from plan)" },
        400,
      );
    }
    const updated = patchAccount(account.id, {
      label: optionalString(body["label"]),
      status:
        body["status"] === "active" || body["status"] === "disabled" ? body["status"] : undefined,
      ...(typeof priority === "number" ? { priority } : {}),
      ...(weight === null
        ? { planWeight: null }
        : typeof weight === "number"
          ? { planWeight: weight }
          : {}),
    });
    audit(actor!, "provider_account.updated", account);
    return c.json({ account: publicAccount(updated!, actor) });
  });

  app.delete("/v1/accounts/:accountId", (c) => {
    const actor = principal(c);
    const account = getAccount(c.req.param("accountId"));
    if (account === undefined) return c.json({ error: "Account not found" }, 404);
    if (!principalCanManageAccount(actor, account)) return c.json({ error: "Forbidden" }, 403);
    deleteAccount(account.id);
    forgetAccount(account.id);
    audit(actor!, "provider_account.deleted", account);
    return c.json({ success: true });
  });

  app.post("/v1/accounts/:accountId/refresh", async (c) => {
    const actor = principal(c);
    const account = getAccount(c.req.param("accountId"));
    if (account === undefined) return c.json({ error: "Account not found" }, 404);
    if (!principalCanManageAccount(actor, account)) return c.json({ error: "Forbidden" }, 403);
    if (account.kind !== "oauth")
      return c.json({ error: "Only OAuth logins can be refreshed" }, 400);
    try {
      const updated = await refreshAccountOnce(account);
      return c.json({ account: publicAccount(updated, actor) });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 502);
    }
  });

  /** Read usage windows now (Codex). Claude windows come from Claude Code's own traffic. */
  app.post("/v1/accounts/:accountId/usage", async (c) => {
    const actor = principal(c);
    const account = getAccount(c.req.param("accountId"));
    if (account === undefined) return c.json({ error: "Account not found" }, 404);
    if (!principalCanManageAccount(actor, account)) return c.json({ error: "Forbidden" }, 403);
    if (accountFamily(account) !== "codex") {
      return c.json(
        {
          error: "Claude usage is learned from Claude Code responses; send a request to update it.",
        },
        400,
      );
    }
    try {
      await pollAccountUsage(account);
      return c.json({ account: publicAccount(getAccount(account.id)!, actor) });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 502);
    }
  });

  app.post("/v1/accounts/:accountId/reset-cooldown", (c) => {
    const actor = principal(c);
    const account = getAccount(c.req.param("accountId"));
    if (account === undefined) return c.json({ error: "Account not found" }, 404);
    if (!principalCanManageAccount(actor, account)) return c.json({ error: "Forbidden" }, 403);
    clearAccountCooldown(account.id);
    audit(actor!, "provider_account.cooldown_cleared", account);
    return c.json({ account: publicAccount(account, actor) });
  });

  // -- Codex (ChatGPT) logins ---------------------------------------------------
  // Browser PKCE supports several pending logins at once. On a remote
  // deployment, paste the localhost callback URL into /complete, or use the
  // device flow.
  app.post("/v1/accounts/codex/oauth/start", (c) => {
    const actor = principal(c)!;
    const flow = beginCodexBrowserFlow({ ownerUserId: actor.userId });
    return c.json({
      flow: {
        id: flow.id,
        authorize_url: flow.authorizeUrl,
        expires_at: flow.expiresAt,
        callback_uri: "http://localhost:1455/auth/callback",
      },
    });
  });

  app.post("/v1/accounts/codex/oauth/complete", async (c) => {
    const actor = principal(c)!;
    const body = await readJsonObject(c);
    try {
      const account = await completeCodexBrowserFlow({
        code: optionalString(body["code"]),
        state: optionalString(body["state"]),
        callbackUrl: optionalString(body["callback_url"]),
      });
      if (!principalCanManageAccount(actor, account)) {
        deleteAccount(account.id);
        return c.json({ error: "OAuth flow belongs to a different user" }, 403);
      }
      audit(actor, "provider_account.created", account);
      return c.json({ account: publicAccount(account, actor) }, 201);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.post("/v1/accounts/codex/device/start", async (c) => {
    const actor = principal(c)!;
    try {
      pruneExpiredDeviceFlows();
      const flow = await beginCodexDeviceFlow({ ownerUserId: actor.userId });
      codexDeviceFlows.set(flow.id, flow);
      return c.json({
        flow: {
          id: flow.id,
          user_code: flow.userCode,
          verification_url: flow.verificationUrl,
          interval_ms: flow.intervalMs,
          expires_at: flow.expiresAt,
        },
      });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 502);
    }
  });

  app.post("/v1/accounts/codex/device/:flowId/poll", async (c) => {
    const actor = principal(c)!;
    pruneExpiredDeviceFlows();
    const flow = codexDeviceFlows.get(c.req.param("flowId"));
    if (flow === undefined) return c.json({ error: "Device flow not found" }, 404);
    if (flow.ownerUserId !== actor.userId && !actor.ownerBypass) {
      return c.json({ error: "Forbidden" }, 403);
    }
    try {
      const account = await pollCodexDeviceFlow(flow, c.req.raw.signal);
      codexDeviceFlows.delete(flow.id);
      audit(actor, "provider_account.created", account);
      return c.json({ account: publicAccount(account, actor) }, 201);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 502);
    }
  });

  /**
   * Copy the server's own `~/.codex/auth.json`. Codex refresh tokens rotate,
   * so afterwards the proxy and the local Codex CLI must not both keep using
   * this login: sign the CLI in again (or prefer a fresh device login here).
   */
  app.post("/v1/accounts/codex/import-local", (c) => {
    const actor = principal(c)!;
    if (!isAdmin(actor)) return c.json({ error: "Only admins can import server credentials" }, 403);
    try {
      const account = importCodexAuthFile({ ownerUserId: actor.userId });
      audit(actor, "provider_account.imported", account);
      return c.json({ account: publicAccount(account, actor) }, 201);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  app.post("/v1/accounts/supergrok/device/start", async (c) => {
    const actor = principal(c)!;
    try {
      pruneExpiredDeviceFlows();
      const flow = await beginSuperGrokDeviceFlow({ ownerUserId: actor.userId });
      superGrokDeviceFlows.set(flow.id, flow);
      return c.json({
        flow: {
          id: flow.id,
          user_code: flow.userCode,
          verification_url: flow.verificationUrl,
          interval_ms: flow.intervalMs,
          expires_at: flow.expiresAt,
        },
      });
    } catch (error) {
      return c.json({ error: (error as Error).message }, 502);
    }
  });

  app.post("/v1/accounts/supergrok/device/:flowId/poll", async (c) => {
    const actor = principal(c)!;
    pruneExpiredDeviceFlows();
    const flow = superGrokDeviceFlows.get(c.req.param("flowId"));
    if (flow === undefined) return c.json({ error: "Device flow not found" }, 404);
    if (flow.ownerUserId !== actor.userId && !actor.ownerBypass) {
      return c.json({ error: "Forbidden" }, 403);
    }
    try {
      const account = await pollSuperGrokDeviceFlow(flow, c.req.raw.signal);
      superGrokDeviceFlows.delete(flow.id);
      audit(actor, "provider_account.created", account);
      return c.json({ account: publicAccount(account, actor) }, 201);
    } catch (error) {
      return c.json({ error: (error as Error).message }, 502);
    }
  });

  return app;
}

function publicAccount(
  account: ProviderAccount,
  actor: Principal | undefined,
): Record<string, unknown> {
  const pool = accountPoolView(account);
  return {
    id: account.id,
    provider: account.provider,
    family: accountFamily(account),
    kind: account.kind,
    label: account.label,
    email: account.email,
    account_id: account.accountId,
    plan: account.plan ?? pool.snapshot?.plan,
    owner_user_id: account.ownerUserId,
    status: account.status,
    priority: account.priority,
    plan_weight: pool.planWeight,
    plan_weight_override: account.planWeight ?? null,
    last_error: account.lastError,
    last_used_at: account.lastUsedAt,
    last_refreshed_at: account.lastRefreshedAt,
    expires_at: account.expiresAt,
    created_at: account.createdAt,
    usage: pool.snapshot
      ? {
          observed_at: new Date(pool.snapshot.observedAtMs).toISOString(),
          source: pool.snapshot.source,
          limit_reached: pool.snapshot.limitReached,
          windows: pool.snapshot.windows.map((w) => ({
            id: w.id,
            used_percent: Math.round(w.usedPercent * 10) / 10,
            resets_at: w.resetsAtMs !== undefined ? new Date(w.resetsAtMs).toISOString() : null,
            window_minutes: w.windowMinutes ?? null,
          })),
        }
      : null,
    unavailable: pool.unavailable
      ? {
          reason: pool.unavailable.reason,
          until:
            pool.unavailable.until !== undefined
              ? new Date(pool.unavailable.until).toISOString()
              : null,
        }
      : null,
    bound_sessions: pool.boundSessions,
    can_manage: principalCanManageAccount(actor, account),
    can_use: principalCanUseAccount(actor, account),
  };
}

function isAdmin(actor: Principal): boolean {
  return actor.ownerBypass || actor.role === "owner" || actor.role === "admin";
}

function audit(actor: Principal, type: string, account: ProviderAccount): void {
  recordAuditEvent({
    actorUserId: actor.userId,
    eventType: type,
    targetType: "provider_account",
    targetId: account.id,
    details: { provider: account.provider },
  });
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optionalWeight(value: unknown): { planWeight?: number } {
  return typeof value === "number" && value > 0 && value <= 1000 ? { planWeight: value } : {};
}
