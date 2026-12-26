import { Hono } from "hono";

import { createLogger } from "../../observability/logger.ts";
import { ConfigNotFoundError, modelConfigLoader } from "../../config/model-loader.ts";
import { privacyConfigLoader } from "../../privacy/config.ts";
import { AccessDeniedError, assertCanUseLogicalModel } from "../../policy/access-control.ts";
import type { Principal } from "../../storage/identity-store.ts";
import { authenticateLiveContext, boundInteractionId } from "../../live/gemini-live-auth.ts";
import {
  commitLiveSlot,
  exhaustLiveSlot,
  normalizeLiveModel,
  refundLiveSlot,
  reserveLiveSlot,
  type LiveModelId,
  type ReservedSlot,
} from "../../live/gemini-live-quota.ts";
import {
  endLiveSession,
  forgetAuthToken,
  getLiveSession,
  principalOwnerId,
  registerLiveSession,
  rememberAuthToken,
  sessionOwnedBy,
  tokenHex,
  type LiveSession,
} from "../../live/gemini-live-sessions.ts";
import {
  encodeResourceId,
  forceStoreFalse,
  geminiJsonRequest,
  readAuthToken,
  readInteractionId,
  type UpstreamResult,
} from "../../live/gemini-live-upstream.ts";

const log = createLogger("routes.gemini-live");
const MAX_BODY_CHARS = 2_000_000;

type LiveOp =
  | { op: "create" }
  | { op: "mint"; id: string }
  | { op: "revoke"; id: string; token: string }
  | { op: "webrtc"; id: string };

function googleError(status: number, message: string, statusName: string): Record<string, unknown> {
  return { error: { code: status, message, status: statusName } };
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function matchLiveHttp(method: string, pathname: string): LiveOp | undefined {
  const match = /^\/v1beta\/interactions(?:\/(.*))?$/.exec(pathname);
  if (match === null) return undefined;
  const rest = match[1];
  if (rest === undefined || rest.length === 0) {
    return method === "POST" ? { op: "create" } : undefined;
  }
  if (rest === "live") return undefined;
  if (rest.endsWith(":webrtc")) {
    if (method !== "POST") return undefined;
    const id = decodePart(rest.slice(0, -":webrtc".length));
    return id.length > 0 ? { op: "webrtc", id } : undefined;
  }
  const auth = /^(.*)\/auth_tokens(?:\/([^/]+))?$/.exec(rest);
  if (auth === null) return undefined;
  const id = decodePart(auth[1] ?? "");
  if (id.length === 0) return undefined;
  const token = auth[2];
  if (token === undefined) {
    return method === "POST" ? { op: "mint", id } : undefined;
  }
  if (method !== "DELETE") return undefined;
  return { op: "revoke", id, token: decodePart(token) };
}

async function requireModel(
  principal: Principal,
  model: LiveModelId,
): Promise<Response | undefined> {
  try {
    modelConfigLoader.loadConfig(model);
  } catch (err) {
    if (err instanceof ConfigNotFoundError) {
      return Response.json(googleError(404, `Model '${model}' is not configured`, "NOT_FOUND"), {
        status: 404,
      });
    }
    throw err;
  }
  try {
    assertCanUseLogicalModel(principal, model);
  } catch (err) {
    if (err instanceof AccessDeniedError) {
      return Response.json(
        googleError(403, `Access denied for model '${model}'`, "PERMISSION_DENIED"),
        { status: 403 },
      );
    }
    throw err;
  }
  return undefined;
}

export function liveMediaBlockedForModel(model: LiveModelId): boolean {
  try {
    const modelConfig = modelConfigLoader.loadConfig(model);
    const policy = privacyConfigLoader.resolveForModel(modelConfig.privacy);
    return (
      policy.mode === "enforce" && (policy.audio === "block" || policy.images === "block")
    );
  } catch {
    return false;
  }
}

function passthrough(result: UpstreamResult): Response {
  const headers: Record<string, string> = {};
  if (result.contentType !== null) headers["Content-Type"] = result.contentType;
  if (result.retryAfterMs !== undefined) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(result.retryAfterMs / 1000)));
  }
  return new Response(result.body, { status: result.status, headers });
}

