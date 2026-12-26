import { Hono } from "hono";

import { createLogger } from "../observability/logger.ts";
import { corsMiddleware } from "./middleware/cors.ts";
import { requestContextMiddleware } from "./middleware/request-context.ts";
import { createAdminRoutes } from "./routes/admin.ts";
import { legacyProvidersEnabled } from "../providers/legacy.ts";
import { createAccountRoutes } from "./routes/accounts.ts";
import { createAnthropicRoutes } from "./routes/anthropic.ts";
import { createAudioRoutes } from "./routes/audio.ts";
import { createHealthRoutes } from "./routes/health.ts";
import { createGeminiLiveRoutes } from "./routes/gemini-live.ts";
import { createOpenAIRoutes } from "./routes/openai.ts";
import { createPrivacyAdminRoutes } from "./routes/privacy.ts";
import { createDecisionsRoutes } from "./routes/decisions.ts";
import { createKimiWorkerRoutes } from "./routes/kimi-worker.ts";
import { createPrismWorkerRoutes } from "./routes/prism-worker.ts";
import { createStaticUIRoutes } from "./routes/static-ui.ts";
import { isDraining } from "./lifecycle.ts";
import { getPrivacyContext, unregisterPrivacyContext } from "../privacy/request-registry.ts";

const log = createLogger("server");

export function createApp(): Hono {
  const app = new Hono();

  app.use("*", requestContextMiddleware());
  app.use("*", async (c, next) => {
    await next();
    if (c.res.status >= 400) {
      const requestId = c.get("requestId");
      if (requestId !== undefined) {
        const privacy = getPrivacyContext(requestId);
        if (privacy !== undefined) {
          privacy.finish();
          unregisterPrivacyContext(requestId);
        }
      }
    }
  });
  app.use("*", corsMiddleware());
  app.use("*", async (c, next) => {
    if (!isDraining() || c.req.path.startsWith("/health")) {
      return next();
    }
    return c.json(
      {
        error: {
          message: "Model-Proxy is draining for deploy; retry against the frontdoor.",
          type: "service_unavailable",
        },
      },
      503,
      {
        "Retry-After": "5",
      },
    );
  });

  app.route("/", createHealthRoutes());
  app.route("/", createGeminiLiveRoutes());
  app.route("/", createOpenAIRoutes());
  app.route("/", createDecisionsRoutes());
  app.route("/", createAnthropicRoutes());
  app.route("/", createAudioRoutes());
  const legacy = legacyProvidersEnabled();
  if (legacy) app.route("/", createAccountRoutes());
  app.route("/", createAdminRoutes());
  app.route("/", createPrivacyAdminRoutes());
  if (legacy) {
    app.route("/", createPrismWorkerRoutes());
    app.route("/", createKimiWorkerRoutes());
  }
  // Mounted last: serves the admin UI for every non-API path, including `/`.
  app.route("/", createStaticUIRoutes());

  app.notFound((c) =>
    c.json(
      {
        error: {
          message: `Not found: ${c.req.method} ${c.req.path}`,
          type: "not_found",
        },
      },
      404,
    ),
  );

  app.onError((err, c) => {
    const requestId = c.get("requestId");
    const privacy = requestId !== undefined ? getPrivacyContext(requestId) : undefined;
    const rawMessage = err.message || "Internal server error";
    const message = privacy !== undefined ? privacy.sanitizeError(rawMessage) : rawMessage;
    log.error("unhandled error", {
      requestId,
      err:
        privacy !== undefined
          ? privacy.sanitizeError(err.stack ?? err.message ?? String(err))
          : err,
      path: c.req.path,
      method: c.req.method,
    });
    if (privacy !== undefined && requestId !== undefined) {
      privacy.finish();
      unregisterPrivacyContext(requestId);
    }
    return c.json(
      {
        error: {
          message,
          type: "internal_server_error",
          request_id: requestId,
        },
      },
      500,
    );
  });

  return app;
}
