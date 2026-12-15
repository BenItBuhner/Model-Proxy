import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

import { getStorageDir, registerStorageRootReset } from "./storage-paths.ts";
import type { RequestLogRecord } from "../observability/ring-buffer.ts";
import type { RequestLogFilters, RequestMetricRow } from "./types.ts";

interface MetricsFileCache {
  mtimeMs: number;
  size: number;
  rows: RequestMetricRow[];
}

/**
 * Memory-bounded metrics store.
 *
 * Only the most recent METRICS_CACHE_DAYS (default 7) daily files are kept
 * parsed in memory ("hot"). Older ("cold") files are parsed on demand, only
 * when a query's since/until range needs them, and their rows are never
 * retained beyond the call. This replaced an all-time in-memory cache that
 * grew to ~350k rows (~600 MB RSS) and forced a readdir + stat of every file
 * on each write.
 */
const metricsFileCache = new Map<string, MetricsFileCache>();
let cachedStorageDir: string | undefined;
/** Bumped on every write/eviction so fingerprints stay cheap. */
let metricsGeneration = 0;
let dirListingCache: { dir: string; at: number; files: string[] } | undefined;
const DIR_LISTING_TTL_MS = 2_000;
const DAY_MS = 86_400_000;
const FILE_DATE_RE = /^requests-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;

