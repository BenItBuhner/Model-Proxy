/**
 * OpenAI chat `messages[]` -> Prism `response_with_tools_start` input items.
 *
 * Prism accepts Responses-style items. Prior client tool activity is replayed
 * as TEXT (an assistant note describing the requested calls, and user
 * messages carrying the results) rather than as native `function_call` /
 * `function_call_output` items: Prism validates native items against its own
 * sandbox tool set, and the text form is the shape proven live by the
 * reference shim.
 */

import { createHash } from "node:crypto";

import { parseToolArguments } from "./client-tools.ts";

export interface PrismInputTextPart {
  type: "input_text";
  text: string;
}

export interface PrismInputMessage {
  type: "message";
  role: "system" | "user" | "assistant";
  content: PrismInputTextPart[];
}

export type PrismInputItem = PrismInputMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Flatten OpenAI message content (string or parts) into plain text. */
export function contentToText(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
        continue;
      }
      if (!isRecord(part)) continue;
      const type = part["type"];
      if (
        typeof part["text"] === "string" &&
        (type === undefined || type === "text" || type === "input_text" || type === "output_text")
      ) {
        parts.push(part["text"]);
      } else if (type === "image_url" || type === "input_image" || type === "image") {
        parts.push("[image content omitted: this route is text-only]");
      } else if (typeof part["text"] === "string") {
        parts.push(part["text"]);
      }
    }
    return parts.join("");
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

export function textMessage(role: PrismInputMessage["role"], text: string): PrismInputMessage {
  return { type: "message", role, content: [{ type: "input_text", text }] };
}

// Lean transcripts (speed, 2026-09-18): the agent-loop explanation is spelled
// out on the FIRST assistant tool-call block and the FIRST tool-result block
// only; every later block uses a compact label. On a fresh conversation the
// whole history travels inside one user item every turn, so repeating ~330
// chars of boilerplate per round scaled linearly with session length (a
// 30-round OpenCode session re-sent ~10k chars of it on every request).
const ASSISTANT_TOOL_CALLS_NOTE_FULL =
  "[Previous assistant turn requested client tool calls. The client executed them locally; " +
  'their results follow as user messages labeled "Tool result for <id>". Continue the agent loop: ' +
  "request more client tools if needed, or give the final answer.]";
const ASSISTANT_TOOL_CALLS_NOTE_COMPACT = "[Requested client tool calls; results follow.]";
const TOOL_RESULT_TRAILER_FULL =
  "(The client already executed this tool. Continue: next client tool request or final answer.)";

function describeAssistantToolCalls(message: Record<string, unknown>, verbose: boolean): string {
  const text = contentToText(message["content"]);
  const rawCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  const calls = rawCalls.flatMap((raw) => {
    if (!isRecord(raw)) return [];
    const fn = isRecord(raw["function"]) ? raw["function"] : {};
    const name =
      typeof fn["name"] === "string"
        ? fn["name"]
        : typeof raw["name"] === "string"
          ? raw["name"]
          : "";
    const id =
      typeof raw["id"] === "string"
        ? raw["id"]
        : typeof raw["call_id"] === "string"
          ? raw["call_id"]
          : "";
    return [{ id, name, arguments: parseToolArguments(fn["arguments"] ?? raw["arguments"]) }];
  });
  const lines: string[] = [];
  if (text.trim().length > 0) lines.push(text);
  lines.push(
    verbose ? ASSISTANT_TOOL_CALLS_NOTE_FULL : ASSISTANT_TOOL_CALLS_NOTE_COMPACT,
    JSON.stringify({ tool_calls: calls, content: null }),
  );
  return lines.join("\n");
}

function describeToolResult(message: Record<string, unknown>, verbose: boolean): string {
  const callId =
    typeof message["tool_call_id"] === "string"
      ? message["tool_call_id"]
      : typeof message["call_id"] === "string"
        ? message["call_id"]
        : typeof message["id"] === "string"
          ? message["id"]
          : "";
  const name = typeof message["name"] === "string" ? message["name"] : "";
  const output = contentToText(message["content"]);
  const label =
    name.length > 0 ? `[Tool result for ${callId} / ${name}]` : `[Tool result for ${callId}]`;
  return verbose ? `${label}\n${output}\n${TOOL_RESULT_TRAILER_FULL}` : `${label}\n${output}`;
}

