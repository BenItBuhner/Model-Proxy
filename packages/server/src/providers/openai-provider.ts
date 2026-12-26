import { rateLimitHeadersFromResponse } from "./rate-limit-reset.ts";
import { randomBytes } from "node:crypto";
import { envFlag } from "../shared/utils.ts";
import { createLogger } from "../observability/logger.ts";
import {
  AbstractProvider,
  type AnthropicCallArgs,
  type OpenAICallArgs,
  type ProviderCallContext,
  type ResponsesCallArgs,
  type DecisionsCallArgs,
  type DecisionsRawResponse,
} from "./base.ts";
import { DecisionsUpstreamError } from "./errors.ts";
import { ProviderAPIError, ProviderTimeoutError, type StreamStallPhase } from "./errors.ts";
import { streamErrorStatus } from "./stream-error.ts";
import {
  isSmoothStreamingEnabled,
  pureContentDelta,
  StreamPacer,
  withDeltaContent,
} from "./stream-pacer.ts";
import {
  parseRetryAfterFromErrorBody,
  parseRetryAfterHeader,
  readBodyWithDeadline,
  upstreamFetch,
} from "./upstream-fetch.ts";
import { buildEndpointUrl } from "./provider-helpers.ts";
import { ensureGeminiToolCallSignatures } from "./gemini-thought-signatures.ts";
import { providerRejectsNulCharacters, stripNulCharacters } from "./nul-sanitizer.ts";

const log = createLogger("provider.openai");

/**
 * When `true`, the OpenAI provider drops client-supplied `chat_template_kwargs`
 * instead of forwarding them to the upstream. Set
 * `DISABLE_CHAT_TEMPLATE_KWARGS_PASSTHROUGH=1` (or `true`/`yes`/`on`) to opt
 * out of the passthrough; default is to forward.
 */
export function isChatTemplateKwargsPassthroughDisabled(): boolean {
  return envFlag("DISABLE_CHAT_TEMPLATE_KWARGS_PASSTHROUGH") === true;
}

interface ProviderQuirks {
  isGemini: boolean;
  isCerebras: boolean;
}

/** Upstream rejected the request specifically because of `stream_options`. */
function isStreamOptionsRejection(err: unknown): boolean {
  return (
    err instanceof ProviderAPIError &&
    err.status === 400 &&
    /stream_options/i.test(`${err.message} ${err.body ?? ""}`)
  );
}

/**
 * Optional reasoning-control fields that some OpenAI-compatible upstreams
 * reject outright (e.g. NVIDIA NIM z-ai/glm-5.3 answers a nested
 * `reasoning: {max_tokens}` with 400 "Unsupported parameter(s): `reasoning`").
 * Dropping them and retrying once is safe: the 400 fires before any output,
 * and `reasoning_effort` (never dropped) still carries the requested effort.
 */
const DROPPABLE_OPTIONAL_PARAMS = ["reasoning", "thinking_budget"] as const;

/** Names of droppable optional params a 400 says the upstream does not accept. */
export function rejectedOptionalParams(err: unknown, payload: Record<string, unknown>): string[] {
  if (!(err instanceof ProviderAPIError) || err.status !== 400) return [];
  const text = `${err.message} ${err.body ?? ""}`;
  if (
    !/unsupported|unrecognized|unknown|not supported|not permitted|not allowed|extra (?:inputs|fields)/i.test(
      text,
    )
  ) {
    return [];
  }
  return DROPPABLE_OPTIONAL_PARAMS.filter(
    (name) =>
      payload[name] !== undefined &&
      new RegExp(`(?:^|[\\s\`'"(\\[,:])${name}(?:$|[\\s\`'")\\],.:])`).test(text),
  );
}

function omitKeys(
  payload: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload };
  for (const key of keys) delete out[key];
  return out;
}

/**
 * OpenAI Chat Completions-compatible provider. Covers OpenAI itself plus
 * groq/cerebras/nvidia/chutes/longcat/zai/nahcrof/llama/mistral/cloudflare/openrouter.
 *
 * Gemini/Cerebras quirks are inlined here because the provider's capability
 * matrix is tied to the provider name, not the SDK.
 */
export class OpenAIProvider extends AbstractProvider {
  private quirks(): ProviderQuirks {
    return {
      isGemini: this.providerName === "gemini",
      isCerebras: this.providerName === "cerebras",
    };
  }

