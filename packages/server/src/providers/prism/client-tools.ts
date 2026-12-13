/**
 * Universal client-tool protocol for Prism / Astra.
 *
 * Prism's runtime only knows its own sandbox tool — live it is a
 * `custom_tool_call` named `exec` whose input is JavaScript (with
 * `tools.exec_command(...)` inside); custom OpenAI `tools[]` never fire
 * natively. This module teaches the model how to request *client-side* tools
 * and parses whatever comes back:
 *
 *   1. Carrier of record: assistant TEXT that is exactly
 *      `{"tool_calls":[{"id","name","arguments"}],"content":null}`.
 *      The text channel is the only one Prism delivers in full.
 *   2. Salvage: a native exec call whose (complete) input carries
 *      `{"cmd":"__client_tool__","client_tool":{"id","name","arguments"}}`.
 *      Prism truncates exec input previews to ~360 chars, so this is
 *      accepted only when the agent marks it complete; otherwise the model is
 *      repaired toward the text envelope (`exec_carrier`).
 *
 * Any other native exec (real shell) is never remapped onto a guessed client
 * tool; it is repaired toward the envelope (`native_exec`).
 *
 * Everything here is pure and side-effect free so it can be unit tested
 * without a browser or a Prism session.
 */

export const CLIENT_TOOL_CMD = "__client_tool__";
export const CLIENT_TOOL_CMD_PREFIX = "__client_tool__ ";

/** Prism-native tool names that must never be surfaced as client tools. */
export const PRISM_NATIVE_TOOL_NAMES = new Set(["exec", "exec_command", "functions.exec_command"]);

/** OpenAI `message.tool_calls[]` entry as emitted to clients. */
export interface ClientToolCall {
  id: string;
  name: string;
  /** JSON-encoded arguments object (OpenAI wire shape). */
  arguments: string;
}

/** Native Prism `function_call` item (from `response.output` or live progress). */
export interface PrismFunctionCall {
  call_id: string;
  name: string;
  arguments: string;
}

export interface ClientToolDefinition {
  name: string;
  description: string;
  parameters: unknown;
}

/**
 * The ONLY success paths are `json` (assistant-text envelope, the carrier of
 * record) and `carrier` (complete native exec carrier, salvage). A real
 * sandbox shell call is never remapped onto a guessed client tool.
 */
export type ReplyClassification =
  | {
      kind: "tool_calls";
      calls: ClientToolCall[];
      content: string | null;
      source: "carrier" | "json";
    }
  | { kind: "final"; content: string; source: "json" | "text" }
  | { kind: "invalid"; reason: InvalidReplyReason; detail: string; badText: string };

export type InvalidReplyReason =
  | "invalid_tool_name"
  | "side_effect"
  | "native_exec"
  /** Model wrapped a client tool in the exec channel, which Prism truncates. */
  | "exec_carrier"
  | "empty";

const DEFAULT_PROMPT_BUDGET_CHARS = 14_000;
const MIN_SCHEMA_CHARS = 300;
const MAX_SCHEMA_CHARS = 900;
const DESCRIPTION_CHARS = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (isRecord(part) && typeof part["text"] === "string") return part["text"];
        return "";
      })
      .join("");
  }
  if (content == null) return "";
  return String(content);
}

function randomCallId(): string {
  return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Normalize any argument payload into a JSON object string. */
export function stringifyToolArguments(args: unknown): string {
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (trimmed.length === 0) return "{}";
    const parsed = safeJsonParse(trimmed);
    if (isRecord(parsed)) return JSON.stringify(parsed);
    return JSON.stringify({ _raw: args });
  }
  if (args === undefined || args === null) return "{}";
  if (isRecord(args)) return JSON.stringify(args);
  return JSON.stringify({ _raw: args });
}

/** Parse tool arguments (string or object) into an object; `{}` on failure. */
export function parseToolArguments(args: unknown): Record<string, unknown> {
  if (isRecord(args)) return { ...args };
  if (typeof args === "string") {
    const parsed = safeJsonParse(args.trim());
    return isRecord(parsed) ? parsed : {};
  }
  return {};
}

/**
 * Normalize one OpenAI / Responses tool declaration into a chat `function` tool.
 * Accepts:
 *   - `{type:"function", function:{name,...}}`
 *   - flat `{name,...}` / `{type:"function", name,...}`
 *   - Responses custom: `{type:"custom", custom:{name,...}}`
 *   - malformed custom with top-level `.name` (OpenCode skill / 12th tool)
 * Never leaves a `type:"custom"` tool with only top-level `.name` — that shape
 * is rejected by OpenAI Responses (`tools[i].custom.name` required).
 */
export function normalizeOpenAIToolDeclaration(tool: unknown): Record<string, unknown> | undefined {
  if (!isRecord(tool)) return undefined;
  const type = typeof tool["type"] === "string" ? tool["type"] : "function";

  if (type === "custom") {
    const custom = isRecord(tool["custom"]) ? tool["custom"] : tool;
    const name = custom["name"];
    if (typeof name !== "string" || name.length === 0) return undefined;
    const fn: Record<string, unknown> = { name };
    if (typeof custom["description"] === "string") fn["description"] = custom["description"];
    else if (typeof tool["description"] === "string") fn["description"] = tool["description"];
    const params = custom["parameters"] ?? custom["input_schema"] ?? custom["format"];
    if (params !== undefined) fn["parameters"] = params;
    if (custom["strict"] !== undefined) fn["strict"] = custom["strict"];
    else if (tool["strict"] !== undefined) fn["strict"] = tool["strict"];
    return { type: "function", function: fn };
  }

  if (isRecord(tool["function"])) {
    const fn = tool["function"];
    const name = fn["name"];
    if (typeof name !== "string" || name.length === 0) return undefined;
    return { type: "function", function: { ...fn, name } };
  }

  const name = tool["name"];
  if (typeof name !== "string" || name.length === 0) return undefined;
  const fn: Record<string, unknown> = { name };
  if (typeof tool["description"] === "string") fn["description"] = tool["description"];
  if (tool["parameters"] !== undefined) fn["parameters"] = tool["parameters"];
  else if (tool["input_schema"] !== undefined) fn["parameters"] = tool["input_schema"];
  if (tool["strict"] !== undefined) fn["strict"] = tool["strict"];
  return { type: "function", function: fn };
}

