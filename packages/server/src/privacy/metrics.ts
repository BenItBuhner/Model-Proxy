import type { PrivacyFindingRecord } from "./types.ts";

const MAX_LABEL_KEYS = 200;
const MAX_SAMPLES = 2048;

const LATENCY_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500] as const;

export interface PrivacyLatencySnapshot {
  count: number;
  sumMs: number;
  maxMs: number;
  p50Ms: number;
  p95Ms: number;
  buckets: Record<string, number>;
}

class LatencyTracker {
  private count = 0;
  private sumMs = 0;
  private maxMs = 0;
  private samples: number[] = [];
  private buckets: Record<string, number> = emptyBuckets();

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.count++;
    this.sumMs += ms;
    if (ms > this.maxMs) this.maxMs = ms;
    this.samples.push(ms);
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    const bucket = latencyBucket(ms);
    this.buckets[bucket] = (this.buckets[bucket] ?? 0) + 1;
  }

  snapshot(): PrivacyLatencySnapshot {
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      count: this.count,
      sumMs: roundMs(this.sumMs),
      maxMs: roundMs(this.maxMs),
      p50Ms: roundMs(percentile(sorted, 50)),
      p95Ms: roundMs(percentile(sorted, 95)),
      buckets: { ...this.buckets },
    };
  }

  reset(): void {
    this.count = 0;
    this.sumMs = 0;
    this.maxMs = 0;
    this.samples = [];
    this.buckets = emptyBuckets();
  }
}

function emptyBuckets(): Record<string, number> {
  const buckets: Record<string, number> = {};
  for (const threshold of LATENCY_BUCKETS) buckets[`<=${threshold}`] = 0;
  buckets[">500"] = 0;
  return buckets;
}