/**
 * Map OpenAI chat messages to Prism input items. Tool history is rendered as
 * text (see module doc). Unknown roles fall back to `user`.
 */
export function mapChatMessagesToPrismInput(messages: unknown[]): PrismInputItem[] {
  const items: PrismInputItem[] = [];
  const toolResultItems = new WeakSet<PrismInputItem>();
  let explainedToolCalls = false;
  let explainedToolResult = false;
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    const role = typeof raw["role"] === "string" ? raw["role"] : "user";

    if (role === "tool" || role === "function" || raw["type"] === "function_call_output") {
      // Consecutive tool results share ONE user item: live Sol/Terra turns
      // only saw the last of several back-to-back user items, dropping the
      // earlier tool results from the model's view.
      const previous = items[items.length - 1];
      const text = describeToolResult(raw, !explainedToolResult);
      explainedToolResult = true;
      if (previous !== undefined && previous.role === "user" && toolResultItems.has(previous)) {
        previous.content[0]!.text += `\n\n${text}`;
      } else {
        const item = textMessage("user", text);
        toolResultItems.add(item);
        items.push(item);
      }
      continue;
    }
    if (role === "assistant") {
      const toolCalls = raw["tool_calls"];
      if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        items.push(textMessage("assistant", describeAssistantToolCalls(raw, !explainedToolCalls)));
        explainedToolCalls = true;
      } else {
        items.push(textMessage("assistant", contentToText(raw["content"])));
      }
      continue;
    }
    if (role === "system" || role === "developer") {
      items.push(textMessage("system", contentToText(raw["content"])));
      continue;
    }
    items.push(textMessage("user", contentToText(raw["content"])));
  }
  return items;
}

// ── Fresh-conversation collapse ─────────────────────────────────────────
//
// Live probe 2026-09-18 (gpt-5.6-sol via :9876, fresh conversation each):
//   system + user                     → system honoured
//   user / assistant / user           → earlier user DROPPED
//   user / user                       → earlier user DROPPED
//   system / user / assistant / user  → system kept, earlier user DROPPED
// Prism `response_with_tools_start` without a `conversation_id` keeps the
// system items and the LAST user item only. Multi-item "history replay"
// therefore never reached the model: the OBJECTIVE and every tool result
// vanished, and the model fell back to its own notebook/sandbox persona.
//
// Fix: on a fresh conversation, render the whole non-system history into ONE
// user item (a labelled transcript ending with the message to answer) and
// merge system items into ONE system item. Resumed conversations (Prism
// already holds the history) must NOT be collapsed — only the newest user
// item is meant to land there.

export const TRANSCRIPT_HEADER =
  "[FULL CONVERSATION TRANSCRIPT — replayed by the proxy]\n" +
  "Earlier turns are NOT otherwise visible to you; treat the transcript below as the complete, authoritative " +
  'history of this conversation. Blocks marked "Tool result" were produced by the client\'s own tools. ' +
  "Respond ONLY to the FINAL message, continuing exactly where the conversation left off, and keep the " +
  "user's original objective.";

export const TRANSCRIPT_FINAL_MARKER = "=== FINAL MESSAGE (respond to this) ===";

function roleMarker(role: PrismInputMessage["role"]): string {
  return `=== ${role} ===`;
}

/**
 * Collapse mapped items into the shape Prism actually reads on a fresh
 * conversation: `[system?, user]`.
 *
 * - System items are merged (in order) into a single system item.
 * - When there is at most one non-system item it is passed through unchanged
 *   (single-turn requests keep their natural prompt).
 * - Otherwise every non-system item becomes a labelled block in one user
 *   transcript; the last item is marked as the message to answer. Assistant
 *   text and tool results (already rendered as user text by
 *   `mapChatMessagesToPrismInput`) are preserved verbatim and in order.
 */
