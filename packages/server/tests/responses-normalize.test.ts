import { describe, expect, test } from "bun:test";

import {
  aggregateResponsesSseEvent,
  chatToolsToResponsesTools,
  createResponsesSseAggregateState,
  extractResponsesOutputText,
  finalizeAggregatedResponses,
  normalizeResponsesResponse,
  responseFromTerminalResponsesEvent,
} from "../src/format/responses.ts";

describe("Responses output normalization", () => {
  test("extracts output_text from message content parts when top-level field is null", () => {
    const response = {
      id: "resp_1",
      model: "muse-spark-1.3-contributor-free",
      status: "completed",
      output_text: null,
      output: [
        { type: "reasoning", summary: [] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Paris", annotations: [] }],
        },
      ],
    };
    expect(extractResponsesOutputText(response)).toBe("Paris");
    const normalized = normalizeResponsesResponse(response);
    expect(normalized["output_text"]).toBe("Paris");
    expect(normalized["model"]).toBe("muse-spark-1.3-contributor-free");
  });

  test("accepts response.incomplete as a terminal SSE event", () => {
    const incomplete = responseFromTerminalResponsesEvent({
      type: "response.incomplete",
      response: {
        id: "resp_2",
        status: "incomplete",
        output_text: null,
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "partial" }],
          },
        ],
      },
    });
    expect(incomplete?.["id"]).toBe("resp_2");
    expect(normalizeResponsesResponse(incomplete!).output_text).toBe("partial");
  });

  test("accepts response.completed as a terminal SSE event", () => {
    const completed = responseFromTerminalResponsesEvent({
      type: "response.completed",
      response: { id: "resp_3", status: "completed", output: [] },
    });
    expect(completed?.["id"]).toBe("resp_3");
  });

  test("ignores non-terminal lifecycle events", () => {
    expect(
      responseFromTerminalResponsesEvent({
        type: "response.created",
        response: { id: "resp_4" },
      }),
    ).toBeUndefined();
  });
});

describe("Responses SSE aggregation", () => {
  test("rebuilds empty terminal output from output_item.done events", () => {
    const state = createResponsesSseAggregateState();
    aggregateResponsesSseEvent(state, {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "reasoning", summary: [] },
    });
    aggregateResponsesSseEvent(state, {
      type: "response.output_item.done",
      output_index: 1,
      item: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Paris" }],
      },
    });
    aggregateResponsesSseEvent(state, {
      type: "response.output_text.delta",
      delta: "Par",
    });
    aggregateResponsesSseEvent(state, {
      type: "response.output_text.delta",
      delta: "is",
    });
    // Terminal incomplete with empty output — still rebuild from items.
    aggregateResponsesSseEvent(state, {
      type: "response.incomplete",
      response: {
        id: "resp_empty",
        status: "incomplete",
        output_text: null,
        output: [],
        model: "any-responses-model",
      },
    });
    const finalized = finalizeAggregatedResponses(state);
    expect(Array.isArray(finalized.output) && finalized.output.length).toBe(2);
    expect(finalized.output_text).toBe("Paris");
    expect(finalized.model).toBe("any-responses-model");
  });

  test("prefers non-empty terminal output over collected items", () => {
    const state = createResponsesSseAggregateState();
    aggregateResponsesSseEvent(state, {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        content: [{ type: "output_text", text: "from-item" }],
      },
    });
    aggregateResponsesSseEvent(state, {
      type: "response.completed",
      response: {
        id: "resp_ok",
        status: "completed",
        output_text: null,
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "from-terminal" }],
          },
        ],
      },
    });
    const finalized = finalizeAggregatedResponses(state);
    expect(finalized.output_text).toBe("from-terminal");
  });

  test("throws when stream ends without a terminal event", () => {
    const state = createResponsesSseAggregateState();
    expect(() => finalizeAggregatedResponses(state)).toThrow(/terminal response event/);
  });
});

describe("chatToolsToResponsesTools", () => {
  test("flattens Chat Completions function tools to Responses shape", () => {
    const out = chatToolsToResponsesTools([
      {
        type: "function",
        function: {
          name: "get_time",
          description: "Get time",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
      {
        type: "function",
        name: "already_flat",
        description: "x",
        parameters: { type: "object", properties: {} },
      },
    ]);
    expect(out[0]).toEqual({
      type: "function",
      name: "get_time",
      description: "Get time",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    });
    expect((out[1] as Record<string, unknown>)["name"]).toBe("already_flat");
  });
});