function authorizeSession(
  session: LiveSession | undefined,
  principal: Principal,
): Response | LiveSession {
  if (session === undefined) {
    return Response.json(googleError(404, "Unknown interaction", "NOT_FOUND"), { status: 404 });
  }
  const bound = boundInteractionId(principal);
  if (bound !== undefined && bound !== session.id) {
    return Response.json(
      googleError(403, "Auth token is scoped to a different interaction", "PERMISSION_DENIED"),
      { status: 403 },
    );
  }
  if (!sessionOwnedBy(session, principal)) {
    return Response.json(
      googleError(403, "Interaction belongs to another account", "PERMISSION_DENIED"),
      { status: 403 },
    );
  }
  return session;
}

async function createInteraction(principal: Principal, rawBody: string): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = rawBody.length === 0 ? {} : JSON.parse(rawBody);
  } catch {
    return Response.json(googleError(400, "Invalid JSON body", "INVALID_ARGUMENT"), {
      status: 400,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return Response.json(googleError(400, "Expected a JSON object", "INVALID_ARGUMENT"), {
      status: 400,
    });
  }
  const record = parsed as Record<string, unknown>;
  if (boundInteractionId(principal) !== undefined) {
    return Response.json(
      googleError(403, "Ephemeral auth tokens cannot create interactions", "PERMISSION_DENIED"),
      { status: 403 },
    );
  }
  const model = normalizeLiveModel(record["model"]);
  if (model === undefined) {
    return Response.json(
      googleError(400, "model must be gemini-live-1 or gemini-live-duplex-1", "INVALID_ARGUMENT"),
      { status: 400 },
    );
  }
  const denied = await requireModel(principal, model);
  if (denied !== undefined) return denied;
  if (liveMediaBlockedForModel(model)) {
    return Response.json(
      googleError(403, "Privacy Shield blocked live media input", "PERMISSION_DENIED"),
      { status: 403 },
    );
  }

  const upstreamBody = JSON.stringify(forceStoreFalse(record));
  const slot = reserveLiveSlot(model);
  if (slot === "no_keys") {
    return Response.json(googleError(503, "No Gemini API keys are configured", "UNAVAILABLE"), {
      status: 503,
    });
  }
  if (slot === "exhausted") {
    return Response.json(
      googleError(
        429,
        `All Gemini keys are at the free-tier cap for ${model}`,
        "RESOURCE_EXHAUSTED",
      ),
      { status: 429, headers: { "Retry-After": "5" } },
    );
  }

  const tried = new Set<string>();
  let current: ReservedSlot = slot;
  try {
    for (;;) {
      tried.add(current.envVar);
      const result = await geminiJsonRequest({
        method: "POST",
        path: "/v1beta/interactions",
        apiKey: current.key,
        body: upstreamBody,
      });
      if (result.status >= 200 && result.status < 300) {
        const id = readInteractionId(result.body);
        if (id === undefined) {
          refundLiveSlot(current);
          log.warn("gemini interactions create returned no id", { envVar: current.envVar });
          return Response.json(
            googleError(502, "Upstream interaction response had no id", "BAD_GATEWAY"),
            { status: 502 },
          );
        }
        registerLiveSession({
          id,
          model,
          ownerId: principalOwnerId(principal),
          envVar: current.envVar,
          key: current.key,
        });
        commitLiveSlot(current);
        log.info("live interaction created", { id, model, envVar: current.envVar });
        return passthrough(result);
      }
      if (result.quota !== undefined && tried.size < 32) {
        exhaustLiveSlot(current, result.quota, result.retryAfterMs);
        const next = reserveLiveSlot(model);
        if (next === "no_keys" || next === "exhausted") return passthrough(result);
        if (tried.has(next.envVar)) {
          refundLiveSlot(next);
          return passthrough(result);
        }
        current = next;
        continue;
      }
      refundLiveSlot(current);
      return passthrough(result);
    }
  } catch (err) {
    refundLiveSlot(current);
    log.warn("gemini interactions create failed", { err: String(err), envVar: current.envVar });
    return Response.json(googleError(502, "Upstream Gemini request failed", "BAD_GATEWAY"), {
      status: 502,
    });
  }
}

async function pinnedRequest(
  principal: Principal,
  id: string,
  run: (session: LiveSession) => Promise<UpstreamResult>,
): Promise<Response> {
  const authz = authorizeSession(getLiveSession(id), principal);
  if (authz instanceof Response) return authz;
  try {
    return passthrough(await run(authz));
  } catch (err) {
    log.warn("pinned gemini request failed", { id, err: String(err) });
    return Response.json(googleError(502, "Upstream Gemini request failed", "BAD_GATEWAY"), {
      status: 502,
    });
  }
}

export function createGeminiLiveRoutes(): Hono {
  const app = new Hono();

  app.use("/v1beta/interactions", liveAuth);
  app.use("/v1beta/interactions/*", liveAuth);
  app.all("/v1beta/interactions", (c) => handle(c.req.raw, c.get("principal")));
  app.all("/v1beta/interactions/*", (c) => handle(c.req.raw, c.get("principal")));
  return app;
}

async function liveAuth(
  c: Parameters<typeof authenticateLiveContext>[0],
  next: () => Promise<void>,
) {
  const principal = await authenticateLiveContext(c);
  if (principal === undefined) {
    return c.json(googleError(401, "Unauthorized", "UNAUTHENTICATED"), 401);
  }
  c.set("principal", principal);
  await next();
  return;
}

async function handle(req: Request, principal: Principal | undefined): Promise<Response> {
  if (principal === undefined) {
    return Response.json(googleError(401, "Unauthorized", "UNAUTHENTICATED"), { status: 401 });
  }
  const url = new URL(req.url);
  const matched = matchLiveHttp(req.method, url.pathname);
  if (matched === undefined) {
    if (req.method === "POST" || req.method === "DELETE") {
      return Response.json(googleError(404, "Unknown Live Interactions path", "NOT_FOUND"), {
        status: 404,
      });
    }
    return Response.json(googleError(405, "Method not allowed", "INVALID_ARGUMENT"), {
      status: 405,
    });
  }

  const rawBody = req.method === "POST" ? await req.text() : "";
  if (rawBody.length > MAX_BODY_CHARS) {
    return Response.json(googleError(413, "Body too large", "INVALID_ARGUMENT"), { status: 413 });
  }

  if (matched.op === "create") return createInteraction(principal, rawBody);

  if (matched.op === "mint") {
    return pinnedRequest(principal, matched.id, async (session) => {
      const result = await geminiJsonRequest({
        method: "POST",
        path: `/v1beta/interactions/${encodeResourceId(session.id)}/auth_tokens`,
        apiKey: session.key,
        body: rawBody.length > 0 ? rawBody : "{}",
      });
      if (result.status >= 200 && result.status < 300) {
        const token = readAuthToken(result.body);
        if (token !== undefined) rememberAuthToken(session.id, token);
      }
      return result;
    });
  }

  if (matched.op === "revoke") {
    return pinnedRequest(principal, matched.id, async (session) => {
      const result = await geminiJsonRequest({
        method: "DELETE",
        path: `/v1beta/interactions/${encodeResourceId(session.id)}/auth_tokens/${encodeURIComponent(tokenHex(matched.token))}`,
        apiKey: session.key,
      });
      if (result.status >= 200 && result.status < 300) {
        forgetAuthToken(session.id, matched.token);
      }
      return result;
    });
  }

  if (matched.op === "webrtc") {
    const session = getLiveSession(matched.id);
    if (session !== undefined && liveMediaBlockedForModel(session.model)) {
      return Response.json(
        googleError(403, "Privacy Shield blocked live media input", "PERMISSION_DENIED"),
        { status: 403 },
      );
    }
  }

  return pinnedRequest(principal, matched.id, (session) =>
    geminiJsonRequest({
      method: "POST",
      path: `/v1beta/interactions/${encodeResourceId(session.id)}:webrtc`,
      apiKey: session.key,
      body: rawBody,
      contentType: req.headers.get("content-type") ?? "application/json",
    }),
  );
}

/** Test hook: dropping a session releases its concurrency lease. */
export function releaseLiveInteraction(id: string): void {
  endLiveSession(id);
}