/** Normalize a tools[] array to chat function tools; drops unusable entries. */
export function normalizeOpenAIToolsArray(tools: unknown): Record<string, unknown>[] {
  if (!Array.isArray(tools)) return [];
  const out: Record<string, unknown>[] = [];
  for (const tool of tools) {
    const normalized = normalizeOpenAIToolDeclaration(tool);
    if (normalized !== undefined) out.push(normalized);
  }
  return out;
}

/** Accept OpenAI nested `{type:"function",function:{...}}`, flat `{name,...}`, or Responses `custom`. */
export function toolDefinitionsFromTools(tools: unknown): ClientToolDefinition[] {
  const out: ClientToolDefinition[] = [];
  for (const tool of normalizeOpenAIToolsArray(tools)) {
    const fn = isRecord(tool["function"]) ? tool["function"] : undefined;
    if (!fn) continue;
    const name = fn["name"];
    if (typeof name !== "string" || name.length === 0) continue;
    out.push({
      name,
      description: typeof fn["description"] === "string" ? fn["description"] : "",
      parameters: fn["parameters"] ?? fn["input_schema"] ?? {},
    });
  }
  return out;
}

export function toolNamesFromTools(tools: unknown): string[] {
  return toolDefinitionsFromTools(tools).map((tool) => tool.name);
}

/** True when the request carries usable client tools (`tool_choice: "none"` opts out). */
export function requestWantsClientTools(tools: unknown, toolChoice: unknown): boolean {
  if (toolChoice === "none") return false;
  return toolNamesFromTools(tools).length > 0;
}

const WRITE_LIKE_TOOL_RE =
  /(write|edit|bash|shell|run|create|apply|patch|str_replace|todo|execute)/i;

export function toolsIncludeWriteLike(tools: unknown): boolean {
  return toolNamesFromTools(tools).some((name) => WRITE_LIKE_TOOL_RE.test(name));
}

/**
 * Prose that claims a write/exec side effect happened. Only meaningful when
 * the reply carries no tool calls and the client offered write-like tools.
 */
const SIDE_EFFECT_CLAIM_RE = new RegExp(
  [
    String.raw`(?:created|wrote|written|saved|updated)\b[^\n]{0,120}?\b(?:file|directory|dir|folder)s?\b`,
    String.raw`(?:created|wrote|written|saved|updated)\s*:`,
    String.raw`(?:created|wrote|written|saved|updated)\b[^\n]{0,100}?(?:` +
      "`[\\w./-]+\\.[a-zA-Z0-9]+`" +
      String.raw`|[\w./-]+\.(?:txt|md|json|ts|tsx|js|jsx|py|go|rs|css|html|yml|yaml|toml|sh)\b)`,
    String.raw`\bran\b[^\n]{0,60}?\bcommands?\b`,
    String.raw`\b(?:file|directory|dir|folder)s?\b[^\n]{0,60}?\b(?:created|wrote|written|saved|updated)\b`,
  ].join("|"),
  "is",
);

export function contentClaimsSideEffect(content: unknown): boolean {
  if (typeof content !== "string") return false;
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;
  return SIDE_EFFECT_CLAIM_RE.test(trimmed);
}

/** Looks like a shell transcript / fake directory tree (anti-hallucination). */
const FABRICATED_TOOL_OUTPUT_RE = new RegExp(
  [
    String.raw`(?:^|\n)\s*(?:total\s+\d+|drwx|[-rwx]{9,10}\s+\d+)`,
    String.raw`(?:^|\n)\s*(?:package\.json|src/index\.ts|node_modules/|README\.md)\b`,
    String.raw`(?:^|\n)\s*(?:\\$ |# )?(?:ls|cat|rg|find|pwd|cd|tree|head|tail)\b[^\n]{0,80}(?:\n|$)`,
    String.raw`(?:Directory of |Listing of |files? in (?:the )?(?:current )?(?:project|directory|folder))`,
    String.raw`codex_workspace|/sandboxes/proxy|crixet-backend`,
  ].join("|"),
  "im",
);

export function contentLooksLikeFabricatedToolOutput(content: unknown): boolean {
  if (typeof content !== "string") return false;
  const trimmed = content.trim();
  if (trimmed.length < 8) return false;
  return FABRICATED_TOOL_OUTPUT_RE.test(trimmed);
}

/**
 * Prose that abandons the client's task for Prism/Codex notebook or sandbox
 * narrative (the failure mode when resume drops OpenAI tool-result history).
 */