  protected openAIRequestHeaders(ctx: ProviderCallContext, accept: string): Record<string, string> {
    return {
      ...this.authHeaders(ctx),
      ...(ctx.extraHeaders ?? {}),
      "Content-Type": "application/json",
      Accept: accept,
    };
  }

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const url = this.endpointUrl(ctx);
    const retryUnusable = this.config.request_config.retry_unusable_output === true;
    const maxAttempts = retryUnusable
      ? 1 + Math.max(0, this.config.request_config.max_retries ?? 2)
      : 1;
    log.debug("upstream request", {
      provider: this.providerName,
      model: args.model,
      messageCount: Array.isArray(args.messages) ? args.messages.length : 0,
    });
    const send = async (body: Record<string, unknown>) =>
      uniquifyPositionalToolCallIds(
        await this.fetchJson(
          url,
          {
            method: "POST",
            headers: this.openAIRequestHeaders(ctx, "application/json"),
            body: JSON.stringify(body),
          },
          ctx,
        ),
      );

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const payload = this.buildPayload({ ...args, stream: false });
      try {
        let result: Record<string, unknown>;
        try {
          result = await send(payload);
        } catch (err) {
          const dropped = rejectedOptionalParams(err, payload);
          if (dropped.length === 0) throw err;
          log.warn("upstream rejected optional params; retrying without them", {
            provider: this.providerName,
            model: args.model,
            dropped,
          });
          result = await send(omitKeys(payload, dropped));
        }
        if (retryUnusable && attempt + 1 < maxAttempts && isUnusableNonStreamResponse(result)) {
          log.warn("upstream non-stream response had no actionable output; retrying", {
            provider: this.providerName,
            model: args.model,
            attempt: attempt + 1,
            maxAttempts,
          });
          continue;
        }
        return result;
      } catch (err) {
        if (
          retryUnusable &&
          attempt + 1 < maxAttempts &&
          !ctx.signal?.aborted &&
          isRetryableUnusableError(err)
        ) {
          log.warn("upstream non-stream request failed with retryable error; retrying", {
            provider: this.providerName,
            model: args.model,
            attempt: attempt + 1,
            maxAttempts,
            err: err instanceof Error ? err.message.slice(0, 200) : String(err),
          });
          continue;
        }
        throw err;
      }
    }
    throw new ProviderAPIError(`${this.providerName} exhausted retries`, 502, {
      provider: this.providerName,
    });
  }

  /**
   * OpenRouter Decisions API transport for routes with wire_protocol "decisions".
   * Forwards the client's body untouched except the model (rewritten to the
   * route's upstream model) and returns the upstream status, body, and content
   * type verbatim. HTTP errors are thrown so the fallback router can rotate
   * keys and routes; the thrown error keeps the raw body for passthrough.
   */
  async callDecisions(
    args: DecisionsCallArgs,
    ctx: ProviderCallContext,
  ): Promise<DecisionsRawResponse> {
    const url = buildEndpointUrl(this.config, ctx.baseUrlOverride, "decisions");
    const timeoutMs = Math.max(1, ctx.timeoutSeconds * 1000);
    const payload: Record<string, unknown> = { ...args, model: args.model };
    const response = await upstreamFetch(url, {
      method: "POST",
      headers: this.openAIRequestHeaders(ctx, "application/json"),
      body: JSON.stringify(payload),
      proxy: ctx.egressProxyUrl,
      onResponse: ctx.onUpstreamResponse,
      timeoutMs,
      signal: ctx.signal,
    });
    const body = await readBodyWithDeadline(response, () => response.text(), timeoutMs);
    const contentType = response.headers.get("content-type");
    if (response.status >= 400) {
      throw new DecisionsUpstreamError(
        this.providerName + " Decisions API error " + response.status + ": " + body.slice(0, 500),
        response.status,
        body,
        contentType,
        this.providerName,
        parseRetryAfterHeader(response) ?? parseRetryAfterFromErrorBody(body),
      );
    }
    return { status: response.status, body, contentType };
  }

  /** Native Responses API transport for routes configured with responses wire format. */
  async callResponses(
    args: ResponsesCallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const url = buildEndpointUrl(this.config, ctx.baseUrlOverride, "responses");
    return await this.fetchJson(
      url,
      {
        method: "POST",
        headers: this.openAIRequestHeaders(ctx, "application/json"),
        body: JSON.stringify(this.buildResponsesPayload({ ...args, stream: false })),
      },
      ctx,
    );
  }

  /** Native Responses SSE transport for routes configured with responses wire format. */
  async *streamResponses(
    args: ResponsesCallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const url = buildEndpointUrl(this.config, ctx.baseUrlOverride, "responses_streaming");
    const timeoutMs = Math.max(1, ctx.timeoutSeconds * 1000);
    const connController = new AbortController();
    const onCallerAbort = () => connController.abort();
    if (ctx.signal !== undefined) {
      if (ctx.signal.aborted) connController.abort();
      else ctx.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      const response = await upstreamFetch(url, {
        method: "POST",
        headers: this.openAIRequestHeaders(ctx, "text/event-stream"),
        body: JSON.stringify(this.buildResponsesPayload({ ...args, stream: true })),
        proxy: ctx.egressProxyUrl,
        onResponse: ctx.onUpstreamResponse,
        timeoutMs,
        signal: connController.signal,
      });
      if (response.status >= 400) {
        const body = await this.readErrorBody(response);
        throw new ProviderAPIError(
          `${this.providerName} Responses API error ${response.status}: ${body.slice(0, 500)}`,
          response.status,
          {
            body,
            provider: this.providerName,
            retryAfterSeconds:
              parseRetryAfterHeader(response) ?? parseRetryAfterFromErrorBody(body),
            rateLimitHeaders: rateLimitHeadersFromResponse(response),
          },
        );
      }
      if (response.body === null) {
        throw new ProviderAPIError(
          `${this.providerName} Responses streaming response body was empty`,
          502,
          { provider: this.providerName },
        );
      }
      let eventLines: string[] = [];
      for await (const line of readSSELines(
        response.body,
        sseIdleTimeoutMs(ctx, timeoutMs),
        timeoutMs,
      )) {
        if (line.length === 0) {
          if (eventLines.length > 0) {
            yield `${eventLines.join("\n")}\n\n`;
            eventLines = [];
          }
        } else {
          eventLines.push(line);
        }
      }
      if (eventLines.length > 0) {
        yield `${eventLines.join("\n")}\n\n`;
      }
    } finally {
      ctx.signal?.removeEventListener("abort", onCallerAbort);
      connController.abort();
    }
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    if (this.config.request_config.retry_unusable_output === true) {
      yield* this.streamOpenAIWithSelfHealing(args, ctx);
      return;
    }
    const payload = this.buildPayload({ ...args, stream: true });
    const url = this.endpointUrl(ctx, "streaming");
    const timeoutMs = Math.max(1, ctx.timeoutSeconds * 1000);

    // This generator owns the upstream connection. Streaming consumers
    // routinely exit before the body is drained (returning on `data: [DONE]`,
    // breaking early, stream errors) — and in Bun, aborting the fetch signal
    // is the ONLY reliable way to release a partially-consumed body's
    // connection. reader.cancel()/body.cancel() leave the socket stranded
    // until GC, and with a 256-per-host connection cap, leaked sockets
    // eventually starve the pool and every new request to that host queues
    // forever (observed as a total pipeline freeze under summarizer load).
    const connController = new AbortController();
    const onCallerAbort = () => connController.abort();
    if (ctx.signal !== undefined) {
      if (ctx.signal.aborted) connController.abort();
      else ctx.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      let yieldedAny = false;
      try {
        for await (const chunk of this.streamOpenAIInner(args, ctx, {
          payload,
          url,
          timeoutMs,
          signal: connController.signal,
        })) {
          yieldedAny = true;
          yield chunk;
        }
      } catch (err) {
        // The proxy injects stream_options by default so usage chunks are
        // emitted, but some openai-compatible upstreams reject the field
        // outright. Retry once without it (safe: the 400 fires before any
        // chunk is yielded).
        // Same for optional reasoning-control params (`reasoning`,
        // `thinking_budget`) that an upstream rejects with a 400.
        if (yieldedAny) throw err;
        const dropped = rejectedOptionalParams(err, payload);
        if (isStreamOptionsRejection(err) && payload["stream_options"] !== undefined) {
          dropped.push("stream_options");
        }
        if (dropped.length === 0) throw err;
        log.warn("upstream rejected optional params; retrying stream without them", {
          provider: this.providerName,
          model: args.model,
          dropped,
        });
        const retryPayload = omitKeys(payload, dropped);
        yield* this.streamOpenAIInner(args, ctx, {
          payload: retryPayload,
          url,
          timeoutMs,
          signal: connController.signal,
        });
      }
    } finally {
      ctx.signal?.removeEventListener("abort", onCallerAbort);
      // Hard-release the connection. No-op if the response completed and the
      // socket was already returned to the pool.
      connController.abort();
    }
  }

  /**
   * Self-healing stream wrapper for flaky upstreams (e.g. Resin/Inkling2-Mini)
   * that occasionally emit mid-stream 500 JSON-parser failures or reasoning-only
   * dead-end turns (`finish_reason: "stop"` with empty content & no tool calls).
   * - For tool-enabled requests: buffers the turn until `[DONE]` so even a 500
   *   after lead-in prose ("Let me write the script.") can be retried silently.
   * - For non-tool requests: buffers only until the first visible content token,
   *   preserving live streaming TTFT while still catching reasoning-only stops.
   */
  private async *streamOpenAIWithSelfHealing(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const url = this.endpointUrl(ctx, "streaming");
    const timeoutMs = Math.max(1, ctx.timeoutSeconds * 1000);
    const maxAttempts = 1 + Math.max(0, this.config.request_config.max_retries ?? 2);
    const hasTools = Array.isArray(args.tools) && args.tools.length > 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const payload = this.buildPayload({ ...args, stream: true });
      const connController = new AbortController();
      const onCallerAbort = () => connController.abort();
      if (ctx.signal !== undefined) {
        if (ctx.signal.aborted) connController.abort();
        else ctx.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      const buffered: string[] = [];
      let flushed = false;
      let sawContent = false;
      let sawToolCall = false;
      let sawDone = false;
      let finishReason: string | undefined = undefined;
      const toolArgsByIndex = new Map<number, string>();

      try {
        for await (const chunk of this.streamOpenAIInner(args, ctx, {
          payload,
          url,
          timeoutMs,
          signal: connController.signal,
        })) {
          if (flushed) {
            yield chunk;
            continue;
          }
          const trimmed = chunk.trim();
          if (trimmed === "data: [DONE]") {
            sawDone = true;
            continue;
          }
          buffered.push(chunk);
          const inspected = inspectNormalizedSseChunk(trimmed, toolArgsByIndex);
          if (inspected.hasContent) sawContent = true;
          if (inspected.hasToolCall) sawToolCall = true;
          if (inspected.finishReason !== undefined) finishReason = inspected.finishReason;

          // For non-tool requests, flush as soon as real content starts so
          // streaming TTFT remains live. For tool requests, hold until end of
          // stream so mid-turn 500 tool-parser errors after lead-in prose can
          // still be silently retried.
          if (!hasTools && sawContent) {
            flushed = true;
            for (const b of buffered) yield b;
            buffered.length = 0;
          }
        }

        if (flushed) return;

        // Validate accumulated tool-call JSON arguments before flushing.
        let invalidToolJson = false;
        if (sawToolCall) {
          for (const rawArgs of toolArgsByIndex.values()) {
            try {
              const parsed = JSON.parse(rawArgs.length > 0 ? rawArgs : "{}");
              if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                invalidToolJson = true;
              }
            } catch {
              invalidToolJson = true;
            }
          }
        }

        const actionable = (sawContent || sawToolCall) && !invalidToolJson;
        if (!actionable && finishReason !== "length" && attempt + 1 < maxAttempts) {
          log.warn("upstream stream produced unusable/reasoning-only output; retrying", {
            provider: this.providerName,
            model: args.model,
            attempt: attempt + 1,
            maxAttempts,
            finishReason: finishReason ?? null,
            invalidToolJson,
            bufferedChunks: buffered.length,
          });
          continue;
        }

        for (const b of buffered) yield b;
        if (sawDone || buffered.length > 0) yield "data: [DONE]\n\n";
        return;
      } catch (err) {
        if (
          flushed ||
          ctx.signal?.aborted ||
          attempt + 1 >= maxAttempts ||
          !isRetryableUnusableError(err)
        ) {
          throw err;
        }
        log.warn("upstream stream failed before flush; retrying silently", {
          provider: this.providerName,
          model: args.model,
          attempt: attempt + 1,
          maxAttempts,
          err: err instanceof Error ? err.message.slice(0, 200) : String(err),
        });
      } finally {
        ctx.signal?.removeEventListener("abort", onCallerAbort);
        connController.abort();
      }
    }
  }

  private async *streamOpenAIInner(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
    req: { payload: Record<string, unknown>; url: string; timeoutMs: number; signal: AbortSignal },
  ): AsyncGenerator<string, void, unknown> {
    const { payload, url, timeoutMs, signal } = req;
    const response = await upstreamFetch(url, {
      method: "POST",
      headers: this.openAIRequestHeaders(ctx, "text/event-stream"),
      body: JSON.stringify(payload),
      proxy: ctx.egressProxyUrl,
      onResponse: ctx.onUpstreamResponse,
      timeoutMs,
      signal,
    });

    if (response.status >= 400) {
      const body = await this.readErrorBody(response);
      throw new ProviderAPIError(
        `${this.providerName} API error ${response.status}: ${body.slice(0, 500)}`,
        response.status,
        {
          body,
          provider: this.providerName,
          retryAfterSeconds: parseRetryAfterHeader(response) ?? parseRetryAfterFromErrorBody(body),
          rateLimitHeaders: rateLimitHeadersFromResponse(response),
        },
      );
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const isSSE = contentType.includes("text/event-stream");

    if (!isSSE) {
      // Non-SSE fallback: convert body to a single SSE chunk.
      let data: Record<string, unknown> = {};
      try {
        data = await readBodyWithDeadline(
          response,
          () => response.json() as Promise<Record<string, unknown>>,
          timeoutMs,
        );
      } catch {
        // leave as empty dict
      }
      yield* synthesizeSingleChunkStream(data, args.model);
      return;
    }

    if (response.body === null) {
      throw new ProviderAPIError(`${this.providerName} streaming response body was empty`, 502, {
        provider: this.providerName,
      });
    }

    const streamId = `chatcmpl-${Date.now()}`;
    const normalizeState = createStreamNormalizeState();
    const bufferPartialToolCalls = ctx.bufferPartialToolCalls === true;
    let bufferedToolCallChunks: string[] = [];
    const flushBufferedToolCallChunks = function* () {
      for (const chunk of bufferedToolCallChunks) yield chunk;
      bufferedToolCallChunks = [];
    };
    const pacer = isSmoothStreamingEnabled(ctx) ? new StreamPacer() : undefined;
    let lastContentChunk: Record<string, unknown> | undefined = undefined;
    const drainPacer = function* (): Generator<string, void, unknown> {
      if (pacer === undefined || lastContentChunk === undefined) return;
      const rest = pacer.drain();
      if (rest.length > 0) {
        yield `data: ${JSON.stringify(withDeltaContent(lastContentChunk, rest))}\n\n`;
      }
    };
    let sawFinishReason = false;
    for await (const line of readSSELines(
      response.body,
      sseIdleTimeoutMs(ctx, timeoutMs),
      timeoutMs,
    )) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed === "data:") continue;
      if (trimmed === "data: [DONE]") {
        if (bufferPartialToolCalls) yield* flushBufferedToolCallChunks();
        yield* drainPacer();
        yield "data: [DONE]\n\n";
        return;
      }
      if (!trimmed.startsWith("data:")) {
        if (/error|ResponseStreamResult/i.test(trimmed)) {
          throw new ProviderAPIError(
            `Stream error from ${this.providerName}: ${trimmed.slice(0, 200)}`,
            500,
            { body: trimmed, provider: this.providerName },
          );
        }
        yield `${line}\n\n`;
        continue;
      }
      const jsonStr = trimmed.slice(5).trim();
      if (jsonStr.length === 0) continue;
      if (jsonStr === "[DONE]") {
        if (bufferPartialToolCalls) yield* flushBufferedToolCallChunks();
        yield* drainPacer();
        yield "data: [DONE]\n\n";
        return;
      }
      try {
        const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
        if (typeof parsed === "object" && parsed !== null && "error" in parsed) {
          const errInfo = (parsed["error"] ?? {}) as Record<string, unknown>;
          const message =
            typeof errInfo["message"] === "string" ? errInfo["message"] : JSON.stringify(parsed);
          throw new ProviderAPIError(
            `Stream error from ${this.providerName}: ${message}`,
            streamErrorStatus(parsed, 500),
            { body: jsonStr, provider: this.providerName },
          );
        }
        const normalized = normalizeStreamChunk(parsed, args.model, streamId, normalizeState);
        if (!sawFinishReason && chunkHasFinishReason(normalized)) sawFinishReason = true;
        const output = `data: ${JSON.stringify(normalized)}\n\n`;
        if (bufferPartialToolCalls && streamChunkHasToolCalls(normalized)) {
          bufferedToolCallChunks.push(output);
          if (streamChunkFinishesToolCalls(normalized)) {
            yield* flushBufferedToolCallChunks();
          }
          continue;
        }
        if (bufferPartialToolCalls && bufferedToolCallChunks.length > 0) {
          yield* flushBufferedToolCallChunks();
        }
        if (pacer !== undefined) {
          const content = pureContentDelta(normalized);
          if (content !== undefined) {
            lastContentChunk = normalized;
            for await (const piece of pacer.feed(content)) {
              yield `data: ${JSON.stringify(withDeltaContent(normalized, piece))}\n\n`;
            }
            continue;
          }
          yield* drainPacer();
        }
        yield output;
      } catch (err) {
        if (err instanceof ProviderAPIError) throw err;
        if (/error|ResponseStreamResult/i.test(jsonStr)) {
          throw new ProviderAPIError(
            `Stream error from ${this.providerName}: ${jsonStr.slice(0, 200)}`,
            500,
            { body: jsonStr, provider: this.providerName },
          );
        }
        log.warn("skipped malformed SSE chunk", {
          provider: this.providerName,
          err: String(err),
          preview: jsonStr.slice(0, 80),
        });
      }
    }
    if (pacer !== undefined) yield* drainPacer();
    if (bufferPartialToolCalls && bufferedToolCallChunks.length > 0) {
      throw new ProviderAPIError(
        `${this.providerName} stream ended before completing a tool call`,
        502,
        { provider: this.providerName },
      );
    }
    // Upstream closed the connection with neither `[DONE]` nor a
    // finish_reason (NVIDIA NIM silently drops overloaded streams after
    // ~300 s). Surface it: before any output the router retries the route;
    // after output the client gets a clean error event, not a silent cut.
    if (!sawFinishReason && STREAM_REQUIRE_FINISH) {
      throw new ProviderAPIError(
        `${this.providerName} stream closed without finish_reason or [DONE] (upstream dropped the stream)`,
        502,
        { provider: this.providerName },
      );
    }
  }

  async callAnthropic(
    _args: AnthropicCallArgs,
    _ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error(
      `${this.providerName} is an OpenAI-compatible provider; call callOpenAI instead`,
    );
  }

  private buildPayload(args: OpenAICallArgs): Record<string, unknown> {
    const { isGemini, isCerebras } = this.quirks();

    const messages = isGemini
      ? ensureGeminiToolCallSignatures(sanitizeGeminiMessages(args.messages))
      : args.messages;
    const payload: Record<string, unknown> = {
      model: args.model,
      messages,
      stream: args.stream ?? false,
    };

    if (args.temperature !== undefined) {
      if (!isGemini || args.temperature !== 1.0) {
        payload["temperature"] = args.temperature;
      }
    }
    if (args.top_p !== undefined) {
      if (!isGemini || args.top_p !== 1.0) {
        payload["top_p"] = args.top_p;
      }
    }
    if (args.n !== undefined && !isGemini && !isCerebras) payload["n"] = args.n;
    if (args.stop !== undefined && !isGemini) payload["stop"] = args.stop;
    if (args.max_tokens !== undefined) {
      if (isCerebras) payload["max_completion_tokens"] = args.max_tokens;
      else payload["max_tokens"] = args.max_tokens;
    } else if (args.max_completion_tokens !== undefined && !isGemini) {
      payload["max_completion_tokens"] = args.max_completion_tokens;
    }
    if (args.presence_penalty !== undefined && !isGemini && !isCerebras) {
      payload["presence_penalty"] = args.presence_penalty;
    }
    if (args.frequency_penalty !== undefined && !isGemini && !isCerebras) {
      payload["frequency_penalty"] = args.frequency_penalty;
    }
    if (args.logit_bias !== undefined && !isGemini && !isCerebras) {
      payload["logit_bias"] = args.logit_bias;
    }
    if (args.user !== undefined && !isGemini) payload["user"] = args.user;
    if (args.seed !== undefined && !isGemini) payload["seed"] = args.seed;
    if (args.prompt_cache_key !== undefined && !isGemini) {
      payload["prompt_cache_key"] = args.prompt_cache_key;
    }
    // Forward stream_options (e.g. include_usage) so upstreams that gate
    // usage reporting behind it still emit the final usage chunk.
    if (args.stream_options !== undefined && args.stream === true && !isGemini) {
      payload["stream_options"] = args.stream_options;
    }
    if (args.tools !== undefined) payload["tools"] = args.tools;
    if (args.tool_choice !== undefined) payload["tool_choice"] = args.tool_choice;
    if (args.parallel_tool_calls !== undefined && !isGemini) {
      payload["parallel_tool_calls"] = args.parallel_tool_calls;
    }
    if (args.response_format !== undefined && !isGemini) {
      payload["response_format"] = args.response_format;
    }
    if (args.reasoning !== undefined && !isGemini) {
      payload["reasoning"] = args.reasoning;
    }
    if (args.reasoning_effort !== undefined) {
      payload["reasoning_effort"] = args.reasoning_effort;
    }
    if (args["thinking_budget"] !== undefined && !isGemini) {
      payload["thinking_budget"] = args["thinking_budget"];
    }
    if (args.chat_template_kwargs !== undefined && !isChatTemplateKwargsPassthroughDisabled()) {
      payload["chat_template_kwargs"] = args.chat_template_kwargs;
    }
    if (args.stream === true && !isGemini) {
      payload["stream_options"] = args.stream_options ?? { include_usage: true };
    }
    if (this.config.request_config.bust_prefix_cache === true) {
      applyPrefixCacheBust(payload, randomBytes(4).toString("hex"));
    }

    if (providerRejectsNulCharacters(this.providerName)) {
      return stripNulCharacters(payload);
    }
    return payload;
  }

  protected buildResponsesPayload(args: ResponsesCallArgs): Record<string, unknown> {
    // Responses has a deliberately extensible request shape. Forward the
    // complete validated request so newer official fields (background,
    // conversation, prompt-cache options, tool-specific options, etc.) are
    // not silently discarded by the transport.
    const payload: Record<string, unknown> = { ...args, model: args.model };
    if (providerRejectsNulCharacters(this.providerName)) {
      return stripNulCharacters(payload);
    }
    return payload;
  }
}

