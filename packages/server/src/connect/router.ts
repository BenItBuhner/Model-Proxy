import { convertRequest, convertResponse } from "../routing/executor.ts";
import { clientStream } from "./protocol.ts";
import { hasCompactionTrigger } from "../format/compaction.ts";
import { ModelRoutingConfigSchema, RoutingError } from "@model-proxy/contracts/schemas/routing.ts";
import { ConfigNotFoundError, modelConfigLoader } from "../config/model-loader.ts";
import { FallbackRouter, type CallWithFallbackArgs } from "../routing/fallback.ts";
import { routeBreakerOpenReason } from "../routing/route-breaker.ts";
import { analyzeRequestForRouting } from "../routing/request-analysis.ts";
import { available, utilization } from "./runtime.ts";
import { recover } from "./recover.ts";
import { createLogger } from "../observability/logger.ts";
const log = createLogger("connect.router");

export function chatConfig(name: string) {
  try {
    return modelConfigLoader.loadConfig(name);
  } catch (error) {
    const remote = available().find((x) => x.route.logical === name);
    if (!remote || !(error instanceof ConfigNotFoundError)) throw error;
    return ModelRoutingConfigSchema.parse({
      logical_name: name,
      model_routings: [{ provider: "mp-connect", model: name }],
      context_window: remote.route.context,
    });
  }
}
type Candidate = ReturnType<typeof available>[number];
function selected(args: CallWithFallbackArgs, { route, link }: Candidate) {
  args.onRouteSelected?.({
    sourceModel: route.logical,
    provider: "peer-" + link.id.slice(0, 12),
    model: route.model,
    isFallback: false,
    contextWindow: route.context,
  });
}
export class ConnectRouter extends FallbackRouter {
  private plan(args: CallWithFallbackArgs) {
    if (
      args.targetProtocol === "responses" &&
      (args.requestData.background ||
        args.requestData.conversation !== undefined ||
        hasCompactionTrigger(args.requestData))
    )
      return [];
    const peers = available().filter((x) => x.route.logical === args.logicalModel);
    if (!peers.length) return [];
    const image = analyzeRequestForRouting(args.requestData).hasMultimodalContent;
    let local = Infinity;
    const routes = this.collectRouteConfigs(args.logicalModel, args.principal);
    for (const { routeConfig: r } of routes) {
      if (
        routeBreakerOpenReason(r.provider, r.model) ||
        (image && r.capabilities?.multimodal === false)
      )
        continue;
      const { load, capacity } = utilization(r, args.principal);
      if (!capacity) continue;
      local = Math.min(local, load / capacity);
    }
    const candidates: { candidate?: Candidate; score: number }[] = [];
    if (routes.length) candidates.push({ score: local });
    for (const candidate of peers) {
      const { route, link } = candidate;
      if (
        (route.tools === false &&
          Array.isArray(args.requestData.tools) &&
          args.requestData.tools.length) ||
        (image && route.vision === false) ||
        (args.requestData.stream && !route.streaming)
      )
        continue;
      candidates.push({
        candidate,
        score:
          Math.max(route.load, link.pending.size) / route.capacity +
          Math.min(0.25, link.latency / 10000) +
          (link.preferLocal ? 0.1 : -0.01),
      });
    }
    if (!candidates.length)
      throw new RoutingError(args.logicalModel, [], [], "No compatible peer route");
    return candidates.sort((a, b) => a.score - b.score);
  }
  override async callWithFallback(args: CallWithFallbackArgs) {
    const plan = this.plan(args);
    if (!plan.length) return super.callWithFallback(args);
    let last: unknown = Error("No peer available");
    for (const { candidate } of plan) {
      args.signal?.throwIfAborted();
      try {
        if (!candidate) return await super.callWithFallback(args);
        const { link, route } = candidate;
        let result;
        for await (const data of link.request(
          route,
          { ...convertRequest(args.requestData, args.targetProtocol, "openai"), stream: false },
          args.signal,
        ))
          result = JSON.parse(data);
        if (!result?.choices?.length) throw Error("Invalid peer response");
        selected(args, candidate);
        return convertResponse(
          result,
          "openai",
          args.targetProtocol,
          args.logicalModel,
          args.requestData,
        );
      } catch (error) {
        last = error;
        log.warn("chat attempt failed", { peer: candidate?.link.id });
      }
    }
    throw last;
  }
  override async *streamWithFallback(
    args: CallWithFallbackArgs,
  ): AsyncGenerator<string, void, unknown> {
    const plan = this.plan(args);
    if (!plan.length) return yield* super.streamWithFallback(args);
    // Keep native local streams untouched when local capacity wins.
    if (args.targetProtocol !== "openai" && !plan[0]?.candidate) {
      plan.shift();
      let committed = false;
      try {
        for await (const chunk of super.streamWithFallback(args)) {
          committed = true;
          yield chunk;
        }
        return;
      } catch (error) {
        if (committed || !plan.length || args.signal?.aborted) throw error;
      }
    }
    const chat = convertRequest(args.requestData, args.targetProtocol, "openai");
    const stream = recover(
      chat,
      plan.map(({ candidate }) => (requestData) => {
        if (!candidate)
          return super.streamWithFallback({ ...args, requestData, targetProtocol: "openai" });
        return (async function* () {
          let first = true;
          for await (const chunk of candidate.link.request(
            candidate.route,
            { ...requestData, stream: true },
            args.signal,
          )) {
            if (first) selected(args, candidate);
            first = false;
            yield chunk;
          }
        })();
      }),
      args.signal,
    );
    yield* clientStream(args, stream);
  }
}
