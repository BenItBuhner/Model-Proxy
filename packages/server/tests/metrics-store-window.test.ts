import { rmWithRetry } from "./support.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createAudioPayloadCache } from "../src/audio/base.ts";
import {
  cachedMetricRowCount,
  listRequestMetricRows,
  metricsStoreFingerprint,
  resetMetricsCacheForTests,
  warmupMetricsCache,
} from "../src/storage/metrics-store.ts";
import { getStorageDir, setStorageRootForTests } from "../src/storage/storage-paths.ts";

const tmpRoot = join(tmpdir(), `mp-metrics-window-${process.pid}-${Date.now()}`);
const DAY = 86_400_000;

function dayName(ms: number): string {
  return `requests-${new Date(ms).toISOString().slice(0, 10)}.jsonl`;
}

function row(id: string, ms: number): string {
  const ts = new Date(ms).toISOString();
  return JSON.stringify({
    version: 1,
    requestId: id,
    timestamp: ts,
    completedAt: ts,
    endpoint: "/v1/chat/completions",
    method: "POST",
    requestedModel: "demo",
    state: "completed",
    responseStatus: 200,
  });
}

beforeEach(() => {
  delete process.env.METRICS_CACHE_DAYS;
  setStorageRootForTests(tmpRoot);
  rmWithRetry(tmpRoot, { recursive: true, force: true });
  resetMetricsCacheForTests();
});

afterEach(() => {
  setStorageRootForTests(undefined);
  rmWithRetry(tmpRoot, { recursive: true, force: true });
});

describe("metrics store memory window", () => {
  test("only the hot window is cached; cold files are read on demand and not retained", () => {
    const now = Date.now();
    const dir = getStorageDir("metrics");
    mkdirSync(dir, { recursive: true });
    const old = now - 30 * DAY;
    writeFileSync(join(dir, dayName(old)), `${row("cold-1", old)}\n${row("cold-2", old)}\n`);
    writeFileSync(join(dir, dayName(now)), `${row("hot-1", now)}\n`);

    expect(warmupMetricsCache()).toBe(1);
    expect(cachedMetricRowCount()).toBe(1);

    const all = listRequestMetricRows({ limit: undefined, offset: 0 }).records;
    expect(all.map((r) => r.requestId).sort()).toEqual(["cold-1", "cold-2", "hot-1"]);
    expect(cachedMetricRowCount()).toBe(1);

    const recent = listRequestMetricRows({
      limit: undefined,
      offset: 0,
      filters: { since: new Date(now - 3 * DAY).toISOString() },
    }).records;
    expect(recent.map((r) => r.requestId)).toEqual(["hot-1"]);
  });

  test("METRICS_CACHE_DAYS widens the hot window", () => {
    process.env.METRICS_CACHE_DAYS = "60";
    const now = Date.now();
    const dir = getStorageDir("metrics");
    mkdirSync(dir, { recursive: true });
    const old = now - 30 * DAY;
    writeFileSync(join(dir, dayName(old)), `${row("cold-1", old)}\n`);
    writeFileSync(join(dir, dayName(now)), `${row("hot-1", now)}\n`);
    expect(warmupMetricsCache()).toBe(2);
    delete process.env.METRICS_CACHE_DAYS;
    listRequestMetricRows({ limit: undefined, offset: 0 });
    expect(cachedMetricRowCount()).toBe(1);
  });

  test("fingerprint is stable without writes", () => {
    const dir = getStorageDir("metrics");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, dayName(Date.now())), `${row("a", Date.now())}\n`);
    expect(metricsStoreFingerprint()).toBe(metricsStoreFingerprint());
  });
});

describe("audio payload cache", () => {
  test("reads and encodes the upload once", async () => {
    let reads = 0;
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])]);
    const original = blob.arrayBuffer.bind(blob);
    (blob as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer = () => {
      reads += 1;
      return original();
    };
    const cache = createAudioPayloadCache();
    const [a, b] = await Promise.all([cache.base64(blob), cache.base64(blob)]);
    const bytes = await cache.bytes(blob);
    expect(a).toBe("AQIDBA==");
    expect(b).toBe(a);
    expect(bytes.byteLength).toBe(4);
    expect(reads).toBe(1);
  });
});
