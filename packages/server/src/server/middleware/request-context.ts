import { randomUUID } from "node:crypto";

import type { MiddlewareHandler } from "hono";

import type { Principal } from "../../storage/identity-store.ts";

/** Attaches a unique internal request id + start time to each incoming request. */
export function requestContextMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const inboundId = c.req.header("x-request-id");
    // Caller IDs are correlation metadata, not storage keys. Accepting them as
    // internal IDs lets concurrent requests overwrite each other's logs/traces.
    const requestId = randomUUID();
    const startedAt = performance.now();

    c.set("requestId", requestId);
    c.set(
      "callerRequestId",
      inboundId !== undefined && inboundId.length > 0 ? inboundId : undefined,
    );
    c.set("startedAt", startedAt);

    c.header("X-Request-ID", requestId);

    await next();
    // Raw streaming Responses do not inherit headers registered before next().
    c.header("X-Request-ID", requestId);
  };
}

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
    callerRequestId: string | undefined;
    startedAt: number;
    principal: Principal | undefined;
  }
}
