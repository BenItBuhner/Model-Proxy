import { describe, expect, it } from "bun:test";
import {
  isCurrentRequestResponse,
  reconcileRequestSelection,
  traceForSelectedRequest,
} from "../components/observability/request-selection.ts";
import type { RequestLogRecord } from "../lib/endpoints.ts";

function record(requestId: string, requestedModel = "test-model"): RequestLogRecord {
  return { requestId, requestedModel } as RequestLogRecord;
}

describe("request selection reconciliation", () => {
  const records = [record("request-a"), record("request-b")];

  it("keeps a selected record that remains visible and refreshes its data", () => {
    const updated = [record("request-a"), record("request-b", "updated-model")];
    const selection = reconcileRequestSelection(updated, "request-b");

    expect(selection).toEqual({
      selectedId: "request-b",
      record: updated[1],
      cleared: false,
    });
  });

  it("clears a filtered selection instead of falling back to cached or unrelated records", () => {
    const visible = [record("request-c")];
    const cleared = reconcileRequestSelection(visible, "request-a");
    const empty = reconcileRequestSelection([], "request-a");

    expect(cleared).toEqual({ selectedId: undefined, record: undefined, cleared: true });
    expect(empty).toEqual({ selectedId: undefined, record: undefined, cleared: true });
    expect(cleared.record?.requestId).not.toBe("request-c");
  });

  it("does not immediately replace a cleared selection with the first visible row", () => {
    const afterClear = reconcileRequestSelection(records, undefined, false);
    expect(afterClear).toEqual({ selectedId: undefined, record: undefined, cleared: false });
  });

  it("auto-selects the initial row only when explicitly allowed", () => {
    expect(reconcileRequestSelection(records, undefined, true)).toEqual({
      selectedId: "request-a",
      record: records[0],
      cleared: false,
    });
  });
});

describe("request completion response guards", () => {
  it("rejects responses for a previous selection or an earlier completion click", () => {
    expect(isCurrentRequestResponse("request-b", "request-a", 2, 2)).toBe(false);
    expect(isCurrentRequestResponse("request-b", "request-b", 1, 2)).toBe(false);
    expect(isCurrentRequestResponse(undefined, "request-a", 2, 2)).toBe(false);
    expect(isCurrentRequestResponse("request-b", "request-b", 2, 2)).toBe(true);
  });
});

describe("request trace selection", () => {
  it("rejects stale traces during and after selection changes", () => {
    const oldTrace = { requestId: "request-a", events: [{ type: "old" }] };
    const newTrace = { requestId: "request-b", events: [{ type: "new" }] };

    expect(traceForSelectedRequest(oldTrace, "request-b")).toBeUndefined();
    expect(traceForSelectedRequest(oldTrace, undefined)).toBeUndefined();
    expect(traceForSelectedRequest(newTrace, "request-b")).toBe(newTrace);
  });
});

describe("selection that scrolls off the live page", () => {
  it("keeps showing the last-seen record instead of closing the detail", () => {
    const selected = record("request-a");
    const result = reconcileRequestSelection([record("request-z")], "request-a", true, selected);
    expect(result).toEqual({
      selectedId: "request-a",
      record: selected,
      cleared: false,
      outOfView: true,
    });
  });

  it("ignores a retained record for a different request", () => {
    const result = reconcileRequestSelection([], "request-a", false, record("request-b"));
    expect(result.cleared).toBe(true);
  });
});
