import { startConnect, connect } from "../connect/runtime.ts";
import type { ServerWebSocket } from "bun";

import { announceOwnerSetup } from "../auth/account-flows.ts";
import { startControlPlane, stopControlPlane } from "../hosted/control-plane.ts";
import { authProvider, clerkSettings, ownerEmails } from "../hosted/profile.ts";
import { createApp } from "../server/app.ts";
import { isAuthConfigured } from "../server/auth.ts";
import { isDraining, markDraining } from "../server/lifecycle.ts";
import { activeRequestCount } from "../server/request-log.ts";
import { warmupMetricsCache } from "../storage/metrics-store.ts";
import { warmupUpstreamCatalogs } from "../config/upstream-model-catalog.ts";
import { startPoolMaintenance } from "../accounts/usage-poller.ts";
import { legacyProvidersEnabled } from "../providers/legacy.ts";
import { createLogger, setLogLevel, type LogLevel } from "../observability/logger.ts";
import {
  geminiLiveWsAuth,
  geminiLiveWsKind,
  isGeminiLiveWsPath,
  onGeminiLiveClose,
  onGeminiLiveMessage,
  onGeminiLiveOpen,
  type GeminiLiveSocketData,
} from "../server/routes/gemini-live-ws.ts";
import {
  isResponsesWsPath,
  onWsClose,
  onWsDrain,
  onWsMessage,
  onWsOpen,
  responsesWsAuth,
  type WsData,
} from "../server/routes/responses-ws.ts";
import { getKimiWorkerHub } from "../providers/kimi/worker-hub.ts";
import { hasKimiWorkerToken, KIMI_WORKER_WS_PATH } from "../server/routes/kimi-worker.ts";
import { ownerUserExists } from "../storage/identity-store.ts";

export type ServeWsData = WsData &
  GeminiLiveSocketData & {
    kimiWorker?: string;
    peer?: boolean;
    channel?: ReturnType<ReturnType<typeof connect>["incoming"]>;
  };

type UpgradeServer = {
  upgrade: (req: Request, options: { data: ServeWsData }) => boolean;
};

/** HTTP + WebSocket entry used by `Bun.serve`. Exported so tests drive the real dispatch. */
export async function handleProxyFetch(
  req: Request,
  server: UpgradeServer,
  app: { fetch: (req: Request, server: UpgradeServer) => Response | Promise<Response> },
): Promise<Response | undefined> {
  const url = new URL(req.url);
  if (url.pathname === "/mp-connect") {
    if (req.headers.has("origin")) return new Response("Forbidden", { status: 403 });
    return server.upgrade(req, { data: { request: req, peer: true } })
      ? undefined
      : new Response("WebSocket required", { status: 426 });
  }
  const upgradeHeader = req.headers.get("upgrade")?.toLowerCase();
  if (url.pathname === KIMI_WORKER_WS_PATH) {
    if (upgradeHeader !== "websocket") return new Response("WebSocket required", { status: 426 });
    if (!hasKimiWorkerToken(req)) return new Response("Unauthorized", { status: 401 });
    // A draining color refuses new worker sockets so the bridge lands on the new active color.
    if (isDraining())
      return new Response("Draining", { status: 503, headers: { "Retry-After": "2" } });
    const workerId =
      (req.headers.get("x-kimi-worker") ?? "worker").replace(/[^\w.-]/g, "").slice(0, 64) ||
      "worker";
    return server.upgrade(req, { data: { request: req, kimiWorker: workerId } })
      ? undefined
      : new Response("WebSocket upgrade failed", { status: 426 });
  }
  if (isGeminiLiveWsPath(url.pathname)) {
    if (upgradeHeader !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }
    const livePrincipal = geminiLiveWsAuth(req);
    if (livePrincipal === undefined) {
      return new Response("Unauthorized", { status: 401 });
    }
    const geminiLive = geminiLiveWsKind(url.pathname);
    const upgraded = server.upgrade(req, {
      data: { request: req, principal: livePrincipal, geminiLive },
    });
    if (!upgraded) return new Response("WebSocket upgrade failed", { status: 426 });
    return;
  }
  if (isResponsesWsPath(url.pathname) && upgradeHeader === "websocket") {
    const principal = await responsesWsAuth(req);
    if (principal === undefined) return new Response("Unauthorized", { status: 401 });
    const upgraded = server.upgrade(req, { data: { request: req, principal } });
    if (!upgraded) return new Response("WebSocket upgrade failed", { status: 426 });
    return;
  }
  return app.fetch(req, server);
}

