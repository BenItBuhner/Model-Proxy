import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eventSink } from "../src/observability/event-sink.ts";
import { emit, nowIso, runWithRequestContext } from "../src/observability/request-context.ts";
import { requestContextMiddleware } from "../src/server/middleware/request-context.ts";
import {
  recordRequestFinish,
  recordRequestStart,
  recentRequestLogs,
  resetRequestLogForTests,
} from "../src/server/request-log.ts";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";
import { setStorageRootForTests } from "../src/storage/storage-paths.ts";
import { rmWithRetry } from "./support.ts";
import { resetLimitStoreForTests } from "../src/storage/limit-store.ts";

const root = mkdtempSync(join(tmpdir(), "mp-request-context-"));

beforeEach(() => {
  setStorageRootForTests(root);
  resetRequestLogForTests();
  resetLimitStoreForTests();
  eventSink._resetForTests();
});

afterEach(() => {
  resetRequestLogForTests();
  resetLimitStoreForTests();
  eventSink._resetForTests();
  closeOperationalDbForTests();
  setStorageRootForTests(undefined);
});

afterAll(() => {
  rmWithRetry(root, { recursive: true, force: true });
});

describe("request identity", () => {
  test("concurrent duplicate caller IDs produce isolated request logs and event traces", async () => {
    const app = new Hono();
    app.use("*", requestContextMiddleware());

    let arrivals = 0;
    let releaseRequests: () => void = () => {};
    const bothArrived = new Promise<void>((resolve) => {
      releaseRequests = resolve;
    });

    app.post("/identity-test", async (c) => {
      const requestId = c.get("requestId");
      const callerRequestId = c.get("callerRequestId");
      const model = c.req.header("x-test-model") ?? "unknown";
      recordRequestStart({
        requestId,
        endpoint: "/identity-test",
        method: "POST",
        requestedModel: model,
        resolvedModel: model,
        wireProtocol: "openai",
        isStreaming: false,
        enforceMode: false,
        persistCompletions: false,
      });

      return runWithRequestContext(requestId, async () => {
        emit({
          type: "request.started",
          at: nowIso(),
          protocol: "openai",
          endpoint: "/identity-test",
          model,
          stream: false,
          enforceEnabled: false,
        });
        arrivals += 1;
        if (arrivals === 2) releaseRequests();
        await bothArrived;
        emit({ type: "request.finished", at: nowIso(), status: 200, totalMs: 1 });
        recordRequestFinish({ requestId, responseStatus: 200, responseTimeMs: 1 });
        return c.json({ requestId, callerRequestId, model });
      });
    });

    const request = (model: string) =>
      app.request("/identity-test", {
        method: "POST",
        headers: { "x-request-id": "duplicate-caller-id", "x-test-model": model },
      });
    const [first, second] = await Promise.all([request("model-a"), request("model-b")]);
    const firstBody = (await first.json()) as {
      requestId: string;
      callerRequestId: string;
      model: string;
    };
    const secondBody = (await second.json()) as {
      requestId: string;
      callerRequestId: string;
      model: string;
    };

    expect(firstBody.requestId).not.toBe("duplicate-caller-id");
    expect(secondBody.requestId).not.toBe("duplicate-caller-id");
    expect(firstBody.requestId).not.toBe(secondBody.requestId);
    expect(firstBody.callerRequestId).toBe("duplicate-caller-id");
    expect(secondBody.callerRequestId).toBe("duplicate-caller-id");
    expect(first.headers.get("x-request-id")).toBe(firstBody.requestId);
    expect(second.headers.get("x-request-id")).toBe(secondBody.requestId);

    for (const body of [firstBody, secondBody]) {
      const log = recentRequestLogs(10).find((record) => record.requestId === body.requestId);
      expect(log?.requestedModel).toBe(body.model);
      expect(log?.state).toBe("completed");

      const trace = eventSink.get(body.requestId);
      expect(trace?.requestId).toBe(body.requestId);
      expect(trace?.finished).toBe(true);
      expect(trace?.events).toContainEqual(
        expect.objectContaining({
          type: "request.started",
          model: body.model,
        }),
      );
    }
    expect(eventSink.get("duplicate-caller-id")).toBeUndefined();
  });
});