function hotDays(): number {
  const raw = Number(process.env.METRICS_CACHE_DAYS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 7;
}

/** UTC midnight (ms) of the file's day, or undefined for non-dated files. */
function fileDayMs(file: string): number | undefined {
  const m = FILE_DATE_RE.exec(file);
  if (m === null) return undefined;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function hotCutoffMs(now = Date.now()): number {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return today - (hotDays() - 1) * DAY_MS;
}

function isHotFile(file: string, cutoff = hotCutoffMs()): boolean {
  const day = fileDayMs(file);
  return day === undefined || day >= cutoff;
}

function ensureStorageDir(): string {
  const dir = getStorageDir("metrics");
  if (cachedStorageDir !== dir) {
    metricsFileCache.clear();
    cachedStorageDir = dir;
    dirListingCache = undefined;
    metricsGeneration += 1;
  }
  return dir;
}

function listMetricFiles(dir: string): string[] {
  const now = Date.now();
  if (
    dirListingCache !== undefined &&
    dirListingCache.dir === dir &&
    now - dirListingCache.at < DIR_LISTING_TTL_MS
  ) {
    return dirListingCache.files;
  }
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
    : [];
  dirListingCache = { dir, at: now, files };
  return files;
}

export function writeRequestMetric(record: RequestLogRecord): RequestMetricRow {
  const row = metricRowFromRecord(record);
  const completed = row.completedAt ?? row.timestamp;
  const date = new Date(completed);
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const dir = ensureStorageDir();
  const file = `requests-${year}-${month}-${day}.jsonl`;
  const path = join(dir, file);
  const isNewFile = !metricsFileCache.has(path) && !existsSync(path);
  appendFileSync(path, `${JSON.stringify(row)}\n`, "utf8");
  if (isNewFile) dirListingCache = undefined;
  metricsGeneration += 1;
  const cached = metricsFileCache.get(path);
  if (cached !== undefined) {
    try {
      const stat = statSync(path);
      if (stat.size >= cached.size) {
        cached.rows.push(row);
        cached.mtimeMs = stat.mtimeMs;
        cached.size = stat.size;
      } else {
        metricsFileCache.delete(path);
      }
    } catch {
      metricsFileCache.delete(path);
    }
  }
  return row;
}

export function listRequestMetricRows({
  limit,
  offset = 0,
  filters = {},
  newestFirst = true,
}: {
  limit?: number;
  offset?: number;
  filters?: RequestLogFilters;
  newestFirst?: boolean;
}): { records: RequestMetricRow[]; total: number } {
  const filtered = collectMetricRows(filters);
  const rows = newestFirst ? filtered.sort(compareNewestFirst) : filtered;
  return {
    records: limit === undefined ? rows.slice(offset) : rows.slice(offset, offset + limit),
    total: rows.length,
  };
}

export function resetMetricsCacheForTests(): void {
  metricsFileCache.clear();
  cachedStorageDir = undefined;
  dirListingCache = undefined;
  metricsGeneration += 1;
}

registerStorageRootReset(resetMetricsCacheForTests);

/** Parse only the hot window into memory at boot. Returns hot rows cached. */
export function warmupMetricsCache(): number {
  const dir = ensureStorageDir();
  if (!existsSync(dir)) return 0;
  const cutoff = hotCutoffMs();
  let count = 0;
  for (const file of listMetricFiles(dir)) {
    if (!isHotFile(file, cutoff)) continue;
    count += readCachedMetricFile(join(dir, file)).length;
  }
  evictColdEntries(dir, cutoff);
  return count;
}

/** Number of rows currently held in memory (for diagnostics/tests). */
export function cachedMetricRowCount(): number {
  let n = 0;
  for (const entry of metricsFileCache.values()) n += entry.rows.length;
  return n;
}

/**
 * Cheap change token for analytics caches: storage dir + write generation +
 * file listing (cached ~2s). Does not stat every file per call.
 */
export function metricsStoreFingerprint(): string {
  const dir = ensureStorageDir();
  if (!existsSync(dir)) return `${dir}|missing`;
  const files = listMetricFiles(dir);
  return `${dir}|g${metricsGeneration}|n${files.length}|${files[0] ?? ""}|${files[files.length - 1] ?? ""}`;
}

function evictColdEntries(dir: string, cutoff: number): void {
  for (const path of metricsFileCache.keys()) {
    const file = path.startsWith(dir) ? path.slice(dir.length + 1) : path;
    if (!isHotFile(file, cutoff) || !existsSync(path)) {
      metricsFileCache.delete(path);
      metricsGeneration += 1;
    }
  }
}

function collectMetricRows(filters: RequestLogFilters): RequestMetricRow[] {
  const dir = ensureStorageDir();
  if (!existsSync(dir)) return [];
  const cutoff = hotCutoffMs();
  evictColdEntries(dir, cutoff);
  const sinceMs = filters.since !== undefined ? Date.parse(filters.since) : Number.NaN;
  const untilMs = filters.until !== undefined ? Date.parse(filters.until) : Number.NaN;
  const out: RequestMetricRow[] = [];
  for (const file of listMetricFiles(dir)) {
    const day = fileDayMs(file);
    // Files are named by completion day; allow one day of slack for requests
    // that started before midnight and completed after it.
    if (day !== undefined && Number.isFinite(sinceMs) && day + 2 * DAY_MS <= sinceMs) continue;
    if (day !== undefined && Number.isFinite(untilMs) && day - DAY_MS > untilMs) continue;
    const path = join(dir, file);
    if (isHotFile(file, cutoff)) {
      for (const row of readCachedMetricFile(path)) if (matchesFilters(row, filters)) out.push(row);
    } else {
      readColdMetricFile(path, filters, out);
    }
  }
  return out;
}

/** Parse a cold file without caching it; keep only rows that match. */
function readColdMetricFile(
  path: string,
  filters: RequestLogFilters,
  out: RequestMetricRow[],
): void {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const row = JSON.parse(line) as RequestMetricRow;
      if (matchesFilters(row, filters)) out.push(row);
    } catch {
      // Ignore malformed metric rows so a partial write does not break analytics.
    }
  }
}

function metricRowFromRecord(record: RequestLogRecord): RequestMetricRow {
  return {
    version: 1,
    requestId: record.requestId,
    timestamp: record.timestamp,
    completedAt: record.completedAt,
    endpoint: record.endpoint,
    method: record.method,
    requestedModel: record.requestedModel,
    resolvedProvider: record.resolvedProvider,
    resolvedModel: record.resolvedModel,
    wireProtocol: record.wireProtocol,
    apiKeyEnvVar: record.apiKeyEnvVar,
    keyHint: record.keyHint,
    userId: record.userId,
    apiKeyId: record.apiKeyId,
    principalRole: record.principalRole,
    ownerBypass: record.ownerBypass,
    responseStatus: record.responseStatus,
    state: record.state,
    elapsedMs: record.elapsedMs,
    responseTimeMs: record.responseTimeMs,
    isStreaming: record.isStreaming,
    enforceMode: record.enforceMode,
    hedgedRouting: record.hedgedRouting,
    hedgeCandidateCount: record.hedgeCandidateCount,
    hedgeCancelledCount: record.hedgeCancelledCount,
    hedgeFailedCount: record.hedgeFailedCount,
    retryCount: record.retryCount,
    errorType: record.errorType,
    promptTokens: record.promptTokens,
    promptTokensEstimated: record.promptTokensEstimated,
    completionTokens: record.completionTokens,
    completionTokensEstimated: record.completionTokensEstimated,
    totalTokens: record.totalTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheCreationTokens: record.cacheCreationTokens,
    cachedTokens: record.cachedTokens,
    matchedTokens: record.matchedTokens ?? 0,
    isCacheHit: record.isCacheHit ?? false,
    msSinceLastMatch: record.msSinceLastMatch,
    userCostUsd: record.userCostUsd ?? 0,
    typicalCostUsd: record.typicalCostUsd ?? 0,
    savedCostUsd: record.savedCostUsd ?? 0,
    streamChunkCount: record.streamChunkCount,
    streamBytes: record.streamBytes,
    payloadStored: undefined,
  };
}