function latencyBucket(ms: number): string {
  for (const threshold of LATENCY_BUCKETS) {
    if (ms <= threshold) return `<=${threshold}`;
  }
  return ">500";
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function increment(map: Record<string, number>, key: string): void {
  const current = Object.prototype.hasOwnProperty.call(map, key) ? map[key]! : 0;
  map[key] = current + 1;
}

function incrementCapped(map: Record<string, number>, key: string): void {
  if (
    !Object.prototype.hasOwnProperty.call(map, key) &&
    Object.keys(map).length >= MAX_LABEL_KEYS
  ) {
    increment(map, "other");
    return;
  }
  increment(map, key);
}

export interface PrivacyMetricsSnapshot {
  startedAt: string;
  lastUpdatedAt: string;
  requests: {
    total: number;
    byMode: Record<string, number>;
    byProfile: Record<string, number>;
    byModel: Record<string, number>;
  };
  findings: {
    total: number;
    byKind: Record<string, number>;
    byAction: Record<string, number>;
    bySource: Record<string, number>;
    byRule: Record<string, number>;
  };
  blocked: {
    requests: number;
    toolCalls: number;
  };
  classifier: {
    calls: number;
    timeouts: number;
    degraded: number;
    latency: PrivacyLatencySnapshot;
  };
  rehydrations: {
    total: number;
    byContext: Record<string, number>;
  };
  storageRedactions: number;
  vault: {
    entries: number;
    maxEntries: number;
  };
  latency: PrivacyLatencySnapshot;
  stages: {
    inbound: PrivacyLatencySnapshot;
    outbound: PrivacyLatencySnapshot;
    tool: PrivacyLatencySnapshot;
    storage: PrivacyLatencySnapshot;
  };
}

interface MetricsState {
  startedAt: string;
  lastUpdatedAt: string;
  requests: PrivacyMetricsSnapshot["requests"];
  findings: PrivacyMetricsSnapshot["findings"];
  blocked: PrivacyMetricsSnapshot["blocked"];
  classifier: {
    calls: number;
    timeouts: number;
    degraded: number;
    latency: LatencyTracker;
  };
  rehydrations: PrivacyMetricsSnapshot["rehydrations"];
  storageRedactions: number;
  vault: PrivacyMetricsSnapshot["vault"];
  latency: LatencyTracker;
  stages: {
    inbound: LatencyTracker;
    outbound: LatencyTracker;
    tool: LatencyTracker;
    storage: LatencyTracker;
  };
}

function createState(): MetricsState {
  const now = new Date().toISOString();
  return {
    startedAt: now,
    lastUpdatedAt: now,
    requests: { total: 0, byMode: {}, byProfile: {}, byModel: {} },
    findings: { total: 0, byKind: {}, byAction: {}, bySource: {}, byRule: {} },
    blocked: { requests: 0, toolCalls: 0 },
    classifier: { calls: 0, timeouts: 0, degraded: 0, latency: new LatencyTracker() },
    rehydrations: { total: 0, byContext: {} },
    storageRedactions: 0,
    vault: { entries: 0, maxEntries: 0 },
    latency: new LatencyTracker(),
    stages: {
      inbound: new LatencyTracker(),
      outbound: new LatencyTracker(),
      tool: new LatencyTracker(),
      storage: new LatencyTracker(),
    },
  };
}

let state = createState();

function touch(): void {
  state.lastUpdatedAt = new Date().toISOString();
}

export function recordPrivacyRequestStart(input: {
  mode: string;
  profile: string;
  model?: string;
}): void {
  state.requests.total++;
  increment(state.requests.byMode, input.mode);
  increment(state.requests.byProfile, input.profile);
  if (input.model !== undefined && input.model.length > 0) {
    incrementCapped(state.requests.byModel, input.model);
  }
  touch();
}

export function recordPrivacyFinding(finding: PrivacyFindingRecord): void {
  state.findings.total++;
  increment(state.findings.byKind, finding.kind);
  increment(state.findings.byAction, finding.action);
  increment(state.findings.bySource, finding.source);
  increment(state.findings.byRule, finding.ruleId);
  if (finding.direction === "storage" && finding.action === "redact") {
    state.storageRedactions++;
  }
  touch();
}

export function recordPrivacyBlocked(input: { tool?: boolean } = {}): void {
  if (input.tool === true) state.blocked.toolCalls++;
  else state.blocked.requests++;
  touch();
}

export function recordPrivacyClassifier(input: {
  latencyMs: number;
  timeout: boolean;
  degraded: boolean;
}): void {
  state.classifier.calls++;
  if (input.timeout) state.classifier.timeouts++;
  if (input.degraded) state.classifier.degraded++;
  state.classifier.latency.record(input.latencyMs);
  touch();
}

export function recordPrivacyRehydration(context: string, count: number): void {
  if (!Number.isFinite(count) || count <= 0) return;
  state.rehydrations.total += count;
  state.rehydrations.byContext[context] = (state.rehydrations.byContext[context] ?? 0) + count;
  touch();
}

export function recordPrivacyFinished(input: {
  latencyMs: number;
  stageLatencyMs: {
    inbound: number;
    outbound: number;
    tool: number;
    storage: number;
  };
  vaultEntries: number;
}): void {
  state.latency.record(input.latencyMs);
  state.stages.inbound.record(input.stageLatencyMs.inbound);
  state.stages.outbound.record(input.stageLatencyMs.outbound);
  state.stages.tool.record(input.stageLatencyMs.tool);
  state.stages.storage.record(input.stageLatencyMs.storage);
  state.vault.entries = input.vaultEntries;
  if (input.vaultEntries > state.vault.maxEntries) state.vault.maxEntries = input.vaultEntries;
  touch();
}

export function getPrivacyMetricsSnapshot(): PrivacyMetricsSnapshot {
  return {
    startedAt: state.startedAt,
    lastUpdatedAt: state.lastUpdatedAt,
    requests: {
      total: state.requests.total,
      byMode: { ...state.requests.byMode },
      byProfile: { ...state.requests.byProfile },
      byModel: { ...state.requests.byModel },
    },
    findings: {
      total: state.findings.total,
      byKind: { ...state.findings.byKind },
      byAction: { ...state.findings.byAction },
      bySource: { ...state.findings.bySource },
      byRule: { ...state.findings.byRule },
    },
    blocked: { ...state.blocked },
    classifier: {
      calls: state.classifier.calls,
      timeouts: state.classifier.timeouts,
      degraded: state.classifier.degraded,
      latency: state.classifier.latency.snapshot(),
    },
    rehydrations: {
      total: state.rehydrations.total,
      byContext: { ...state.rehydrations.byContext },
    },
    storageRedactions: state.storageRedactions,
    vault: { ...state.vault },
    latency: state.latency.snapshot(),
    stages: {
      inbound: state.stages.inbound.snapshot(),
      outbound: state.stages.outbound.snapshot(),
      tool: state.stages.tool.snapshot(),
      storage: state.stages.storage.snapshot(),
    },
  };
}

export function resetPrivacyMetricsForTests(): void {
  state = createState();
}