export const proxyWebSocket = {
  open(ws: ServerWebSocket<ServeWsData>) {
    if (ws.data.peer) {
      ws.data.channel = connect().incoming(ws);
      return;
    }
    if (ws.data.kimiWorker !== undefined) getKimiWorkerHub().onOpen(ws, ws.data.kimiWorker);
    else if (ws.data.geminiLive !== undefined) onGeminiLiveOpen(ws);
    else onWsOpen(ws);
  },
  message(ws: ServerWebSocket<ServeWsData>, raw: string | Buffer) {
    if (ws.data.peer) {
      ws.data.channel?.message(raw.toString());
      return;
    }
    if (ws.data.kimiWorker !== undefined) getKimiWorkerHub().onMessage(ws, raw);
    else if (ws.data.geminiLive !== undefined) onGeminiLiveMessage(ws, raw);
    else onWsMessage(ws, raw);
  },
  close(ws: ServerWebSocket<ServeWsData>) {
    if (ws.data.peer) {
      ws.data.channel?.close();
      return;
    }
    if (ws.data.kimiWorker !== undefined) getKimiWorkerHub().onClose(ws);
    else if (ws.data.geminiLive !== undefined) onGeminiLiveClose(ws);
    else onWsClose(ws);
  },
  drain(ws: ServerWebSocket<ServeWsData>) {
    if (ws.data.peer) {
      return;
    }
    if (ws.data.kimiWorker === undefined) onWsDrain(ws);
  },
};

const log = createLogger("cli");

interface ParsedArgs {
  host: string;
  port: number;
  logLevel: LogLevel | undefined;
}