function sanitizeGeminiMessages(messages: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const msg of messages) {
    if (typeof msg !== "object" || msg === null) {
      out.push(msg);
      continue;
    }
    const m = msg as Record<string, unknown>;
    const clean: Record<string, unknown> = {
      role: m["role"],
      content: m["content"],
    };
    if (m["tool_calls"] !== undefined) clean["tool_calls"] = m["tool_calls"];
    if (m["tool_call_id"] !== undefined) clean["tool_call_id"] = m["tool_call_id"];
    if (m["name"] !== undefined) clean["name"] = m["name"];
    out.push(clean);
  }
  return out;
}

const STREAM_REQUIRE_FINISH =
  (process.env.STREAM_REQUIRE_FINISH ?? "true").toLowerCase() !== "false";

function chunkHasFinishReason(chunk: Record<string, unknown>): boolean {
  const choices = chunk["choices"];
  if (!Array.isArray(choices)) return false;
  return choices.some((c) => {
    const fr = (c as Record<string, unknown> | null)?.["finish_reason"];
    return typeof fr === "string" && fr.length > 0;
  });
}

async function* synthesizeSingleChunkStream(
  data: Record<string, unknown>,
  model: string,
): AsyncGenerator<string, void, unknown> {
  let content = "";
  let toolCalls: unknown = undefined;
  let reasoning: unknown = undefined;
  let reasoningContent: unknown = undefined;
  const choices = data["choices"];
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown>;
    const msg = (first["message"] as Record<string, unknown>) ?? {};
    const rawContent = msg["content"];
    if (typeof rawContent === "string") content = rawContent;
    if (msg["tool_calls"] !== undefined) toolCalls = msg["tool_calls"];
    if (msg["reasoning"] !== undefined) reasoning = msg["reasoning"];
    if (msg["reasoning_content"] !== undefined) {
      reasoningContent = msg["reasoning_content"];
    }
  }
  const delta: Record<string, unknown> = { role: "assistant", content };
  if (Array.isArray(toolCalls)) delta["tool_calls"] = normalizeStreamToolCalls(toolCalls);
  if (reasoning !== undefined) delta["reasoning"] = reasoning;
  if (reasoningContent !== undefined) delta["reasoning_content"] = reasoningContent;
  const now = Math.floor(Date.now() / 1000);
  const chunk = {
    id: `chatcmpl-${now}`,
    object: "chat.completion.chunk",
    created: now,
    model,
    choices: [{ index: 0, delta }],
  };
  yield `data: ${JSON.stringify(chunk)}\n\n`;
  yield "data: [DONE]\n\n";
}