//
// Deliberately first-person / Prism-specific: a bare "the sandbox" or "this
// codex" would fire on legitimate coding prose (this repo ships `sandbox.ts`),
// and after `maxRepairs` that turns a correct answer into a protocol violation.
const NOTEBOOK_ABANDONMENT_RE = new RegExp(
  [
    // "my notebook", "my sandbox", "my codex session", "my prism session"
    String.raw`\bmy\s+(?:notebook|sandbox|codex(?:\s+session)?|prism(?:\s+session)?)\b`,
    // "this notebook" / "the notebook" — notebook is never a client-tool concept
    String.raw`\b(?:the|this)\s+notebook\b`,
    // "in/inside/from/check/checking/look(ing) at the|this sandbox|codex"
    String.raw`\b(?:in|inside|from|within|check|checking|look|looking\s+at|inspect|inspecting|explore|exploring)\s+(?:the|this)\s+(?:sandbox|codex(?:\s+session)?|prism(?:\s+session)?)\b`,
    // "I am in a sandbox", "I'm inside the notebook"
    String.raw`\bI\s+(?:am|'m)\s+(?:in|inside)\s+(?:a\s+|the\s+|this\s+)?(?:notebook|sandbox|codex)\b`,
    // Prism sandbox identity leaking into client prose
    String.raw`codex_workspace|/sandboxes/proxy|crixet-backend|/home/user/`,
    String.raw`\b(?:open|opening|looking\s+at)\s+(?:my\s+)?notebook\b`,
    String.raw`\b(?:workspace|sandbox)\s+(?:URL|token|session)\b`,
    // Refusing the client's tools/workspace ("I don't have access to your repo")
    String.raw`\bI\s+don'?t\s+have\s+(?:direct\s+)?(?:access\s+to\s+)?(?:your|the\s+client(?:'s)?)\s+(?:files?|repo(?:sitory)?|workspace|machine|filesystem|project|codebase|tools?|environment)\b`,
  ].join("|"),
  "i",
);

export function contentAbandonsTaskForNotebook(content: unknown): boolean {
  if (typeof content !== "string") return false;
  const trimmed = content.trim();
  if (trimmed.length < 12) return false;
  return NOTEBOOK_ABANDONMENT_RE.test(trimmed);
}

// ── System prompt ────────────────────────────────────────────────────────

