import { join } from "node:path";
import { createHash } from "node:crypto";
import { OpenAIChatCompletionRequest } from "@model-proxy/contracts/schemas/openai-wire.ts";
import {
  ModelRoutingConfigSchema,
  type RouteConfig,
} from "@model-proxy/contracts/schemas/routing.ts";
import { ensureDataDir } from "../config/data-dir.ts";
import { modelConfigLoader } from "../config/model-loader.ts";
import { getProviderConfigContextWindow } from "../routing/context-window.ts";
import { KeyCycleTracker } from "../providers/api-key-manager.ts";
import type { Principal } from "../storage/identity-store.ts";
import { FallbackRouter, isProviderDisabled, routeConcurrencyCap } from "../routing/fallback.ts";
import { routeBreakerOpenReason } from "../routing/route-breaker.ts";
import { Hub, type Offer } from "./hub.ts";

export function utilization(route: RouteConfig, principal?: Principal) {
  // Explicit environment overrides and public routes bypass the normal key pool.
  if (route.auth_mode === "public" || route.api_key_env) return { load: 0, capacity: 1 };
  return new KeyCycleTracker({
    provider: route.provider,
    model: route.model,
    principal,
    pool: { principal, sessionKey: undefined, clientUserAgent: undefined },
    maxConcurrentPerKey: routeConcurrencyCap(route),
  }).utilization();
}
function routeId(logical: string, r: RouteConfig, index: number) {
  return createHash("sha256")
    .update(JSON.stringify([logical, r.provider, r.model, r.route_id, index, r.base_url]))
    .digest("hex");
}
export function catalog() {
  const routes: Offer[] = [];
  for (const logical of modelConfigLoader.getAvailableModels()) {
    try {
      const config = modelConfigLoader.loadConfig(logical);
      if (config.fusion?.enabled) continue;
      config.model_routings.forEach((r, index) => {
        if (
          r.require_client_user_agent ||
          r.wire_protocol === "decisions" ||
          isProviderDisabled(r.provider) ||
          routeBreakerOpenReason(r.provider, r.model)
        )
          return;
        const stats = utilization(r);
        if (!stats.capacity) return;
        routes.push({
          id: routeId(logical, r, index),
          logical,
          provider: r.provider,
          model: r.model,
          context:
            r.context_window ??
            config.context_window ??
            getProviderConfigContextWindow(r.provider, r.model),
          vision: r.capabilities?.multimodal,
          streaming: r.capabilities?.streaming ?? true,
          tools: r.capabilities?.tools ?? null,
          ...stats,
        });
      });
    } catch {
      /* Invalid local configurations are not advertised. */
    }
  }
  return routes;
}
export async function* serveRoute(
  offer: Offer,
  body: Record<string, unknown>,
  signal: AbortSignal,
) {
  const logicalModel = offer.logical;
  const config = modelConfigLoader.loadConfig(logicalModel);
  const route = config.model_routings.find((r, i) => routeId(logicalModel, r, i) === offer.id);
  if (!route) throw Error("Route withdrawn");
  const sharedConfig = ModelRoutingConfigSchema.parse({
    logical_name: logicalModel,
    model_routings: [route],
    timeout_seconds: config.timeout_seconds,
    context_window: config.context_window,
  });
  const router = new FallbackRouter({ sharedConfig });
  const requestData = OpenAIChatCompletionRequest.parse({ ...body, model: logicalModel });
  if (
    (requestData.stream && !offer.streaming) ||
    (requestData.tools?.length && offer.tools === false)
  )
    throw Error("Unsupported capability");
  const args = {
    logicalModel,
    requestData,
    targetProtocol: "openai" as const,
    signal,
    skipImageDescription: true,
  };
  if (requestData.stream) yield* router.streamWithFallback(args);
  else yield JSON.stringify(await router.callWithFallback(args));
}
let instance: Hub | undefined;
export function connect() {
  return (instance ??= new Hub(join(ensureDataDir(), "connect.json"), catalog, serveRoute));
}
export function startConnect() {
  const hub = connect();
  hub.tick();
  setInterval(() => hub.tick(), 3000).unref();
}
export function available() {
  return [...(instance?.links.values() ?? [])].flatMap((link) =>
    link.accepted().map((route) => ({ route, link })),
  );
}
