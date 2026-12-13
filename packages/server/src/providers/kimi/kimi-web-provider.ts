/**
 * `kimi-web` provider: Kimi K3.1 Pro through Bennett's kimi-web bridge (a
 * browser-extension worker that drives a signed-in kimi.ai tab). The bridge
 * already speaks OpenAI chat-completions, keeps one persistent Kimi chat per
 * conversation (prefix-hash mapping, only the new turn is sent), races or
 * load-balances across accounts, and cancels at Kimi when the request aborts.
 *
 * Transport, in order:
 *   1. a bridge connected to this process's worker hub (`/kimi/worker/ws`,
 *      outbound from the bridge host — the production path), else
 *   2. plain HTTP to `endpoints.base_url` when it is an http(s) URL (side
 *      instances co-located with the bridge).
 * `base_url: "kimi-worker://hub"` means hub only.
 */
import { createLogger } from "../../observability/logger.ts";
import { AbstractProvider, type OpenAICallArgs, type ProviderCallContext } from "../base.ts";
import { ProviderAPIError } from "../errors.ts";
import { parseRetryAfterHeader, readBodyWithDeadline, upstreamFetch } from "../upstream-fetch.ts";
import { getKimiWorkerHub } from "./worker-hub.ts";

const log = createLogger("provider.kimi-web");

/** Default Retry-After (s) when the bridge reports Kimi's busy/throttle without one. */
export const KIMI_THROTTLE_RETRY_AFTER_S = 30;

/**
 * True when a bridge error object is Kimi's busy/throttle ("Too many people are chatting with Kimi", quota):
 * the bridge tags those `type: "rate_limit_error"` (codes resource_exhausted / busy / rate_limit). Mapped to
 * 429 so an all-throttled RoutingError surfaces as a 429 rate_limit_error instead of a generic wrapper.
 */
export function isKimiThrottleError(e: Record<string, unknown> | undefined): boolean {
  if (!e) return false;
  if (e["type"] === "rate_limit_error") return true;
  const code = typeof e["code"] === "string" ? e["code"] : "";
  return /^(resource_exhausted|busy|rate_limit|rate_limit_exceeded)$/.test(code);
}

