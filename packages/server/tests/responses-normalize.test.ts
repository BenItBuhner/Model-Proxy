import { describe, expect, test } from "bun:test";

import {
  extractResponsesOutputText,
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