/**
 * Default max silence between SSE chunks before the stream is declared dead.
 * Callers pass `Math.max(SSE_INACTIVITY_TIMEOUT_MS, routeTimeoutMs)` so packed
 * upstreams (e.g. NVIDIA NIM with 10–15 min route timeouts) can wait for the
 * first token without being cut off by this floor.
 */
const SSE_INACTIVITY_TIMEOUT_MS = 120_000;

/**
 * Mid-stream idle window (silence allowed after the first SSE payload).
 * Route `stream_idle_timeout_seconds` when set; otherwise the legacy value
 * `max(120 s, timeout_seconds)`.
 */
function sseIdleTimeoutMs(ctx: ProviderCallContext, firstTokenTimeoutMs: number): number {
  if (ctx.streamIdleTimeoutSeconds !== undefined) {
    return Math.max(1, ctx.streamIdleTimeoutSeconds * 1000);
  }
  return Math.max(SSE_INACTIVITY_TIMEOUT_MS, firstTokenTimeoutMs);
}

async function* readSSELines(
  stream: ReadableStream<Uint8Array>,
  inactivityTimeoutMs: number = SSE_INACTIVITY_TIMEOUT_MS,
  /**
   * Time-to-first-payload budget. Some upstreams (NVIDIA NIM step-5-preview)
   * send 200 + SSE headers immediately and then sit silent; without this the
   * route's TTFT budget only covered the headers and the stall lasted the full
   * inactivity window. Until the first `data:`/`event:` line arrives, reads
   * are bounded by this deadline (keep-alive comments do not extend it).
   */
  firstPayloadTimeoutMs?: number,
): AsyncGenerator<string, void, unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  // The first-token deadline is absolute (from the start of body reads) and
  // applies independently of the mid-stream idle window, so a route can allow a
  // long first token but a shorter mid-stream idle, or vice versa.
  const firstDeadline =
    firstPayloadTimeoutMs !== undefined
      ? Date.now() + Math.max(1, firstPayloadTimeoutMs)
      : undefined;
  let gotPayload = false;
  const readWithInactivityGuard = async (): Promise<{ value?: Uint8Array; done: boolean }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const beforeFirstPayload = !gotPayload && firstDeadline !== undefined;
    const waitMs = beforeFirstPayload
      ? Math.max(1, (firstDeadline as number) - Date.now())
      : inactivityTimeoutMs;
    const stallPhase: StreamStallPhase = gotPayload ? "mid_stream" : "first_token";
    const stallMessage = gotPayload
      ? `SSE stream stalled; no data for ${inactivityTimeoutMs}ms`
      : `SSE stream sent no first token within ${beforeFirstPayload ? firstPayloadTimeoutMs : inactivityTimeoutMs}ms`;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Reject BEFORE cancelling: cancel() resolves the pending read()
            // as { done: true }, which would win the race and make the stall
            // look like a clean end-of-stream.
            reject(new ProviderTimeoutError(stallMessage, waitMs, { stallPhase }));
            void reader.cancel().catch(() => {});
          }, waitMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    for (;;) {
      const { value, done } = await readWithInactivityGuard();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        buffer = buffer.slice(newlineIdx + 1);
        if (!gotPayload && /^(data|event):\s*\S/.test(line)) gotPayload = true;
        yield line;
        newlineIdx = buffer.indexOf("\n");
      }
    }
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      yield line;
    }
  } finally {
    // Cancel, don't just release: this generator frequently exits before the
    // body is fully drained (e.g. returning on `data: [DONE]` before the
    // terminal chunk, or a consumer breaking early). A released-but-uncancelled
    // body strands the connection — it can't be reused and isn't closed until
    // GC. Bun caps concurrent connections per host (256); leaked streams
    // exhaust the pool and every subsequent fetch to that host queues forever.
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // reader may already be released/errored — nothing to cancel
    }
    reader.releaseLock();
  }
}

