/**
 * Lightweight context-usage estimate for OpenCode compaction and the route
 * skip. No vocab, no BPE merges, no network token-count API.
 *
 * o200k_base rates measured earlier (tiktoken is not installed on the Dell
 * and is not used on the request path):
 *   English prose ~4.5 chars/token  (chars/4 is slightly HIGH)
 *   TypeScript/code ~2.6 chars/token (chars/4 is ~0.65x, too LOW)
 *   JSON punctuation ~1.56 chars/token (chars/4 is ~0.39x, too LOW)
 *   CJK ~1.3 chars/token
 *
 * One walk classifies UTF-16 code units into ASCII letter/whitespace, digit,
 * symbol, and non-ASCII. Letter/space stays at the prose rate (4.5). Digits
 * use 2 chars/token. Symbols use 1.4 chars/token (HIGH vs the 1.56 JSON
 * measurement). Non-ASCII uses 1.25 chars/token (HIGH vs CJK 1.3).
 * When symbols are at least 12% of the payload (code and JSON, not prose),
 * the text estimate is scaled by 1.4 so code lands a bit under 2.6
 * chars/token and JSON a bit under 1.56 — slightly HIGH token counts, so
 * OpenCode compacts early rather than late.
 *
 * Overhead is a handful of integer adds (OpenAI cookbook gpt-4o floor):
 * 3 tokens per message, 3 for the primed assistant reply, 7+12 per tool.
 * promptTokens is text + overhead only. The 25000 xhigh reserve is still
 * counted on reasoningReserveTokens (explicit, model suffix, or the
 * gpt-6.1-sol default, one per assistant turn still in the body) but it is
 * not added to promptTokens. OpenCode treats usage.prompt_tokens as the
 * whole history and ignores usage.estimated, so a per-turn reserve compacts
 * a thread that is not full and can push the next call over the route skip.
 * The current turn's reserve stays on Prism completion_tokens. Nothing
 * outside the body (and not rememberedChars) is added.
 */

import { isObject } from "../shared/utils.ts";

/** Denominator shared by the integer class rates. */
const RATE_DENOM = 630;
/** 4.5 chars/token. */
const LETTER_NUM = 140;
/** 2 chars/token. */
const DIGIT_NUM = 315;
/** 1.4 chars/token — high vs measured JSON punctuation ~1.56. */
const SYMBOL_NUM = 450;
/** 1.25 chars/token — high vs measured CJK ~1.3. */
const OTHER_NUM = 504;

/** Symbol share at or above this (percent) is treated as code/JSON. */
const CODE_JSON_SYMBOL_PERCENT = 12;
/** 1.4x, applied only to symbol-dense text. */
const CODE_JSON_SCALE_NUM = 14;
const CODE_JSON_SCALE_DEN = 10;

export const MESSAGE_OVERHEAD_TOKENS = 3;
export const REPLY_PRIME_TOKENS = 3;
/** Cookbook gpt-4o function floor: func_init 7 + func_end 12. */
export const TOOL_OVERHEAD_TOKENS = 19;
export const XHIGH_REASONING_RESERVE_PER_TURN = 25_000;

const XHIGH_DEFAULT_MODELS = new Set(["gpt-6.1-sol"]);
const EFFORT_SUFFIXES = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface ContextUsageEstimate {
  /** Text + message/tool overhead. The xhigh per-turn reserve is not included. */
  promptTokens: number;
  textTokens: number;
  overheadTokens: number;
  messageCount: number;
  toolCount: number;
  reasoningReserveTokens: number;
  assistantTurnsReserved: number;
  xhigh: boolean;
  chars: number;
  hasPayload: boolean;
}

export function estimateTokensFromText(text: string): number {
  let letters = 0;
  let digits = 0;
  let symbols = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      if (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 32 ||
        code === 9 ||
        code === 10 ||
        code === 13
      ) {
        letters += 1;
      } else if (code >= 48 && code <= 57) {
        digits += 1;
      } else {
        symbols += 1;
      }
      continue;
    }
    // One non-ASCII character. A surrogate pair is a single code point.
    other += 1;
    if (code >= 0xd800 && code <= 0xdbff) i += 1;
  }
  const total = letters + digits + symbols + other;
  if (total === 0) return 0;
  let tokens = Math.ceil((letters * LETTER_NUM + digits * DIGIT_NUM + symbols * SYMBOL_NUM + other * OTHER_NUM) / RATE_DENOM);
  if (symbols * 100 >= total * CODE_JSON_SYMBOL_PERCENT) {
    tokens = Math.ceil((tokens * CODE_JSON_SCALE_NUM) / CODE_JSON_SCALE_DEN);
  }
  return tokens;
}

