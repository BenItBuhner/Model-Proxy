import { providerConfigLoader } from "../config/provider-loader.ts";
import { buildAuthHeaders } from "../providers/provider-helpers.ts";
import { rateLimitHeadersFromResponse } from "../providers/rate-limit-reset.ts";
import { substituteEnvVars } from "../shared/utils.ts";
import {
  audioContentType,
  type AudioProviderAdapter,
  type AudioProviderCallContext,
  type AudioProviderResponse,
  AudioProviderCapabilityError,
  AudioProviderUpstreamError,
  mergeSignals,
  requireAudioCapabilities,
} from "./base.ts";

/**
 * Cloudflare Workers AI Whisper (e.g. `@cf/openai/whisper-large-v3-turbo`) via
 * the native `/ai/run/<model>` endpoint, which takes base64 audio in JSON:
 *
 *   POST https://api.cloudflare.com/client/v4/accounts/{account}/ai/run/@cf/openai/whisper-large-v3-turbo
 *   {"audio": "<base64>", "task": "transcribe", "language"?: "en", "initial_prompt"?: "..."}
 *   -> {"result": {"text", "segments", "vtt", "word_count", "transcription_info": {"language", "duration"}}, "success": true}
 *
 * The route's `base_url` (or the provider's OpenAI-compatible `/ai/v1` base,
 * rewritten to `/ai/run`) is used, so the existing `cloudflare` provider's
 * CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_KEY are reused unchanged.
 */
export class CloudflareWorkersAiAudioProvider implements AudioProviderAdapter {
  readonly format = "cloudflare_workers_ai" as const;

  async transcribe(ctx: AudioProviderCallContext): Promise<AudioProviderResponse> {
    requireAudioCapabilities(ctx.route.capabilities, ctx.request);
    const format = ctx.request.response_format ?? "json";
    if (ctx.request.stream) {
      throw new AudioProviderCapabilityError(
        "Cloudflare Workers AI transcription does not support SSE streaming.",
      );
    }
    if (format !== "json" && format !== "verbose_json" && format !== "text" && format !== "vtt") {
      throw new AudioProviderCapabilityError(
        `Cloudflare Workers AI transcription does not support response_format=${format}.`,
      );
    }
    const file = ctx.file ?? ctx.formData.get("file");
    if (!(file instanceof Blob)) {
      throw new AudioProviderCapabilityError(
        "Cloudflare Workers AI transcription requires an uploaded audio file.",
      );
    }

    const providerConfig = providerConfigLoader.loadProvider(ctx.route.provider);
    const url = cloudflareRunUrl(
      ctx.route.baseUrl ?? providerConfig.endpoints.base_url,
      ctx.route.model,
    );
    const audio =
      ctx.audio !== undefined
        ? await ctx.audio.base64(file)
        : Buffer.from(await file.arrayBuffer()).toString("base64");
    const payload: Record<string, unknown> = { audio, task: "transcribe" };
    const language = ctx.request.language ?? ctx.route.languageDefault;
    if (language !== undefined && language.length > 0) {
      // Whisper wants an ISO-639-1 code ("en"), not a locale ("en-US").
      payload.language = language.split(/[-_]/)[0]!.toLowerCase();
    }
    if (ctx.request.prompt !== undefined) payload.initial_prompt = ctx.request.prompt;

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(1, ctx.route.timeoutSeconds) * 1000,
    );
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...buildAuthHeaders(providerConfig, ctx.route.apiKey),
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: mergeSignals(ctx.signal, controller.signal),
      });
      const bodyText = await response.text();
      if (response.status >= 400) {
        throw new AudioProviderUpstreamError(
          `${ctx.route.provider} audio API error ${response.status}: ${bodyText.slice(0, 500)}`,
          response.status,
          response.status === 429 || response.status >= 500,
          bodyText,
          rateLimitHeadersFromResponse(response),
        );
      }
      const result = parseCloudflareResult(bodyText);
      if (result === undefined) {
        throw new AudioProviderUpstreamError(
          `${ctx.route.provider} audio API returned an unsuccessful or malformed body: ${bodyText.slice(0, 300)}`,
          502,
          true,
          bodyText,
        );
      }
      return {
        body: renderResult(result, format),
        status: 200,
        headers: new Headers({ "content-type": audioContentType(format) }),
        streaming: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function cloudflareRunUrl(base: string, model: string): string {
  let root = substituteEnvVars(base).replace(/\/+$/, "");
  root = root.replace(/\/ai\/v1$/, "/ai/run");
  if (!root.endsWith("/ai/run")) root = `${root}/ai/run`;
  return `${root}/${model.replace(/^\/+/, "")}`;
}

interface CloudflareWhisperResult {
  text: string;
  language?: string;
  duration?: number;
  segments?: unknown[];
  vtt?: string;
}

export function parseCloudflareResult(bodyText: string): CloudflareWhisperResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.success === false) return undefined;
  const result = (record.result ?? record) as Record<string, unknown> | null;
  if (result === null || typeof result !== "object" || typeof result.text !== "string") {
    return undefined;
  }
  const info = (result.transcription_info ?? {}) as Record<string, unknown>;
  const out: CloudflareWhisperResult = { text: result.text.trim() };
  if (typeof info.language === "string") out.language = info.language;
  if (typeof info.duration === "number") out.duration = info.duration;
  if (Array.isArray(result.segments)) out.segments = result.segments;
  if (typeof result.vtt === "string") out.vtt = result.vtt;
  return out;
}

function renderResult(result: CloudflareWhisperResult, format: string): string {
  if (format === "text") return result.text;
  if (format === "vtt") return result.vtt ?? `WEBVTT\n\n`;
  if (format === "verbose_json") {
    return JSON.stringify({
      text: result.text,
      ...(result.language !== undefined ? { language: result.language } : {}),
      ...(result.duration !== undefined ? { duration: result.duration } : {}),
      ...(result.segments !== undefined ? { segments: result.segments } : {}),
    });
  }
  return JSON.stringify({ text: result.text });
}