function bridgeErrorObject(text: string): Record<string, unknown> | undefined {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const e = o["error"];
    return e && typeof e === "object" ? (e as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const PASS_HEADERS = /^(x-kimi-[a-z-]+|x-opencode-(session|request|client|project))$/i;

export class KimiWebProvider extends AbstractProvider {
  private hubOnly(): boolean {
    return /^kimi-worker:/i.test(this.config.endpoints.base_url);
  }

  private headers(ctx: ProviderCallContext, accept: string): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json", accept };
    for (const [k, v] of Object.entries(ctx.extraHeaders ?? {}))
      if (PASS_HEADERS.test(k)) h[k.toLowerCase()] = v;
    return h;
  }

  private payload(args: OpenAICallArgs, stream: boolean): Record<string, unknown> {
    const defaults = this.config.request_config.default_parameters ?? {};
    const body: Record<string, unknown> = { ...defaults };
    for (const [k, v] of Object.entries(args)) if (v !== undefined) body[k] = v;
    body["model"] = this.config.model_mapping[args.model] ?? args.model;
    body["stream"] = stream;
    return body;
  }

  private async send(
    body: Record<string, unknown>,
    ctx: ProviderCallContext,
    accept: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const hub = getKimiWorkerHub();
    const headers = this.headers(ctx, accept);
    const json = JSON.stringify(body);
    if (hub.connected() || this.hubOnly()) {
      return await hub.request(
        { path: "/v1/chat/completions", method: "POST", headers, body: json },
        { signal },
      );
    }
    const auth: Record<string, string> =
      ctx.apiKey && ctx.apiKey !== "worker" ? { authorization: `Bearer ${ctx.apiKey}` } : {};
    return await upstreamFetch(
      this.endpointUrl(ctx, body["stream"] === true ? "streaming" : "completions"),
      {
        method: "POST",
        headers: { ...headers, ...auth },
        body: json,
        timeoutMs: Math.max(1, ctx.timeoutSeconds * 1000),
        signal,
      },
    );
  }

  private async raise(response: Response): Promise<never> {
    const body = await this.readErrorBody(response);
    const throttled = isKimiThrottleError(bridgeErrorObject(body));
    const status = throttled ? 429 : response.status;
    const retryAfter = parseRetryAfterHeader(response);
    throw new ProviderAPIError(
      `${this.providerName} API error ${status}: ${body.slice(0, 500)}`,
      status,
      {
        body,
        provider: this.providerName,
        retryAfterSeconds: retryAfter ?? (throttled ? KIMI_THROTTLE_RETRY_AFTER_S : undefined),
      },
    );
  }

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const conn = new AbortController();
    const onAbort = () => conn.abort();
    if (ctx.signal?.aborted) conn.abort();
    else ctx.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.send(
        this.payload(args, false),
        ctx,
        "application/json",
        conn.signal,
      );
      if (response.status >= 400) await this.raise(response);
      log.debug("kimi-web reply", {
        path: response.headers.get("x-kimi-path"),
        account: response.headers.get("x-kimi-account"),
      });
      return await readBodyWithDeadline(
        response,
        () => response.json() as Promise<Record<string, unknown>>,
        Math.max(1, ctx.timeoutSeconds * 1000),
      );
    } finally {
      ctx.signal?.removeEventListener("abort", onAbort);
      conn.abort(); // releases the hub slot / HTTP socket; no-op when already finished
    }
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    // This generator owns the upstream request: consumers that stop early (client
    // disconnect, [DONE], errors) run `finally`, which aborts -> {t:"cancel"} -> Kimi CancelChat.
    const conn = new AbortController();
    const onAbort = () => conn.abort();
    if (ctx.signal?.aborted) conn.abort();
    else ctx.signal?.addEventListener("abort", onAbort, { once: true });
    let completed = false;
    try {
      const response = await this.send(
        this.payload(args, true),
        ctx,
        "text/event-stream",
        conn.signal,
      );
      if (response.status >= 400) await this.raise(response);
      log.debug("kimi-web stream", {
        path: response.headers.get("x-kimi-path"),
        account: response.headers.get("x-kimi-account"),
      });
      if (response.body === null)
        throw new ProviderAPIError(`${this.providerName} empty stream`, 502, {
          provider: this.providerName,
        });
      const ct = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("text/event-stream")) {
        const data = (await response.json()) as Record<string, unknown>;
        yield `data: ${JSON.stringify(data)}\n\n`;
        yield "data: [DONE]\n\n";
        completed = true;
        return;
      }
      const reader = response.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue; // bridge comments/keepalives; the route sends its own heartbeats
          const data = line.slice(5).trim();
          if (data === "[DONE]") {
            completed = true;
            yield "data: [DONE]\n\n";
            return;
          }
          if (data.length === 0) continue;
          let parsed: Record<string, unknown> | undefined;
          try {
            parsed = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (parsed !== undefined && "error" in parsed) {
            const e = (parsed["error"] ?? {}) as Record<string, unknown>;
            const throttled = isKimiThrottleError(e);
            const status = throttled
              ? 429
              : typeof e["status"] === "number"
                ? e["status"]
                : typeof e["code"] === "number"
                  ? e["code"]
                  : 502;
            const ra =
              typeof e["retry_after"] === "number"
                ? e["retry_after"]
                : throttled
                  ? KIMI_THROTTLE_RETRY_AFTER_S
                  : undefined;
            throw new ProviderAPIError(
              `Stream error from ${this.providerName}: ${String(e["message"] ?? data).slice(0, 300)}`,
              status,
              {
                body: data,
                provider: this.providerName,
                ...(ra !== undefined ? { retryAfterSeconds: ra } : {}),
              },
            );
          }
          yield `data: ${data}\n\n`;
        }
      }
      throw new ProviderAPIError(`${this.providerName} stream ended without [DONE]`, 502, {
        provider: this.providerName,
      });
    } finally {
      ctx.signal?.removeEventListener("abort", onAbort);
      if (!completed) log.info("kimi-web stream closed before completion; cancelling upstream");
      conn.abort();
    }
  }
}
