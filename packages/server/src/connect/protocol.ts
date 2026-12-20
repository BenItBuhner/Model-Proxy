import {
  chatStreamChunkToResponsesEvents,
  createResponsesStreamState,
  finalizeResponsesStream,
} from "../format/responses.ts";
import type { CallWithFallbackArgs } from "../routing/fallback.ts";

// Recovery produces complete normalized chat events. Convert only once, after
// failover, so clients never see a second message start or a new response ID.
export async function* clientStream(args: CallWithFallbackArgs, stream: AsyncIterable<string>) {
  if (args.targetProtocol === "responses") {
    const tools = args.requestData.tools;
    const state = createResponsesStreamState(
      args.logicalModel,
      undefined,
      Array.isArray(tools) ? tools : undefined,
    );
    for await (const chunk of stream) yield* chatStreamChunkToResponsesEvents(chunk, state);
    yield* finalizeResponsesStream(state);
    return;
  }
  if (args.targetProtocol !== "anthropic") return yield* stream;
  const event = (type: string, fields: Record<string, unknown> = {}) =>
    "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n";
  let started = false,
    text = false,
    index = 0,
    stopReason = "end_turn",
    tokens = 0;
  const tools = new Map<number, { id: string; name: string; json: string }>();
  for await (const chunk of stream) {
    const data = chunk.slice(5).trim();
    if (data === "[DONE]") break;
    const frame = JSON.parse(data);
    if (!started) {
      started = true;
      yield event("message_start", {
        message: {
          id: frame.id ?? "msg_" + crypto.randomUUID(),
          type: "message",
          role: "assistant",
          model: args.logicalModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: frame.usage?.prompt_tokens ?? 0, output_tokens: 0 },
        },
      });
    }
    tokens = frame.usage?.completion_tokens ?? tokens;
    const choice = frame.choices[0],
      delta = choice?.delta;
    if (choice?.finish_reason === "length") stopReason = "max_tokens";
    if (delta?.content) {
      if (!text) {
        text = true;
        yield event("content_block_start", { index, content_block: { type: "text", text: "" } });
      }
      yield event("content_block_delta", {
        index,
        delta: { type: "text_delta", text: delta.content },
      });
    }
    for (const call of delta?.tool_calls ?? []) {
      const item = tools.get(call.index) ?? { id: "", name: "", json: "" };
      item.id = call.id ?? item.id;
      item.name += call.function?.name ?? "";
      item.json += call.function?.arguments ?? "";
      tools.set(call.index, item);
    }
  }
  if (text) yield event("content_block_stop", { index: index++ });
  for (const item of tools.values()) {
    const input = JSON.parse(item.json || "{}");
    if (!item.id || !item.name || !input || typeof input !== "object" || Array.isArray(input))
      throw Error("Incomplete tool call");
    yield event("content_block_start", {
      index,
      content_block: { type: "tool_use", id: item.id, name: item.name, input: {} },
    });
    yield event("content_block_delta", {
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    });
    yield event("content_block_stop", { index: index++ });
    stopReason = "tool_use";
  }
  yield event("message_delta", {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: tokens },
  });
  yield event("message_stop");
}