/**
 * Full-body context estimate. `promptTokens` is what the route skip and the
 * Prism `usage.prompt_tokens` field both report. It is text + overhead only:
 * the xhigh per-assistant reserve is reported separately and must not be
 * folded in. Extra request keys (`stream`, `temperature`) are ignored so the
 * route's parsed body and the provider args stay on the same number.
 */
export function estimateContextUsage(input: unknown): ContextUsageEstimate {
  const empty: ContextUsageEstimate = {
    promptTokens: 0,
    textTokens: 0,
    overheadTokens: 0,
    messageCount: 0,
    toolCount: 0,
    reasoningReserveTokens: 0,
    assistantTurnsReserved: 0,
    xhigh: false,
    chars: 0,
    hasPayload: false,
  };
  if (!isObject(input)) return empty;
  const payload = canonicalContextPayload(input);
  if (!payload.hasPayload) return empty;

  const encoded = JSON.stringify(payload.body);
  const textTokens = estimateTokensFromText(encoded);
  const items = transcriptItems(input);
  const messageCount = items.length;
  const toolCount = Array.isArray(input["tools"]) ? input["tools"].length : 0;
  const overheadTokens = messageCount * MESSAGE_OVERHEAD_TOKENS + REPLY_PRIME_TOKENS + toolCount * TOOL_OVERHEAD_TOKENS;
  const xhigh = requestUsesXHigh(input);
  const assistantTurnsReserved = xhigh ? countAssistantTurns(items) : 0;
  const reasoningReserveTokens = assistantTurnsReserved * XHIGH_REASONING_RESERVE_PER_TURN;
  // Do not add reasoningReserveTokens. OpenCode uses prompt_tokens as the whole history.
  const promptTokens = textTokens + overheadTokens;
  return {
    promptTokens,
    textTokens,
    overheadTokens,
    messageCount,
    toolCount,
    reasoningReserveTokens,
    assistantTurnsReserved,
    xhigh,
    chars: encoded.length,
    hasPayload: true,
  };
}

export function estimateRequestTokens(input: unknown): number | undefined {
  const estimate = estimateContextUsage(input);
  if (!estimate.hasPayload) return undefined;
  return Math.max(1, estimate.promptTokens);
}

function canonicalContextPayload(input: Record<string, unknown>): {
  hasPayload: boolean;
  body: Record<string, unknown>;
} {
  const body: Record<string, unknown> = {};
  let hasPayload = false;
  if (typeof input["model"] === "string") {
    body["model"] = input["model"];
    hasPayload = true;
  }
  if (input["messages"] !== undefined) {
    body["messages"] = input["messages"];
    hasPayload = true;
  }
  if (input["input"] !== undefined) {
    body["input"] = input["input"];
    hasPayload = true;
  }
  if (input["instructions"] !== undefined) {
    body["instructions"] = input["instructions"];
    hasPayload = true;
  }
  if (input["system"] !== undefined) {
    body["system"] = input["system"];
    hasPayload = true;
  }
  if (input["tools"] !== undefined) {
    body["tools"] = input["tools"];
    hasPayload = true;
  }
  if (input["tool_choice"] !== undefined) {
    body["tool_choice"] = input["tool_choice"];
    hasPayload = true;
  }
  return { hasPayload, body };
}

function transcriptItems(input: Record<string, unknown>): unknown[] {
  if (Array.isArray(input["messages"])) return input["messages"];
  if (Array.isArray(input["input"])) return input["input"];
  if (typeof input["input"] === "string") return [input["input"]];
  return [];
}

function countAssistantTurns(items: unknown[]): number {
  let count = 0;
  for (const item of items) {
    if (!isObject(item)) continue;
    if (item["role"] === "assistant") count += 1;
  }
  return count;
}

function requestUsesXHigh(input: Record<string, unknown>): boolean {
  const effort = explicitEffort(input);
  if (effort === "xhigh") return true;
  if (effort !== undefined) return false;
  const model = typeof input["model"] === "string" ? input["model"] : "";
  return XHIGH_DEFAULT_MODELS.has(model);
}

function explicitEffort(input: Record<string, unknown>): string | undefined {
  if (typeof input["reasoning_effort"] === "string" && input["reasoning_effort"].trim() !== "") {
    return input["reasoning_effort"].trim().toLowerCase();
  }
  if (isObject(input["reasoning"]) && typeof input["reasoning"]["effort"] === "string") {
    const effort = input["reasoning"]["effort"].trim().toLowerCase();
    if (effort !== "") return effort;
  }
  const model = typeof input["model"] === "string" ? input["model"] : "";
  const dash = model.lastIndexOf("-");
  if (dash > 0) {
    const suffix = model.slice(dash + 1).toLowerCase();
    if (EFFORT_SUFFIXES.has(suffix)) return suffix;
  }
  return undefined;
}