function parseArgs(argv: string[]): ParsedArgs {
  let host = process.env.HOST ?? process.env.MODEL_PROXY_HOST ?? "127.0.0.1";
  let port = Number.parseInt(process.env.PORT ?? process.env.MODEL_PROXY_PORT ?? "9876", 10);
  let logLevel: LogLevel | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--host":
        host = argv[++i] ?? host;
        break;
      case "--port": {
        const next = argv[++i];
        if (next !== undefined) {
          const parsed = Number.parseInt(next, 10);
          if (Number.isFinite(parsed)) port = parsed;
        }
        break;
      }
      case "--log-level": {
        const next = argv[++i];
        if (next === "debug" || next === "info" || next === "warn" || next === "error") {
          logLevel = next;
        }
        break;
      }
      case "--data-dir":
        ++i; // consumed by the bootstrap entry before this module loads
        break;
      case "start":
        break;
      default:
        if (arg !== undefined && arg.startsWith("--")) {
          log.warn("ignoring unknown arg", { arg });
        }
        break;
    }
  }

  return { host, port, logLevel };
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function serve(argv: string[], options: { headless?: boolean } = {}): void {
  const args = parseArgs(argv);
  if (args.logLevel !== undefined) setLogLevel(args.logLevel);

  const warmed = warmupMetricsCache();
  log.info("metrics cache warmed", {
    rows: warmed,
    hotDays: process.env.METRICS_CACHE_DAYS ?? "7",
  });
  warmupUpstreamCatalogs();
  startMemoryGuard();

  const app = createApp();
  startConnect();

  const server = Bun.serve<ServeWsData>({
    fetch: (req, bunServer) => handleProxyFetch(req, bunServer, app),
    websocket: proxyWebSocket,
    hostname: args.host,
    port: args.port,
    development: process.env.NODE_ENV !== "production",
    // NIM and other packed upstreams can sit silent for 10–15 minutes before
    // the first SSE byte. Heartbeats keep the client socket alive; disable
    // Bun's incoming idle cap so it cannot cut those waits at 240s.
    idleTimeout: 0,
  });

  log.info("Model-Proxy listening", {
    url: `http://${server.hostname}:${server.port}`,
    pid: process.pid,
    bun: Bun.version,
    instanceColor: process.env.MODEL_PROXY_INSTANCE_COLOR ?? "single",
    buildId: process.env.MODEL_PROXY_BUILD_ID ?? "local",
  });

  // Hosted profile: fail fast on half-configured Clerk/Convex settings.
  if (authProvider() === "clerk") {
    clerkSettings();
    // Clerk never promotes "the first sign-in" to owner; only listed emails.
    // Without a list and without an owner, nobody could ever administer the
    // server, so refuse to start rather than run ownerless.
    if (ownerEmails().length === 0 && !ownerUserExists()) {
      throw new Error(
        "Clerk sign-in is on but MODEL_PROXY_OWNER_EMAILS is empty and no owner exists: " +
          "set MODEL_PROXY_OWNER_EMAILS to the email(s) that should own this server",
      );
    }
    log.info("sign-in is managed by Clerk");
  }
  startControlPlane();

  // First run (local profile): print the one-time link that creates the owner account.
  if (!options.headless && isAuthConfigured() && authProvider() === "local") {
    const host =
      server.hostname === "0.0.0.0" || server.hostname === "::" ? "127.0.0.1" : server.hostname;
    announceOwnerSetup(`http://${host}:${server.port}`);
  }

  // Subscription pool upkeep (token refresh ahead of expiry, Codex usage windows).
  if (legacyProvidersEnabled()) startPoolMaintenance();

  const drainTimeoutMs = parsePositiveInt(process.env.MODEL_PROXY_DRAIN_TIMEOUT_MS, 300_000);
  let shuttingDown = false;

  const shutdown = (signal: string) => {
    if (shuttingDown) {
      log.warn("received second shutdown signal; forcing close", { signal });
      server.stop(true);
      process.exit(1);
    }
    shuttingDown = true;
    markDraining(signal);
    log.info("shutdown signal received; draining in-flight requests", {
      signal,
      drainTimeoutMs,
    });

    void (async () => {
      const deadline = Date.now() + drainTimeoutMs;

      // Phase 1: wait for tracked in-flight requests (including active SSE
      // streams) to finish before tearing the server down. New requests are
      // already rejected with 503 by the draining middleware.
      let lastLogged = -1;
      while (Date.now() < deadline) {
        const active = activeRequestCount();
        if (active === 0) break;
        if (active !== lastLogged) {
          log.info("draining: waiting for in-flight requests to finish", {
            signal,
            active,
            remainingMs: Math.max(0, deadline - Date.now()),
          });
          lastLogged = active;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      const remainingAfterDrain = activeRequestCount();
      if (remainingAfterDrain > 0) {
        log.warn("drain deadline reached with requests still in flight", {
          signal,
          active: remainingAfterDrain,
        });
      } else {
        log.info("all in-flight requests drained cleanly", { signal });
      }

      // Phase 2: close the HTTP server, giving any remaining connections the
      // rest of the drain budget before forcing them closed.
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timedOut = Symbol("drain-timeout");
      const remainingBudget = Math.max(5_000, deadline - Date.now());
      const timeoutPromise = new Promise<typeof timedOut>((resolve) => {
        timeout = setTimeout(() => resolve(timedOut), remainingBudget);
      });

      try {
        const result = await Promise.race([server.stop(), timeoutPromise]);
        if (timeout !== undefined) clearTimeout(timeout);
        await Promise.race([stopControlPlane(), Bun.sleep(5_000)]);
        if (result === timedOut) {
          log.warn("drain timeout reached; forcing active connections closed", {
            signal,
            drainTimeoutMs,
          });
          server.stop(true);
          process.exit(1);
        }
        log.info("graceful shutdown complete", { signal });
        process.exit(0);
      } catch (err) {
        if (timeout !== undefined) clearTimeout(timeout);
        log.error("graceful shutdown failed; forcing close", { signal, err });
        server.stop(true);
        process.exit(1);
      }
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

/**
 * Soft heap guard. Every MODEL_PROXY_GC_INTERVAL_SECONDS (default 60, 0 = off)
 * nudge the GC; when RSS exceeds MODEL_PROXY_SOFT_HEAP_MB (default 0 = off),
 * force a full synchronous collection and log a warning. The hard ceiling is
 * the container memory limit (cgroup OOM kill + restart policy).
 */
function startMemoryGuard(): void {
  const intervalSeconds = Number.parseInt(process.env.MODEL_PROXY_GC_INTERVAL_SECONDS ?? "60", 10);
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return;
  const softMb = Number.parseInt(process.env.MODEL_PROXY_SOFT_HEAP_MB ?? "0", 10);
  let lastWarnAt = 0;
  const timer = setInterval(() => {
    try {
      const rssMb = process.memoryUsage.rss() / 1048576;
      if (Number.isFinite(softMb) && softMb > 0 && rssMb > softMb) {
        Bun.gc(true);
        const afterMb = process.memoryUsage.rss() / 1048576;
        const now = Date.now();
        if (now - lastWarnAt > 300_000) {
          lastWarnAt = now;
          log.warn("rss above soft heap limit; forced gc", {
            softMb,
            rssMb: Math.round(rssMb),
            afterMb: Math.round(afterMb),
          });
        }
      } else {
        Bun.gc(false);
      }
    } catch {
      // never let the guard take the process down
    }
  }, intervalSeconds * 1000);
  (timer as { unref?: () => void }).unref?.();
}
