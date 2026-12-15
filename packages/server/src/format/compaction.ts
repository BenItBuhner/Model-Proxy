/**
 * Remote context compaction for Responses clients (Codex "remote compaction
 * v2" and the `/v1/responses/compact` endpoint).
 *
 * Native Responses routes (OpenAI, the ChatGPT/Codex backend) compact
 * server-side: the request carries a `compaction_trigger` input item and the
 * reply carries a `compaction` output item whose `encrypted_content` only that
 * backend can read. Every other route is emulated here: the model is asked
 * for a hand-off summary and the summary travels back to the client inside a
 * `compaction` item the proxy can read again on later turns. That item is the
 * client's own conversation, base64-wrapped so clients store it opaquely like
 * the real thing; it is not encrypted.
 */

import { isObject } from "../shared/utils.ts";

/** Marks `encrypted_content` the proxy produced (and can expand again). */
export const PROXY_COMPACTION_PREFIX = "mpx-compaction.v1.";

/** Instruction used when the proxy, not the upstream, performs a compaction. */
export const COMPACTION_PROMPT = [
  "Context checkpoint: the conversation above is about to be replaced by a summary.",
  "Write the hand-off summary another assistant will use to continue this exact task without the original transcript.",
  "Include, concisely and in this order:",
  "1. The user's goal and any constraints, preferences or instructions that still apply.",
  "2. What has been done so far, with the decisions made and why.",
  "3. Current state: files, paths, commands, identifiers, errors and values that later steps depend on (quote them exactly).",
  "4. What remains, as concrete next steps.",
  "Do not call tools. Reply with the summary only.",
].join("\n");

const SUMMARY_PREAMBLE =
  "Summary of the earlier part of this conversation (it was compacted to save context):";

const FOREIGN_COMPACTION_NOTE =
  "[An earlier part of this conversation was compacted by a different model provider; that summary can only be read by the provider that wrote it and is not available here.]";

export function encodeProxyCompaction(summary: string): string {
  const payload = JSON.stringify({ v: 1, summary });
  return PROXY_COMPACTION_PREFIX + Buffer.from(payload, "utf8").toString("base64url");
}

/** The summary inside a proxy-produced compaction, or undefined for anything else. */
export function decodeProxyCompaction(encrypted: unknown): string | undefined {
  if (typeof encrypted !== "string" || !encrypted.startsWith(PROXY_COMPACTION_PREFIX)) {
    return undefined;
  }
  try {
    const raw = Buffer.from(encrypted.slice(PROXY_COMPACTION_PREFIX.length), "base64url");
    const parsed: unknown = JSON.parse(raw.toString("utf8"));
    if (isObject(parsed) && typeof parsed["summary"] === "string") return parsed["summary"];
  } catch {
    // fall through
  }
  return undefined;
}

function isCompactionItem(item: unknown): item is Record<string, unknown> {
  return isObject(item) && (item["type"] === "compaction" || item["type"] === "compaction_summary");
}

export function isCompactionTriggerItem(item: unknown): boolean {
  return isObject(item) && item["type"] === "compaction_trigger";
}

/** True when a Responses request asks for a compaction (Codex remote compaction v2). */
export function hasCompactionTrigger(request: Record<string, unknown>): boolean {
  const input = request["input"];
  return Array.isArray(input) && input.some(isCompactionTriggerItem);
}

/**
 * Text a translated (non-Responses) route sees in place of a compaction item.
 * Proxy summaries expand to their text; another provider's ciphertext cannot
 * be read, so it becomes a short note instead of opaque bytes.
 */
export function compactionItemText(item: Record<string, unknown>): string {
  const summary = decodeProxyCompaction(item["encrypted_content"]);
  if (summary !== undefined) return `${SUMMARY_PREAMBLE}\n\n${summary}`;
  return FOREIGN_COMPACTION_NOTE;
}

/**
 * Native Responses routes get the real compaction items untouched, but a
 * proxy-produced item would be rejected there (the backend cannot decrypt
 * it): replace those with the summary as an ordinary user message.
 */
export function expandProxyCompactionsForNative(
  request: Record<string, unknown>,
): Record<string, unknown> {
  const input = request["input"];
  if (!Array.isArray(input)) return request;
  let changed = false;
  const next = input.map((item) => {
    if (!isCompactionItem(item)) return item;
    const summary = decodeProxyCompaction(item["encrypted_content"]);
    if (summary === undefined) return item;
    changed = true;
    return {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: `${SUMMARY_PREAMBLE}\n\n${summary}` }],
    };
  });
  return changed ? { ...request, input: next } : request;
}

function outputText(output: unknown[]): string {
  const parts: string[] = [];
  for (const item of output) {
    if (!isObject(item) || item["type"] !== "message") continue;
    const content = item["content"];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isObject(part) && typeof part["text"] === "string") parts.push(part["text"]);
    }
  }
  return parts.join("").trim();
}

export class EmptyCompactionError extends Error {
  constructor() {
    super("the model returned no summary for the compaction request");
    this.name = "EmptyCompactionError";
  }
}

/**
 * Turn an emulated compaction turn (the model's summary as an ordinary
 * message) into the shape a native backend returns: one `compaction` item.
 */
export function toCompactionResponse(response: Record<string, unknown>): Record<string, unknown> {
  const output = Array.isArray(response["output"]) ? response["output"] : [];
  const summary = outputText(output);
  if (summary.length === 0) throw new EmptyCompactionError();
  const item = {
    type: "compaction",
    id: `cmp_${crypto.randomUUID().replace(/-/g, "")}`,
    encrypted_content: encodeProxyCompaction(summary),
  };
  return { ...response, status: "completed", output: [item], output_text: "" };
}

/** SSE frames for a finished compaction, in the order Codex consumes them. */
export function compactionResponseToSse(response: Record<string, unknown>): string[] {
  const output = Array.isArray(response["output"]) ? response["output"] : [];
  const item = output[0];
  let seq = 0;
  const frame = (type: string, body: Record<string, unknown>): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...body })}\n\n`;
  const inProgress = { ...response, status: "in_progress", output: [] };
  return [
    frame("response.created", { response: inProgress }),
    frame("response.in_progress", { response: inProgress }),
    frame("response.output_item.added", { output_index: 0, item }),
    frame("response.output_item.done", { output_index: 0, item }),
    frame("response.completed", { response }),
  ];
}

/** Rough per-item budget for user turns `/v1/responses/compact` keeps verbatim. */
const RETAINED_USER_CHARS = 64_000;

/**
 * `/v1/responses/compact` output for an emulated compaction: the most recent
 * user messages (bounded) followed by the compaction item, which is what the
 * native endpoint returns as the replacement history.
 */
export function compactEndpointOutput(
  request: Record<string, unknown>,
  compactionItem: Record<string, unknown>,
): unknown[] {
  const input = Array.isArray(request["input"]) ? request["input"] : [];
  const users: unknown[] = [];
  let budget = RETAINED_USER_CHARS;
  for (let i = input.length - 1; i >= 0 && budget > 0; i--) {
    const item = input[i];
    if (!isObject(item) || item["role"] !== "user") continue;
    if (item["type"] !== undefined && item["type"] !== "message") continue;
    const size = JSON.stringify(item).length;
    if (size > budget) break;
    budget -= size;
    users.unshift(item);
  }
  return [...users, compactionItem];
}
