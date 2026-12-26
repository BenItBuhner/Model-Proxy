import { createLogger } from "../observability/logger.ts";
import {
  AbstractProvider,
  type AnthropicCallArgs,
  type OpenAICallArgs,
  type ProviderCallContext,
} from "./base.ts";
import { ProviderAPIError } from "./errors.ts";
import { upstreamFetch } from "./upstream-fetch.ts";
import { readSSELines } from "./openai-provider.ts";

const log = createLogger("provider.anthropic");

/** Only meaningful with subscription (OAuth) credentials; never sent with an API key. */
const OAUTH_BETA = "oauth-2025-04-20";

/**
 * Re-frame an SSE body into whole events (`event:` and `data:` lines kept
 * together). Clients such as the Anthropic SDK in Claude Code key on the
 * event name, so splitting an event into one block per line breaks them.
 */
export async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let lines: string[] = [];
  for await (const line of readSSELines(body)) {
    if (line.length > 0) {
      lines.push(line);
      continue;
    }
    if (lines.length > 0) yield `${lines.join("\n")}\n\n`;
    lines = [];
  }
  if (lines.length > 0) yield `${lines.join("\n")}\n\n`;
}

/** Betas that switch on premium-priced features (e.g. 1M-token context). */
const PREMIUM_BETA_PREFIXES = ["context-1m"];

/** Operators can let clients opt into premium options on the API key. */
function premiumOptionsAllowed(): boolean {
  return /^(1|true|yes|allow)$/i.test(process.env.MODEL_PROXY_ANTHROPIC_PREMIUM ?? "");
}

export class AnthropicProvider extends AbstractProvider {
  /**
   * True when the credential is billed per token (an API key). Clients then
   * cannot switch on premium-priced options on the operator's key: those
   * betas and `service_tier` are dropped unless MODEL_PROXY_ANTHROPIC_PREMIUM
   * allows them. Subscription transports override this.
   */
  protected readonly meteredCredentials: boolean = true;

  /**
   * The upstream is Anthropic itself, so the client's request passes through
   * whole: context_management, metadata, output_config, service_tier and any
   * field added later reach the API instead of being dropped.
   */
  readonly passthroughAnthropic: boolean = true;

  constructor(providerName = "anthropic") {
    super(providerName);
  }

  /** Auth plus the client's `anthropic-beta` flags (Claude Code features). */
  protected anthropicHeaders(ctx: ProviderCallContext, accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.authHeaders(ctx),
      "Content-Type": "application/json",
      Accept: accept,
    };
    const betas = new Set<string>();
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() !== "anthropic-beta") continue;
      for (const beta of value.split(",")) betas.add(beta.trim());
      delete headers[name];
    }
    for (const [name, value] of Object.entries(ctx.clientHeaders ?? {})) {
      if (name.toLowerCase() !== "anthropic-beta") continue;
      for (const beta of value.split(",")) betas.add(beta.trim());
    }
    betas.delete(OAUTH_BETA);
    betas.delete("");
    if (this.meteredCredentials && !premiumOptionsAllowed()) {
      for (const beta of betas) {
        if (PREMIUM_BETA_PREFIXES.some((prefix) => beta.startsWith(prefix))) betas.delete(beta);
      }
    }
    if (betas.size > 0) headers["anthropic-beta"] = [...betas].join(",");
    return headers;
  }

  /** Drop body options that raise the per-token price on a metered key. */
  protected restrictPremium(payload: Record<string, unknown>): Record<string, unknown> {
    if (!this.meteredCredentials || premiumOptionsAllowed()) return payload;
    if (payload["service_tier"] === undefined || payload["service_tier"] === "standard_only") {
      return payload;
    }
    const { service_tier: _dropped, ...rest } = payload;
    return rest;
  }

  async callAnthropic(
    args: AnthropicCallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const payload = this.restrictPremium(this.buildPayload({ ...args, stream: false }));
    const url = this.endpointUrl(ctx);
    log.debug("upstream request", {
      model: args.model,
      messageCount: Array.isArray(args.messages) ? args.messages.length : 0,
    });
    return await this.fetchJson(
      url,
      {
        method: "POST",
        headers: this.anthropicHeaders(ctx, "application/json"),
        body: JSON.stringify(payload),
      },
      ctx,
    );
  }

  async *streamAnthropic(
    args: AnthropicCallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const payload = this.restrictPremium(this.buildPayload({ ...args, stream: true }));
    const url = this.endpointUrl(ctx, "streaming");
    const timeoutMs = Math.max(1, ctx.timeoutSeconds * 1000);

    // Own the connection: aborting is the only reliable way to release a
    // partially-consumed streaming body out of Bun's per-host pool (see
    // streamOpenAI for the full story).
    const connController = new AbortController();
    const onCallerAbort = () => connController.abort();
    if (ctx.signal !== undefined) {
      if (ctx.signal.aborted) connController.abort();
      else ctx.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      const response = await upstreamFetch(url, {
        method: "POST",
        headers: this.anthropicHeaders(ctx, "text/event-stream"),
        body: JSON.stringify(payload),
        proxy: ctx.egressProxyUrl,
        onResponse: ctx.onUpstreamResponse,
        timeoutMs,
        signal: connController.signal,
      });

      if (response.status >= 400) {
        const body = await this.readErrorBody(response);
        throw new ProviderAPIError(
          `anthropic API error ${response.status}: ${body.slice(0, 500)}`,
          response.status,
          { body, provider: "anthropic" },
        );
      }

      if (response.body === null) {
        throw new ProviderAPIError("anthropic streaming response body was empty", 502, {
          provider: "anthropic",
        });
      }

      yield* sseFrames(response.body);
    } finally {
      ctx.signal?.removeEventListener("abort", onCallerAbort);
      connController.abort();
    }
  }

  async callOpenAI(
    _args: OpenAICallArgs,
    _ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    throw new Error("Anthropic provider does not implement the OpenAI wire protocol directly");
  }

  private buildPayload(args: AnthropicCallArgs): Record<string, unknown> {
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (value !== undefined) payload[key] = value;
    }
    payload["model"] = args.model;
    payload["messages"] = args.messages;
    payload["max_tokens"] = args.max_tokens;
    payload["stream"] = args.stream ?? false;
    return payload;
  }
}
