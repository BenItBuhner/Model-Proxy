/**
 * OpenAI Prism (GPT-6 Astra) provider.
 *
 * Prism has no API key: a signed-in browser tab running the inject worker
 * fulfils each Astra turn with its own session cookies. This adapter maps an
 * OpenAI chat request onto a Prism `response_with_tools_start` job, hands it
 * to the job broker, and turns the completed envelope back into an OpenAI
 * `chat.completion` (or a synthesized SSE stream).
 *
 * Client tools are proxied through the universal `__client_tool__` protocol
 * (see `client-tools.ts`): the model is taught the client's exact tool names,
 * only those names are ever returned as `tool_calls`, and invalid replies get
 * a bounded number of repair turns before the request fails closed.
 */

import { createLogger } from "../../observability/logger.ts";
import { substituteEnvVars } from "../../shared/utils.ts";
import { AbstractProvider, type OpenAICallArgs, type ProviderCallContext } from "../base.ts";
import { ProviderTimeoutError } from "../errors.ts";
import {
  buildClientToolResumeReminder,
  buildClientToolsContinuityLedger,
  toolChoiceReminderNote,
  buildClientToolSystemPrompt,
  buildRepairPrompt,
  classifyClientToolReply,
  CLIENT_TOOL_CMD,
  parseToolArguments,
  requestWantsClientTools,
  stringifyToolArguments,
  toolNamesFromTools,
  type ClientToolCall,
  type PrismFunctionCall,
  type ReplyClassification,
} from "./client-tools.ts";
import {
  extractAllFunctionCalls,
  extractAssistantText,
  extractReasoningSummary,
  interpretWorkerResult,
  PrismError,
  type InterpretedWorkerResult,
} from "./envelope.ts";
import { getPrismJobBroker, type PrismJob, type PrismJobEndpoints } from "./job-broker.ts";
import {
  assistantContentFingerprint,
  collapseForFreshConversation,
  collapseForResumedTurn,
  compactItemsToBudget,
  extractClientSystemText,
  fitClientSystemForResume,
  contentToText,
  DEFAULT_PRISM_MAX_INPUT_BYTES,
  indexOfAssistantToolCall,
  indexOfLastAssistantText,
  mapChatMessagesToPrismInput,
  messagesContainToolResults,
  serializedInputBytes,
  textMessage,
  toolResultIdsNewestFirst,
  type PrismInputItem,
} from "./message-mapping.ts";

const log = createLogger("provider.prism-astra");

export const DEFAULT_PRISM_BASE_URL = "https://prism.openai.com/api/llm";
export const DEFAULT_PRISM_REASONING_EFFORT = "medium";
/** Prism models removed from the allowlist; requests fail fast with a clear 400. */
export const PRISM_BLOCKED_MODELS: ReadonlySet<string> = new Set([
  "gpt-6.1-sol",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-astra",
]);

/** Efforts recognised as a `-<effort>` model id suffix (e.g. `gpt-6-astra-max`). */
export const PRISM_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type PrismReasoningEffort = (typeof PRISM_REASONING_EFFORTS)[number];

const DEFAULT_MAX_REPAIRS = 2;
/** Prism "please submit prompt again" resubmits per request. */
const MAX_TRANSIENT_RETRIES = 1;
/** Don't start a (repair) turn with less budget than this. */
const MIN_TURN_BUDGET_MS = 10_000;
/** Worker gives up slightly before the proxy so the failure is a clean worker error. */
const WORKER_DEADLINE_GRACE_MS = 3_000;
const SSE_CONTENT_PIECE_CHARS = 48;

export interface PrismTurnOptions {
  signal: AbortSignal | undefined;
  timeoutMs: number;
}

/** Pluggable transport: the default hands jobs to the browser-worker broker. */
export interface PrismTurnTransport {
  runTurn(job: PrismJob, options: PrismTurnOptions): Promise<unknown>;
  /** Live sandbox credentials captured from UI traffic, if any. */
  liveSandbox?(): { sandbox_url?: string; sandbox_token?: string };
  /** Id of the worker that fulfilled a job (ops visibility), if known. */
  workerForJob?(jobId: string): string | undefined;
}

export class WorkerJobTransport implements PrismTurnTransport {
  runTurn(job: PrismJob, options: PrismTurnOptions): Promise<unknown> {
    return getPrismJobBroker().enqueue(job, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  liveSandbox(): { sandbox_url?: string; sandbox_token?: string } {
    return getPrismJobBroker().getLiveSandbox();
  }

  workerForJob(jobId: string): string | undefined {
    return getPrismJobBroker().workerForJob(jobId);
  }
}

export interface PrismAstraProviderOptions {
  transport?: PrismTurnTransport;
  env?: Record<string, string | undefined>;
  maxRepairs?: number;
  /** Serialized-input byte budget per turn (overrides `PRISM_MAX_INPUT_BYTES`). */
  maxInputBytes?: number;
  /** Clock override for deterministic budget tests. */
  now?: () => number;
  /** Resume the same Prism conversation across turns (overrides `PRISM_RESUME`). */
  resume?: boolean;
  /** Client-system policy on resumed turns (overrides `PRISM_RESUME_SYSTEM`). */
  resumeSystem?: ResumeSystemMode;
  /** Continuity ledger on resumed turns (overrides `PRISM_RESUME_LEDGER`). */
  resumeLedger?: boolean;
}

/**
 * What happens to the CLIENT system prompt (OpenCode identity / env rules) on
 * a RESUMED Prism turn:
 *   - `once`   — sent on the fresh turn only; re-sent only when the client's
 *                system text CHANGED since it was anchored (fingerprint) or
 *                on a resumed repair turn (drift signal). Live prove
 *                2026-09-18: a registered Prism conversation retains the
 *                fresh-turn system across continues, so this is the default.
 *   - `always` — re-anchored on every resume (the 2026-09-18T21:00Z checkpoint
 *                behaviour; belt-and-braces, ~client-system bytes per turn).
 *   - `never`  — never re-sent on resume, even when it changed (pure once-only;
 *                experiment A — repair turns still get the carrier reminder).
 */
export type ResumeSystemMode = "once" | "always" | "never";
export const RESUME_SYSTEM_MODES: readonly ResumeSystemMode[] = ["once", "always", "never"];
export const DEFAULT_RESUME_SYSTEM_MODE: ResumeSystemMode = "once";
/**
 * Continuity ledger default. Live prove 2026-09-18 21:30–21:50Z (blind, Sol
 * 3 + 10 rounds, Terra 3 rounds): a registered Prism conversation retains the
 * OBJECTIVE and every prior tool result across continues, so re-stating them
 * each turn only made the resume delta grow with session length (2.8→4.0 KB
 * over 10 rounds vs a flat ~1.4 KB without). `PRISM_RESUME_LEDGER=1` re-enables it.
 */
export const DEFAULT_RESUME_LEDGER = false;

export function parseResumeSystemMode(value: unknown): ResumeSystemMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "hybrid") return "once";
  return (RESUME_SYSTEM_MODES as readonly string[]).includes(normalized)
    ? (normalized as ResumeSystemMode)
    : undefined;
}

function parseBooleanFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (/^(1|true|on|yes)$/.test(normalized)) return true;
  if (/^(0|false|off|no)$/.test(normalized)) return false;
  return undefined;
}