export function collapseForFreshConversation(items: PrismInputItem[]): PrismInputItem[] {
  const systems = items.filter((item) => item.role === "system");
  const rest = items.filter((item) => item.role !== "system");
  const out: PrismInputItem[] = [];
  if (systems.length === 1) {
    out.push(systems[0]!);
  } else if (systems.length > 1) {
    out.push(
      textMessage("system", systems.map((item) => item.content[0]?.text ?? "").join("\n\n")),
    );
  }
  if (rest.length === 0) return out;
  if (rest.length === 1) {
    out.push(rest[0]!);
    return out;
  }
  const blocks: string[] = [TRANSCRIPT_HEADER, ""];
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i]!;
    const text = item.content[0]?.text ?? "";
    const last = i === rest.length - 1;
    blocks.push(
      last ? `${TRANSCRIPT_FINAL_MARKER}\n${roleMarker(item.role)}` : roleMarker(item.role),
    );
    blocks.push(text.length > 0 ? text : "(empty)");
    blocks.push("");
  }
  out.push(textMessage("user", blocks.join("\n").trimEnd()));
  return out;
}

// ── Resumed-conversation delta ──────────────────────────────────────────
//
// When the proxy resumes the SAME Prism conversation (conversation_id +
// previous_response_id + codex_listen_snapshot from the previous turn), Prism
// already holds everything up to and including the assistant reply it
// produced. Only the messages the client appended AFTER that reply must
// travel: the `role:tool` results for the tool_calls we emitted, and any new
// user text. Like a fresh conversation, a resumed turn reads ONE new user
// item, so several new messages are rendered into one labelled block.

export const RESUME_DELTA_HEADER =
  "[NEW MESSAGES since your previous reply — same conversation, continue it]\n" +
  'Blocks marked "Tool result" are the outputs of the client tool calls you requested in your previous ' +
  "reply. Keep the user's original objective; respond ONLY to the final message below.";

export const RESUME_DELTA_FINAL_MARKER = "=== FINAL MESSAGE (respond to this) ===";

/**
 * Index of the assistant message that carries `toolCallId` in its
 * `tool_calls[]`, or -1.
 */
export function indexOfAssistantToolCall(messages: unknown[], toolCallId: string): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messages[i];
    if (!isRecord(raw) || raw["role"] !== "assistant") continue;
    const calls = Array.isArray(raw["tool_calls"]) ? raw["tool_calls"] : [];
    for (const call of calls) {
      if (!isRecord(call)) continue;
      const id =
        typeof call["id"] === "string"
          ? call["id"]
          : typeof call["call_id"] === "string"
            ? call["call_id"]
            : "";
      if (id === toolCallId) return i;
    }
  }
  return -1;
}

/** `tool_call_id`s of every `role:tool` / `function` message, newest first. */
export function toolResultIdsNewestFirst(messages: unknown[]): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = messages[i];
    if (!isRecord(raw)) continue;
    if (raw["role"] !== "tool" && raw["role"] !== "function") continue;
    const id =
      typeof raw["tool_call_id"] === "string"
        ? raw["tool_call_id"]
        : typeof raw["call_id"] === "string"
          ? raw["call_id"]
          : "";
    if (id.length > 0) out.push(id);
  }
  return out;
}

