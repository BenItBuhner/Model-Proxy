/**
 * Gemini 3+/4 function calling requires the `thought_signature` that came
 * back on each functionCall to be echoed on the next turn
 * (tool_calls[i].extra_content.google.thought_signature on the
 * OpenAI-compatible endpoint). Many clients (OpenCode's openai-compatible
 * SDK, Responses->Chat conversions) drop `extra_content`, which makes the
 * upstream 400 with "Function call is missing a thought_signature".
 *
 * We remember signatures by tool-call id as responses pass through and
 * re-attach them on later requests. If one is unknown (proxy restart,
 * other color, id rewritten) we fall back to Google's documented
 * validator-skip sentinel so the turn still succeeds.
 */

export const GEMINI_SIGNATURE_SKIP_SENTINEL = "skip_thought_signature_validator";

const MAX_ENTRIES = 50_000;
const signatures = new Map<string, string>();

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function signatureOf(toolCall: Record<string, unknown>): string | undefined {
  const extra = toolCall["extra_content"];
  if (!isObject(extra)) return undefined;
  const google = extra["google"];
  if (!isObject(google)) return undefined;
  const sig = google["thought_signature"];
  return typeof sig === "string" && sig.length > 0 ? sig : undefined;
}

export function rememberGeminiSignature(id: string, signature: string): void {
  if (id === "" || signature === "") return;
  if (signatures.has(id)) signatures.delete(id);
  signatures.set(id, signature);
  while (signatures.size > MAX_ENTRIES) {
    const oldest = signatures.keys().next().value;
    if (oldest === undefined) break;
    signatures.delete(oldest);
  }
}

export function lookupGeminiSignature(id: string): string | undefined {
  return signatures.get(id);
}

/** Record signatures from a non-streaming chat.completion body. */
export function recordGeminiSignaturesFromResponse(body: unknown): void {
  if (!isObject(body)) return;
  const choices = body["choices"];
  if (!Array.isArray(choices)) return;
  for (const choice of choices) {
    if (!isObject(choice)) continue;
    const msg = choice["message"];
    if (!isObject(msg)) continue;
    const toolCalls = msg["tool_calls"];
    if (!Array.isArray(toolCalls)) continue;
    for (const tc of toolCalls) {
      if (!isObject(tc)) continue;
      const id = tc["id"];
      const sig = signatureOf(tc);
      if (typeof id === "string" && sig !== undefined) rememberGeminiSignature(id, sig);
    }
  }
}

/**
 * Per-stream recorder. Streamed tool-call deltas carry the id only on the
 * first delta for an index; the signature may arrive on any delta.
 */
export class GeminiStreamSignatureRecorder {
  private readonly idByIndex = new Map<number, string>();
  private readonly pendingByIndex = new Map<number, string>();

  observeSSE(chunk: string): void {
    for (const line of chunk.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const json = t.slice(5).trim();
      if (json === "" || json === "[DONE]" || !json.includes("tool_calls")) continue;
      try {
        this.observe(JSON.parse(json));
      } catch {
        // not JSON; ignore
      }
    }
  }

  private observe(parsed: unknown): void {
    if (!isObject(parsed)) return;
    const choices = parsed["choices"];
    if (!Array.isArray(choices)) return;
    for (const choice of choices) {
      if (!isObject(choice)) continue;
      const delta = choice["delta"];
      if (!isObject(delta)) continue;
      const toolCalls = delta["tool_calls"];
      if (!Array.isArray(toolCalls)) continue;
      toolCalls.forEach((tc, pos) => {
        if (!isObject(tc)) return;
        const index = typeof tc["index"] === "number" ? tc["index"] : pos;
        const id = tc["id"];
        if (typeof id === "string" && id !== "") this.idByIndex.set(index, id);
        const sig = signatureOf(tc);
        if (sig !== undefined) this.pendingByIndex.set(index, sig);
        const knownId = this.idByIndex.get(index);
        const pending = this.pendingByIndex.get(index);
        if (knownId !== undefined && pending !== undefined) {
          rememberGeminiSignature(knownId, pending);
          this.pendingByIndex.delete(index);
        }
      });
    }
  }
}

/**
 * Ensure every assistant tool call in the outgoing history carries a
 * thought signature. Returns the same message objects when untouched.
 */
export function ensureGeminiToolCallSignatures(messages: unknown[]): unknown[] {
  return messages.map((msg) => {
    if (!isObject(msg) || msg["role"] !== "assistant") return msg;
    const toolCalls = msg["tool_calls"];
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return msg;
    let changed = false;
    const patched = toolCalls.map((tc) => {
      if (!isObject(tc) || signatureOf(tc) !== undefined) return tc;
      const id = typeof tc["id"] === "string" ? tc["id"] : "";
      const sig = lookupGeminiSignature(id) ?? GEMINI_SIGNATURE_SKIP_SENTINEL;
      changed = true;
      const extra = isObject(tc["extra_content"]) ? tc["extra_content"] : {};
      const google = isObject(extra["google"]) ? extra["google"] : {};
      return {
        ...tc,
        extra_content: { ...extra, google: { ...google, thought_signature: sig } },
      };
    });
    return changed ? { ...msg, tool_calls: patched } : msg;
  });
}

/** Test helper. */
export function clearGeminiSignatureCache(): void {
  signatures.clear();
}
