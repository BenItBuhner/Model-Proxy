import { timingSafeEqual } from "node:crypto";

import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";

import { createLogger } from "../../observability/logger.ts";
import {
  getPrismJobBroker,
  WORKER_NEXT_MAX_WAIT_MS,
  type PrismWorkerKind,
} from "../../providers/prism/job-broker.ts";
import {
  PRISM_INJECT_SCRIPT_VERSION,
  renderPrismInjectScript,
} from "../../providers/prism/inject-script.ts";
import { authenticateRequest } from "../auth.ts";
import { formatOpenAIError } from "../error-formatters.ts";

const log = createLogger("routes.prism-worker");

const DEFAULT_NEXT_WAIT_MS = 25_000;

/**
 * Bearer token dedicated to the in-page Prism worker. Optional: when unset,
 * the worker may authenticate with an owner/admin credential instead. A
 * dedicated token is the least-privilege choice for a token that lives in a
 * third-party browser tab.
 */
export function prismWorkerToken(): string | undefined {
  const raw = process.env["PRISM_WORKER_TOKEN"];
  if (raw === undefined || raw.trim().length === 0) return undefined;
  return raw.trim();
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractBearer(c: Context): string | undefined {
  const header = c.req.header("authorization") ?? c.req.header("Authorization");
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token !== undefined && token.length > 0 ? token : undefined;
}

/** Worker token first, then any owner/admin principal (admin key, user key, session). */
export function requirePrismWorkerAuth(): MiddlewareHandler {
  return async (c, next) => {
    const token = prismWorkerToken();
    const presented = extractBearer(c);
    if (token !== undefined && presented !== undefined && constantTimeEquals(presented, token)) {
      await next();
      return;
    }
    const principal = authenticateRequest(c, { allowSession: true });
    if (principal === undefined) {
      return c.json(
        formatOpenAIError(
          401,
          "Unauthorized: present PRISM_WORKER_TOKEN or an owner/admin API key",
          "authentication_error",
        ),
        401,
      );
    }
    if (!principal.isOwner && principal.role !== "admin") {
      return c.json(
        formatOpenAIError(
          403,
          "Forbidden: the Prism worker API requires an owner or admin credential",
          "permission_error",
        ),
        403,
      );
    }
    await next();
    return;
  };
}

/** Origin the browser should call back to; honours reverse-proxy headers. */
function publicBaseUrl(c: Context): string {
  const forwardedHost = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwardedHost !== undefined && forwardedHost.length > 0) {
    return `${forwardedProto !== undefined && forwardedProto.length > 0 ? forwardedProto : "http"}://${forwardedHost}`;
  }
  try {
    return new URL(c.req.url).origin;
  } catch {
    return "http://127.0.0.1:9876";
  }
}

async function readJsonObject(c: Context): Promise<Record<string, unknown> | undefined> {
  try {
    const body = (await c.req.json()) as unknown;
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeWorkerKind(value: unknown): PrismWorkerKind | undefined {
  if (value === "inject" || value === "headless" || value === "unknown") return value;
  return undefined;
}

/**
 * Endpoints the in-page Prism worker talks to. The script itself is public
 * (it contains no secrets); everything else needs worker/admin auth.
 */
export function createPrismWorkerRoutes(): Hono {
  const app = new Hono();

  app.get("/prism/worker/prism-inject.js", (c) =>
    c.body(renderPrismInjectScript(publicBaseUrl(c)), 200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    }),
  );

  for (const path of [
    "/prism/worker/next",
    "/prism/worker/complete",
    "/prism/worker/heartbeat",
    "/prism/worker/status",
    "/prism/worker/sandbox",
  ]) {
    app.use(path, requirePrismWorkerAuth());
  }

  app.get("/prism/worker/next", async (c) => {
    const rawWait = Number.parseInt(c.req.query("wait_ms") ?? "", 10);
    const waitMs =
      Number.isFinite(rawWait) && rawWait >= 0
        ? Math.min(rawWait, WORKER_NEXT_MAX_WAIT_MS)
        : DEFAULT_NEXT_WAIT_MS;
    const workerId = optionalString(c.req.query("worker_id"));
    const job = await getPrismJobBroker().claimNext({
      waitMs,
      ...(workerId !== undefined ? { workerId } : {}),
    });
    if (job === undefined) return c.body(null, 204);
    log.debug("prism job claimed", { jobId: job.id, attempt: job.attempt, workerId });
    return c.json({ job, cancelled_job_ids: getPrismJobBroker().takeCancelledJobIds() });
  });

  app.post("/prism/worker/complete", async (c) => {
    const body = await readJsonObject(c);
    const id = optionalString(body?.["id"]);
    if (body === undefined || id === undefined || !("result" in body)) {
      return c.json(
        formatOpenAIError(400, "Expected JSON body {id, result}", "invalid_request_error"),
        400,
      );
    }
    const workerId = optionalString(body["worker_id"]);
    const { accepted, failover } = getPrismJobBroker().complete(id, body["result"], workerId);
    if (!accepted) log.info("prism job result ignored (unknown or cancelled job)", { jobId: id });
    else if (failover)
      log.info("prism job requeued to another worker after worker-local failure", {
        jobId: id,
        workerId,
      });
    return c.json({ ok: true, accepted, failover });
  });

  app.post("/prism/worker/heartbeat", async (c) => {
    const body = (await readJsonObject(c)) ?? {};
    const activeJobIds = Array.isArray(body["active_job_ids"])
      ? body["active_job_ids"].filter((id): id is string => typeof id === "string")
      : [];
    const workerId = optionalString(body["worker_id"]);
    const kind = normalizeWorkerKind(body["worker_kind"]);
    const version = optionalString(body["version"]);
    const { cancelledJobIds } = getPrismJobBroker().heartbeat({
      ...(workerId !== undefined ? { workerId } : {}),
      activeJobIds,
      ...(kind !== undefined ? { kind } : {}),
      ...(typeof body["signed_in"] === "boolean" ? { signedIn: body["signed_in"] } : {}),
      ...(typeof body["sandbox_ready"] === "boolean"
        ? { sandboxReady: body["sandbox_ready"] }
        : {}),
      ...(version !== undefined ? { version } : {}),
    });
    return c.json({ ok: true, cancelled_job_ids: cancelledJobIds });
  });

  app.get("/prism/worker/status", (c) =>
    c.json({
      ...getPrismJobBroker().status(),
      inject_script_version: PRISM_INJECT_SCRIPT_VERSION,
      worker_token_configured: prismWorkerToken() !== undefined,
      project_id_configured: (process.env["PRISM_PROJECT_ID"]?.trim().length ?? 0) > 0,
    }),
  );

  app.post("/prism/worker/sandbox", async (c) => {
    const body = await readJsonObject(c);
    if (body === undefined) {
      return c.json(
        formatOpenAIError(
          400,
          "Expected JSON body {sandbox_url, sandbox_token}",
          "invalid_request_error",
        ),
        400,
      );
    }
    // Values are kept in memory only and never logged; respond with booleans/lengths.
    const status = getPrismJobBroker().setLiveSandbox(body["sandbox_url"], body["sandbox_token"]);
    return c.json({ ok: true, ...status });
  });

  return app;
}