export { readSSELines };

function normalizeStreamChunk(
  chunk: Record<string, unknown>,
  model: string,
  fallbackId: string,
  state: StreamNormalizeState,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...chunk };
  // The OpenAI streaming contract uses ONE id and ONE created timestamp for
  // every chunk of a completion. Some upstreams (nahcrof) mint a fresh id per
  // chunk, which strict clients may interpret as thousands of separate
  // completions — adopt the first chunk's identity and pin it for the stream.
  if (state.canonicalId === undefined) {
    state.canonicalId =
      typeof normalized["id"] === "string" && normalized["id"].length > 0
        ? normalized["id"]
        : fallbackId;
  }
  normalized["id"] = state.canonicalId;
  if (typeof normalized["object"] !== "string" || normalized["object"].length === 0) {
    normalized["object"] = "chat.completion.chunk";
  }
  if (state.canonicalCreated === undefined) {
    state.canonicalCreated =
      typeof normalized["created"] === "number" && Number.isFinite(normalized["created"])
        ? normalized["created"]
        : Math.floor(Date.now() / 1000);
  }
  normalized["created"] = state.canonicalCreated;
  if (typeof normalized["model"] !== "string" || normalized["model"].length === 0) {
    normalized["model"] = model;
  }
  if (Array.isArray(normalized["choices"])) {
    normalized["choices"] = normalized["choices"].map((choice, index) =>
      normalizeStreamChoice(choice, index, state),
    );
  }
  return normalized;
}

