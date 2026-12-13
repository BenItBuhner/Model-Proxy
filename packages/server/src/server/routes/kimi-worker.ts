import { timingSafeEqual } from "node:crypto";

import { Hono } from "hono";

import { getKimiWorkerHub, kimiWorkerToken } from "../../providers/kimi/worker-hub.ts";
import { authenticateRequest } from "../auth.ts";
import { formatOpenAIError } from "../error-formatters.ts";

export const KIMI_WORKER_WS_PATH = "/kimi/worker/ws";

function bearer(header: string | null | undefined): string | undefined {
  const m = /^Bearer\s+(.+)$/i.exec((header ?? "").trim());
  return m?.[1]?.trim() || undefined;
}

/** True when the request carries the dedicated KIMI_WORKER_TOKEN (constant-time compare). */
export function hasKimiWorkerToken(req: Request): boolean {
  const token = kimiWorkerToken();
  const presented = bearer(req.headers.get("authorization"));
  if (token === undefined || presented === undefined) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(token, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Status of connected kimi-web bridge workers (worker token or owner/admin). */
export function createKimiWorkerRoutes(): Hono {
  const app = new Hono();
  app.get("/kimi/worker/status", (c) => {
    if (!hasKimiWorkerToken(c.req.raw)) {
      const p = authenticateRequest(c, { allowSession: true });
      if (p === undefined)
        return c.json(formatOpenAIError(401, "Unauthorized", "authentication_error"), 401);
      if (!p.isOwner && p.role !== "admin")
        return c.json(formatOpenAIError(403, "Forbidden", "permission_error"), 403);
    }
    return c.json(getKimiWorkerHub().status());
  });
  return app;
}
