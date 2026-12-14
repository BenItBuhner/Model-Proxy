import { createLogger } from "../observability/logger.ts";
import { AnthropicProvider } from "./anthropic-provider.ts";
import type { AnthropicCallArgs, ProviderCallContext } from "./base.ts";
import { ProviderAPIError } from "./errors.ts";
import { readSSELines } from "./openai-provider.ts";
import { upstreamFetch } from "./upstream-fetch.ts";

const log = createLogger("provider.claude-subscription");

/** Required on every request authenticated with a Claude subscription token. */
const OAUTH_BETA = "oauth-2025-04-20";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

/** Client headers Claude Code sends that are forwarded verbatim. */
function isForwardedClientHeader(name: string): boolean {
  return (
    name === "user-agent" ||
    name === "x-app" ||
    name.startsWith("anthropic-") ||
    name.startsWith("x-claude-") ||
    name.startsWith("x-stainless-")
  );
}

/** Never forwarded: credentials and anything the proxy itself owns. */
const BLOCKED = new Set(["anthropic-api-key", "authorization", "x-api-key", "cookie"]);

/**
 * Claude Pro/Max subscription transport. It only ever carries Claude Code's
 * own requests (the pool refuses other clients): the request body and Claude
 * Code's headers pass through untouched and only the credential is swapped
 * for the pooled account's token. Nothing here imitates Claude Code.
 */
export class ClaudeSubscriptionProvider extends AnthropicProvider {
  /** Ask the executor for the client's full request body, not a reduced copy. */
  readonly passthroughAnthropic = true;

  constructor(providerName = "claude-subscription") {
    super(providerName);
  }

  private requestHeaders(ctx: ProviderCallContext, accept: string): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [rawName, value] of Object.entries(ctx.clientHeaders ?? {})) {
      const name = rawName.toLowerCase();
      if (BLOCKED.has(name) || !isForwardedClientHeader(name)) continue;
      headers[name] = value;
    }
    const betas = (headers["anthropic-beta"] ?? "")
      .split(",")
      .map((b) => b.trim())
      .filter((b) => b.length > 0);
    if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
    headers["anthropic-beta"] = betas.join(",");
    headers["anthropic-version"] ??= DEFAULT_ANTHROPIC_VERSION;
    headers["authorization"] = `Bearer ${ctx.apiKey}`;
    headers["content-type"] = "application/json";
    headers["accept"] = accept;
    return headers;
  }

  private payload(args: AnthropicCallArgs, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (value !== undefined) body[key] = value;
    }
    body["model"] = args.model;
    body["stream"] = stream;
    return body;
  }

  override async callAnthropic(
    args: AnthropicCallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    return await this.fetchJson(
      this.endpointUrl(ctx),
      {
        method: "POST",
        headers: this.requestHeaders(ctx, "application/json"),
        body: JSON.stringify(this.payload(args, false)),
      },
      ctx,
    );
  }

  override async *streamAnthropic(
    args: AnthropicCallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const connController = new AbortController();
    const onCallerAbort = () => connController.abort();
    if (ctx.signal !== undefined) {
      if (ctx.signal.aborted) connController.abort();
      else ctx.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      const response = await upstreamFetch(this.endpointUrl(ctx, "streaming"), {
        method: "POST",
        headers: this.requestHeaders(ctx, "text/event-stream"),
        body: JSON.stringify(this.payload(args, true)),
        proxy: ctx.egressProxyUrl,
        onResponse: ctx.onUpstreamResponse,
        timeoutMs: Math.max(1, ctx.timeoutSeconds * 1000),
        signal: connController.signal,
      });
      if (response.status >= 400) {
        const body = await this.readErrorBody(response);
        throw new ProviderAPIError(
          `${this.providerName} API error ${response.status}: ${body.slice(0, 500)}`,
          response.status,
          { body, provider: this.providerName },
        );
      }
      if (response.body === null) {
        throw new ProviderAPIError(`${this.providerName} streaming response body was empty`, 502, {
          provider: this.providerName,
        });
      }
      for await (const line of readSSELines(response.body)) {
        if (line.length === 0) continue;
        yield `${line}\n\n`;
      }
    } catch (error) {
      log.debug("subscription stream failed", { error: String(error) });
      throw error;
    } finally {
      ctx.signal?.removeEventListener("abort", onCallerAbort);
      connController.abort();
    }
  }
}