function streamChunkHasToolCalls(chunk: Record<string, unknown>): boolean {
  const choices = chunk["choices"];
  if (!Array.isArray(choices)) return false;
  return choices.some((choice) => {
    if (typeof choice !== "object" || choice === null || Array.isArray(choice)) return false;
    const choiceObj = choice as Record<string, unknown>;
    if (choiceObj["finish_reason"] === "tool_calls") return true;
    const delta = choiceObj["delta"];
    if (typeof delta !== "object" || delta === null || Array.isArray(delta)) return false;
    return Array.isArray((delta as Record<string, unknown>)["tool_calls"]);
  });
}

function streamChunkFinishesToolCalls(chunk: Record<string, unknown>): boolean {
  const choices = chunk["choices"];
  if (!Array.isArray(choices)) return false;
  return choices.some((choice) => {
    if (typeof choice !== "object" || choice === null || Array.isArray(choice)) return false;
    return (choice as Record<string, unknown>)["finish_reason"] === "tool_calls";
  });
}

const POSITIONAL_TOOL_CALL_ID_RE = /^call_\d+$/;

function mintUniqueToolCallId(uid: string, choiceIndex: number, outIndex: number): string {
  return choiceIndex === 0 ? `call_${uid}_${outIndex}` : `call_${uid}_${choiceIndex}_${outIndex}`;
}

function uniquifyPositionalToolCallIds(data: Record<string, unknown>): Record<string, unknown> {
  const choices = data["choices"];
  if (!Array.isArray(choices)) return data;
  const uid = randomBytes(4).toString("hex");
  let changed = false;
  const nextChoices = choices.map((choice, cIdx) => {
    if (typeof choice !== "object" || choice === null || Array.isArray(choice)) return choice;
    const ch = choice as Record<string, unknown>;
    const msg = ch["message"];
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return choice;
    const msgObj = msg as Record<string, unknown>;
    const tcs = msgObj["tool_calls"];
    if (!Array.isArray(tcs) || tcs.length === 0) return choice;
    let tcChanged = false;
    const nextTcs = tcs.map((tc, tIdx) => {
      if (typeof tc !== "object" || tc === null || Array.isArray(tc)) return tc;
      const tcObj = tc as Record<string, unknown>;
      const rawId = tcObj["id"];
      if (
        typeof rawId !== "string" ||
        rawId.length === 0 ||
        POSITIONAL_TOOL_CALL_ID_RE.test(rawId)
      ) {
        tcChanged = true;
        return { ...tcObj, id: mintUniqueToolCallId(uid, cIdx, tIdx) };
      }
      return tc;
    });
    if (!tcChanged) return choice;
    changed = true;
    return { ...ch, message: { ...msgObj, tool_calls: nextTcs } };
  });
  return changed ? { ...data, choices: nextChoices } : data;
}

interface ToolCallSlot {
  /** Index emitted downstream for this logical tool call. */
  outIndex: number;
  /** Stable id emitted downstream for this logical tool call. */
  id: string;
  /** Original upstream id before positional-id uniquification (used for slot matching). */
  rawId?: string;
}

interface StreamNormalizeState {
  /** Provider slot key (`choice:index`) -> current logical tool call. */
  slots: Map<string, ToolCallSlot>;
  /** Next unused downstream tool-call index, per choice. */
  nextOutIndex: Map<number, number>;
  /** Per-stream random hex suffix so positional `call_0` IDs never collide across turns. */
  streamUid: string;
  /** Canonical completion id adopted from the first chunk (spec: one id per stream). */
  canonicalId?: string;
  /** Canonical created timestamp adopted from the first chunk. */
  canonicalCreated?: number;
  /** Choices whose delta already carried `role` (spec: role on first delta only). */
  roleEmitted: Set<number>;
}

