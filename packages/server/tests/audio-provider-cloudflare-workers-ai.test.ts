import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import type { ResolvedAudioRoute } from "@model-proxy/contracts/schemas/audio-routing.ts";
import { AudioProviderFormatSchema } from "@model-proxy/contracts/schemas/audio-routing.ts";
import { providerConfigLoader } from "../src/config/provider-loader.ts";
import {
  CloudflareWorkersAiAudioProvider,
  cloudflareRunUrl,
  parseCloudflareResult,
} from "../src/audio/cloudflare-workers-ai-audio-provider.ts";
import { AudioProviderCapabilityError, AudioProviderUpstreamError } from "../src/audio/base.ts";
import { getAudioProviderAdapter } from "../src/audio/registry.ts";

const tmpRoot = join(tmpdir(), `mp-v2-cf-audio-${process.pid}-${Date.now()}`);
const originalFetch = globalThis.fetch;

beforeAll(() => {
  process.env.CF_TEST_ACCOUNT = "acct123";
  mkdirSync(join(tmpRoot, "providers"), { recursive: true });
  setPrimaryConfigDirForTests(tmpRoot);
  writeFileSync(
    join(tmpRoot, "providers", "cf-audio.json"),
    JSON.stringify({
      name: "cf-audio",
      display_name: "CF Audio",
      enabled: true,
      api_keys: { env_var_patterns: ["CF_AUDIO_API_KEY"] },
      endpoints: {
        base_url: "https://api.cloudflare.com/client/v4/accounts/${CF_TEST_ACCOUNT}/ai/v1",
        completions: "/chat/completions",
        compatible_format: "openai",
      },
      authentication: {
        type: "bearer",
        header_name: "Authorization",
        header_format: "Bearer {api_key}",
      },
    }),
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  providerConfigLoader.clearCache();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  setPrimaryConfigDirForTests(undefined);
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

const MODEL = "@cf/openai/whisper-large-v3-turbo";

describe("cloudflare_workers_ai audio format", () => {
  test("is registered and part of the contract enum", () => {
    expect(AudioProviderFormatSchema.safeParse("cloudflare_workers_ai").success).toBe(true);
    expect(getAudioProviderAdapter("cloudflare_workers_ai").format).toBe("cloudflare_workers_ai");
  });

  test("cloudflareRunUrl rewrites the OpenAI-compatible base to /ai/run", () => {
    expect(cloudflareRunUrl("https://api.cloudflare.com/client/v4/accounts/A/ai/v1", MODEL)).toBe(
      `https://api.cloudflare.com/client/v4/accounts/A/ai/run/${MODEL}`,
    );
    expect(cloudflareRunUrl("https://api.cloudflare.com/client/v4/accounts/A/ai/run/", MODEL)).toBe(
      `https://api.cloudflare.com/client/v4/accounts/A/ai/run/${MODEL}`,
    );
  });

  test("posts base64 JSON to /ai/run and normalises the result", async () => {
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    let seenHeaders: Record<string, string> = {};
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seenUrl = String(url);
      seenBody = JSON.parse(String(init?.body));
      seenHeaders = init?.headers as Record<string, string>;
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            text: " hello world ",
            word_count: 2,
            transcription_info: { language: "en", duration: 1.5 },
            segments: [{ start: 0, end: 1.5, text: "hello world" }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const provider = new CloudflareWorkersAiAudioProvider();
    const response = await provider.transcribe({
      route: route(),
      formData: new FormData(),
      file: new File(["abc"], "a.wav", { type: "audio/wav" }),
      signal: undefined,
      request: {
        model: "logical",
        language: "en-US",
        prompt: "Murmur",
        response_format: "json",
        timestamp_granularities: [],
        include: [],
        stream: false,
      },
    });
    expect(seenUrl).toBe(`https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/${MODEL}`);
    expect(seenBody.audio).toBe(Buffer.from("abc").toString("base64"));
    expect(seenBody.task).toBe("transcribe");
    expect(seenBody.language).toBe("en");
    expect(seenBody.initial_prompt).toBe("Murmur");
    expect(seenHeaders["Authorization"]).toBe("Bearer cf-key");
    expect(response.status).toBe(200);
    expect(await new Response(response.body).json()).toEqual({ text: "hello world" });
  });

  test("verbose_json carries language, duration and segments", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: {
            text: "hi",
            transcription_info: { language: "en", duration: 2 },
            segments: [{ text: "hi" }],
          },
        }),
      )) as unknown as typeof fetch;
    const response = await new CloudflareWorkersAiAudioProvider().transcribe({
      route: route(),
      formData: new FormData(),
      file: new File(["x"], "a.wav"),
      signal: undefined,
      request: {
        model: "logical",
        response_format: "verbose_json",
        timestamp_granularities: [],
        include: [],
        stream: false,
      },
    });
    expect(await new Response(response.body).json()).toEqual({
      text: "hi",
      language: "en",
      duration: 2,
      segments: [{ text: "hi" }],
    });
  });

  test("429 becomes a retryable upstream error carrying the rate-limit headers", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ success: false, errors: [{ code: 3036, message: "neurons" }] }),
        {
          status: 429,
          headers: { "retry-after": "42" },
        },
      )) as unknown as typeof fetch;
    let caught: unknown;
    try {
      await new CloudflareWorkersAiAudioProvider().transcribe({
        route: route(),
        formData: new FormData(),
        file: new File(["x"], "a.wav"),
        signal: undefined,
        request: {
          model: "logical",
          response_format: "json",
          timestamp_granularities: [],
          include: [],
          stream: false,
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AudioProviderUpstreamError);
    const e = caught as AudioProviderUpstreamError;
    expect(e.statusCode).toBe(429);
    expect(e.retryable).toBe(true);
    expect(e.rateLimitHeaders?.retryAfter).toBe("42");
  });

  test("success:false with 200 is surfaced as a retryable 502", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ success: false, errors: [{ message: "bad" }] }),
      )) as unknown as typeof fetch;
    let caught: unknown;
    try {
      await new CloudflareWorkersAiAudioProvider().transcribe({
        route: route(),
        formData: new FormData(),
        file: new File(["x"], "a.wav"),
        signal: undefined,
        request: {
          model: "logical",
          response_format: "json",
          timestamp_granularities: [],
          include: [],
          stream: false,
        },
      });
    } catch (err) {
      caught = err;
    }
    expect((caught as AudioProviderUpstreamError).statusCode).toBe(502);
  });

  test("rejects streaming, srt and missing files as capability errors", async () => {
    const provider = new CloudflareWorkersAiAudioProvider();
    const base = {
      route: route(),
      formData: new FormData(),
      file: new File(["x"], "a.wav"),
      signal: undefined,
    };
    await expect(
      provider.transcribe({
        ...base,
        request: {
          model: "l",
          response_format: "json",
          timestamp_granularities: [],
          include: [],
          stream: true,
        },
      }),
    ).rejects.toBeInstanceOf(AudioProviderCapabilityError);
    await expect(
      provider.transcribe({
        ...base,
        request: {
          model: "l",
          response_format: "srt",
          timestamp_granularities: [],
          include: [],
          stream: false,
        },
      }),
    ).rejects.toBeInstanceOf(AudioProviderCapabilityError);
    await expect(
      provider.transcribe({
        ...base,
        file: undefined,
        request: {
          model: "l",
          response_format: "json",
          timestamp_granularities: [],
          include: [],
          stream: false,
        },
      }),
    ).rejects.toBeInstanceOf(AudioProviderCapabilityError);
  });

  test("parseCloudflareResult accepts bare and wrapped shapes", () => {
    expect(parseCloudflareResult('{"result":{"text":"a"},"success":true}')?.text).toBe("a");
    expect(parseCloudflareResult('{"text":"b"}')?.text).toBe("b");
    expect(parseCloudflareResult("nope")).toBeUndefined();
    expect(parseCloudflareResult('{"success":false}')).toBeUndefined();
  });
});

function route(): ResolvedAudioRoute {
  return {
    sourceLogicalModel: "logical",
    provider: "cf-audio",
    model: MODEL,
    format: "cloudflare_workers_ai",
    baseUrl: undefined,
    apiKey: "cf-key",
    apiKeyEnvVar: "CF_AUDIO_API_KEY",
    timeoutSeconds: 5,
    cooldownSeconds: 0,
    languageDefault: undefined,
    responseFormatDefault: undefined,
    capabilities: {
      streaming: false,
      text: true,
      verbose_json: true,
      srt: false,
      vtt: true,
      timestamps: false,
      url_input: false,
    },
  };
}