function readFileRange(path: string, start: number, end: number): string {
  const length = Math.max(0, end - start);
  if (length === 0) return "";
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseMetricLines(text: string, rows: RequestMetricRow[]): void {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line) as RequestMetricRow);
    } catch {
      // Ignore malformed metric rows so a partial write does not break analytics.
    }
  }
}

function readCachedMetricFile(path: string): RequestMetricRow[] {
  let stat: { mtimeMs: number; size: number };
  try {
    stat = statSync(path);
  } catch {
    metricsFileCache.delete(path);
    return [];
  }
  const cached = metricsFileCache.get(path);
  if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.rows;
  }
  if (cached !== undefined && cached.size > 0 && cached.size < stat.size) {
    parseMetricLines(readFileRange(path, cached.size, stat.size), cached.rows);
    cached.mtimeMs = stat.mtimeMs;
    cached.size = stat.size;
    return cached.rows;
  }
  const rows: RequestMetricRow[] = [];
  parseMetricLines(readFileSync(path, "utf8"), rows);
  metricsFileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
  return rows;
}

function compareNewestFirst(a: RequestMetricRow, b: RequestMetricRow): number {
  const timestampDelta = Date.parse(b.timestamp) - Date.parse(a.timestamp);
  if (timestampDelta !== 0) return timestampDelta;
  const completedDelta =
    Date.parse(b.completedAt ?? b.timestamp) - Date.parse(a.completedAt ?? a.timestamp);
  if (completedDelta !== 0) return completedDelta;
  return b.requestId.localeCompare(a.requestId);
}

function matchesFilters(row: RequestMetricRow, filters: RequestLogFilters): boolean {
  if (filters.provider !== undefined && row.resolvedProvider !== filters.provider) return false;
  if (
    filters.model !== undefined &&
    row.resolvedModel !== filters.model &&
    row.requestedModel !== filters.model
  )
    return false;
  if (filters.apiKeyEnvVar !== undefined && row.apiKeyEnvVar !== filters.apiKeyEnvVar) return false;
  if (filters.userId !== undefined && row.userId !== filters.userId) return false;
  if (filters.apiKeyId !== undefined && row.apiKeyId !== filters.apiKeyId) return false;
  if (filters.state !== undefined && row.state !== filters.state) return false;
  if (filters.cacheHit !== undefined && row.isCacheHit !== filters.cacheHit) return false;
  if (filters.status === "ok" && (row.responseStatus === undefined || row.responseStatus >= 400))
    return false;
  if (filters.status === "error" && row.responseStatus !== undefined && row.responseStatus < 400)
    return false;
  if (filters.status === "running" && row.state !== "running") return false;
  if (filters.since !== undefined && Date.parse(row.timestamp) < Date.parse(filters.since))
    return false;
  if (filters.until !== undefined && Date.parse(row.timestamp) > Date.parse(filters.until))
    return false;
  if (filters.search !== undefined && filters.search.trim() !== "") {
    const haystack = [
      row.requestId,
      row.requestedModel,
      row.resolvedProvider,
      row.resolvedModel,
      row.apiKeyEnvVar,
      row.errorType,
      row.userId,
      row.apiKeyId,
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(filters.search.toLowerCase())) return false;
  }
  return true;
}