function createStreamNormalizeState(): StreamNormalizeState {
  return {
    slots: new Map(),
    nextOutIndex: new Map(),
    streamUid: randomBytes(4).toString("hex"),
    roleEmitted: new Set(),
  };
}

function normalizeStreamChoice(
  choice: unknown,
  index: number,
  state: StreamNormalizeState,
): unknown {
  if (typeof choice !== "object" || choice === null || Array.isArray(choice)) return choice;
  const normalized: Record<string, unknown> = { ...(choice as Record<string, unknown>) };
  if (typeof normalized["index"] !== "number" || !Number.isFinite(normalized["index"])) {
    normalized["index"] = index;
  }
  const delta = normalized["delta"];
  if (typeof delta === "object" && delta !== null && !Array.isArray(delta)) {
    normalized["delta"] = normalizeStreamDelta(delta as Record<string, unknown>, index, state);
  } else if (delta !== undefined) {
    normalized["delta"] = {};
  }
  // OpenAI includes `finish_reason` (null until the terminal chunk) on every
  // streamed choice; some upstreams omit the key entirely on non-final chunks.
  if (!("finish_reason" in normalized)) {
    normalized["finish_reason"] = null;
  }
  return normalized;
}

function normalizeStreamDelta(
  delta: Record<string, unknown>,
  choiceIndex: number,
  state: StreamNormalizeState,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...delta };
  // OpenAI sends `role` exactly once, on the first delta of each choice. Some
  // upstreams (nahcrof) repeat `role: "assistant"` on every chunk, which
  // strict accumulators can misread as the start of a brand-new assistant
  // message mid-stream.
  const role = normalized["role"];
  if (typeof role === "string" && role.length > 0) {
    if (state.roleEmitted.has(choiceIndex)) {
      delete normalized["role"];
    } else {
      state.roleEmitted.add(choiceIndex);
    }
  } else if ("role" in normalized) {
    delete normalized["role"];
  }
  const content = normalized["content"];
  if (content !== undefined && typeof content !== "string") {
    normalized["content"] = "";
  }
  // Canonical deltas only carry `content` when there is content to add (or on
  // the role-bearing first delta). Upstreams that stamp `content: ""` onto
  // every tool-call/reasoning chunk produce thousands of empty text parts.
  if (normalized["content"] === "" && !("role" in normalized)) {
    delete normalized["content"];
  }
  // Coerce malformed (non-string) reasoning fields, but otherwise pass reasoning
  // deltas through untouched: clients accumulate them into a single thinking
  // block. Rewriting or duplicating them into "content" fragments the reasoning
  // stream into one thinking section per chunk in clients like OpenCode.
  for (const field of ["reasoning", "reasoning_content"]) {
    if (normalized[field] !== undefined && typeof normalized[field] !== "string") {
      normalized[field] = "";
    }
  }
  if (Array.isArray(normalized["tool_calls"])) {
    normalized["tool_calls"] = normalizeStreamToolCalls(
      normalized["tool_calls"],
      choiceIndex,
      state,
    );
  } else if ("tool_calls" in normalized) {
    // Some upstreams emit `tool_calls: null` on non-tool deltas; the OpenAI
    // contract omits the key entirely.
    delete normalized["tool_calls"];
  }
  return normalized;
}

function normalizeStreamToolCalls(
  toolCalls: unknown[],
  choiceIndex = 0,
  state: StreamNormalizeState = createStreamNormalizeState(),
): Array<Record<string, unknown>> {
  return toolCalls
    .filter(
      (toolCall): toolCall is Record<string, unknown> =>
        typeof toolCall === "object" && toolCall !== null && !Array.isArray(toolCall),
    )
    .map((toolCall, fallbackIndex) => {
      const normalized: Record<string, unknown> = { ...toolCall };
      const indexValue = normalized["index"];
      const providerIndex =
        typeof indexValue === "number" && Number.isFinite(indexValue) ? indexValue : fallbackIndex;

      const incomingId =
        typeof normalized["id"] === "string" && normalized["id"].length > 0
          ? normalized["id"]
          : undefined;
      const fn = normalized["function"];
      const fnObj =
        typeof fn === "object" && fn !== null && !Array.isArray(fn)
          ? (fn as Record<string, unknown>)
          : undefined;
      const incomingName = fnObj?.["name"];
      const hasName = typeof incomingName === "string" && incomingName.length > 0;

      const slotKey = `${choiceIndex}:${providerIndex}`;
      const existingSlot = state.slots.get(slotKey);

      // A fresh id together with a function name marks the START of a new
      // logical tool call, even when the upstream reuses the same delta
      // index (GLM-family providers reset index to 0 for every call, and
      // some omit it entirely). Without this split, downstream clients
      // accumulate two calls' argument fragments into one buffer and the
      // resulting JSON is unparseable. Arguments-only deltas with a flaky
      // id still merge into the current call.
      const isNewCall =
        existingSlot === undefined ||
        (incomingId !== undefined &&
          incomingId !== (existingSlot.rawId ?? existingSlot.id) &&
          hasName);

      let slot: ToolCallSlot;
      if (isNewCall) {
        const reservedNext = state.nextOutIndex.get(choiceIndex) ?? 0;
        const outIndex =
          existingSlot === undefined ? Math.max(providerIndex, reservedNext) : reservedNext;
        // Upstreams like ekzhang/resin emit hardcoded positional IDs (`call_0`, `call_1`)
        // on every turn, which collide in multi-turn client histories (OpenCode / T3 Code).
        // Uniquify bare positional or missing IDs per stream while preserving real unique IDs.
        const needsUniqueId =
          incomingId === undefined || POSITIONAL_TOOL_CALL_ID_RE.test(incomingId);
        const stableId = needsUniqueId
          ? mintUniqueToolCallId(state.streamUid, choiceIndex, outIndex)
          : incomingId;
        slot = {
          outIndex,
          id: stableId,
          ...(incomingId !== undefined ? { rawId: incomingId } : {}),
        };
        state.slots.set(slotKey, slot);
        state.nextOutIndex.set(choiceIndex, outIndex + 1);
      } else {
        slot = existingSlot;
      }

      const argumentsText =
        typeof fnObj?.["arguments"] === "string"
          ? (fnObj["arguments"] as string)
          : stringifyArguments(fnObj?.["arguments"]);

      // Canonical OpenAI fragment shape. The first fragment of a logical call
      // carries id/type/name; continuations carry ONLY index + arguments.
      // Upstreams like nahcrof re-send the id plus an empty name on every
      // fragment, which strict client accumulators can misread as the start
      // of a new call; stripping the repetition removes that ambiguity.
      if (isNewCall) {
        const name = hasName ? (incomingName as string) : "";
        return {
          index: slot.outIndex,
          id: slot.id,
          type:
            typeof normalized["type"] === "string" && normalized["type"].length > 0
              ? normalized["type"]
              : "function",
          function: { name, arguments: argumentsText },
        };
      }
      return {
        index: slot.outIndex,
        // Preserve non-empty continuation names (rare upstreams stream the
        // name in pieces); empty-string name spam is dropped.
        function: hasName
          ? { name: incomingName as string, arguments: argumentsText }
          : { arguments: argumentsText },
      };
    });
}