/** Stable fingerprint of a final assistant reply (for resuming plain chat turns). */
export function assistantContentFingerprint(content: unknown): string | undefined {
  const text = contentToText(content).trim();
  if (text.length < 8) return undefined;
  return `${text.length}:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
}

/**
 * Index of the newest assistant message WITHOUT tool_calls that is not the
 * final message, or -1. Used to find "our previous final answer" in a chat
 * history so the messages after it can be sent as a resume delta.
 */
export function indexOfLastAssistantText(messages: unknown[]): number {
  for (let i = messages.length - 2; i >= 0; i -= 1) {
    const raw = messages[i];
    if (!isRecord(raw) || raw["role"] !== "assistant") continue;
    const calls = Array.isArray(raw["tool_calls"]) ? raw["tool_calls"] : [];
    if (calls.length > 0) return -1;
    return i;
  }
  return -1;
}

/**
 * Render the mapped delta items for a resumed turn: system items pass
 * through (merged), and all non-system items become ONE user item. A single
 * non-system item is passed through unchanged.
 */
export function collapseForResumedTurn(items: PrismInputItem[]): PrismInputItem[] {
  const systems = items.filter((item) => item.role === "system");
  const rest = items.filter((item) => item.role !== "system");
  const out: PrismInputItem[] = [];
  if (systems.length === 1) out.push(systems[0]!);
  else if (systems.length > 1)
    out.push(
      textMessage("system", systems.map((item) => item.content[0]?.text ?? "").join("\n\n")),
    );
  if (rest.length === 0) return out;
  if (rest.length === 1) {
    out.push(rest[0]!);
    return out;
  }
  const blocks: string[] = [RESUME_DELTA_HEADER, ""];
  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i]!;
    const text = item.content[0]?.text ?? "";
    const last = i === rest.length - 1;
    blocks.push(
      last ? `${RESUME_DELTA_FINAL_MARKER}\n${roleMarker(item.role)}` : roleMarker(item.role),
    );
    blocks.push(text.length > 0 ? text : "(empty)");
    blocks.push("");
  }
  out.push(textMessage("user", blocks.join("\n").trimEnd()));
  return out;
}

// ── Transport byte budget ───────────────────────────────────────────────
//
// Live finding 2026-09-18 (prism-agent journal, 24h, ~400 turns): every
// `response_with_tools_start` whose serialized input exceeded ~126k chars
// died inside crixet `codex_v2_restore_start` with a misleading
// `502: Failed to launch Codex in sandbox` (101/101 failures ≥126,515 chars;
// 0/358 below 125,246; 0/44 ever recovered via retry or re-provision). Long
// OpenCode sessions replayed in full crossed that line, and every retry layer
// then amplified the failure into a sandbox-provision storm. The proxy must
// therefore never emit a payload above the transport limit: this compactor
// trims the transcript to a byte budget while keeping the pieces continuity
// depends on — the system prompt(s), the FIRST non-system item (the user's
// OBJECTIVE) and the FINAL message — intact for as long as possible.

/** Default serialized-input budget (UTF-8 bytes) — see `PRISM_MAX_INPUT_BYTES`. */
export const DEFAULT_PRISM_MAX_INPUT_BYTES = 100_000;

const MIDDLE_BLOCK_CAP = 1_200;
const MIDDLE_BLOCK_TAIL = 300;
const MIDDLE_BLOCK_HARD_CAP = 400;
const MIDDLE_BLOCK_HARD_TAIL = 100;
/** Newest middle blocks that survive whole-block elision (recent tool loop). */
const MIN_RECENT_MIDDLE_BLOCKS = 4;
const FIRST_ITEM_CAP = 6_000;
const FIRST_ITEM_TAIL = 1_500;

const ELISION_NOTE = (chars: number): string =>
  `[… ${chars} chars elided by the proxy to fit the upstream transport limit …]`;
const DROPPED_BLOCKS_NOTE = (blocks: number): string =>
  `[… ${blocks} earlier conversation block(s) elided by the proxy to fit the upstream transport limit; ` +
  "the objective above and the most recent turns below are intact …]";

export function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function serializedInputBytes(items: PrismInputItem[]): number {
  return utf8Length(JSON.stringify(items));
}

/** Keep `head` + `tail` chars of `text` around an elision note (no-op when short). */
export function truncateMiddle(text: string, head: number, tail: number): string {
  if (text.length <= head + tail + 80) return text;
  const elided = text.length - head - tail;
  return `${text.slice(0, head)}\n${ELISION_NOTE(elided)}\n${text.slice(text.length - tail)}`;
}

function withText(item: PrismInputItem, text: string): PrismInputItem {
  return textMessage(item.role, text);
}

export interface CompactionReport {
  compacted: boolean;
  beforeBytes: number;
  afterBytes: number;
  truncatedBlocks: number;
  droppedBlocks: number;
}

/**
 * Trim `items` until `measure(items)` fits `budgetBytes`. `measure` should
 * serialize the items exactly as they will travel (collapsed or not) so the
 * budget applies to the real wire shape. Order of sacrifice:
 *
 *   1. middle blocks (everything between the first and the last non-system
 *      item) are capped, oldest first;
 *   2. the oldest middle blocks are dropped behind ONE placeholder, keeping
 *      the newest `MIN_RECENT_MIDDLE_BLOCKS` whole;
 *   3. the surviving middle blocks are capped harder;
 *   4. the first item (OBJECTIVE), then the final message, then the merged
 *      system text are head/tail-truncated as a last resort.
 *
 * Never throws; when even step 4 cannot fit the budget the smallest result
 * is returned and the report shows `afterBytes > budgetBytes`.
 */
export function compactItemsToBudget(
  items: PrismInputItem[],
  budgetBytes: number,
  measure: (items: PrismInputItem[]) => number = serializedInputBytes,
): { items: PrismInputItem[]; report: CompactionReport } {
  const beforeBytes = measure(items);
  const report: CompactionReport = {
    compacted: false,
    beforeBytes,
    afterBytes: beforeBytes,
    truncatedBlocks: 0,
    droppedBlocks: 0,
  };
  if (!(budgetBytes > 0) || beforeBytes <= budgetBytes) return { items, report };

  const systems = items.filter((item) => item.role === "system");
  let rest = items.filter((item) => item.role !== "system");
  const rebuild = (): PrismInputItem[] => [...systems, ...rest];
  const fits = (): boolean => {
    report.afterBytes = measure(rebuild());
    return report.afterBytes <= budgetBytes;
  };
  const textOf = (item: PrismInputItem): string => item.content[0]?.text ?? "";
  const capMiddle = (cap: number, tail: number): boolean => {
    for (let i = 1; i < rest.length - 1; i += 1) {
      const item = rest[i]!;
      const text = textOf(item);
      const next = truncateMiddle(text, cap - tail, tail);
      if (next !== text) {
        rest[i] = withText(item, next);
        report.truncatedBlocks += 1;
        if (fits()) return true;
      }
    }
    return fits();
  };

  report.compacted = true;
  // 1. cap middle blocks, oldest first
  if (capMiddle(MIDDLE_BLOCK_CAP, MIDDLE_BLOCK_TAIL)) return { items: rebuild(), report };
  // 2. drop oldest middle blocks behind one placeholder
  const middleCount = Math.max(0, rest.length - 2);
  if (middleCount > MIN_RECENT_MIDDLE_BLOCKS) {
    const first = rest[0]!;
    const last = rest[rest.length - 1]!;
    const middle = rest.slice(1, -1);
    let keep = middle.length;
    while (keep > MIN_RECENT_MIDDLE_BLOCKS) {
      keep = Math.max(MIN_RECENT_MIDDLE_BLOCKS, Math.floor(keep / 2));
      const dropped = middle.length - keep;
      rest = [
        first,
        textMessage("user", DROPPED_BLOCKS_NOTE(dropped)),
        ...middle.slice(middle.length - keep),
        last,
      ];
      report.droppedBlocks = dropped;
      if (fits()) return { items: rebuild(), report };
    }
  }
  // 3. harder cap on what is left in the middle (skip the placeholder note)
  if (capMiddle(MIDDLE_BLOCK_HARD_CAP, MIDDLE_BLOCK_HARD_TAIL)) return { items: rebuild(), report };
  // 4. last resort: objective (only when a separate final message exists),
  //    then the final message, then the system text. The final/system cuts
  //    are budget-aware: trim just enough (re-measured, since bytes ≠ chars)
  //    rather than to a fixed cap, so a single long message keeps as much
  //    of itself as the transport allows.
  const trimToFit = (original: string, apply: (text: string) => void): boolean => {
    // `keep` is the running number of chars retained; each pass subtracts the
    // remaining overshoot (plus note slack) and re-measures the real wire size.
    let keep = original.length;
    for (let k = 0; k < 6; k += 1) {
      const over = report.afterBytes - budgetBytes;
      if (over <= 0) return true;
      keep = Math.max(400, keep - over - 160);
      apply(truncateMiddle(original, Math.floor(keep * 0.7), Math.floor(keep * 0.3)));
      if (fits()) return true;
      if (keep === 400) break;
    }
    return fits();
  };
  if (rest.length > 1) {
    const first = rest[0]!;
    const cut = truncateMiddle(textOf(first), FIRST_ITEM_CAP - FIRST_ITEM_TAIL, FIRST_ITEM_TAIL);
    if (cut !== textOf(first)) {
      rest[0] = withText(first, cut);
      report.truncatedBlocks += 1;
      if (fits()) return { items: rebuild(), report };
    }
  }
  if (rest.length > 0) {
    const lastIdx = rest.length - 1;
    const original = textOf(rest[lastIdx]!);
    if (original.length > 2_000) {
      report.truncatedBlocks += 1;
      if (
        trimToFit(original, (t) => {
          rest[lastIdx] = withText(rest[lastIdx]!, t);
        })
      ) {
        return { items: rebuild(), report };
      }
    }
  }
  if (systems.length > 0) {
    const merged = systems.map(textOf).join("\n\n");
    if (merged.length > 2_000) {
      report.truncatedBlocks += 1;
      trimToFit(merged, (t) => {
        systems.splice(0, systems.length, textMessage("system", t));
      });
    }
  }
  fits();
  return { items: rebuild(), report };
}

/** Soft budget for re-anchoring the client system on a resumed Prism turn.
 * Leaves headroom for the carrier reminder, continuity ledger, and new delta
 * under the ~100 KB transport cliff (`DEFAULT_PRISM_MAX_INPUT_BYTES`). */
export const DEFAULT_RESUME_CLIENT_SYSTEM_CHARS = 60_000;
const RESUME_SYSTEM_HEAD = 45_000;
const RESUME_SYSTEM_TAIL = 8_000;

/**
 * Collect OpenAI `system` / `developer` message text from the client transcript.
 * Prism resume does NOT retain the original system (live prove 2026-09-18:
 * fresh client_tools ~48 KB wire, resume deltas ~5–16 KB with only the carrier
 * reminder). Re-anchor this text on every resume so OpenCode identity / env
 * instructions survive tool round-trips.
 */
export function extractClientSystemText(messages: unknown[]): string {
  const parts: string[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    const role = raw["role"];
    if (role !== "system" && role !== "developer") continue;
    const text = contentToText(raw["content"]).trim();
    if (text.length > 0) parts.push(text);
  }
  return parts.join("\n\n");
}

/**
 * Fit client system text for a resume delta: full when under budget, else
 * head+tail keep (OpenCode identity / environment / instructions usually live
 * near the head; a short tail preserves closing rules).
 */
export function fitClientSystemForResume(
  text: string,
  budgetChars: number = DEFAULT_RESUME_CLIENT_SYSTEM_CHARS,
): string {
  if (text.length === 0 || text.length <= budgetChars) return text;
  const head = Math.min(RESUME_SYSTEM_HEAD, Math.max(1_000, Math.floor(budgetChars * 0.75)));
  const tail = Math.min(RESUME_SYSTEM_TAIL, Math.max(500, budgetChars - head - 120));
  return truncateMiddle(text, head, tail);
}

/** True when the conversation already contains executed client tool results. */
export function messagesContainToolResults(messages: unknown[]): boolean {
  return messages.some(
    (raw) => isRecord(raw) && (raw["role"] === "tool" || raw["role"] === "function"),
  );
}
