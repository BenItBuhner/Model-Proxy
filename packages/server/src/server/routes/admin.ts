import { connect } from "../../connect/runtime.ts";
import { policy } from "../../connect/hub.ts";
import { readJsonObject } from "../read-json-object.ts";
import { isSameOriginMutation } from "../same-origin.ts";
import { matchesLogFilters } from "../../shared/log-filters.ts";
import { envFlag } from "../../shared/utils.ts";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import {
  deleteModelConfig,
  getRawModelConfig,
  listModelConfigs,
  patchModelConfig,
  writeModelConfig,
} from "../../config/model-writer.ts";
import {
  deleteProviderConfig,
  getRawProviderConfig,
  listProviderConfigs,
  patchProviderConfig,
  writeProviderConfig,
} from "../../config/provider-writer.ts";
import {
  type ConfigEntryInput,
  listConfigEntries,
  replaceConfigValues,
} from "../../config/config-store.ts";
import { getWritableConfigDir } from "../../config/paths.ts";
import {
  currentProxyStatus,
  discoverProxies,
  type ProxyDiscoveryProgress,
  type ProxyDiscoveryReport,
} from "../../providers/proxy-discovery.ts";
import { keyConcurrencyStatus } from "../../providers/api-key-manager.ts";
import { exportBundle } from "../../config/bundle-exporter.ts";
import { applyBundle, parseBundle, previewBundle } from "../../config/bundle-importer.ts";
import type { ImportOptions } from "@model-proxy/contracts/schemas/config-bundle.ts";
import { eventSink } from "../../observability/event-sink.ts";
import { createLogger } from "../../observability/logger.ts";
import { calculateCosts, resolvePricing } from "../../observability/pricing.ts";
import type { UsageSnapshot } from "../../observability/usage.ts";
import { getAnalyticsSummary, getAnalyticsTimeseries } from "../../storage/analytics-store.ts";
import { readCompletionEnvelope } from "../../storage/completion-store.ts";
import {
  createSession,
  createUser,
  createUserApiKey,
  consumeInvite,
  createInvite,
  ensureSystemOwnerUser,
  findUserByEmail,
  getUser,
  isInviteUsable,
  markEmailVerified,
  setUserPassword,
  SYSTEM_OWNER_EMAIL,
  type ApiKeyCreation,
  listUserApiKeys,
  listInvites,
  listUsers,
  ownerUserExists,
  recordAuditEvent,
  readSignupSettings,
  revokeSessionToken,
  deleteUserApiKey,
  verifyEmailPassword,
  writeSignupSettings,
} from "../../storage/identity-store.ts";
import {
  readAnalyticsPricingSettings,
  writeAnalyticsPricingSettings,
  type AnalyticsPricingSettings,
} from "../../storage/pricing-store.ts";
import type { RequestLogFilters } from "../../storage/types.ts";
import { getUserLimits, setUserLimits, type UserLimits } from "../../storage/limit-store.ts";
import {
  listUserEntitlements,
  setUserEntitlements,
  type EntitlementResourceType,
} from "../../storage/policy-store.ts";
import {
  activeRequestCount,
  activeRequestCountForUser,
  recentRequestLogs,
} from "../request-log.ts";
import {
  clearLoginFailures,
  loginRetryAfter,
  recordLoginFailure,
  allowAccountMail,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from "../../auth/account-flows.ts";
import { listOutbox, mailDelivery } from "../../auth/mailer.ts";
import { linkClerkUser, verifyClerkSessionToken } from "../../hosted/clerk.ts";
import { authProvider, clerkSettings } from "../../hosted/profile.ts";
import { consumeAuthToken, peekAuthToken } from "../../storage/auth-token-store.ts";
import {
  authenticateRequest,
  clientAddress,
  hasAdminKey,
  isAuthConfigured,
  isSessionValid,
  requireAuth,
  SESSION_COOKIE,
  principal,
  verifyApiKeyString,
  verifyClientApiKey,
} from "../auth.ts";

const log = createLogger("routes.admin");

const SESSION_MAX_AGE = 60 * 60 * 24 * 7; // 7 days

function filtersFromQuery(query: (name: string) => string | undefined): RequestLogFilters {
  const filters: RequestLogFilters = {};
  const provider = query("provider");
  const model = query("model");
  const apiKeyEnvVar = query("api_key_env") ?? query("apiKeyEnvVar");
  const status = query("status");
  const state = query("state");
  const cacheHit = query("cache_hit") ?? query("cacheHit");
  const since = query("since");
  const until = query("until");
  const search = query("search");
  if (provider !== undefined && provider !== "") filters.provider = provider;
  if (model !== undefined && model !== "") filters.model = model;
  if (apiKeyEnvVar !== undefined && apiKeyEnvVar !== "") filters.apiKeyEnvVar = apiKeyEnvVar;
  if (status === "ok" || status === "error" || status === "running") filters.status = status;
  if (state === "running" || state === "completed") filters.state = state;
  if (cacheHit === "true") filters.cacheHit = true;
  if (cacheHit === "false") filters.cacheHit = false;
  if (since !== undefined && since !== "") filters.since = since;
  if (until !== undefined && until !== "") filters.until = until;
  if (search !== undefined && search !== "") filters.search = search;
  return filters;
}

function logsRange(query: (name: string) => string | undefined): { limit: number; offset: number } {
  const limit = Number.parseInt(query("limit") ?? "", 10);
  const offset = Number.parseInt(query("offset") ?? "", 10);
  return {
    limit: Number.isFinite(limit) && limit > 0 ? limit : 100,
    offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
  };
}

function logWithDerivedCosts(
  row: ReturnType<typeof recentRequestLogs>[number],
): ReturnType<typeof recentRequestLogs>[number] {
  if (
    row.userCostUsd !== 0 ||
    row.typicalCostUsd !== 0 ||
    row.savedCostUsd !== 0 ||
    (row.totalTokens ?? 0) <= 0
  ) {
    return row;
  }
  const costs = calculateCosts(
    logUsage(row),
    resolvePricing({
      requestedModel: row.requestedModel,
      resolvedProvider: row.resolvedProvider,
      resolvedModel: row.resolvedModel,
      apiKeyEnvVar: row.apiKeyEnvVar,
    }),
  );
  return {
    ...row,
    userCostUsd: costs.userCostUsd,
    typicalCostUsd: costs.typicalCostUsd,
    savedCostUsd: costs.savedCostUsd,
  };
}

function logsPayload({
  filters,
  activeCount,
  limit,
  offset,
}: {
  filters: RequestLogFilters;
  activeCount: number;
  limit: number;
  offset: number;
}) {
  const filtered = recentRequestLogs(Number.MAX_SAFE_INTEGER, 0).filter((record) =>
    matchesLogFilters(record, filters),
  );
  const records = filtered.slice(offset, offset + limit).map(logWithDerivedCosts);
  return {
    count: records.length,
    limit,
    offset,
    total: filtered.length,
    total_completed: filtered.filter((record) => record.state === "completed").length,
    total_in_buffer: filtered.length,
    active_count: activeCount,
    has_more: offset + records.length < filtered.length,
    filters_applied: filters,
    records,
  };
}

function logUsage(row: ReturnType<typeof recentRequestLogs>[number]): UsageSnapshot {
  return {
    promptTokens: row.promptTokens,
    promptTokensEstimated: row.promptTokensEstimated ?? false,
    completionTokens: row.completionTokens,
    completionTokensEstimated: row.completionTokensEstimated ?? false,
    totalTokens: row.totalTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    cachedTokens: row.cachedTokens,
  };
}

function hasAdminAccess(p: ReturnType<typeof principal>): boolean {
  if (p === undefined) return false;
  if (p.ownerBypass && p.scopes.includes("*")) return true;
  if (!p.isOwner && p.role !== "admin") return false;
  if (p.authMethod !== "api-key") return true;
  return p.scopes.includes("admin") || p.scopes.includes("*");
}

export function createAdminRoutes(): Hono {
  const app = new Hono();

  // -- First-run setup status (public; drives the onboarding flow) -----------

  app.get("/v1/admin/setup/status", (c) => {
    const models = listModelConfigs().length;
    const providers = listProviderConfigs().length;
    return c.json({
      needs_setup: models === 0,
      models_count: models,
      providers_count: providers,
    });
  });

  // -- Auth routes (public — they ESTABLISH the session) ---------------------

  app.get("/v1/auth/status", (c) => {
    const settings = readSignupSettings();
    const setup = {
      needs_owner: !ownerUserExists(),
      open_signup: settings.openSignupEnabled,
      invite_signup: settings.inviteSignupEnabled,
      mail_delivery: mailDelivery(),
      auth_provider: authProvider(),
      clerk_publishable_key: authProvider() === "clerk" ? clerkSettings()?.publishableKey : null,
    };
    if (!isAuthConfigured()) {
      return c.json({
        authenticated: true,
        reason: "no-auth-configured",
        header_authenticated: true,
        session_authenticated: true,
        ...setup,
      });
    }
    const headerAuthenticated = verifyClientApiKey(c);
    const sessionAuthenticated = isSessionValid(c);
    if (headerAuthenticated || sessionAuthenticated) {
      return c.json({
        authenticated: true,
        header_authenticated: headerAuthenticated,
        session_authenticated: sessionAuthenticated,
        ...setup,
      });
    }
    return c.json(
      {
        authenticated: false,
        header_authenticated: false,
        session_authenticated: false,
        ...setup,
      },
      401,
    );
  });

  // Sign up with email + password.
  //
  // - The first account on a server with no owner becomes the owner. It must
  //   present the one-time setup code printed at startup (or, on installs
  //   that still have one, the break-glass admin key). The owner is verified
  //   by that proof of console access and gets a session and a first API key.
  // - Everyone else signs up through open signup or an invite, and must
  //   confirm their email before they can sign in.
  // With Clerk managing sign-in, the local email/password flows are closed;
  // Clerk's own components handle sign-up, verification and resets.
  const managedByClerk = (c: Parameters<typeof setCookie>[0]) =>
    c.json(
      {
        error: "Sign-in on this proxy is handled by Clerk.",
        code: "managed_by_clerk",
      },
      409,
    );
  for (const path of [
    "/v1/auth/signup",
    "/v1/auth/verify",
    "/v1/auth/verify/resend",
    "/v1/auth/password/forgot",
    "/v1/auth/password/reset",
  ]) {
    app.post(path, async (c, next) => {
      if (authProvider() === "clerk") return managedByClerk(c);
      await next();
      return;
    });
  }

  // Trade a Clerk session token (Authorization: Bearer) for this server's
  // session cookie. The first exchange for a new user creates their account
  // row and returns a freshly generated API key, shown once.
  app.post("/v1/auth/clerk/exchange", async (c) => {
    if (authProvider() !== "clerk") {
      return c.json({ error: "Clerk sign-in is not enabled on this proxy." }, 404);
    }
    const header = c.req.header("authorization") ?? "";
    const token = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim();
    if (token === undefined || token.length === 0) {
      return c.json({ error: "Missing Clerk session token." }, 401);
    }
    let identity;
    try {
      identity = await verifyClerkSessionToken(token);
    } catch (err) {
      log.warn("clerk verification failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ error: "Could not verify the Clerk session." }, 502);
    }
    if (identity === undefined) {
      return c.json({ error: "Invalid or expired Clerk session." }, 401);
    }
    const linked = await linkClerkUser(identity);
    if (!linked.ok) {
      return c.json({ error: linked.message, code: linked.code }, linked.status);
    }
    const session = createSession(linked.user.id);
    setSessionCookie(c, session.token);
    const firstKey =
      listUserApiKeys(linked.user.id).length === 0
        ? createUserApiKey({ userId: linked.user.id, label: "Default key" })
        : undefined;
    if (linked.created) {
      recordAuditEvent({
        actorUserId: linked.user.id,
        eventType: "user.created_via_clerk",
        targetType: "user",
        targetId: linked.user.id,
      });
    }
    return c.json({
      user: linked.user,
      created: linked.created,
      api_key: firstKey !== undefined ? publicNewKey(firstKey) : null,
    });
  });

  app.post("/v1/auth/signup", async (c) => {
    const body = await readJsonObject(c);
    const email = typeof body["email"] === "string" ? body["email"].trim() : "";
    const password = typeof body["password"] === "string" ? body["password"] : "";
    const inviteToken = typeof body["invite_token"] === "string" ? body["invite_token"].trim() : "";
    const setupCode = typeof body["setup_code"] === "string" ? body["setup_code"].trim() : "";
    if (!isValidSignupInput(email, password)) {
      return c.json(
        { error: "Email and password are required; password must be at least 8 characters." },
        400,
      );
    }

    const usingInvite = inviteToken.length > 0;
    const settings = readSignupSettings();
    const bootstrappingOwner = !ownerUserExists() && !usingInvite;
    if (usingInvite && !isInviteUsable(inviteToken, email)) {
      return c.json({ error: "Signup requires a valid invite." }, 403);
    }
    if (!bootstrappingOwner && !settings.openSignupEnabled) {
      if (!settings.inviteSignupEnabled || !usingInvite) {
        return c.json({ error: "Signup requires a valid invite." }, 403);
      }
    }
    if (bootstrappingOwner && isAuthConfigured()) {
      const viaSetupCode = setupCode.length > 0 && peekAuthToken("owner_setup", setupCode);
      const viaAdminKey = hasAdminKey() && verifyClientApiKey(c);
      const viaOwnerSession = authenticateRequest(c, { allowSession: true })?.isOwner === true;
      if (!viaSetupCode && !viaAdminKey && !viaOwnerSession) {
        return c.json(
          {
            error: "Creating the owner account needs the setup link printed in the server console.",
            code: "setup_code_required",
          },
          401,
        );
      }
    }
    // Check the email before spending a one-time setup code, so a typo'd or
    // taken address doesn't burn the link until the next restart.
    if (findUserByEmail(email) !== undefined) {
      return c.json({ error: "An account with that email already exists." }, 409);
    }
    if (!bootstrappingOwner && !allowAccountMail(clientAddress(c), email)) {
      c.header("Retry-After", "3600");
      return c.json(
        { error: "Too many signups from here. Try again later.", code: "throttled" },
        429,
      );
    }
    if (
      bootstrappingOwner &&
      isAuthConfigured() &&
      setupCode.length > 0 &&
      peekAuthToken("owner_setup", setupCode) &&
      consumeAuthToken("owner_setup", setupCode) === undefined
    ) {
      return c.json({ error: "That setup link was already used.", code: "setup_code_used" }, 409);
    }

    try {
      const user = createUser({
        email,
        password,
        role: bootstrappingOwner ? "owner" : "user",
        completionLoggingEnabled: false,
        emailVerified: bootstrappingOwner,
      });
      const invite = usingInvite ? consumeInvite(inviteToken, user.id, email) : undefined;
      if (usingInvite && invite === undefined)
        return c.json({ error: "Invite could not be consumed." }, 409);
      if (invite) {
        const inviteLimits = invite.limits;
        if (inviteLimits && Object.keys(inviteLimits).length > 0) {
          setUserLimits(user.id, limitsFromBody(inviteLimits));
        }
        const modelAccess = listModelConfigs().map((model) => model.logical_name);
        const entitlements = modelAccess.flatMap((model) => [
          { resourceType: "model" as EntitlementResourceType, resourceId: model, allowed: true },
          {
            resourceType: "fusion_model" as EntitlementResourceType,
            resourceId: model,
            allowed: true,
          },
        ]);
        setUserEntitlements(user.id, entitlements);
      }
      if (!bootstrappingOwner) {
        const mail = await sendVerificationEmail(user, c.req.url);
        return c.json(
          {
            user,
            invite,
            verification_required: true,
            delivery: mail.delivery,
            delivery_ok: mail.ok,
          },
          202,
        );
      }
      const session = createSession(user.id);
      setSessionCookie(c, session.token);
      const key = createUserApiKey({ userId: user.id, label: "Default key" });
      recordAuditEvent({
        actorUserId: user.id,
        eventType: "owner.created",
        targetType: "user",
        targetId: user.id,
      });
      return c.json({ user, invite, bootstrap_owner: true, api_key: publicNewKey(key) }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  // Confirm an email address from the emailed link. Signs the user in and,
  // on their first confirmation, generates their first API key (shown once).
  app.post("/v1/auth/verify", async (c) => {
    const body = await readJsonObject(c);
    const token = typeof body["token"] === "string" ? body["token"] : "";
    const spent = consumeAuthToken("verify_email", token);
    if (spent === undefined || spent.userId === null) {
      return c.json(
        { error: "This confirmation link is invalid or has expired.", code: "invalid_token" },
        400,
      );
    }
    markEmailVerified(spent.userId);
    const user = getUser(spent.userId);
    if (user === undefined || user.status !== "active") {
      return c.json({ error: "This account is disabled." }, 403);
    }
    const session = createSession(user.id);
    setSessionCookie(c, session.token);
    const firstKey =
      listUserApiKeys(user.id).length === 0
        ? createUserApiKey({ userId: user.id, label: "Default key" })
        : undefined;
    return c.json({
      user,
      api_key: firstKey !== undefined ? publicNewKey(firstKey) : null,
    });
  });

  // Send a fresh confirmation link. Always answers the same way, so it
  // cannot be used to find out which emails have accounts.
  app.post("/v1/auth/verify/resend", async (c) => {
    const body = await readJsonObject(c);
    const email = typeof body["email"] === "string" ? body["email"].trim() : "";
    const user = email.length > 0 ? findUserByEmail(email) : undefined;
    if (
      user !== undefined &&
      !user.emailVerified &&
      user.status === "active" &&
      allowAccountMail(clientAddress(c), email)
    ) {
      await sendVerificationEmail(user, c.req.url);
    }
    return c.json({ ok: true, delivery: mailDelivery() });
  });

  app.post("/v1/auth/password/forgot", async (c) => {
    const body = await readJsonObject(c);
    const email = typeof body["email"] === "string" ? body["email"].trim() : "";
    const user = email.length > 0 ? findUserByEmail(email) : undefined;
    if (
      user !== undefined &&
      user.status === "active" &&
      user.email !== SYSTEM_OWNER_EMAIL &&
      allowAccountMail(clientAddress(c), email)
    ) {
      await sendPasswordResetEmail(user, c.req.url);
    }
    return c.json({ ok: true, delivery: mailDelivery() });
  });

  app.post("/v1/auth/password/reset", async (c) => {
    const body = await readJsonObject(c);
    const token = typeof body["token"] === "string" ? body["token"] : "";
    const password = typeof body["password"] === "string" ? body["password"] : "";
    if (password.length < 8) {
      return c.json({ error: "Password must be at least 8 characters." }, 400);
    }
    const spent = consumeAuthToken("reset_password", token);
    if (spent === undefined || spent.userId === null) {
      return c.json(
        { error: "This reset link is invalid or has expired.", code: "invalid_token" },
        400,
      );
    }
    setUserPassword(spent.userId, password);
    // The link arrived by email, so the address is confirmed too.
    markEmailVerified(spent.userId);
    recordAuditEvent({
      actorUserId: spent.userId,
      eventType: "user.password_reset",
      targetType: "user",
      targetId: spent.userId,
    });
    return c.json({ ok: true });
  });

  // Sign in with email + password. Installs that still have the legacy
  // break-glass admin key can also exchange it ({ api_key }) for an owner
  // session; the UI no longer offers that.
  app.post("/v1/auth/login", async (c) => {
    const body = await readJsonObject(c);
    const apiKey = typeof body["api_key"] === "string" ? body["api_key"] : "";
    const email = typeof body["email"] === "string" ? body["email"] : "";
    const password = typeof body["password"] === "string" ? body["password"] : "";

    if (authProvider() === "clerk" && apiKey.length === 0 && email.length > 0) {
      return managedByClerk(c);
    }
    if (apiKey.length > 0 || (email.length === 0 && password.length === 0)) {
      const keyOk = apiKey.length > 0 ? verifyApiKeyString(apiKey) : verifyClientApiKey(c);
      if (!keyOk) return c.json({ authenticated: false }, 401);
      if (!isAuthConfigured()) {
        return c.json({ authenticated: true, reason: "no-auth-configured" });
      }
      const owner = ensureSystemOwnerUser();
      const session = createSession(owner.id);
      setSessionCookie(c, session.token);
      return c.json({ authenticated: true });
    }

    const ip = clientAddress(c);
    const retryAfter = loginRetryAfter(ip, email);
    if (retryAfter > 0) {
      c.header("Retry-After", String(retryAfter));
      return c.json(
        { authenticated: false, error: "Too many attempts. Try again later.", code: "throttled" },
        429,
      );
    }
    const user = verifyEmailPassword(email, password);
    if (user === undefined) {
      recordLoginFailure(ip, email);
      return c.json({ authenticated: false, error: "Wrong email or password." }, 401);
    }
    clearLoginFailures(ip, email);
    if (!user.emailVerified) {
      return c.json(
        {
          authenticated: false,
          error: "Confirm your email first. We can send a new link.",
          code: "email_not_verified",
        },
        403,
      );
    }
    const session = createSession(user.id);
    setSessionCookie(c, session.token);
    return c.json({ authenticated: true, user });
  });

  app.post("/v1/auth/logout", (c) => {
    revokeSessionToken(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, {
      path: "/",
      secure: shouldUseSecureSessionCookie(c.req.raw),
    });
    return c.json({ success: true });
  });

  app.get("/v1/auth/me", requireAuth({ allowSession: true }), (c) => {
    const p = principal(c);
    return c.json({
      principal: p,
      signup: readSignupSettings(),
      owner_user_exists: ownerUserExists(),
    });
  });

  // -- Protected routes go into their own sub-Hono with gate middleware -----
  // Wildcards keep future endpoints protected by default. Authentication alone
  // is sufficient for self-service routes; administration additionally requires
  // an owner/admin role and, for API keys, an explicit administrative scope.
  const protectedApp = new Hono();
  const authenticatedGate: Parameters<Hono["use"]>[1] = async (c, next) => {
    if (!isSameOriginMutation(c)) return c.json({ error: "Cross-origin mutation denied" }, 403);
    return requireAuth({ allowSession: true })(c, next);
  };
  const adminGate: Parameters<Hono["use"]>[1] = async (c, next) => {
    return authenticatedGate(c, async () => {
      if (!hasAdminAccess(principal(c))) {
        c.res = c.json({ error: "Forbidden" }, 403);
        return;
      }
      await next();
    });
  };
  protectedApp.use("/v1/admin/*", adminGate);
  protectedApp.use("/v1/user/*", authenticatedGate);

  protectedApp.get("/v1/admin/connect", (c) => c.json(connect().status()));
  protectedApp.post("/v1/admin/connect", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const body = await c.req.json();
      const hub = connect();
      switch (body.action) {
        case "invite":
          return c.json({ code: hub.invite(body.url) });
        case "accept":
          return c.json({ id: hub.accept(body.code) });
        case "configure":
          hub.configure(body.id, policy.parse(body));
          break;
        case "remove":
          hub.configure(body.id);
          break;
        default:
          throw Error();
      }
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "Invalid MP Connect request" }, 400);
    }
  });

  protectedApp.get("/v1/admin/users", (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    return c.json({ users: listUsers() });
  });

  protectedApp.get("/v1/admin/users/:userId/entitlements", (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    return c.json({ entitlements: listUserEntitlements(c.req.param("userId")) });
  });

  protectedApp.put("/v1/admin/users/:userId/entitlements", async (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    const body = await readJsonObject(c);
    const entries = Array.isArray(body["entitlements"]) ? body["entitlements"] : [];
    const entitlements = entries.flatMap(
      (
        entry,
      ): Array<{
        resourceType: EntitlementResourceType;
        resourceId: string;
        allowed?: boolean;
      }> => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
        const obj = entry as Record<string, unknown>;
        const resourceType = obj["resource_type"];
        const resourceId = obj["resource_id"];
        if (!isEntitlementResourceType(resourceType) || typeof resourceId !== "string") return [];
        return [{ resourceType, resourceId, allowed: booleanField(obj["allowed"]) }];
      },
    );
    const userId = c.req.param("userId");
    const saved = setUserEntitlements(userId, entitlements);
    recordAuditEvent({
      actorUserId: p.userId,
      eventType: "user.entitlements.updated",
      targetType: "user",
      targetId: userId,
      details: { count: saved.length },
    });
    return c.json({ entitlements: saved });
  });

  protectedApp.get("/v1/admin/users/:userId/limits", (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    return c.json({ limits: getUserLimits(c.req.param("userId")) });
  });

  protectedApp.put("/v1/admin/users/:userId/limits", async (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    const body = await readJsonObject(c);
    const userId = c.req.param("userId");
    const limits = setUserLimits(userId, limitsFromBody(body));
    recordAuditEvent({
      actorUserId: p.userId,
      eventType: "user.limits.updated",
      targetType: "user",
      targetId: userId,
      details: { ...limits },
    });
    return c.json({ limits });
  });

  // Offline mail: what the server would have emailed (verification and reset
  // links), for installs without SMTP_URL.
  protectedApp.get("/v1/admin/mail-outbox", (c) => {
    const p = principal(c);
    // Owner only: the outbox holds live verification and password-reset links,
    // so an admin reading it could reset the owner's password.
    if (p === undefined || !p.isOwner) return c.json({ error: "Forbidden" }, 403);
    return c.json({
      delivery: mailDelivery(),
      messages: listOutbox().map((m) => ({
        id: m.id,
        recipient: m.recipient,
        subject: m.subject,
        body: m.body,
        delivery: m.delivery,
        error: m.error,
        created_at: m.createdAt,
      })),
    });
  });

  protectedApp.get("/v1/admin/invites", (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    return c.json({ invites: listInvites() });
  });

  protectedApp.post("/v1/admin/invites", async (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    const body = await readJsonObject(c);
    const expiresAt = typeof body["expires_at"] === "string" ? body["expires_at"] : undefined;
    const email = typeof body["email"] === "string" ? body["email"] : undefined;
    const invite = createInvite({
      email,
      expiresAt,
      createdByUserId: p.userId,
      limits: objectField(body["limits"]),
      accessProfileId:
        typeof body["access_profile_id"] === "string" ? body["access_profile_id"] : undefined,
    });
    recordAuditEvent({
      actorUserId: p.userId,
      eventType: "invite.created",
      targetType: "invite",
      targetId: invite.invite.id,
      details: { email: invite.invite.email },
    });
    return c.json(invite, 201);
  });

  protectedApp.get("/v1/admin/signup-settings", (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    return c.json({ signup: readSignupSettings() });
  });

  protectedApp.put("/v1/admin/signup-settings", async (c) => {
    const p = principal(c);
    if (p === undefined) return c.json({ error: "Forbidden" }, 403);
    const body = await readJsonObject(c);
    const signup = writeSignupSettings({
      multiUserEnabled: booleanField(body["multi_user_enabled"]),
      openSignupEnabled: booleanField(body["open_signup_enabled"]),
      inviteSignupEnabled: booleanField(body["invite_signup_enabled"]),
      allowUserKeyCreation: booleanField(body["allow_user_key_creation"]),
      allowUserCompletionLogging: booleanField(body["allow_user_completion_logging"]),
      defaultAccessProfileId:
        typeof body["default_access_profile_id"] === "string"
          ? body["default_access_profile_id"]
          : undefined,
      defaultLimits: objectField(body["default_limits"]),
      inviteLimits: objectField(body["invite_limits"]),
    });
    recordAuditEvent({
      actorUserId: p.userId,
      eventType: "signup.settings.updated",
      targetType: "signup_settings",
      targetId: "1",
      details: { ...signup },
    });
    return c.json({
      signup,
    });
  });

  protectedApp.get("/v1/user/api-keys", (c) => {
    const p = principal(c);
    if (p?.userId === undefined) return c.json({ keys: [] });
    return c.json({ keys: listUserApiKeys(p.userId) });
  });

  protectedApp.get("/v1/user/limits", (c) => {
    const p = principal(c);
    if (p?.userId === undefined)
      return c.json({ error: "A persisted user account is required." }, 400);
    return c.json({ limits: getUserLimits(p.userId) });
  });

  protectedApp.get("/v1/user/analytics", async (c) => {
    const p = principal(c);
    if (p?.userId === undefined)
      return c.json({ error: "A persisted user account is required." }, 400);
    const filters: RequestLogFilters = {
      ...filtersFromQuery((name) => c.req.query(name)),
      userId: p.userId,
    };
    await new Promise((resolve) => setTimeout(resolve, 0));
    return c.json({
      filters_applied: filters,
      summary: getAnalyticsSummary(filters, activeRequestCountForUser(p.userId)),
    });
  });

  protectedApp.get("/v1/user/analytics/timeseries", async (c) => {
    const p = principal(c);
    if (p?.userId === undefined)
      return c.json({ error: "A persisted user account is required." }, 400);
    const filters: RequestLogFilters = {
      ...filtersFromQuery((name) => c.req.query(name)),
      userId: p.userId,
    };
    const bucket = c.req.query("bucket") === "day" ? "day" : "hour";
    await new Promise((resolve) => setTimeout(resolve, 0));
    return c.json({
      bucket,
      filters_applied: filters,
      points: getAnalyticsTimeseries(filters, bucket),
    });
  });

  protectedApp.get("/v1/user/logs", (c) => {
    const p = principal(c);
    if (p?.userId === undefined)
      return c.json({ error: "A persisted user account is required." }, 400);
    const { limit, offset } = logsRange((name) => c.req.query(name));
    const filters: RequestLogFilters = {
      ...filtersFromQuery((name) => c.req.query(name)),
      userId: p.userId,
    };
    return c.json(
      logsPayload({ filters, activeCount: activeRequestCountForUser(p.userId), limit, offset }),
    );
  });

  protectedApp.post("/v1/user/api-keys", async (c) => {
    const p = principal(c);
    if (p?.userId === undefined)
      return c.json({ error: "A persisted user account is required." }, 400);
    const settings = readSignupSettings();
    if (!p.isOwner && !settings.allowUserKeyCreation)
      return c.json({ error: "API key creation is disabled." }, 403);
    const body = await readJsonObject(c);
    const label = typeof body["label"] === "string" ? body["label"] : undefined;
    return c.json({ api_key: createUserApiKey({ userId: p.userId, label }) }, 201);
  });

  protectedApp.delete("/v1/user/api-keys/:id", (c) => {
    const p = principal(c);
    if (p?.userId === undefined)
      return c.json({ error: "A persisted user account is required." }, 400);
    const keyId = c.req.param("id");
    if (!deleteUserApiKey(p.userId, keyId)) return c.json({ error: "API key not found" }, 404);
    recordAuditEvent({
      actorUserId: p.userId,
      eventType: "api_key.deleted",
      targetType: "api_key",
      targetId: keyId,
    });
    return c.json({ deleted: true });
  });

  protectedApp.get("/v1/admin/logs", (c) => {
    const { limit, offset } = logsRange((name) => c.req.query(name));
    const filters = filtersFromQuery((name) => c.req.query(name));
    return c.json(logsPayload({ filters, activeCount: activeRequestCount(), limit, offset }));
  });

  protectedApp.get("/v1/admin/analytics", async (c) => {
    const filters = filtersFromQuery((name) => c.req.query(name));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return c.json({
      filters_applied: filters,
      summary: getAnalyticsSummary(filters, activeRequestCount()),
    });
  });

  protectedApp.get("/v1/admin/analytics/timeseries", async (c) => {
    const filters = filtersFromQuery((name) => c.req.query(name));
    const bucket = c.req.query("bucket") === "day" ? "day" : "hour";
    await new Promise((resolve) => setTimeout(resolve, 0));
    return c.json({
      bucket,
      filters_applied: filters,
      points: getAnalyticsTimeseries(filters, bucket),
    });
  });

  protectedApp.get("/v1/admin/analytics/pricing", (c) => {
    return c.json({ pricing: readAnalyticsPricingSettings() });
  });

  protectedApp.put("/v1/admin/analytics/pricing", async (c) => {
    const body = (await c.req.json()) as AnalyticsPricingSettings;
    return c.json({ pricing: writeAnalyticsPricingSettings(body) });
  });

  protectedApp.get("/v1/admin/storage/completions/:requestId", (c) => {
    const envelope = readCompletionEnvelope(c.req.param("requestId"));
    if (envelope === undefined) return c.json({ error: "Unknown requestId" }, 404);
    return c.json({ completion: envelope });
  });

  // -- Per-request event traces ---------------------------------------------

  protectedApp.get("/v1/admin/events/:requestId", (c) => {
    const id = c.req.param("requestId");
    const trace = eventSink.get(id);
    if (trace === undefined) {
      return c.json({ error: "Unknown requestId" }, 404);
    }
    return c.json({
      requestId: trace.requestId,
      finished: trace.finished,
      startedAt: new Date(trace.startedAt).toISOString(),
      events: trace.events,
    });
  });

  protectedApp.get("/v1/admin/events/:requestId/stream", (c) => {
    const id = c.req.param("requestId");
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const safeEnqueue = (frame: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            closed = true;
          }
        };
        const close = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        // 1. Send any backlog immediately so clients joining mid-flight see history.
        const existing = eventSink.get(id);
        const backlog = existing?.events ?? [];
        const alreadyFinished = existing?.finished ?? false;
        for (const event of backlog) {
          safeEnqueue(`data: ${JSON.stringify(event)}\n\n`);
        }

        if (alreadyFinished) {
          close();
          return;
        }

        // 2. Subscribe for live events. `subscribe` creates a placeholder
        //    trace if unknown, so SSE can open BEFORE the POST arrives.
        const unsubscribe = eventSink.subscribe(id, (event) => {
          safeEnqueue(`data: ${JSON.stringify(event)}\n\n`);
          if (event.type === "request.finished") {
            unsubscribe();
            close();
          }
        });

        // 3. Keep-alive heartbeat so proxies don't kill idle connections.
        safeEnqueue(`: keepalive ${Date.now()}\n\n`);
        const heartbeat = setInterval(() => {
          safeEnqueue(`: keepalive ${Date.now()}\n\n`);
        }, 15000);

        // 4. Client disconnect — clean up promptly.
        const onAbort = () => {
          clearInterval(heartbeat);
          unsubscribe();
          close();
        };
        const signal = c.req.raw.signal;
        if (signal !== undefined) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  });

  // -- Proxy discovery / status ----------------------------------------------

  let lastProxyDiscovery: ProxyDiscoveryReport | undefined;
  interface ProxyDiscoveryJobSnapshot {
    id: string;
    status: "running" | "completed" | "failed";
    startedAt: string;
    finishedAt?: string;
    error?: string;
    progress?: ProxyDiscoveryProgress;
    report?: ProxyDiscoveryReport;
  }
  let proxyDiscoveryJob: ProxyDiscoveryJobSnapshot | undefined;

  // Live in-flight requests per provider key vs. the configured per-key cap
  // (key hints only).
  protectedApp.get("/v1/admin/key-concurrency", (c) =>
    c.json({ providers: keyConcurrencyStatus() }),
  );

  protectedApp.get("/v1/admin/proxies", (c) => {
    const providersParam = c.req.query("providers");
    const providers =
      providersParam !== undefined && providersParam.length > 0
        ? providersParam
            .split(",")
            .map((p) => p.trim())
            .filter((p) => p.length > 0)
        : undefined;
    return c.json({
      status: currentProxyStatus(providers),
      last_discovery: lastProxyDiscovery,
      discovery_job: proxyDiscoveryJob,
    });
  });

  protectedApp.post("/v1/admin/proxies/discover", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      target_count?: number;
      providers?: string[];
      persist?: boolean;
      timeout_ms?: number;
      concurrency?: number;
      source_limit?: number;
      sources?: string[];
      candidates?: string[];
    };
    if (proxyDiscoveryJob?.status === "running") {
      return c.json({ job: proxyDiscoveryJob }, 202);
    }
    try {
      const job: ProxyDiscoveryJobSnapshot = {
        id: crypto.randomUUID(),
        status: "running",
        startedAt: new Date().toISOString(),
      };
      proxyDiscoveryJob = job;
      void discoverProxies({
        targetCount: body.target_count,
        providers: body.providers,
        persist: body.persist,
        timeoutMs: body.timeout_ms,
        concurrency: body.concurrency,
        sourceLimit: body.source_limit,
        sources: body.sources,
        candidates: body.candidates,
        onProgress: (progress) => {
          if (proxyDiscoveryJob?.id === job.id && proxyDiscoveryJob.status === "running") {
            proxyDiscoveryJob = { ...proxyDiscoveryJob, progress };
          }
        },
      })
        .then((report) => {
          lastProxyDiscovery = report;
          proxyDiscoveryJob = {
            ...job,
            status: "completed",
            finishedAt: new Date().toISOString(),
            report,
          };
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          log.error("proxy discovery failed", { err: message });
          proxyDiscoveryJob = {
            ...job,
            status: "failed",
            finishedAt: new Date().toISOString(),
            error: message,
          };
        });
      return c.json({ job }, 202);
    } catch (err) {
      log.error("proxy discovery failed", { err: (err as Error).message });
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  // -- Model config CRUD ------------------------------------------------------

  protectedApp.get("/v1/admin/config/models", (c) => {
    return c.json({ models: listModelConfigs() });
  });

  protectedApp.get("/v1/admin/config/models/:name", (c) => {
    const name = c.req.param("name");
    try {
      return c.json({ model: getRawModelConfig(name) });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  protectedApp.post("/v1/admin/config/models/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json();
    try {
      const config = writeModelConfig(name, body, { overwrite: false });
      return c.json({ model: config }, 201);
    } catch (err) {
      log.warn("create model failed", { name, err: String(err) });
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  protectedApp.put("/v1/admin/config/models/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json();
    try {
      const config = writeModelConfig(name, body, { overwrite: true });
      return c.json({ model: config });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  protectedApp.patch("/v1/admin/config/models/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json();
    try {
      const config = patchModelConfig(name, body as Record<string, unknown>);
      return c.json({ model: config });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  protectedApp.delete("/v1/admin/config/models/:name", (c) => {
    const name = c.req.param("name");
    const ok = deleteModelConfig(name);
    if (!ok) return c.json({ error: "Not found" }, 404);
    return c.json({ deleted: true, name });
  });

  // -- Provider config CRUD ---------------------------------------------------

  protectedApp.get("/v1/admin/config/providers", (c) => {
    return c.json({ providers: listProviderConfigs() });
  });

  protectedApp.get("/v1/admin/config/providers/:name", (c) => {
    const name = c.req.param("name");
    try {
      return c.json({ provider: getRawProviderConfig(name) });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  });

  protectedApp.post("/v1/admin/config/providers/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json();
    try {
      const config = writeProviderConfig(name, body, { overwrite: false });
      return c.json({ provider: config }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  protectedApp.put("/v1/admin/config/providers/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json();
    try {
      const config = writeProviderConfig(name, body, { overwrite: true });
      return c.json({ provider: config });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  protectedApp.patch("/v1/admin/config/providers/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json();
    try {
      const config = patchProviderConfig(name, body as Record<string, unknown>);
      return c.json({ provider: config });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  protectedApp.delete("/v1/admin/config/providers/:name", (c) => {
    const name = c.req.param("name");
    const ok = deleteProviderConfig(name);
    if (!ok) return c.json({ error: "Not found" }, 404);
    return c.json({ deleted: true, name });
  });

  // -- Runtime settings + secrets (UI-managed config store) -------------------

  protectedApp.get("/v1/admin/config/env", (c) => {
    const revealParam = c.req.query("reveal");
    const reveal = revealParam === "true" || revealParam === "1";
    const entries = listConfigEntries({ includeValues: reveal });
    return c.json({
      path: getWritableConfigDir(),
      reveal,
      entries,
    });
  });

  protectedApp.put("/v1/admin/config/env", async (c) => {
    const body = (await c.req.json()) as { entries?: unknown };
    const entries = parseConfigEntries(body.entries);
    if (entries === undefined) {
      return c.json(
        {
          error:
            "Request body must contain an 'entries' array of {key, value} or {key, keepFrom} objects",
        },
        400,
      );
    }
    const result = replaceConfigValues(entries);
    return c.json({
      path: getWritableConfigDir(),
      applied: result.applied,
      skipped: result.skipped,
    });
  });

  // -- Full configuration bundle (import / export) --------------------------

  protectedApp.get("/v1/admin/config/export", () => {
    const bundle = exportBundle();
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `model-proxy-config-${stamp}.json`;
    return new Response(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
      },
    });
  });

  protectedApp.post("/v1/admin/config/import", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      return c.json({ error: `Request body must be valid JSON: ${(err as Error).message}` }, 400);
    }

    const envelope = (body ?? {}) as {
      bundle?: unknown;
      options?: ImportOptions;
    };
    const bundleRaw = envelope.bundle ?? body; // accept either { bundle, options } or a bare bundle.
    const opts = envelope.options;

    let bundle;
    try {
      bundle = parseBundle(bundleRaw);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }

    const dryRunParam = c.req.query("dry_run");
    const dryRun = dryRunParam === "true" || dryRunParam === "1";

    try {
      if (dryRun) {
        const diff = previewBundle(bundle, opts);
        return c.json({ dry_run: true, ...diff });
      }
      const report = applyBundle(bundle, opts);
      return c.json({ dry_run: false, ...report });
    } catch (err) {
      log.error("bundle import failed", {
        err: (err as Error).message,
      });
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  app.route("/", protectedApp);
  return app;
}

function setSessionCookie(c: Parameters<typeof setCookie>[0], token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: shouldUseSecureSessionCookie(c.req.raw),
    maxAge: SESSION_MAX_AGE,
  });
}

/**
 * Secure is inferred only from the actual request URL, never forwarded headers.
 * TLS-terminating proxies must set MODEL_PROXY_SECURE_COOKIES=true explicitly;
 * local HTTP deployments keep working without insecure-cookie warnings.
 */
export function shouldUseSecureSessionCookie(request: Request): boolean {
  return envFlag("MODEL_PROXY_SECURE_COOKIES") ?? new URL(request.url).protocol === "https:";
}

function publicNewKey(key: ApiKeyCreation): Record<string, string> {
  return { id: key.id, key: key.key, key_prefix: key.keyPrefix, key_last_four: key.keyLastFour };
}

function isValidSignupInput(email: string, password: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && password.length >= 8;
}

function objectField(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function booleanField(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isEntitlementResourceType(value: unknown): value is EntitlementResourceType {
  return (
    value === "model" || value === "audio_model" || value === "route" || value === "fusion_model"
  );
}

function limitsFromBody(body: Record<string, unknown>): UserLimits {
  return {
    requestsPerMinute: numberField(body["requests_per_minute"]),
    requestsPerDay: numberField(body["requests_per_day"]),
    tokensPerDay: numberField(body["tokens_per_day"]),
    costUsdPerDay: numberField(body["cost_usd_per_day"]),
    concurrentRequests: numberField(body["concurrent_requests"]),
  };
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseConfigEntries(raw: unknown): ConfigEntryInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: ConfigEntryInput[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== "object" || item === null) return undefined;
    const { key, value, keepFrom } = item as Record<string, unknown>;
    if (typeof key !== "string") return undefined;
    if (typeof keepFrom === "string") entries.push({ key, keepFrom });
    else if (typeof value === "string") entries.push({ key, value });
    else return undefined;
  }
  return entries;
}