function stringifyArguments(value: unknown): string {
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Work around upstream servers whose prefix/KV cache corrupts multi-turn or
 * tool-call decoding (e.g. Resin serving Inkling-2-Mini's sconv + looped
 * layers). Injects a tiny per-request nonce into tools[0] (serialized before
 * messages in Inkling's chat template) and messages[0] without mutating inputs.
 */
function applyPrefixCacheBust(payload: Record<string, unknown>, nonce: string): void {
  const tag = `[req:${nonce}]`;
  payload["cache_salt"] = nonce;
  const tools = payload["tools"];
  if (Array.isArray(tools) && tools.length > 0) {
    const first = tools[0];
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
      const firstObj = first as Record<string, unknown>;
      const fn = firstObj["function"];
      if (typeof fn === "object" && fn !== null && !Array.isArray(fn)) {
        const fnObj = fn as Record<string, unknown>;
        const desc = typeof fnObj["description"] === "string" ? fnObj["description"] : "";
        const nextTools = tools.slice();
        nextTools[0] = {
          ...firstObj,
          function: {
            ...fnObj,
            description: desc.length > 0 ? `${tag} ${desc}` : tag,
          },
        };
        payload["tools"] = nextTools;
      } else if (typeof firstObj["description"] === "string") {
        const nextTools = tools.slice();
        nextTools[0] = { ...firstObj, description: `${tag} ${firstObj["description"]}` };
        payload["tools"] = nextTools;
      }
    }
  }

  const messages = payload["messages"];
  if (Array.isArray(messages) && messages.length > 0) {
    const first = messages[0];
    if (typeof first === "object" && first !== null && !Array.isArray(first)) {
      const firstObj = first as Record<string, unknown>;
      const content = firstObj["content"];
      if (typeof content === "string") {
        const nextMessages = messages.slice();
        nextMessages[0] = { ...firstObj, content: `${tag}\n${content}` };
        payload["messages"] = nextMessages;
      } else if (Array.isArray(content)) {
        const nextMessages = messages.slice();
        nextMessages[0] = {
          ...firstObj,
          content: [{ type: "text", text: tag }, ...content],
        };
        payload["messages"] = nextMessages;
      }
    }
  }
}

function isRetryableUnusableError(err: unknown): boolean {
  if (err instanceof ProviderAPIError) {
    return err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  return false;
}

function isUnusableNonStreamResponse(data: Record<string, unknown>): boolean {
  const choices = data["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return true;
  const first = choices[0];
  if (typeof first !== "object" || first === null || Array.isArray(first)) return true;
  const c = first as Record<string, unknown>;
  if (c["finish_reason"] === "length") return false;
  const msg = c["message"];
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return true;
  const m = msg as Record<string, unknown>;
  const content = typeof m["content"] === "string" ? m["content"].trim() : "";
  const tcs = Array.isArray(m["tool_calls"]) ? m["tool_calls"] : [];
  if (tcs.length > 0) {
    for (const tc of tcs) {
      if (typeof tc !== "object" || tc === null) return true;
      const fn = (tc as Record<string, unknown>)["function"];
      if (typeof fn !== "object" || fn === null) return true;
      const args = (fn as Record<string, unknown>)["arguments"];
      if (typeof args === "string" && args.length > 0) {
        try {
          const parsed = JSON.parse(args);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return true;
        } catch {
          return true;
        }
      }
    }
    return false;
  }
  return content.length === 0;
}

function inspectNormalizedSseChunk(
  trimmedLine: string,
  toolArgsByIndex: Map<number, string>,
): { hasContent: boolean; hasToolCall: boolean; finishReason: string | undefined } {
  let hasContent = false;
  let hasToolCall = false;
  let finishReason: string | undefined = undefined;
  if (!trimmedLine.startsWith("data:")) {
    return { hasContent, hasToolCall, finishReason };
  }
  const payload = trimmedLine.slice(5).trim();
  if (payload.length === 0 || payload === "[DONE]") {
    return { hasContent, hasToolCall, finishReason };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { hasContent, hasToolCall, finishReason };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { hasContent, hasToolCall, finishReason };
  }
  const choices = (parsed as Record<string, unknown>)["choices"];
  if (!Array.isArray(choices)) {
    return { hasContent, hasToolCall, finishReason };
  }
  for (const choice of choices) {
    if (typeof choice !== "object" || choice === null || Array.isArray(choice)) continue;
    const c = choice as Record<string, unknown>;
    if (typeof c["finish_reason"] === "string" && c["finish_reason"].length > 0) {
      finishReason = c["finish_reason"];
    }
    const delta = c["delta"];
    if (typeof delta !== "object" || delta === null || Array.isArray(delta)) continue;
    const d = delta as Record<string, unknown>;
    if (typeof d["content"] === "string" && d["content"].trim().length > 0) {
      hasContent = true;
    }
    const tcs = d["tool_calls"];
    if (Array.isArray(tcs) && tcs.length > 0) {
      hasToolCall = true;
      for (const tc of tcs) {
        if (typeof tc !== "object" || tc === null || Array.isArray(tc)) continue;
        const tcObj = tc as Record<string, unknown>;
        const idx = typeof tcObj["index"] === "number" ? tcObj["index"] : 0;
        const fn = tcObj["function"];
        if (typeof fn === "object" && fn !== null && !Array.isArray(fn)) {
          const argDelta = (fn as Record<string, unknown>)["arguments"];
          if (typeof argDelta === "string") {
            toolArgsByIndex.set(idx, (toolArgsByIndex.get(idx) ?? "") + argDelta);
          } else if (!toolArgsByIndex.has(idx)) {
            toolArgsByIndex.set(idx, "");
          }
        }
      }
    }
  }
  return { hasContent, hasToolCall, finishReason };
}