function truncateJson(value: unknown, maxChars: number): string {
  let raw: string;
  try {
    raw = JSON.stringify(value);
  } catch {
    raw = String(value);
  }
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(0, maxChars - 3))}...`;
}

function placeholderForSchema(schema: unknown, key: string): unknown {
  if (!isRecord(schema)) return `<${key}>`;
  if (Array.isArray(schema["enum"]) && schema["enum"].length > 0) return schema["enum"][0];
  const type = Array.isArray(schema["type"]) ? schema["type"][0] : schema["type"];
  switch (type) {
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return true;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return `<${key}>`;
  }
}

/**
 * Build example arguments from the tool's OWN JSON schema (required props
 * first, else the first couple of properties). Never guesses from the tool
 * name, so arbitrary client tools[] get a faithful example.
 */
export function exampleArgsFromSchema(parameters: unknown): string {
  if (!isRecord(parameters) || !isRecord(parameters["properties"])) return "{}";
  const props = parameters["properties"];
  const required = Array.isArray(parameters["required"])
    ? parameters["required"].filter((key): key is string => typeof key === "string" && key in props)
    : [];
  const keys = required.length > 0 ? required : Object.keys(props).slice(0, 2);
  const example: Record<string, unknown> = {};
  for (const key of keys) example[key] = placeholderForSchema(props[key], key);
  return JSON.stringify(example);
}

/**
 * System prompt that teaches the carrier + JSON fallback and lists ONLY the
 * client's exact tool names with (truncated) schemas.
 */
export function buildClientToolSystemPrompt(
  tools: unknown,
  options: { budgetChars?: number } = {},
): string {
  const defs = toolDefinitionsFromTools(tools);
  const names = defs.map((tool) => tool.name);
  const exampleDef = defs[0];
  const exampleName = exampleDef?.name ?? "my_tool";
  const exampleArgs = exampleDef ? exampleArgsFromSchema(exampleDef.parameters) : "{}";
  const budget = options.budgetChars ?? DEFAULT_PROMPT_BUDGET_CHARS;
  const schemaChars = Math.max(
    MIN_SCHEMA_CHARS,
    Math.min(MAX_SCHEMA_CHARS, Math.floor(budget / Math.max(1, defs.length))),
  );

  const lines: string[] = [
    "You are operating behind a universal tool-calling proxy for an OpenAI-compatible client.",
    "This runtime cannot invoke the client's tools itself: the CLIENT executes tools after you",
    "emit a tool request, then sends the results back. Never claim a side effect (file write,",
    "shell command, API call) without emitting a tool request first.",
    "",
    "Agent loop: emit tool request -> client runs the tool and replies with a tool result ->",
    "continue until you can give a final answer with no further tool requests.",
    "",
    "ALLOWED TOOL NAMES (hard allow-list, exact strings, never invent others):",
    names.length > 0 ? `  ${names.join(", ")}` : "  (none)",
    "Never use runtime-native names such as exec, exec_command or functions.exec_command as client",
    "tool names unless that exact string appears in the allow-list above.",
    "",
    "HOW TO REQUEST CLIENT TOOLS — your ENTIRE reply text must be exactly one JSON object",
    "(no markdown fences, no prose before or after it):",
    '{"tool_calls":[{"id":"call_<id>","name":"<exact tool name>","arguments":{...}}],"content":null}',
    `Example using "${exampleName}": {"tool_calls":[{"id":"call_1","name":"${exampleName}","arguments":${exampleArgs}}],"content":null}`,
    'Final answer with no more tools: {"tool_calls":[],"content":"<final answer text>"}',
    "(A plain-prose final answer is also accepted when no tool is needed.)",
    "",
    "CRITICAL — NO SANDBOX, NO exec: this runtime's exec / exec_command / shell / filesystem are",
    "DISABLED and are NOT the client's machine. Do not call exec for ANY reason — not to run",
    'commands, not to inspect files, and not to "send" a tool request: exec input is NOT delivered',
    `to the client (it is truncated and discarded, even when wrapped as ${CLIENT_TOOL_CMD}), and any`,
    "exec call aborts your turn, which is then sent back to you for repair. If shell or file access",
    "is needed, request the CLIENT tool from the allow-list that does it, via the JSON reply above.",
    "Never invent file listings, directory trees, or command transcripts in content.",
    "Never invent paths like /codex_workspace/... or sandbox URLs — those are NOT the client.",
    "When a tool result is present in the conversation, your answer MUST quote that exact result text.",
    "NEVER abandon the user's OBJECTIVE for notebook/sandbox/codex chatter. Stay on the client's task.",
    "Follow-up turns resume the SAME conversation: these instructions, the user's OBJECTIVE and every tool result stay in its history — rely on them and quote them verbatim when asked.",
    "",
    "Rules:",
    "- Use ONLY the exact tool names from the allow-list; arguments must follow that tool's schema.",
    "- arguments must be a JSON object, never a string.",
    "- id must be unique per call (call_ followed by hex).",
    "- When asked for several tools, put one entry per tool in tool_calls (parallel work is fine).",
    "- Never say you created/wrote/ran anything unless a tool result confirmed it.",
    "- When requesting tools, content MUST be null — no fabricated output alongside tool_calls.",
    "",
    "Available tools:",
  ];
  if (defs.length === 0) lines.push("  (none)");
  for (const tool of defs) {
    const description =
      tool.description.length > DESCRIPTION_CHARS
        ? `${tool.description.slice(0, DESCRIPTION_CHARS)}…`
        : tool.description;
    lines.push(description.length > 0 ? `- ${tool.name}: ${description}` : `- ${tool.name}`);
    lines.push(`  parameters: ${truncateJson(tool.parameters ?? {}, schemaChars)}`);
  }
  return lines.join("\n");
}

export interface ResumeReminderOptions {
  /**
   * True when the CLIENT system text travels again in this delta (mode
   * `always`, or a changed client system / repair turn in mode `once`).
   * False when the system anchored on the fresh turn is relied upon — live
   * prove 2026-09-18 21:20Z: a REGISTERED Prism conversation retains the
   * fresh-turn system item across continues (Sol ×2, Terra ×1, zero re-send).
   */
  clientSystemReanchored?: boolean;
}

/**
 * Short protocol reminder for a RESUMED Prism turn. Keeps the allow-list and
 * the envelope fresh without re-sending every tool schema on every round.
 * Whether the CLIENT system is re-anchored ahead of it is the provider's
 * call (`PRISM_RESUME_SYSTEM`); the first line tells the model which case
 * applies so it never assumes its instructions vanished.
 */
export function buildClientToolResumeReminder(
  tools: unknown,
  toolChoice?: unknown,
  options: ResumeReminderOptions = {},
): string {
  const names = toolNamesFromTools(tools);
  const lines = [
    options.clientSystemReanchored === false
      ? "Tool-proxy protocol reminder (same conversation continues; the client system instructions you received at the start of this conversation still apply in full — keep that identity and those rules)."
      : "Tool-proxy protocol reminder (same conversation continues; client system instructions are re-anchored above when the client sent them).",
    `ALLOWED CLIENT TOOL NAMES (exact, hard allow-list): ${names.length > 0 ? names.join(", ") : "(none)"}`,
    'To request tools, your ENTIRE reply must be one JSON object: {"tool_calls":[{"id":"call_<id>","name":"<exact name>","arguments":{...}}],"content":null}',
    'Final answer: {"tool_calls":[],"content":"<answer>"} or plain prose. Never call exec/exec_command (disabled; not the client).',
    'Messages labelled "Tool result for <id> / <name>" are the client\'s real outputs of the tools you requested — use them; never invent file listings or command output.',
    "Stay on the user's original OBJECTIVE. Never talk about a notebook, sandbox or codex session.",
  ];
  // The fresh system prompt carried the client's tool_choice directive; on a
  // resumed turn only this reminder is new to Prism, so it must repeat it —
  // otherwise `tool_choice=required` silently degrades to `auto` after round 1.
  const note = toolChoiceReminderNote(toolChoice);
  if (note !== undefined) lines.push(note);
  return lines.join("\n");
}

/** `tool_choice` directive, phrased for the model (shared by fresh + resumed prompts). */
/**
 * Continuity ledger for RESUMED client_tools turns.
 *
 * Live prove 2026-09-18: Prism resume keeps the same `conversation_id` but
 * does NOT reliably retain prior user / tool-result text across continues
 * (chat-mode MANGO probe and OpenCode tool-result recall both only saw the
 * newest delta). Re-state the ORIGINAL user OBJECTIVE and every prior client
 * tool result in the resume delta so the model can quote them, while still
 * using the same Prism conversation (Bennett durability/cost goal).
 */
export function buildClientToolsContinuityLedger(messages: unknown[]): string | undefined {
  let objective: string | undefined;
  const toolBlocks: string[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    const role = typeof raw["role"] === "string" ? raw["role"] : "";
    if (role === "user" && objective === undefined) {
      const text = contentToText(raw["content"]).trim();
      if (text.length > 0)
        objective = text.length > 2000 ? `${text.slice(0, 1600)}\n…\n${text.slice(-300)}` : text;
      continue;
    }
    if (role === "tool" || role === "function" || raw["type"] === "function_call_output") {
      const callId =
        typeof raw["tool_call_id"] === "string"
          ? raw["tool_call_id"]
          : typeof raw["call_id"] === "string"
            ? raw["call_id"]
            : typeof raw["id"] === "string"
              ? raw["id"]
              : "";
      const name = typeof raw["name"] === "string" ? raw["name"] : "";
      let output = contentToText(raw["content"]).trim();
      if (output.length > 1500) output = `${output.slice(0, 1100)}\n…\n${output.slice(-300)}`;
      const label =
        name.length > 0 ? `[Tool result for ${callId} / ${name}]` : `[Tool result for ${callId}]`;
      toolBlocks.push(`${label}\n${output.length > 0 ? output : "(empty)"}`);
    }
  }
  if (objective === undefined && toolBlocks.length === 0) return undefined;
  const lines: string[] = [
    "[CONTINUITY LEDGER — same Prism conversation; prior user/tool text is re-stated because resume deltas alone are not retained]",
  ];
  if (objective !== undefined) {
    lines.push("", "ORIGINAL USER OBJECTIVE:", objective);
  }
  if (toolBlocks.length > 0) {
    lines.push("", `PRIOR CLIENT TOOL RESULTS (${toolBlocks.length}):`, ...toolBlocks);
  }
  lines.push(
    "",
    "[END CONTINUITY LEDGER — the NEW MESSAGES / FINAL MESSAGE below are what you must respond to; quote ledger anchors when the user asks]",
  );
  return lines.join("\n");
}

export function toolChoiceReminderNote(toolChoice: unknown): string | undefined {
  if (toolChoice === "required")
    return "THIS TURN the client REQUIRES a tool request (tool_choice=required): reply with the tool_calls JSON, not a final answer.";
  if (
    isRecord(toolChoice) &&
    isRecord(toolChoice["function"]) &&
    typeof toolChoice["function"]["name"] === "string"
  ) {
    return `THIS TURN the client REQUIRES a call to the tool "${toolChoice["function"]["name"]}" (tool_choice): reply with the tool_calls JSON.`;
  }
  return undefined;
}

// ── Carrier parsing ──────────────────────────────────────────────────────

function shapeClientTool(raw: unknown, fallbackId?: string): ClientToolCall | undefined {
  if (!isRecord(raw)) return undefined;
  let name = raw["name"];
  let args: unknown = raw["arguments"];
  if ((typeof name !== "string" || name.length === 0) && isRecord(raw["function"])) {
    const fn = raw["function"];
    name = fn["name"];
    if ("arguments" in fn) args = fn["arguments"];
  }
  if (typeof name !== "string" || name.length === 0) return undefined;
  const id = raw["id"] ?? raw["call_id"];
  return {
    id: typeof id === "string" && id.length > 0 ? id : (fallbackId ?? randomCallId()),
    name,
    arguments: stringifyToolArguments(args),
  };
}

function shapeFromCarrierBody(body: string, fallbackId?: string): ClientToolCall | undefined {
  const parsed = safeJsonParse(body.trim());
  if (!isRecord(parsed)) return undefined;
  const inner = isRecord(parsed["client_tool"]) ? parsed["client_tool"] : parsed;
  return shapeClientTool(inner, fallbackId);
}

/**
 * Recovered Prism `exec` input (JavaScript source) as surfaced by prism-agent:
 * `{"exec_input": "<js>", "truncated": bool}`. Prism only exposes ~360 chars
 * of the event preview, so a truncated input can never be trusted as a carrier.
 */
export interface ExecInputArgs {
  input: string;
  truncated: boolean;
}

export function parseExecInputArgs(argumentsValue: unknown): ExecInputArgs | undefined {
  const args = parseToolArguments(argumentsValue);
  if (typeof args["exec_input"] !== "string") return undefined;
  return { input: args["exec_input"], truncated: args["truncated"] === true };
}

/** True when the model tried to send a client tool through exec (any completeness). */
export function execInputMentionsCarrier(argumentsValue: unknown): boolean {
  const exec = parseExecInputArgs(argumentsValue);
  return exec !== undefined && exec.input.includes(CLIENT_TOOL_CMD);
}

/**
 * Best-effort JS object literal -> JSON: quote bare keys, turn single-quoted
 * strings into double-quoted ones, drop trailing commas. Good enough for the
 * `{cmd:"__client_tool__", client_tool:{id:"…", name:"…", arguments:{…}}}`
 * shapes a model writes inside exec JavaScript.
 */
function looseObjectToJson(text: string): unknown {
  const direct = safeJsonParse(text);
  if (direct !== undefined) return direct;
  let out = "";
  let inString: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString !== null) {
      if (escape) {
        escape = false;
        out += ch;
      } else if (ch === "\\") {
        escape = true;
        out += ch;
      } else if (ch === inString) {
        inString = null;
        out += '"';
      } else if (ch === '"' && inString === "'") {
        out += '\\"';
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      out += '"';
      continue;
    }
    out += ch;
  }
  out = out.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":').replace(/,\s*([}\]])/g, "$1");
  return safeJsonParse(out);
}

/** Every balanced `{…}` in `text` that mentions `client_tool`, parsed leniently. */
function carrierObjectsInJs(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const marker = text.indexOf(CLIENT_TOOL_CMD, cursor);
    if (marker === -1) break;
    // Walk back to the object that contains this marker.
    let start = text.lastIndexOf("{", marker);
    let candidate: Record<string, unknown> | undefined;
    while (start !== -1) {
      const balanced = firstBalancedObject(text.slice(start));
      if (balanced !== undefined && balanced.includes(CLIENT_TOOL_CMD)) {
        const parsed = looseObjectToJson(balanced);
        if (
          isRecord(parsed) &&
          (isRecord(parsed["client_tool"]) || typeof parsed["client_tool"] === "string")
        ) {
          candidate = parsed;
          cursor = start + balanced.length;
          break;
        }
      }
      start = start > 0 ? text.lastIndexOf("{", start - 1) : -1;
    }
    if (candidate === undefined) {
      cursor = marker + CLIENT_TOOL_CMD.length;
      continue;
    }
    found.push(candidate);
  }
  return found;
}

function carrierFromArgsObject(
  args: Record<string, unknown>,
  fallbackId?: string,
): ClientToolCall | undefined {
  const cmd = args["cmd"];
  if (typeof cmd !== "string") return undefined;
  const trimmedCmd = cmd.trim();
  if (trimmedCmd === CLIENT_TOOL_CMD) {
    let clientTool: unknown = args["client_tool"];
    if (typeof clientTool === "string") clientTool = looseObjectToJson(clientTool);
    return shapeClientTool(clientTool, fallbackId);
  }
  if (trimmedCmd.startsWith(CLIENT_TOOL_CMD_PREFIX)) {
    return shapeFromCarrierBody(trimmedCmd.slice(CLIENT_TOOL_CMD_PREFIX.length), fallbackId);
  }
  return undefined;
}

/**
 * Parse native tool arguments as `__client_tool__` carrier(s). Handles the
 * direct `{cmd, client_tool}` shape, the `"__client_tool__ {…}"` string, and
 * a COMPLETE recovered exec JavaScript input containing one or more
 * `tools.exec_command({cmd:"__client_tool__", client_tool:{…}})` calls.
 * Returns `[]` for real shell commands and for truncated exec input.
 */
export function parseClientToolCarriers(
  argumentsValue: unknown,
  fallbackId?: string,
): ClientToolCall[] {
  if (typeof argumentsValue === "string") {
    const trimmed = argumentsValue.trim();
    if (trimmed.startsWith(CLIENT_TOOL_CMD_PREFIX)) {
      const one = shapeFromCarrierBody(trimmed.slice(CLIENT_TOOL_CMD_PREFIX.length), fallbackId);
      return one ? [one] : [];
    }
  }
  const args = parseToolArguments(argumentsValue);
  const exec = parseExecInputArgs(args);
  if (exec !== undefined) {
    if (exec.truncated) return [];
    const out: ClientToolCall[] = [];
    for (const [index, obj] of carrierObjectsInJs(exec.input).entries()) {
      const shaped = carrierFromArgsObject(obj, index === 0 ? fallbackId : undefined);
      if (shaped !== undefined) out.push(shaped);
    }
    return out;
  }
  const one = carrierFromArgsObject(args, fallbackId);
  return one ? [one] : [];
}

/** Single-carrier convenience (first carrier or `undefined`). */
export function parseClientToolCarrier(
  argumentsValue: unknown,
  fallbackId?: string,
): ClientToolCall | undefined {
  return parseClientToolCarriers(argumentsValue, fallbackId)[0];
}

/** Collect carriers from native Prism function calls (deduplicated by id). */
export function extractCarriersFromNativeCalls(calls: PrismFunctionCall[]): ClientToolCall[] {
  const out: ClientToolCall[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    for (const carrier of parseClientToolCarriers(call.arguments, call.call_id || undefined)) {
      if (seen.has(carrier.id)) continue;
      seen.add(carrier.id);
      out.push(carrier);
    }
  }
  return out;
}

/**
 * Native (non-carrier) calls, i.e. real sandbox shell usage. These are NEVER
 * remapped onto a guessed client tool (no shell→bash/read heuristics); the
 * provider repairs the model toward the `__client_tool__` carrier instead.
 */
export function nonCarrierNativeCalls(calls: PrismFunctionCall[]): PrismFunctionCall[] {
  return calls.filter((call) => parseClientToolCarriers(call.arguments).length === 0);
}

// ── JSON fallback parsing ────────────────────────────────────────────────

export interface ProxyJsonReply {
  toolCalls: ClientToolCall[];
  content: string | null;
}

const FENCE_RE = /```(?:json|JSON)?\s*\r?\n?([\s\S]*?)```/g;

function firstBalancedObject(text: string): string | undefined {
  let start = text.indexOf("{");
  while (start !== -1) {
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    start = text.indexOf("{", start + 1);
  }
  return undefined;
}

function shapeProxyReply(obj: Record<string, unknown>): ProxyJsonReply {
  const rawCalls = Array.isArray(obj["tool_calls"]) ? obj["tool_calls"] : [];
  const toolCalls: ClientToolCall[] = [];
  for (const raw of rawCalls) {
    const shaped = shapeClientTool(raw);
    if (shaped !== undefined) toolCalls.push(shaped);
  }
  const rawContent = obj["content"];
  let content: string | null = null;
  if (typeof rawContent === "string") content = rawContent;
  else if (rawContent !== null && rawContent !== undefined) content = String(rawContent);
  if (toolCalls.length > 0 && (content === null || content.trim().length === 0)) content = null;
  return { toolCalls, content };
}

function looksLikeToolCallsObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Array.isArray(value["tool_calls"]) || value["tool_calls"] === null);
}

function looksLikeContentOnlyObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if ("tool_calls" in value) return looksLikeToolCallsObject(value);
  return "content" in value && (typeof value["content"] === "string" || value["content"] === null);
}

/**
 * Extract the prompted JSON protocol from assistant text.
 *
 * Whole-text objects may be either shape. Embedded objects (fenced or inline)
 * must carry a `tool_calls` array so ordinary prose that happens to mention
 * a `"content"` key is not mistaken for a final-answer envelope.
 */
export function extractProxyJson(text: unknown): ProxyJsonReply | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;

  const whole = safeJsonParse(trimmed);
  if (looksLikeContentOnlyObject(whole)) return shapeProxyReply(whole);

  const candidates: string[] = [];
  for (const match of trimmed.matchAll(FENCE_RE)) {
    const inner = match[1]?.trim();
    if (inner !== undefined && inner.length > 0) candidates.push(inner);
  }
  const balanced = firstBalancedObject(trimmed);
  if (balanced !== undefined) candidates.push(balanced);
  for (const candidate of candidates) {
    const inner = firstBalancedObject(candidate);
    if (inner !== undefined && inner !== candidate) candidates.push(inner);
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const parsed = safeJsonParse(candidate);
    if (looksLikeToolCallsObject(parsed)) return shapeProxyReply(parsed);
  }
  return undefined;
}

// ── Allow-list ───────────────────────────────────────────────────────────

export function disallowedToolNames(
  calls: ReadonlyArray<{ name: string }>,
  allowedNames: ReadonlySet<string>,
): string[] {
  const bad: string[] = [];
  for (const call of calls) {
    if (!allowedNames.has(call.name) && !bad.includes(call.name)) bad.push(call.name);
  }
  return bad;
}

/** Every call names a tool the client actually offered. */
export function toolCallsMatchClient(
  calls: ReadonlyArray<{ name: string }>,
  allowedNames: ReadonlySet<string>,
): boolean {
  return disallowedToolNames(calls, allowedNames).length === 0;
}

// ── Reply classification ─────────────────────────────────────────────────

export interface ClassifyReplyInput {
  text: string;
  nativeCalls: PrismFunctionCall[];
  allowedNames: ReadonlySet<string>;
  /** Apply the side-effect hallucination guard (write-like tools, no prior results). */
  guardSideEffects: boolean;
  /**
   * When true (client_tools mode), reject replies that abandon the user's
   * objective for Prism notebook / sandbox / codex chatter.
   */
  guardNotebookAbandonment?: boolean;
}

function invalid(reason: InvalidReplyReason, detail: string, badText: string): ReplyClassification {
  return { kind: "invalid", reason, detail, badText };
}

function serializeCalls(calls: ReadonlyArray<ClientToolCall>): string {
  return JSON.stringify({
    tool_calls: calls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: parseToolArguments(call.arguments),
    })),
    content: null,
  });
}

/**
 * Decide what a completed Astra turn means for the client when it offered
 * tools: real `tool_calls`, a final answer, or an invalid reply that needs a
 * repair turn. Only names from the allow-list ever leave this function.
 */
export function classifyClientToolReply(input: ClassifyReplyInput): ReplyClassification {
  const carriers = extractCarriersFromNativeCalls(input.nativeCalls);
  if (carriers.length > 0) {
    const bad = disallowedToolNames(carriers, input.allowedNames);
    if (bad.length > 0) {
      return invalid(
        "invalid_tool_name",
        `carrier used tool name(s) not offered by the client: ${bad.join(", ")}`,
        serializeCalls(carriers),
      );
    }
    return { kind: "tool_calls", calls: carriers, content: null, source: "carrier" };
  }

  const text = input.text.trim();
  const proxy = extractProxyJson(text);
  // Real sandbox exec_command (non-carrier): never accept as final text and
  // never remap onto a guessed client tool. Always repair toward the carrier.
  const native = nonCarrierNativeCalls(input.nativeCalls);
  if (native.length > 0) {
    const triedCarrier = native.some((call) => execInputMentionsCarrier(call.arguments));
    const echoed = JSON.stringify({
      tool_calls: native.map((call) => {
        const exec = parseExecInputArgs(call.arguments);
        return {
          id: call.call_id,
          name: call.name,
          arguments: exec
            ? { exec_input: exec.input.slice(0, 400), truncated_by_runtime: exec.truncated }
            : parseToolArguments(call.arguments),
        };
      }),
      content: null,
    });
    if (triedCarrier) {
      return invalid(
        "exec_carrier",
        `model wrapped a client tool in ${native.map((call) => call.name).join(", ")}; the exec channel is truncated by the runtime`,
        echoed,
      );
    }
    return invalid(
      "native_exec",
      `model used Prism-native ${native.map((call) => call.name).join(", ")} instead of a client tool`,
      echoed,
    );
  }

  if (proxy !== undefined) {
    if (proxy.toolCalls.length > 0) {
      const bad = disallowedToolNames(proxy.toolCalls, input.allowedNames);
      if (bad.length > 0) {
        return invalid(
          "invalid_tool_name",
          `tool_calls used name(s) not offered by the client: ${bad.join(", ")}`,
          text,
        );
      }
      // Never surface fabricated shell/file output alongside tool_calls.
      return { kind: "tool_calls", calls: proxy.toolCalls, content: null, source: "json" };
    }
    const content = proxy.content ?? "";
    if (input.guardSideEffects && contentClaimsSideEffect(content)) {
      return invalid("side_effect", "final answer claims a side effect without tool_calls", text);
    }
    if (input.guardSideEffects && contentLooksLikeFabricatedToolOutput(content)) {
      return invalid(
        "side_effect",
        "final answer looks like fabricated shell/file-tool output without tool_calls",
        text,
      );
    }
    if (input.guardNotebookAbandonment && contentAbandonsTaskForNotebook(content)) {
      return invalid(
        "side_effect",
        "final answer abandoned the user objective for notebook/sandbox narrative",
        text,
      );
    }
    if (content.trim().length === 0) {
      return invalid("empty", "model returned an empty final answer", text);
    }
    return { kind: "final", content, source: "json" };
  }

  if (text.length > 0) {
    if (input.guardSideEffects && contentClaimsSideEffect(text)) {
      return invalid("side_effect", "prose claims a side effect without tool_calls", text);
    }
    if (input.guardSideEffects && contentLooksLikeFabricatedToolOutput(text)) {
      return invalid(
        "side_effect",
        "prose looks like fabricated shell/file-tool output without tool_calls",
        text,
      );
    }
    if (input.guardNotebookAbandonment && contentAbandonsTaskForNotebook(text)) {
      return invalid(
        "side_effect",
        "prose abandoned the user objective for notebook/sandbox narrative",
        text,
      );
    }
    return { kind: "final", content: text, source: "text" };
  }

  return invalid("empty", "model returned no text and no tool calls", "");
}

// ── Repair prompts ───────────────────────────────────────────────────────

function allowedNamesSuffix(names: readonly string[]): string {
  return names.length > 0 ? `\nUse ONLY these exact tool names: ${names.join(", ")}` : "";
}

const ENVELOPE_HINT =
  "Reply with ONLY the JSON object (no markdown fences, no prose, and do NOT call exec): either " +
  '{"tool_calls":[{"id":"call_xxx","name":"<exact allowed tool>","arguments":{...}}],"content":null} ' +
  'or {"tool_calls":[],"content":"<final answer>"}.';

const REPAIR_GENERIC = `Your previous reply was invalid for this tool-calling proxy. ${ENVELOPE_HINT}`;

const REPAIR_SIDE_EFFECT =
  "Your reply was invalid: either you claimed a side effect without tool_calls, fabricated tool output, " +
  "OR you abandoned the user's OBJECTIVE for notebook/sandbox/codex narrative. Stay on the client's task. " +
  "If you need data, emit client tool_calls (content null). If answering, quote the OBJECTIVE and any " +
  `prior tool results exactly. ${ENVELOPE_HINT}`;

const REPAIR_INVALID_NAME =
  "You emitted a tool request whose name is NOT in the client's tools list (for example exec, " +
  "exec_command or functions.exec_command). Never invent runtime-native names as client tools. " +
  `Re-emit the request using ONLY an allowed name. ${ENVELOPE_HINT}`;

const REPAIR_NATIVE_EXEC =
  "You called the runtime's exec/sandbox with a shell command. It was NOT the client's workspace and its " +
  "output was discarded; exec is disabled for this conversation. Re-emit the SAME intent as a request " +
  "for the allowed CLIENT tool whose schema fits the work (arguments per that tool's schema), or give a " +
  `final answer if no tool is needed. ${ENVELOPE_HINT}`;

const REPAIR_EXEC_CARRIER =
  `You tried to send a client tool request through exec (${CLIENT_TOOL_CMD}). That channel does NOT reach ` +
  "the client: the runtime truncates and discards exec input, so your request was lost. Send the SAME " +
  `tool_calls (same names, ids and arguments) as your plain reply text instead. ${ENVELOPE_HINT}`;

const REPAIR_EMPTY = `Your previous reply was empty. ${ENVELOPE_HINT}`;

const REPAIR_STRICT =
  "STOP. Your last reply was still invalid (exec call, side-effect claim without tool_calls, invalid tool " +
  "name, or no usable output). Do NOT call exec. Return ONLY this JSON as your reply text (no markdown, no prose): " +
  '{"tool_calls":[{"id":"call_1","name":"<one of the allowed tools>","arguments":{...}}],"content":null} ' +
  'or, if truly nothing needs to run, {"tool_calls":[],"content":"<final answer>"}. ' +
  "Never invent names like exec, exec_command or functions.exec_command.";

export interface RepairPromptOptions {
  /**
   * Append "Your previous reply was: …" (up to 800 chars). Default true. The
   * provider passes false: on a fresh (collapsed) Prism conversation the bad
   * reply is already the assistant block immediately above the repair prompt,
   * so echoing it again only lengthened every repair turn.
   */
  echoBadReply?: boolean;
  /**
   * The repair rides on the SAME Prism conversation (the bad reply is the
   * model's own previous message there) rather than a collapsed transcript.
   */
  resumed?: boolean;
}

/**
 * Text for the user-role repair message appended after the bad assistant
 * turn. Attempt 1 gets a reason-specific prompt; later attempts get strict.
 */
export function buildRepairPrompt(
  reason: InvalidReplyReason,
  tools: unknown,
  badText: string,
  attempt: number,
  options: RepairPromptOptions = {},
): string {
  const names = toolNamesFromTools(tools);
  let prompt: string;
  if (attempt >= 2) prompt = REPAIR_STRICT;
  else if (reason === "side_effect") prompt = REPAIR_SIDE_EFFECT;
  else if (reason === "invalid_tool_name") prompt = REPAIR_INVALID_NAME;
  else if (reason === "native_exec") prompt = REPAIR_NATIVE_EXEC;
  else if (reason === "exec_carrier") prompt = REPAIR_EXEC_CARRIER;
  else if (reason === "empty") prompt = REPAIR_EMPTY;
  else prompt = REPAIR_GENERIC;
  prompt += allowedNamesSuffix(names);
  if ((reason === "native_exec" || reason === "exec_carrier") && names.length > 0) {
    // Concrete example in the TEXT envelope (the only channel Prism delivers
    // in full) using the client's first tool and its real schema.
    const defs = toolDefinitionsFromTools(tools);
    const exampleDef = defs[0];
    const exampleName = exampleDef?.name ?? names[0]!;
    const exampleArgs = exampleDef ? exampleArgsFromSchema(exampleDef.parameters) : "{}";
    prompt +=
      `\nConcrete example of a valid reply text:\n` +
      `{"tool_calls":[{"id":"call_1","name":"${exampleName}","arguments":${exampleArgs}}],"content":null}`;
  }
  const snippet = badText.trim();
  if (options.echoBadReply === false) {
    if (snippet.length > 0) {
      prompt += options.resumed
        ? "\n(Your invalid reply is your previous message in this conversation.)"
        : "\n(Your invalid reply is the assistant block immediately above.)";
    }
    return prompt;
  }
  if (snippet.length > 0) {
    const shown = snippet.length > 800 ? `${snippet.slice(0, 800)}…` : snippet;
    prompt += `\n\nYour previous reply was:\n${shown}`;
  }
  return prompt;
}
