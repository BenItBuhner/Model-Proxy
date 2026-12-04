import type { UsageSnapshot } from "./usage.ts";

export type StreamProtocol = "openai" | "anthropic";

export interface StreamUsageResult {
  usage: Partial<UsageSnapshot> | undefined;
  completionTokens: number | undefined;
  completionTokensEstimated: boolean;
  capturedText: string | undefined;
}

export class StreamUsageTracker {
  private bufferedLine = "";
  private capturedText = "";
  private lastUsage: Partial<UsageSnapshot> | undefined;

  constructor(
    private readonly protocol: StreamProtocol,
    private readonly options: { captureText: boolean; maxCapturedChars: number },
  ) {}

  ingest(chunk: string): void {
    if (this.options.captureText) {
      this.capturedText = appendCaptured(this.capturedText, chunk, this.options.maxCapturedChars);
    }

    this.bufferedLine += chunk;
    const lines = this.bufferedLine.split(/\r?\n/);
    this.bufferedLine = lines.pop() ?? "";
    for (const line of lines) this.ingestLine(line);
  }

  finish(): StreamUsageResult {
    if (this.bufferedLine.trim().length > 0) {
      this.ingestLine(this.bufferedLine);
      this.bufferedLine = "";
    }
    // Only the upstream provider's own usage is reported; when the stream
    // carried none, completion tokens are unknown (undefined), never estimated.
    return {
      usage: this.lastUsage,
      completionTokens: this.lastUsage?.completionTokens,
      completionTokensEstimated: false,
      capturedText: this.options.captureText ? this.capturedText : undefined,
    };
  }

  private ingestLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice("data:".length).trim();
    if (payload === "" || payload === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const event = parsed as Record<string, unknown>;
    const usageObj = extractEventUsage(event);
    if (usageObj === undefined) return;
    if (usageObj["estimated"] === true) return; // not real upstream usage
    this.lastUsage =
      this.protocol === "anthropic"
        ? anthropicUsage(usageObj, this.lastUsage)
        : openAIUsage(usageObj, this.lastUsage);
  }
}

/**
 * Usage lives at the top level for OpenAI chunks and Anthropic
 * `message_delta` events, but Anthropic `message_start` nests it inside
 * `message.usage` — and that is where `cache_read_input_tokens` is reported.
 */
function extractEventUsage(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const topLevel = event["usage"];
  if (typeof topLevel === "object" && topLevel !== null) {
    return topLevel as Record<string, unknown>;
  }
  const message = event["message"];
  if (typeof message === "object" && message !== null) {
    const nested = (message as Record<string, unknown>)["usage"];
    if (typeof nested === "object" && nested !== null) {
      return nested as Record<string, unknown>;
    }
  }
  return undefined;
}

function openAIUsage(
  usage: Record<string, unknown>,
  previous: Partial<UsageSnapshot> | undefined,
): Partial<UsageSnapshot> {
  // `prompt_tokens_details.cached_tokens` is the standard OpenAI field;
  // some OpenAI-compatible upstreams report Anthropic-style top-level
  // `cache_read_input_tokens` / `cache_creation_input_tokens` instead.
  const details = usage["prompt_tokens_details"];
  const detailsObj =
    typeof details === "object" && details !== null
      ? (details as Record<string, unknown>)
      : undefined;
  const cacheReadTokens =
    (detailsObj !== undefined ? numberField(detailsObj, "cached_tokens") : undefined) ??
    numberField(usage, "cache_read_input_tokens") ??
    previous?.cacheReadTokens;
  const cacheCreationTokens =
    numberField(usage, "cache_creation_input_tokens") ?? previous?.cacheCreationTokens;
  return {
    promptTokens: numberField(usage, "prompt_tokens") ?? previous?.promptTokens,
    completionTokens: numberField(usage, "completion_tokens") ?? previous?.completionTokens,
    totalTokens: numberField(usage, "total_tokens") ?? previous?.totalTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cachedTokens: cacheReadTokens,
  };
}

function anthropicUsage(
  usage: Record<string, unknown>,
  previous: Partial<UsageSnapshot> | undefined,
): Partial<UsageSnapshot> {
  const cacheReadTokens =
    numberField(usage, "cache_read_input_tokens") ?? previous?.cacheReadTokens;
  const cacheCreationTokens =
    numberField(usage, "cache_creation_input_tokens") ?? previous?.cacheCreationTokens;
  // Anthropic input_tokens excludes cache reads/writes; normalize to the full
  // prompt (OpenAI semantics) so totals and cost math stay consistent with the
  // non-streaming path in usage.ts.
  const previousInputTokens =
    previous?.promptTokens !== undefined
      ? previous.promptTokens -
        (previous.cacheReadTokens ?? 0) -
        (previous.cacheCreationTokens ?? 0)
      : undefined;
  const inputTokens = numberField(usage, "input_tokens") ?? previousInputTokens;
  const promptTokens =
    inputTokens === undefined
      ? undefined
      : inputTokens + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0);
  const completionTokens = numberField(usage, "output_tokens") ?? previous?.completionTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens:
      promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : previous?.totalTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cachedTokens: cacheReadTokens,
  };
}

function appendCaptured(existing: string, chunk: string, maxChars: number): string {
  const combined = existing + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(-maxChars);
}

function numberField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
