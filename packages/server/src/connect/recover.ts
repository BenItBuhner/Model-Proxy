import { createLogger } from "../observability/logger.ts";
const log = createLogger("connect.recovery");
type Body = Record<string, unknown>;
type Attempt = (body: Body) => AsyncIterable<string>;

// Wait while a longer suffix could still match across token boundaries.
function trimOverlap(previous: string, next: string, final: boolean) {
  const tail = previous.slice(-2048);
  for (let i = tail.length; i > 0; i--) {
    const suffix = tail.slice(-i);
    if (next.startsWith(suffix)) return next.slice(i);
    if (!final && suffix.startsWith(next)) return undefined;
  }
  return next;
}
async function* frames(stream: AsyncIterable<string>) {
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    if (buffer.length > 4000000) throw Error("Oversized peer event");
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data) yield data;
    }
  }
  if (buffer.trim()) throw Error("Truncated chat stream");
}
export async function* recover(body: Body, attempts: Attempt[], signal?: AbortSignal) {
  let output = "",
    unsafe = false,
    id: string | undefined,
    model: string | undefined;
  let last: unknown = Error("No chat route available");
  for (const attempt of attempts) {
    signal?.throwIfAborted();
    const continuing = !!output;
    const request = continuing
      ? {
          ...body,
          messages: [
            ...(body.messages as unknown[]),
            { role: "assistant", content: output },
            {
              role: "user",
              content:
                "Continue precisely where the previous answer stopped. Output only the missing continuation, without repeating any previous text.",
            },
          ],
        }
      : body;
    let role: string | undefined;
    let pending = "",
      matching = continuing,
      finished = false,
      started = false;
    try {
      for await (const data of frames(attempt(request))) {
        if (data.trim() === "[DONE]") {
          if (!started && !finished) throw Error("Empty chat stream");
          yield "data: [DONE]\n\n";
          return;
        }
        const chunk = JSON.parse(data);
        if (chunk.error || !Array.isArray(chunk.choices)) throw Error("Invalid chat event");
        const choice = chunk.choices[0],
          delta = choice?.delta;
        if (
          chunk.choices.length > 1 ||
          choice?.index > 0 ||
          (delta &&
            Object.keys(delta).some((k) => !["role", "content"].includes(k) && delta[k] != null))
        )
          unsafe = true;
        if (continuing && unsafe) throw Error("Cannot resume structured output");
        if (choice?.finish_reason != null) finished = true;
        if (!started && !finished && !unsafe && !delta?.content) {
          role ??= delta?.role;
          continue;
        }
        if (!started && delta && role && !continuing) delta.role ??= role;
        if (continuing && delta) delete delta.role;
        if (matching && delta) {
          pending += delta.content ?? "";
          const text = trimOverlap(output, pending, finished);
          if (text === undefined || (!text && !finished)) continue;
          delta.content = text;
          matching = false;
        }
        if (!unsafe && typeof delta?.content === "string") output += delta.content;
        if (output.length > 1000000) unsafe = true;
        id ??= chunk.id;
        model ??= chunk.model;
        started = true;
        yield "data: " + JSON.stringify({ ...chunk, id, model }) + "\n\n";
      }
      if (!finished) throw Error("Interrupted chat stream");
    } catch (error) {
      signal?.throwIfAborted();
      if (!finished) {
        if (unsafe || (body.n && body.n !== 1) || (body.response_format && output)) throw error;
        last = error;
        log.warn("chat route failed", { continuation: !!output });
        continue;
      }
    }
    yield "data: [DONE]\n\n";
    return;
  }
  throw last;
}