/** Per-request experiment knobs: `prism.resume_system` / `prism.resume_ledger` (or flat `prism_*`). */
function requestResumeOverrides(args: OpenAICallArgs): {
  system?: ResumeSystemMode;
  ledger?: boolean;
} {
  const prismMeta = isRecord(args["prism"]) ? args["prism"] : undefined;
  return {
    system:
      parseResumeSystemMode(args["prism_resume_system"]) ??
      parseResumeSystemMode(prismMeta?.["resume_system"]),
    ledger:
      parseBooleanFlag(args["prism_resume_ledger"]) ??
      parseBooleanFlag(prismMeta?.["resume_ledger"]),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip sandbox identity from listen snapshots returned to OpenAI clients. */
function redactListenSnapshotForClient(snapshot: unknown): unknown {
  if (!isRecord(snapshot)) return snapshot;
  const out: Record<string, unknown> = { ...snapshot };
  for (const key of ["sandbox_url", "sandbox_token", "workspace_path", "workspace_root"]) {
    if (key in out) delete out[key];
  }
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === "string" && (v.includes("crixet") || v.includes("codex_workspace"))) {
      delete out[k];
    }
  }
  return out;
}

function normalizeEffort(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** `gpt-6-astra-max` -> `{ model: "gpt-6-astra", effort: "max" }`. */
export function splitModelEffortSuffix(model: string): {
  model: string;
  effort: PrismReasoningEffort | undefined;
} {
  const idx = model.lastIndexOf("-");
  if (idx > 0) {
    const suffix = model.slice(idx + 1).toLowerCase();
    if ((PRISM_REASONING_EFFORTS as readonly string[]).includes(suffix)) {
      return { model: model.slice(0, idx), effort: suffix as PrismReasoningEffort };
    }
  }
  return { model, effort: undefined };
}

/**
 * Effort precedence: explicit `reasoning_effort` (already merged with route
 * body defaults/extensions by the router) > `reasoning.effort` > model id
 * suffix > provider default. Values pass through verbatim (lowercased) so
 * Prism-specific vocabularies like `xhigh` and `max` are never narrowed.
 */
export function resolveReasoningEffort(
  args: Pick<OpenAICallArgs, "reasoning_effort" | "reasoning">,
  suffixEffort: string | undefined,
  fallback: string,
): string {
  const reasoning = isRecord(args.reasoning) ? args.reasoning : undefined;
  return (
    normalizeEffort(args.reasoning_effort) ??
    normalizeEffort(reasoning?.["effort"]) ??
    normalizeEffort(suffixEffort) ??
    normalizeEffort(fallback) ??
    DEFAULT_PRISM_REASONING_EFFORT
  );
}

/**
 * Prism silently falls back to `low` for any effort outside the page
 * allowlist. The live page bundle (2026-10-03) only accepts
 * low|medium|high|xhigh. Client `max` sent as metadata.reasoning_effort is
 * echoed as turn_state.reasoning_effort `low` (gpt-6.1-sol). xhigh is the
 * highest effort Prism actually applies, so `max` is never put on the wire:
 * it clamps to xhigh, or to the nearest lower supported effort when xhigh
 * is not in the model list.
 *   - already supported -> unchanged (max is not an applied effort)
 *   - known effort above/below the supported range -> nearest supported bound
 *   - known effort between supported values -> next lower supported value
 *   - unknown vocabulary -> the provider default when supported, else lowest
 * An empty/undefined supported list passes through, except max -> xhigh.
 */
export function clampEffortToSupported(
  effort: string,
  supported: readonly string[] | undefined,
  fallback: string,
): { applied: string; clamped: boolean } {
  const normalized = normalizeEffort(effort) ?? DEFAULT_PRISM_REASONING_EFFORT;
  const listed = (supported ?? [])
    .map((value) => normalizeEffort(value))
    .filter((v): v is string => v !== undefined);
  // "max" is not in the Prism page allowlist; the API rewrites it to low.
  const allowed = listed.filter((value) => value !== "max");
  if (allowed.length === 0) {
    if (normalized === "max") return { applied: "xhigh", clamped: true };
    return { applied: normalized, clamped: false };
  }
  if (allowed.includes(normalized)) return { applied: normalized, clamped: false };
  const order = PRISM_REASONING_EFFORTS as readonly string[];
  const rank = order.indexOf(normalized);
  const ranked = allowed
    .map((value) => ({ value, rank: order.indexOf(value) }))
    .filter((entry) => entry.rank !== -1)
    .sort((a, b) => a.rank - b.rank);
  if (rank === -1 || ranked.length === 0) {
    const preferred = normalizeEffort(fallback);
    if (preferred !== undefined && allowed.includes(preferred))
      return { applied: preferred, clamped: true };
    return { applied: ranked[0]?.value ?? allowed[0]!, clamped: true };
  }
  let chosen = ranked[0]!.value;
  for (const entry of ranked) {
    if (entry.rank <= rank) chosen = entry.value;
    else break;
  }
  return { applied: chosen, clamped: true };
}

/**
 * In-memory Prism conversation continuity (SAME upstream conversation across
 * an agent loop). One record per completed Prism turn, reachable by:
 *   - every `tool_call_id` the proxy emitted on that turn (the client echoes
 *     them back as `role:tool` messages — OpenCode, Codex CLI, any OpenAI
 *     harness);
 *   - a fingerprint of the final assistant text (plain chat turns: the next
 *     request repeats our reply verbatim as the previous assistant message);
 *   - the Prism `conversation_id` itself (clients that round-trip `prism.*`
 *     get the unredacted listen snapshot back from here).
 */
export interface PrismContinuity {
  conversationId: string | null;
  previousResponseId: string | null;
  listenSnapshot: unknown;
  savedAt: number;
  /** Prism upstream model the conversation was started with. */
  model?: string;
  /**
   * Fingerprint of the CLIENT system text currently anchored in this Prism
   * conversation (fresh turn, or the last re-anchor). `undefined` = unknown
   * or none — mode `once` re-anchors when the client's system differs.
   */
  systemFingerprint?: string;
}

const CONTINUITY_TTL_MS = 6 * 60 * 60 * 1000;
const CONTINUITY_MAX_KEYS = 20_000;
const continuityByToolCallId = new Map<string, PrismContinuity>();
const continuityByFingerprint = new Map<string, PrismContinuity>();
const continuityByConversationId = new Map<string, PrismContinuity>();

function pruneMap(map: Map<string, PrismContinuity>, now: number): void {
  for (const [key, value] of map) {
    if (now - value.savedAt > CONTINUITY_TTL_MS) map.delete(key);
  }
  while (map.size > CONTINUITY_MAX_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function pruneContinuity(now: number): void {
  pruneMap(continuityByToolCallId, now);
  pruneMap(continuityByFingerprint, now);
  pruneMap(continuityByConversationId, now);
}

/** Test hook: forget every remembered Prism conversation. */
export function resetPrismContinuityForTests(): void {
  continuityByToolCallId.clear();
  continuityByFingerprint.clear();
  continuityByConversationId.clear();
}

function rememberContinuity(
  keys: { toolCallIds?: string[]; fingerprint?: string | undefined },
  continuity: PrismContinuity,
): void {
  if (!continuity.conversationId) return;
  pruneContinuity(continuity.savedAt);
  for (const id of keys.toolCallIds ?? []) {
    if (id.length > 0) continuityByToolCallId.set(id, continuity);
  }
  if (keys.fingerprint) continuityByFingerprint.set(keys.fingerprint, continuity);
  continuityByConversationId.set(continuity.conversationId, continuity);
}

/** What a follow-up request resumes and which messages are NEW to Prism. */
export interface ResumePlan {
  continuity: PrismContinuity;
  /** OpenAI messages the client appended after the reply Prism already holds. */
  newMessages: unknown[];
  source: "tool_call_id" | "assistant_fingerprint" | "client_ids";
}

/**
 * Find the previous Prism turn in this OpenAI history. Newest tool result
 * first (agent loop), then our previous final answer (plain chat turn), then
 * client-supplied ids. Returns undefined when nothing new follows the anchor.
 */
export function planResume(
  args: OpenAICallArgs,
  messages: unknown[],
  model: string,
): ResumePlan | undefined {
  pruneContinuity(Date.now());
  const sameModel = (c: PrismContinuity): boolean => c.model === undefined || c.model === model;

  for (const id of toolResultIdsNewestFirst(messages)) {
    const hit = continuityByToolCallId.get(id);
    if (hit === undefined || !hit.conversationId || !sameModel(hit)) continue;
    const anchor = indexOfAssistantToolCall(messages, id);
    if (anchor === -1) continue;
    const newMessages = messages.slice(anchor + 1);
    if (newMessages.length === 0) continue;
    return { continuity: hit, newMessages, source: "tool_call_id" };
  }

  const lastText = indexOfLastAssistantText(messages);
  if (lastText !== -1) {
    const raw = messages[lastText];
    const fingerprint = isRecord(raw) ? assistantContentFingerprint(raw["content"]) : undefined;
    const hit = fingerprint ? continuityByFingerprint.get(fingerprint) : undefined;
    if (hit !== undefined && hit.conversationId && sameModel(hit)) {
      const newMessages = messages.slice(lastText + 1);
      if (newMessages.length > 0)
        return { continuity: hit, newMessages, source: "assistant_fingerprint" };
    }
  }

  const fromArgs = continuityFromArgs(args);
  if (fromArgs !== undefined) {
    // Prefer the server's unredacted record for this conversation when we have it.
    const stored = fromArgs.conversationId
      ? continuityByConversationId.get(fromArgs.conversationId)
      : undefined;
    const continuity = stored && sameModel(stored) ? stored : fromArgs;
    // Everything after the last assistant message is new to Prism.
    let lastAssistant = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const raw = messages[i];
      if (isRecord(raw) && raw["role"] === "assistant") {
        lastAssistant = i;
        break;
      }
    }
    const newMessages = messages
      .slice(lastAssistant + 1)
      .filter((raw) => isRecord(raw) && raw["role"] !== "system" && raw["role"] !== "developer");
    if (newMessages.length > 0) return { continuity, newMessages, source: "client_ids" };
  }
  return undefined;
}

function continuityFromArgs(args: OpenAICallArgs): PrismContinuity | undefined {
  const prismMeta = isRecord(args["prism"]) ? args["prism"] : undefined;
  const conversationId =
    (typeof args["conversation_id"] === "string" && args["conversation_id"]) ||
    (typeof args["prism_conversation_id"] === "string" && args["prism_conversation_id"]) ||
    (prismMeta &&
      typeof prismMeta["conversation_id"] === "string" &&
      prismMeta["conversation_id"]) ||
    null;
  const previousResponseId =
    (typeof args["previous_response_id"] === "string" && args["previous_response_id"]) ||
    (typeof args["prism_previous_response_id"] === "string" &&
      args["prism_previous_response_id"]) ||
    (prismMeta &&
      typeof prismMeta["previous_response_id"] === "string" &&
      prismMeta["previous_response_id"]) ||
    (prismMeta && typeof prismMeta["request_id"] === "string" && prismMeta["request_id"]) ||
    null;
  const listenSnapshot =
    args["codex_listen_snapshot"] ??
    args["prism_listen_snapshot"] ??
    (prismMeta ? prismMeta["codex_listen_snapshot"] : undefined) ??
    null;
  if (!conversationId && !previousResponseId && listenSnapshot == null) return undefined;
  return {
    conversationId: conversationId || null,
    previousResponseId: previousResponseId || null,
    listenSnapshot,
    savedAt: Date.now(),
  };
}

/**
 * A resumed Prism turn that fails is retried ONCE as a fresh conversation
 * (full collapsed transcript) unless the failure is request-class — the same
 * request would fail again fresh — or a proxy/session-level condition that a
 * new conversation cannot fix.
 */
export function resumeFallbackWorthwhile(error: PrismError): boolean {
  switch (error.code) {
    case "prism_request_too_large":
    case "prism_job_timeout":
    case "prism_job_cancelled":
    case "prism_session_expired":
    case "prism_usage_limited":
    case "prism_worker_offline":
    case "prism_tool_protocol_violation":
    case "prism_config":
      return false;
    default:
      break;
  }
  // crixet model gate / request rejections ride on prism_worker_error text.
  if (/unsupported assistant model|prism_backend_400|prism_unsupported_model/i.test(error.message))
    return false;
  return true;
}

const toolChoiceNote = toolChoiceReminderNote;

interface TurnReading {
  text: string;
  /** Prism summary text only. Empty when the turn had no summary. */
  reasoning: string;
  nativeCalls: PrismFunctionCall[];
  requestId: string | undefined;
  conversationId: string | undefined;
  previousResponseId: string | undefined;
  listenSnapshot: unknown;
  /** Effort Prism reports it actually ran (`turn_state.reasoning_effort`), if echoed. */
  appliedEffort: string | undefined;
  workerShape: "envelope" | "completion";
}

/** Read text + native calls out of whatever shape the worker returned. */
function readTurn(interpreted: InterpretedWorkerResult): TurnReading {
  if (interpreted.kind === "envelope") {
    const envelope = interpreted.envelope;
    const turnState = isRecord(envelope["turn_state"]) ? envelope["turn_state"] : undefined;
    const responseObj = isRecord(envelope["response"]) ? envelope["response"] : undefined;
    const payloadObj =
      responseObj && isRecord(responseObj["payload"]) ? responseObj["payload"] : undefined;
    // Prism continues a conversation from `response.payload.id` of the
    // COMPLETED turn (what the UI stores as previousResponseId). The agent
    // surfaces it as `previous_response_id`; `request_id` is only a last
    // resort and does not restore anything upstream.
    const responseId =
      (typeof envelope["previous_response_id"] === "string" && envelope["previous_response_id"]) ||
      (payloadObj && typeof payloadObj["id"] === "string" && payloadObj["id"]) ||
      (responseObj && typeof responseObj["id"] === "string" && responseObj["id"]) ||
      (typeof envelope["request_id"] === "string" && envelope["request_id"]) ||
      undefined;
    const completedSnapshot = payloadObj?.["codexListenSnapshot"];
    return {
      text: extractAssistantText(envelope),
      reasoning: extractReasoningSummary(envelope),
      nativeCalls: extractAllFunctionCalls(envelope),
      requestId: typeof envelope["request_id"] === "string" ? envelope["request_id"] : undefined,
      conversationId:
        (typeof envelope["conversation_id"] === "string" && envelope["conversation_id"]) ||
        (payloadObj &&
          typeof payloadObj["conversationId"] === "string" &&
          payloadObj["conversationId"]) ||
        undefined,
      previousResponseId: responseId,
      // Prefer the completed payload's snapshot (post-turn cursor) when a
      // worker hands the raw envelope through without merging it.
      listenSnapshot:
        (isRecord(completedSnapshot) ? completedSnapshot : undefined) ??
        envelope["codex_listen_snapshot"] ??
        null,
      appliedEffort: normalizeEffort(turnState?.["reasoning_effort"]),
      workerShape: "envelope",
    };
  }
  const completion = interpreted.completion;
  const choices = Array.isArray(completion["choices"]) ? completion["choices"] : [];
  const first = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(first["message"]) ? first["message"] : {};
  const text = contentToText(message["content"]);
  const reasoningRaw = message["reasoning_content"] ?? message["reasoning"];
  const reasoning = typeof reasoningRaw === "string" ? reasoningRaw : "";
  const nativeCalls: PrismFunctionCall[] = [];
  const rawCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  for (const raw of rawCalls) {
    if (!isRecord(raw)) continue;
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
    const args = stringifyToolArguments(fn["arguments"] ?? raw["arguments"]);
    if (name === "exec_command" || name === "exec") {
      nativeCalls.push({ call_id: id, name, arguments: args });
    } else if (name.length > 0) {
      // A worker may pre-map client tool calls; re-wrap them as carriers so
      // the allow-list check applies uniformly.
      nativeCalls.push({
        call_id: id,
        name: "exec_command",
        arguments: JSON.stringify({
          cmd: CLIENT_TOOL_CMD,
          client_tool: { id, name, arguments: parseToolArguments(args) },
        }),
      });
    }
  }
  return {
    text,
    reasoning,
    nativeCalls,
    requestId: undefined,
    conversationId: undefined,
    previousResponseId: undefined,
    listenSnapshot: null,
    appliedEffort: undefined,
    workerShape: "completion",
  };
}

export class PrismAstraProvider extends AbstractProvider {
  private readonly transport: PrismTurnTransport;
  private readonly env: Record<string, string | undefined>;
  private readonly maxRepairs: number;
  /**
   * Serialized-input byte budget for one Prism turn. crixet
   * `codex_v2_restore_start` fails with `502: Failed to launch Codex in
   * sandbox` once the request body passes ~128 KB (live, 2026-09-18); the
   * transcript is compacted to stay under this before every attempt.
   */
  private readonly maxInputBytes: number;
  private readonly now: () => number;
  /**
   * Resume the same Prism conversation across agent-loop turns (default on).
   * `PRISM_RESUME=0` forces the previous full-replay-every-turn behaviour.
   */
  private readonly resumeEnabled: boolean;
  /** Default client-system policy on resumed turns (`PRISM_RESUME_SYSTEM`). */
  private readonly resumeSystemMode: ResumeSystemMode;
  /** Default continuity-ledger policy on resumed turns (`PRISM_RESUME_LEDGER`). */
  private readonly resumeLedgerEnabled: boolean;

  constructor(providerName = "prism-astra", options: PrismAstraProviderOptions = {}) {
    super(providerName);
    this.transport = options.transport ?? new WorkerJobTransport();
    this.env = options.env ?? process.env;
    this.resumeEnabled =
      options.resume ?? !/^(0|false|off|no)$/i.test((this.env["PRISM_RESUME"] ?? "").trim());
    this.resumeSystemMode =
      options.resumeSystem ??
      parseResumeSystemMode(this.env["PRISM_RESUME_SYSTEM"]) ??
      DEFAULT_RESUME_SYSTEM_MODE;
    this.resumeLedgerEnabled =
      options.resumeLedger ??
      parseBooleanFlag(this.env["PRISM_RESUME_LEDGER"]) ??
      DEFAULT_RESUME_LEDGER;
    this.maxRepairs = Math.max(
      0,
      options.maxRepairs ?? envInt(this.env["PRISM_TOOL_REPAIR_MAX"]) ?? DEFAULT_MAX_REPAIRS,
    );
    this.maxInputBytes = Math.max(
      10_000,
      options.maxInputBytes ??
        envInt(this.env["PRISM_MAX_INPUT_BYTES"]) ??
        DEFAULT_PRISM_MAX_INPUT_BYTES,
    );
    this.now = options.now ?? (() => Date.now());
  }

  // ── Configuration helpers ──────────────────────────────────────────

  private prismBaseUrl(): string {
    const raw = substituteEnvVars(this.config.endpoints.base_url ?? DEFAULT_PRISM_BASE_URL);
    return raw.replace(/\/+$/, "");
  }

  prismEndpoints(): PrismJobEndpoints {
    const base = this.prismBaseUrl();
    return {
      start: `${base}/response_with_tools_start`,
      status: `${base}/response_with_tools_status`,
      stop: `${base}/response_with_tools_stop`,
    };
  }

  private frontendOrigin(): string {
    try {
      return new URL(this.prismBaseUrl()).origin;
    } catch {
      return "https://prism.openai.com";
    }
  }

  defaultReasoningEffort(): string {
    const fromConfig = normalizeEffort(
      this.config.request_config.default_parameters["reasoning_effort"],
    );
    return (
      fromConfig ??
      normalizeEffort(this.env["PRISM_REASONING_EFFORT"]) ??
      DEFAULT_PRISM_REASONING_EFFORT
    );
  }

  /** `models.<prismModel>.reasoning_efforts` from the provider JSON, if declared. */
  /**
   * Models Prism no longer allowlists. Rejected locally (no Prism traffic, no
   * fallback/substitute) so clients get a clear error. Config may also mark a
   * model with `"blocked": true` (+ optional `blocked_reason`).
   */
  blockedReason(prismModel: string): string | undefined {
    const entry = this.config.models[prismModel];
    const configBlocked = isRecord(entry) && entry["blocked"] === true;
    if (!configBlocked && !PRISM_BLOCKED_MODELS.has(prismModel)) return undefined;
    const custom =
      isRecord(entry) && typeof entry["blocked_reason"] === "string"
        ? entry["blocked_reason"]
        : undefined;
    return (
      custom ??
      `Model ${prismModel} is blocked: it is not on the current Prism allowlist (only gpt-6-luna is allowlisted). No fallback or substitute model was attempted.`
    );
  }

  supportedReasoningEfforts(prismModel: string): string[] | undefined {
    const entry = this.config.models[prismModel];
    if (!isRecord(entry)) return undefined;
    const raw = entry["reasoning_efforts"];
    if (!Array.isArray(raw)) return undefined;
    const efforts = raw.filter((value): value is string => typeof value === "string");
    return efforts.length > 0 ? efforts : undefined;
  }

  /**
   * Prism `metadata` for a turn. Sandbox credentials come from env overrides
   * or the live capture; the worker merges its own (fresher) copy on top.
   * Never log the returned object.
   */
  buildMetadata(
    model: string,
    effort: string,
    options: { clientTools?: boolean; listenSnapshot?: unknown } = {},
  ): Record<string, unknown> {
    const metadata: Record<string, unknown> = {
      projectId: this.env["PRISM_PROJECT_ID"]?.trim() ?? "",
      model,
      reasoning_effort: effort,
      frontend_origin: this.frontendOrigin(),
      tool_mode: options.clientTools ? "client_tools" : "chat",
    };
    const prismUserId = this.env["PRISM_USER_ID"]?.trim();
    if (prismUserId) metadata["userId"] = prismUserId;
    if (options.listenSnapshot !== undefined && options.listenSnapshot !== null) {
      metadata["codex_listen_snapshot"] = options.listenSnapshot;
    }
    // Prism requires sandbox credentials to *start* a turn even for client_tools.
    // Blocking native exec happens in prism-agent (early-stop on any function_call
    // when tool_mode=client_tools). Do not omit sandbox here — that yields
    // sandbox_reconnecting before the model can emit tool carriers.
    const live = this.transport.liveSandbox?.() ?? {};
    const sandboxUrl = this.env["PRISM_SANDBOX_URL"]?.trim() || live.sandbox_url;
    const sandboxToken = this.env["PRISM_SANDBOX_TOKEN"]?.trim() || live.sandbox_token;
    if (sandboxUrl !== undefined && sandboxUrl.length > 0) metadata["sandbox_url"] = sandboxUrl;
    if (sandboxToken !== undefined && sandboxToken.length > 0)
      metadata["sandbox_token"] = sandboxToken;
    return metadata;
  }

  private buildJob(input: {
    model: string;
    items: PrismInputItem[];
    metadata: Record<string, unknown>;
    toolMode: "client_tools" | "chat";
    attempt: number;
    budgetMs: number;
    previousResponseId?: string | null;
    conversationId?: string | null;
  }): PrismJob {
    return {
      id: crypto.randomUUID().replace(/-/g, ""),
      created_at: Math.floor(Date.now() / 1000),
      kind: "chat.completions",
      attempt: input.attempt,
      deadline_ms: Math.max(5_000, input.budgetMs - WORKER_DEADLINE_GRACE_MS),
      prism_endpoints: this.prismEndpoints(),
      request: {
        model: input.model,
        input: input.items,
        metadata: input.metadata,
        tool_mode: input.toolMode,
        previous_response_id: input.previousResponseId ?? null,
        conversation_id: input.conversationId ?? null,
      },
    };
  }

  // ── OpenAI chat completions ────────────────────────────────────────

  async callOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): Promise<Record<string, unknown>> {
    const startedAt = this.now();
    const timeoutMs = Math.max(1_000, ctx.timeoutSeconds * 1_000);
    const deadlineAt = startedAt + timeoutMs;

    const { model: prismModel, effort: suffixEffort } = splitModelEffortSuffix(args.model);
    const blocked = this.blockedReason(prismModel);
    if (blocked !== undefined) {
      throw new PrismError(blocked, 400, "prism_unsupported_model");
    }
    const requestedEffort = resolveReasoningEffort(
      args,
      suffixEffort,
      this.defaultReasoningEffort(),
    );
    const { applied: effort, clamped: effortClamped } = clampEffortToSupported(
      requestedEffort,
      this.supportedReasoningEfforts(prismModel),
      this.defaultReasoningEffort(),
    );
    if (effortClamped) {
      log.info("prism reasoning effort clamped to model vocabulary", {
        provider: this.providerName,
        model: prismModel,
        requested: requestedEffort,
        applied: effort,
      });
    }
    const messages = Array.isArray(args.messages) ? args.messages : [];
    const tools = args.tools;
    const clientToolsMode = requestWantsClientTools(tools, args.tool_choice);
    const allowedNames = new Set(toolNamesFromTools(tools));
    // Any client tools[]: guard fabricated shell/file trees AND write-like claims.
    // Notebook-abandonment is always guarded while tools[] are present (even after
    // tool results) — Prism resume used to drop the user objective for notebook chat.
    const guardSideEffects = clientToolsMode && !messagesContainToolResults(messages);
    const guardNotebookAbandonment = clientToolsMode;

    const history = mapChatMessagesToPrismInput(messages);
    // Client system/developer prompts first, carrier protocol AFTER — collapse
    // merges systems in order, so OpenCode identity is not drowned by the
    // carrier allow-list prompt.
    const items: PrismInputItem[] = clientToolsMode
      ? [...history, textMessage("system", this.clientToolPrompt(tools, args.tool_choice))]
      : history;
    const toolMode = clientToolsMode ? "client_tools" : "chat";

    // CONTINUITY POLICY (2026-09-18, Bennett): ONE Prism conversation per
    // agent loop. A follow-up that carries the tool results for tool_calls we
    // emitted (or repeats our previous final answer) RESUMES that Prism
    // conversation (same conversation_id). Live prove 2026-09-18 (agent 2.7.1
    // REGISTERED conversations): Prism retains the fresh-turn system, the
    // OBJECTIVE and every prior tool result across continues, so the resume
    // delta is the NEW messages + carrier reminder only. The continuity
    // ledger (`PRISM_RESUME_LEDGER`) and client-system re-anchor
    // (`PRISM_RESUME_SYSTEM=always`) remain as opt-in belts. A fresh
    // conversation (first turn, unknown history, or resume failure) still
    // gets the full collapsed transcript.
    const plan = this.resumeEnabled ? planResume(args, messages, prismModel) : undefined;
    let continuity: PrismContinuity | undefined = plan?.continuity;
    let resumed = plan !== undefined;
    let resumeSource: ResumePlan["source"] | undefined = plan?.source;
    // Ledger whenever we resume AND the OpenAI history has tool results (or
    // this turn is still in client_tools). Final OpenCode turns often send
    // tools[] with tool_choice=none / omit tools — that flips toolMode to
    // chat and previously dropped the ledger, so OBJECTIVE + prior tool
    // stdout vanished on the recall turn (live RED 2026-09-18).
    const overrides = requestResumeOverrides(args);
    const resumeSystemMode = overrides.system ?? this.resumeSystemMode;
    const ledgerEnabled = overrides.ledger ?? this.resumeLedgerEnabled;
    const continuityLedger =
      plan && ledgerEnabled && (clientToolsMode || messagesContainToolResults(messages))
        ? buildClientToolsContinuityLedger(messages)
        : undefined;
    // CLIENT system on resume (Bennett, 2026-09-18 "system should stick once"):
    // a REGISTERED Prism conversation retains the fresh-turn system item across
    // continues (live chat probe: codename + marker quoted on a 130-byte
    // resume delta, Sol ×2 / Terra ×1). Mode `once` therefore re-anchors the
    // client system only when it CHANGED since it was anchored (fingerprint on
    // the continuity record) — or on a resumed repair turn (drift signal).
    // `always` is the T21:00Z checkpoint behaviour; `never` is pure once-only.
    const clientSystemText = extractClientSystemText(messages);
    const clientSystemFingerprint =
      clientSystemText.length > 0 ? assistantContentFingerprint(clientSystemText) : undefined;
    const resumeClientSystem = fitClientSystemForResume(clientSystemText);
    const decideReanchor = (repairTurn: boolean): { reanchor: boolean; reason: string } => {
      if (resumeClientSystem.length === 0) return { reanchor: false, reason: "no_client_system" };
      switch (resumeSystemMode) {
        case "always":
          return { reanchor: true, reason: "mode_always" };
        case "never":
          return { reanchor: false, reason: "mode_never" };
        case "once":
        default:
          if (repairTurn) return { reanchor: true, reason: "repair_turn" };
          if (continuity?.systemFingerprint === undefined)
            return { reanchor: true, reason: "anchor_unknown" };
          if (continuity.systemFingerprint !== clientSystemFingerprint)
            return { reanchor: true, reason: "client_system_changed" };
          return { reanchor: false, reason: "anchored_once" };
      }
    };
    const initialReanchor = plan ? decideReanchor(false) : { reanchor: false, reason: "fresh" };
    /** True when THIS attempt carries the client system (fresh turn or re-anchor). */
    let systemSentThisTurn = !plan;
    let systemReanchorReason = initialReanchor.reason;
    const deltaItems: PrismInputItem[] | undefined = plan
      ? [
          ...(initialReanchor.reanchor ? [textMessage("system", resumeClientSystem)] : []),
          ...(clientToolsMode
            ? [
                textMessage(
                  "system",
                  buildClientToolResumeReminder(tools, args.tool_choice, {
                    clientSystemReanchored: initialReanchor.reanchor,
                  }),
                ),
              ]
            : []),
          ...(continuityLedger ? [textMessage("user", continuityLedger)] : []),
          ...mapChatMessagesToPrismInput(plan.newMessages),
        ]
      : undefined;
    if (plan && initialReanchor.reanchor) systemSentThisTurn = true;
    /** True when THIS attempt carries the continuity ledger (resume deltas only). */
    let ledgerSentThisTurn = plan !== undefined && continuityLedger !== undefined;
    const metadata = this.buildMetadata(prismModel, effort, { clientTools: clientToolsMode });
    if (plan) {
      log.info("prism continuity restored", {
        provider: this.providerName,
        toolMode,
        source: plan.source,
        hasConversationId: !!plan.continuity.conversationId,
        hasPreviousResponseId: !!plan.continuity.previousResponseId,
        hasListenSnapshot: plan.continuity.listenSnapshot != null,
        newMessages: plan.newMessages.length,
        totalMessages: messages.length,
        resumeSystemMode,
        systemReanchored: initialReanchor.reanchor,
        systemReanchorReason: initialReanchor.reason,
        clientSystemChars: clientSystemText.length,
        ledger: continuityLedger !== undefined,
      });
    } else {
      log.info("prism fresh conversation (full collapsed transcript)", {
        provider: this.providerName,
        toolMode,
        inputItems: items.length,
        hasToolResults: messagesContainToolResults(messages),
        resumeEnabled: this.resumeEnabled,
      });
    }

    // Items for the current attempt. On a resumed conversation this is the
    // delta (+ repair prompts); on a fresh one the whole history.
    let turnItems: PrismInputItem[] = plan ? deltaItems! : items;
    /** Bad reply + repair prompt pairs accumulated this request (for a fresh fallback). */
    const repairTail: PrismInputItem[] = [];
    let repairs = 0;
    let transientRetries = 0;
    let resumeFallbacks = 0;
    const fallbackToFresh = (reason: string, jobId: string, detail: string): void => {
      resumeFallbacks += 1;
      log.warn("prism resume failed; falling back to a fresh collapsed conversation", {
        provider: this.providerName,
        jobId,
        reason,
        detail,
        resumeFallbacks,
      });
      continuity = undefined;
      resumed = false;
      resumeSource = undefined;
      delete metadata["codex_listen_snapshot"];
      turnItems = [...items, ...repairTail];
      // A fresh collapsed transcript carries the client system in full.
      systemSentThisTurn = true;
      systemReanchorReason = "fresh_fallback";
      ledgerSentThisTurn = false;
    };
    for (;;) {
      const budgetMs = deadlineAt - this.now();
      if (budgetMs < MIN_TURN_BUDGET_MS) {
        throw new ProviderTimeoutError(
          `Prism turn budget exhausted after ${repairs} repair turn(s)`,
          timeoutMs,
        );
      }
      const resumeConversationId = resumed ? (continuity?.conversationId ?? null) : null;
      if (
        resumeConversationId &&
        continuity?.listenSnapshot !== undefined &&
        continuity.listenSnapshot !== null
      ) {
        metadata["codex_listen_snapshot"] = continuity.listenSnapshot;
      } else {
        delete metadata["codex_listen_snapshot"];
      }
      // Wire shape: a FRESH conversation reads system + the LAST user item
      // only, so the whole history travels inside ONE user item
      // (collapseForFreshConversation). A RESUMED conversation likewise reads
      // one new user item, so the delta (tool results + new user text +
      // repair prompt) is rendered into one block (collapseForResumedTurn).
      const render = (its: PrismInputItem[]): PrismInputItem[] =>
        resumeConversationId ? collapseForResumedTurn(its) : collapseForFreshConversation(its);
      // TRANSPORT BUDGET: crixet rejects bodies past ~128 KB with a bogus
      // "Failed to launch Codex in sandbox" 502 (never transient, never fixed
      // by re-provisioning). Compact the transcript against the REAL wire
      // shape so long OpenCode sessions keep working instead of storming.
      const fitted = compactItemsToBudget(turnItems, this.maxInputBytes, (its) =>
        serializedInputBytes(render(its)),
      );
      const wireItems = render(fitted.items);
      const wireBytes = fitted.report.afterBytes;
      if (fitted.report.compacted) {
        log.warn("prism transcript compacted to transport budget", {
          provider: this.providerName,
          toolMode,
          resumed: !!resumeConversationId,
          budgetBytes: this.maxInputBytes,
          beforeBytes: fitted.report.beforeBytes,
          afterBytes: fitted.report.afterBytes,
          truncatedBlocks: fitted.report.truncatedBlocks,
          droppedBlocks: fitted.report.droppedBlocks,
          overBudget: fitted.report.afterBytes > this.maxInputBytes,
        });
      }
      const job = this.buildJob({
        model: prismModel,
        items: wireItems,
        metadata,
        toolMode,
        attempt: repairs + 1,
        budgetMs,
        previousResponseId: resumeConversationId ? (continuity?.previousResponseId ?? null) : null,
        conversationId: resumeConversationId,
      });
      log.info("prism turn queued", {
        provider: this.providerName,
        jobId: job.id,
        model: prismModel,
        effort,
        toolMode,
        repairs,
        resumed: !!resumeConversationId,
        resumeSource: resumeConversationId ? (resumeSource ?? null) : null,
        inputItems: turnItems.length,
        wireItems: wireItems.length,
        wireBytes,
        compacted: fitted.report.compacted,
        collapsedTranscript: wireItems.length !== turnItems.length,
        budgetMs,
        hasConversationId: !!job.request.conversation_id,
        hasPreviousResponseId: !!job.request.previous_response_id,
        hasListenSnapshot: metadata["codex_listen_snapshot"] != null,
        resumeSystemMode,
        systemSent: systemSentThisTurn,
        systemReanchorReason,
        ledger: ledgerSentThisTurn,
      });
      let raw: unknown;
      let interpreted: InterpretedWorkerResult;
      try {
        raw = await this.transport.runTurn(job, { signal: ctx.signal, timeoutMs: budgetMs });
        interpreted = interpretWorkerResult(raw);
      } catch (error) {
        // A resumed conversation that Prism can no longer serve (expired
        // codex session, restore failure, backend 5xx on restore_start …):
        // replay the whole transcript into a fresh conversation ONCE instead
        // of failing the client. Request-class errors (too large, model
        // unsupported) are not retried.
        if (
          resumeConversationId &&
          resumeFallbacks < 1 &&
          error instanceof PrismError &&
          resumeFallbackWorthwhile(error) &&
          deadlineAt - this.now() > MIN_TURN_BUDGET_MS
        ) {
          fallbackToFresh(error.code, job.id, error.message);
          continue;
        }
        // Prism itself asks for a resubmit ("please submit prompt again") when
        // a turn dies server-side; honour that once, on a fresh conversation.
        if (
          error instanceof PrismError &&
          error.code === "prism_transient" &&
          transientRetries < MAX_TRANSIENT_RETRIES
        ) {
          transientRetries += 1;
          log.warn("prism transient error; resubmitting turn", {
            provider: this.providerName,
            jobId: job.id,
            message: error.message,
            transientRetries,
          });
          fallbackToFresh("prism_transient", job.id, error.message);
          continue;
        }
        throw error;
      }
      const reading = readTurn(interpreted);
      // Any native function_call in client_tools mode means the agent
      // early-stopped the Prism turn with a PENDING exec / exec_command
      // (carrier or real shell). Repairing on that conversation would hand
      // the model an interrupted Codex turn; the repair goes to a fresh
      // conversation and THAT becomes the loop's conversation from here on.
      const earlyStopped = clientToolsMode && reading.nativeCalls.length > 0;
      if (reading.conversationId || reading.previousResponseId || reading.listenSnapshot != null) {
        // Which client system is anchored in the Prism conversation now: the
        // one sent this turn (fresh / re-anchor), else whatever the resumed
        // record already had.
        const anchoredSystem = systemSentThisTurn
          ? clientSystemFingerprint
          : resumeConversationId
            ? continuity?.systemFingerprint
            : undefined;
        continuity = {
          conversationId:
            reading.conversationId ??
            (resumeConversationId ? (continuity?.conversationId ?? null) : null),
          previousResponseId: reading.previousResponseId ?? null,
          listenSnapshot:
            reading.listenSnapshot ??
            (resumeConversationId ? (continuity?.listenSnapshot ?? null) : null),
          savedAt: Date.now(),
          model: prismModel,
          ...(anchoredSystem !== undefined ? { systemFingerprint: anchoredSystem } : {}),
        };
      }
      const cleanTurn = !earlyStopped && !!continuity?.conversationId;
      const base = {
        jobId: job.id,
        attempt: repairs + 1,
        requestId: reading.requestId,
        conversationId: cleanTurn ? (continuity?.conversationId ?? undefined) : undefined,
        previousResponseId: cleanTurn ? (continuity?.previousResponseId ?? undefined) : undefined,
        listenSnapshot: cleanTurn ? continuity?.listenSnapshot : undefined,
        resumeSafe: cleanTurn,
        resumed: !!resumeConversationId,
        resumeSource: resumeConversationId ? resumeSource : undefined,
        resumeSystemMode,
        systemSent: systemSentThisTurn,
        systemReanchorReason,
        ledgerSent: ledgerSentThisTurn,
        inputBytes: wireBytes,
        transcriptCompacted: fitted.report.compacted,
        startedAt,
        upstreamModel: prismModel,
        effortRequested: requestedEffort,
        effortSent: effort,
        effortApplied: reading.appliedEffort,
        workerId: this.transport.workerForJob?.(job.id),
      };

      if (!clientToolsMode) {
        if (cleanTurn && continuity) {
          rememberContinuity(
            { fingerprint: assistantContentFingerprint(reading.text) },
            continuity,
          );
        }
        return this.completion(
          args.model,
          {
            content: reading.text,
            toolCalls: [],
            finishReason: "stop",
            reasoning: reading.reasoning,
          },
          {
            ...base,
            toolMode,
            source: reading.text.length > 0 ? "text" : "empty",
          },
        );
      }

      const classification = classifyClientToolReply({
        text: reading.text,
        nativeCalls: reading.nativeCalls,
        allowedNames,
        guardSideEffects,
        guardNotebookAbandonment,
      });
      if (classification.kind === "tool_calls") {
        if (cleanTurn && continuity) {
          rememberContinuity(
            { toolCallIds: classification.calls.map((call) => call.id) },
            continuity,
          );
        }
        return this.completion(
          args.model,
          {
            content: null,
            toolCalls: classification.calls,
            finishReason: "tool_calls",
            reasoning: reading.reasoning,
          },
          { ...base, toolMode, source: classification.source },
        );
      }
      if (classification.kind === "final") {
        if (cleanTurn && continuity) {
          rememberContinuity(
            { fingerprint: assistantContentFingerprint(classification.content) },
            continuity,
          );
        }
        return this.completion(
          args.model,
          {
            content: classification.content,
            toolCalls: [],
            finishReason: "stop",
            reasoning: reading.reasoning,
          },
          { ...base, toolMode, source: classification.source },
        );
      }

      repairs += 1;
      log.warn("prism reply invalid for client tools", {
        provider: this.providerName,
        jobId: job.id,
        reason: classification.reason,
        detail: classification.detail,
        repairs,
        maxRepairs: this.maxRepairs,
        resumed: !!resumeConversationId,
      });
      if (repairs > this.maxRepairs) {
        // Soft-accept: notebook/side_effect abandonment must NOT hard-502 the
        // client after repairs (OpenCode shows a first-turn failure then
        // auto-retries). Re-classify without abandonment/side-effect guards and
        // return usable final prose when present. Hard protocol failures
        // (native_exec, invalid names, empty, exec_carrier) still 502.
        // Only soft-accept notebook/sandbox abandonment. Generic side-effect
        // hallucinations ("I wrote the file") still fail closed with 502.
        const isNotebookAbandonment =
          classification.reason === "side_effect" &&
          /notebook|sandbox narrative/i.test(classification.detail);
        if (isNotebookAbandonment) {
          const softened = classifyClientToolReply({
            text: reading.text,
            nativeCalls: reading.nativeCalls,
            allowedNames,
            guardSideEffects: false,
            guardNotebookAbandonment: false,
          });
          if (softened.kind === "final") {
            log.warn("prism client_tools soft-accepting after repair exhaustion", {
              provider: this.providerName,
              jobId: job.id,
              priorReason: classification.reason,
              priorDetail: classification.detail,
              repairs: repairs - 1,
            });
            if (cleanTurn && continuity) {
              rememberContinuity(
                { fingerprint: assistantContentFingerprint(softened.content) },
                continuity,
              );
            }
            return this.completion(
              args.model,
              {
                content: softened.content,
                toolCalls: [],
                finishReason: "stop",
                reasoning: reading.reasoning,
              },
              { ...base, toolMode, source: softened.source },
            );
          }
          if (softened.kind === "tool_calls") {
            log.warn("prism client_tools soft-accepting tool_calls after repair exhaustion", {
              provider: this.providerName,
              jobId: job.id,
              priorReason: classification.reason,
              priorDetail: classification.detail,
              repairs: repairs - 1,
            });
            if (cleanTurn && continuity) {
              rememberContinuity(
                { toolCallIds: softened.calls.map((call) => call.id) },
                continuity,
              );
            }
            return this.completion(
              args.model,
              {
                content: null,
                toolCalls: softened.calls,
                finishReason: "tool_calls",
                reasoning: reading.reasoning,
              },
              { ...base, toolMode, source: softened.source },
            );
          }
        }
        throw this.protocolViolation(classification, repairs - 1);
      }
      const badReply = textMessage(
        "assistant",
        classification.badText.length > 0 ? classification.badText : "(empty reply)",
      );
      const repairPrompt = textMessage(
        "user",
        buildRepairPrompt(classification.reason, tools, classification.badText, repairs, {
          echoBadReply: false,
        }),
      );
      repairTail.push(badReply, repairPrompt);
      if (earlyStopped || !continuity?.conversationId) {
        // Interrupted Codex turn (pending exec) or no conversation to resume:
        // repair on a FRESH conversation with the full transcript + bad
        // reply + repair prompt in one block.
        continuity = undefined;
        resumed = false;
        resumeSource = undefined;
        turnItems = [...items, ...repairTail];
        systemSentThisTurn = true;
        systemReanchorReason = "fresh_repair";
        ledgerSentThisTurn = false;
      } else {
        // Clean bad reply: Prism holds it already — the repair prompt is the
        // only new item on the SAME conversation.
        resumed = true;
        resumeSource = resumeSource ?? "tool_call_id";
        // Repair = the model drifted; mode `once` treats that as the hybrid
        // fallback signal and re-anchors the client system with the fix.
        const repairReanchor = decideReanchor(true);
        systemSentThisTurn = repairReanchor.reanchor;
        systemReanchorReason = repairReanchor.reason;
        ledgerSentThisTurn = false;
        turnItems = [
          ...(repairReanchor.reanchor ? [textMessage("system", resumeClientSystem)] : []),
          ...(clientToolsMode
            ? [
                textMessage(
                  "system",
                  buildClientToolResumeReminder(tools, args.tool_choice, {
                    clientSystemReanchored: repairReanchor.reanchor,
                  }),
                ),
              ]
            : []),
          textMessage(
            "user",
            buildRepairPrompt(classification.reason, tools, classification.badText, repairs, {
              echoBadReply: false,
              resumed: true,
            }),
          ),
        ];
      }
    }
  }

  async *streamOpenAI(
    args: OpenAICallArgs,
    ctx: ProviderCallContext,
  ): AsyncGenerator<string, void, unknown> {
    const completion = await this.callOpenAI({ ...args, stream: false }, ctx);
    yield* synthesizeChatCompletionStream(completion, args.model);
  }

  // ── Shaping ────────────────────────────────────────────────────────

  private clientToolPrompt(tools: unknown, toolChoice: unknown): string {
    const prompt = buildClientToolSystemPrompt(tools);
    const note = toolChoiceNote(toolChoice);
    return note === undefined ? prompt : `${prompt}\n\n${note}`;
  }

  private protocolViolation(
    classification: Extract<ReplyClassification, { kind: "invalid" }>,
    repairs: number,
  ): PrismError {
    const reasonText =
      classification.reason === "side_effect"
        ? "the model kept claiming side effects without emitting tool_calls"
        : classification.reason === "invalid_tool_name"
          ? "the model kept requesting tool names the client did not offer"
          : classification.reason === "native_exec"
            ? "the model kept using the Prism sandbox instead of the client's tools"
            : classification.reason === "exec_carrier"
              ? "the model kept sending client tool requests through the truncated exec channel instead of the text envelope"
              : "the model kept returning empty replies";
    return new PrismError(
      `Prism client-tool protocol violation after ${repairs} repair turn(s): ${reasonText} (${classification.detail}).`,
      502,
      "prism_tool_protocol_violation",
    );
  }

  private completion(
    model: string,
    body: {
      content: string | null;
      toolCalls: ClientToolCall[];
      finishReason: "stop" | "tool_calls";
      reasoning?: string;
    },
    meta: {
      jobId: string;
      attempt: number;
      requestId: string | undefined;
      conversationId: string | undefined;
      previousResponseId?: string | undefined;
      listenSnapshot?: unknown;
      /** False when the Prism turn was early-stopped (pending exec_command) — never resume it. */
      resumeSafe: boolean;
      /** True when this turn continued an existing Prism conversation. */
      resumed?: boolean;
      resumeSource?: ResumePlan["source"] | undefined;
      /** Client-system policy in force for this request. */
      resumeSystemMode?: ResumeSystemMode;
      /** True when this turn's wire carried the client system (fresh or re-anchor). */
      systemSent?: boolean;
      systemReanchorReason?: string;
      /** True when this turn's wire carried the continuity ledger. */
      ledgerSent?: boolean;
      /** Serialized wire input actually sent to Prism (UTF-8 bytes). */
      inputBytes?: number;
      /** True when the transcript was trimmed to the transport budget. */
      transcriptCompacted?: boolean;
      startedAt: number;
      toolMode: "client_tools" | "chat";
      source: string;
      upstreamModel: string;
      effortRequested: string;
      effortSent: string;
      effortApplied: string | undefined;
      workerId: string | undefined;
    },
  ): Record<string, unknown> {
    const message: Record<string, unknown> = {
      role: "assistant",
      content: body.content !== null && body.content.length > 0 ? body.content : null,
    };
    if (typeof body.reasoning === "string" && body.reasoning.length > 0) {
      message["reasoning_content"] = body.reasoning;
      message["reasoning"] = body.reasoning;
    }
    if (body.toolCalls.length > 0) {
      message["tool_calls"] = body.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      }));
    }
    // Prism exposes no token usage. The completion carries NO usage object
    // (recorded as null downstream) rather than a chars/4 estimate.
    log.info("prism turn completed", {
      provider: this.providerName,
      jobId: meta.jobId,
      attempt: meta.attempt,
      finishReason: body.finishReason,
      toolCalls: body.toolCalls.length,
      source: meta.source,
      upstreamModel: meta.upstreamModel,
      effortSent: meta.effortSent,
      effortApplied: meta.effortApplied ?? null,
      workerId: meta.workerId ?? null,
      resumed: meta.resumed ?? false,
      resumeSource: meta.resumeSource ?? null,
      conversationId: meta.conversationId ?? null,
      resumeSystemMode: meta.resumeSystemMode ?? null,
      systemSent: meta.systemSent ?? null,
      systemReanchorReason: meta.systemReanchorReason ?? null,
      ledgerSent: meta.ledgerSent ?? null,
      durationMs: this.now() - meta.startedAt,
    });
    return {
      id: `chatcmpl-prism-${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: body.finishReason }],
      prism: {
        job_id: meta.jobId,
        attempt: meta.attempt,
        tool_mode: meta.toolMode,
        source: meta.source,
        upstream_model: meta.upstreamModel,
        reasoning_effort: meta.effortSent,
        ...(meta.effortRequested !== meta.effortSent
          ? { reasoning_effort_requested: meta.effortRequested }
          : {}),
        ...(meta.effortApplied !== undefined
          ? { reasoning_effort_applied: meta.effortApplied }
          : {}),
        ...(meta.workerId !== undefined ? { worker_id: meta.workerId } : {}),
        ...(meta.requestId !== undefined ? { request_id: meta.requestId } : {}),
        ...(meta.inputBytes !== undefined ? { input_bytes: meta.inputBytes } : {}),
        ...(meta.transcriptCompacted ? { transcript_compacted: true } : {}),
        // Continuity: `resumed` says whether THIS turn continued an existing
        // Prism conversation (and how it was matched). The ids below let a
        // client round-trip continuity explicitly; the proxy also remembers
        // them server-side by tool_call_id / final-answer fingerprint, so
        // plain OpenAI harnesses (OpenCode …) resume without doing anything.
        resumed: meta.resumed ?? false,
        ...(meta.resumed && meta.resumeSource !== undefined
          ? { resume_source: meta.resumeSource }
          : {}),
        // System-retention experiment surface (2026-09-18): lets a harness prove
        // per request whether the client system / ledger travelled on the wire.
        ...(meta.resumeSystemMode !== undefined
          ? { resume_system_mode: meta.resumeSystemMode }
          : {}),
        ...(meta.systemSent !== undefined ? { system_sent: meta.systemSent } : {}),
        ...(meta.resumed && meta.systemReanchorReason !== undefined
          ? { system_reanchor_reason: meta.systemReanchorReason }
          : {}),
        ...(meta.resumed && meta.ledgerSent !== undefined ? { ledger_sent: meta.ledgerSent } : {}),
        // An early-stopped turn left a pending Prism exec — do not advertise
        // resume ids or clients would continue an interrupted Codex turn.
        ...(meta.resumeSafe && meta.conversationId !== undefined
          ? { conversation_id: meta.conversationId }
          : {}),
        ...(meta.resumeSafe && meta.previousResponseId !== undefined
          ? { previous_response_id: meta.previousResponseId }
          : {}),
        ...(meta.resumeSafe && meta.listenSnapshot !== undefined && meta.listenSnapshot !== null
          ? { codex_listen_snapshot: redactListenSnapshotForClient(meta.listenSnapshot) }
          : {}),
        ...(meta.resumeSafe ? {} : { resume_safe: false }),
      },
    };
  }
}

function envInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Emit a finished `chat.completion` as an OpenAI-style SSE stream: role,
 * content pieces, tool calls, finish, usage, `[DONE]`.
 */
export function* synthesizeChatCompletionStream(
  completion: Record<string, unknown>,
  model: string,
): Generator<string, void, unknown> {
  const id =
    typeof completion["id"] === "string" ? completion["id"] : `chatcmpl-prism-${Date.now()}`;
  const created =
    typeof completion["created"] === "number"
      ? completion["created"]
      : Math.floor(Date.now() / 1000);
  const choices = Array.isArray(completion["choices"]) ? completion["choices"] : [];
  const first = isRecord(choices[0]) ? choices[0] : {};
  const message = isRecord(first["message"]) ? first["message"] : {};
  const content = typeof message["content"] === "string" ? message["content"] : "";
  const reasoningRaw = message["reasoning_content"] ?? message["reasoning"];
  const reasoning = typeof reasoningRaw === "string" ? reasoningRaw : "";
  const toolCalls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  const finishReason = typeof first["finish_reason"] === "string" ? first["finish_reason"] : "stop";

  const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;

  yield chunk({ role: "assistant", content: "" });
  for (let offset = 0; offset < reasoning.length; offset += SSE_CONTENT_PIECE_CHARS) {
    const piece = reasoning.slice(offset, offset + SSE_CONTENT_PIECE_CHARS);
    yield chunk({ reasoning_content: piece, reasoning: piece });
  }
  for (let offset = 0; offset < content.length; offset += SSE_CONTENT_PIECE_CHARS) {
    yield chunk({ content: content.slice(offset, offset + SSE_CONTENT_PIECE_CHARS) });
  }
  for (let index = 0; index < toolCalls.length; index++) {
    const raw = toolCalls[index];
    if (!isRecord(raw)) continue;
    const fn = isRecord(raw["function"]) ? raw["function"] : {};
    yield chunk({
      tool_calls: [
        {
          index,
          id: raw["id"],
          type: "function",
          function: { name: fn["name"], arguments: fn["arguments"] ?? "" },
        },
      ],
    });
  }
  yield chunk({}, finishReason);
  if (isRecord(completion["usage"])) {
    yield `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: completion["usage"] })}\n\n`;
  }
  yield "data: [DONE]\n\n";
}
