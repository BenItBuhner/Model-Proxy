/**
 * In-memory job broker between the Prism provider and the in-page worker.
 *
 * The provider enqueues one job per Astra turn and awaits the result. A
 * signed-in Prism browser tab long-polls `/prism/worker/next`, fulfils the
 * turn with `credentials: "include"`, and POSTs the outcome to
 * `/prism/worker/complete`. Hardening over the reference shim:
 *
 * - fail fast when no worker has been seen recently (no wedged HTTP requests)
 * - claim leases renewed by worker heartbeats; a lost worker requeues once
 *   then fails the request instead of leaving it claimed forever
 * - per-job deadlines and client-abort cancellation, with cancelled ids
 *   reported back to the worker so it can abort the Prism turn
 * - live sandbox credentials are held in memory only; status endpoints
 *   expose booleans/lengths, never values
 * - per-worker health: a worker that keeps returning worker-local infra
 *   failures (dead sandbox, backend 5xx, expired session) is quarantined for a
 *   while — but never when it is the only worker — and a job that fails that
 *   way is retried once on a *different* worker while budget remains, so one
 *   sick worker (e.g. a stale remote agent) cannot fail half of production
 * - optional version floor (`PRISM_WORKER_MIN_VERSION`) so stale agents can be
 *   kept from claiming jobs at all
 */

import { createLogger } from "../../observability/logger.ts";

import { ProviderTimeoutError } from "../errors.ts";
import { PrismError } from "./envelope.ts";
import type { PrismInputItem } from "./message-mapping.ts";

export interface PrismJobEndpoints {
  start: string;
  status: string;
  stop: string;
}

export interface PrismJobRequest {
  model: string;
  input: PrismInputItem[];
  metadata: Record<string, unknown>;
  tool_mode: "client_tools" | "chat";
  previous_response_id: string | null;
  conversation_id: string | null;
}

export interface PrismJob {
  id: string;
  created_at: number;
  kind: "chat.completions";
  attempt: number;
  /** Wall-clock cap the worker enforces on the whole start/poll cycle. */
  deadline_ms: number;
  prism_endpoints: PrismJobEndpoints;
  request: PrismJobRequest;
}

export interface SandboxStatus {
  set: boolean;
  sandbox_url_set: boolean;
  sandbox_token_set: boolean;
  sandbox_url_len: number;
  sandbox_token_len: number;
}

/** How the worker fulfilling turns is running. */
export type PrismWorkerKind = "inject" | "headless" | "unknown";

/**
 * Presence + readiness of the transport that actually reaches Prism, derived
 * from the freshest worker heartbeat. Lets `/prism/worker/status` report that a
 * headless agent is online and signed in without any manual browser tab.
 */
export interface PrismSessionStatus {
  online: boolean;
  kind: PrismWorkerKind;
  /** True only when a non-stale headless worker is signed in with a fresh sandbox. */
  headless_online: boolean;
  signed_in: boolean | null;
  sandbox_ready: boolean | null;
  worker_version: string | null;
  last_seen_ms_ago: number | null;
}

interface WorkerMeta {
  lastSeen: number;
  kind: PrismWorkerKind;
  signedIn: boolean | null;
  sandboxReady: boolean | null;
  version: string | null;
  /** Consecutive worker-local infra failures (reset on any success). */
  consecutiveFailures: number;
  jobsOk: number;
  jobsFailed: number;
  lastFailureCode: string | null;
  quarantinedUntil: number | undefined;
}

/** Per-worker view for `/prism/worker/status` (ids and counters only). */
export interface PrismWorkerStatus {
  id: string;
  kind: PrismWorkerKind;
  version: string | null;
  signed_in: boolean | null;
  sandbox_ready: boolean | null;
  last_seen_ms_ago: number;
  eligible: boolean;
  ineligible_reason: "quarantined" | "version_below_floor" | null;
  quarantined_for_ms: number | null;
  consecutive_failures: number;
  jobs_ok: number;
  jobs_failed: number;
  last_failure_code: string | null;
}

export interface PrismBrokerStatus {
  ok: true;
  worker_online: boolean;
  worker_count: number;
  eligible_worker_count: number;
  min_worker_version: string | null;
  worker_last_seen_ms_ago: number | null;
  queued_jobs: number;
  claimed_jobs: number;
  oldest_queued_ms: number | null;
  oldest_claim_ms: number | null;
  cancelled_pending: number;
  failovers: number;
  sandbox: SandboxStatus;
  session: PrismSessionStatus;
  workers: PrismWorkerStatus[];
}

/**
 * Worker error codes that describe the *worker's* transport (its sandbox,
 * its session, its browser) rather than the request. Another worker may well
 * succeed, so these count against worker health and are eligible for failover.
 * Model/request rejections (`prism_unsupported_model`, `prism_backend_400`,
 * protocol violations, deadlines) are deliberately excluded.
 */
const WORKER_LOCAL_FAILURE_CODES = new Set([
  "sandbox_reconnecting",
  "prism_backend_502",
  "prism_backend_503",
  "prism_backend_504",
  "prism_session_expired",
  "prism_start_exhausted",
  "prism_http_error",
  "worker_error",
]);

export type WorkerResultClass =
  { kind: "ok" } | { kind: "failure"; code: string; workerLocal: boolean };

/** Classify a raw worker result without trusting its shape. */
export function classifyWorkerResult(result: unknown): WorkerResultClass {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return { kind: "failure", code: "prism_bad_envelope", workerLocal: false };
  }
  const record = result as Record<string, unknown>;
  const error = record["error"];
  const failed =
    record["ok"] === false ||
    (record["ok"] !== true &&
      (typeof error === "string" || (typeof error === "object" && error !== null)));
  if (!failed) return { kind: "ok" };
  let code = "prism_error";
  let status = 0;
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    const err = error as Record<string, unknown>;
    if (typeof err["code"] === "string" && err["code"].length > 0) code = err["code"];
    else if (typeof err["type"] === "string" && err["type"].length > 0) code = err["type"];
    if (typeof err["status"] === "number") status = err["status"];
  } else if (typeof error === "string" && error.length > 0) {
    code = error;
  }
  const workerLocal =
    WORKER_LOCAL_FAILURE_CODES.has(code) &&
    (code !== "prism_http_error" || status === 0 || status >= 500);
  return { kind: "failure", code, workerLocal };
}

/** Numeric dotted-version compare (`2.1.0` vs `2.0.0`); non-numeric parts compare as 0. */
export function compareWorkerVersions(a: string, b: string): number {
  const pa = a.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const pb = b.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

/** Optional descriptive fields a worker may attach to its heartbeat. */
export interface PrismWorkerReport {
  kind?: PrismWorkerKind;
  signedIn?: boolean;
  sandboxReady?: boolean;
  version?: string;
}

export interface PrismJobBrokerOptions {
  /** Lease window a claimed job stays owned without a heartbeat renewal. */
  claimTtlMs?: number;
  /** Max silence before the worker counts as offline. */
  workerStaleMs?: number;
  /** Background sweep cadence for leases/offline detection. */
  sweepIntervalMs?: number;
  /** Total attempts (initial + requeues) when a worker is lost mid-job. */
  maxAttempts?: number;
  /** Consecutive worker-local failures before a worker is quarantined. */
  quarantineAfter?: number;
  /** How long a quarantined worker is skipped for claims. */
  quarantineMs?: number;
  /** Minimum remaining request budget for a failover retry to be worth it. */
  failoverMinRemainingMs?: number;
  /** Workers reporting an older version (or none) never receive jobs. */
  minWorkerVersion?: string;
  now?: () => number;
}

export interface EnqueueOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

interface JobRecord {
  job: PrismJob;
  state: "queued" | "claimed";
  enqueuedAt: number;
  deadlineAt: number;
  claimedAt: number | undefined;
  leaseExpiresAt: number | undefined;
  workerId: string | undefined;
  /** Workers that already failed this job with a worker-local error. */
  excludedWorkerIds: Set<string>;
  failovers: number;
  resolve: (result: unknown) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

interface ClaimWaiter {
  workerId: string | undefined;
  resolve: (job: PrismJob | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
}

const log = createLogger("prism.job-broker");

const DEFAULT_CLAIM_TTL_MS = 60_000;
const DEFAULT_WORKER_STALE_MS = 45_000;
const DEFAULT_SWEEP_INTERVAL_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_QUARANTINE_AFTER = 2;
const DEFAULT_QUARANTINE_MS = 5 * 60_000;
const DEFAULT_FAILOVER_MIN_REMAINING_MS = 20_000;
const MAX_FAILOVERS_PER_JOB = 1;
/** Grace the worker keeps below the proxy deadline on a failover attempt. */
const FAILOVER_DEADLINE_GRACE_MS = 3_000;
const MAX_CANCELLED_IDS = 200;
const MAX_RECENT_JOB_WORKERS = 500;
export const WORKER_NEXT_MAX_WAIT_MS = 60_000;

function abortError(): DOMException {
  return new DOMException("Prism job aborted by client", "AbortError");
}

export class PrismJobBroker {
  private readonly claimTtlMs: number;
  private readonly workerStaleMs: number;
  private readonly maxAttempts: number;
  private readonly quarantineAfter: number;
  private readonly quarantineMs: number;
  private readonly failoverMinRemainingMs: number;
  private readonly minWorkerVersion: string | undefined;
  private readonly now: () => number;
  private readonly records = new Map<string, JobRecord>();
  private readonly queue: string[] = [];
  private readonly claimWaiters: ClaimWaiter[] = [];
  private readonly cancelledIds = new Set<string>();
  private readonly workersSeen = new Map<string, number>();
  private readonly workerMeta = new Map<string, WorkerMeta>();
  /** jobId → worker that delivered its result (bounded, for ops attribution). */
  private readonly recentJobWorkers = new Map<string, string>();
  private failoverCount = 0;
  private lastWorkerSeenAt: number | undefined;
  private readonly sweepTimer: ReturnType<typeof setInterval> | undefined;
  private liveSandboxUrl = "";
  private liveSandboxToken = "";

  constructor(options: PrismJobBrokerOptions = {}) {
    this.claimTtlMs = options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
    this.workerStaleMs = options.workerStaleMs ?? DEFAULT_WORKER_STALE_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.quarantineAfter = Math.max(1, options.quarantineAfter ?? DEFAULT_QUARANTINE_AFTER);
    this.quarantineMs = Math.max(1_000, options.quarantineMs ?? DEFAULT_QUARANTINE_MS);
    this.failoverMinRemainingMs = Math.max(
      1_000,
      options.failoverMinRemainingMs ?? DEFAULT_FAILOVER_MIN_REMAINING_MS,
    );
    const floor = options.minWorkerVersion?.trim();
    this.minWorkerVersion = floor !== undefined && floor.length > 0 ? floor : undefined;
    this.now = options.now ?? (() => Date.now());
    const sweepMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (sweepMs > 0) {
      const timer = setInterval(() => this.sweep(), sweepMs);
      (timer as { unref?: () => void }).unref?.();
      this.sweepTimer = timer;
    }
  }

  dispose(): void {
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer);
    for (const record of Array.from(this.records.values())) {
      this.failRecord(
        record,
        new PrismError("Prism job broker disposed", 503, "prism_worker_offline"),
      );
    }
    for (const waiter of this.claimWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(undefined);
    }
  }

  // ── Worker presence ────────────────────────────────────────────────

  private newWorkerMeta(now: number): WorkerMeta {
    return {
      lastSeen: now,
      kind: "unknown",
      signedIn: null,
      sandboxReady: null,
      version: null,
      consecutiveFailures: 0,
      jobsOk: 0,
      jobsFailed: 0,
      lastFailureCode: null,
      quarantinedUntil: undefined,
    };
  }

  private touchWorker(workerId: string | undefined): void {
    const now = this.now();
    this.lastWorkerSeenAt = now;
    if (workerId !== undefined && workerId.length > 0) {
      this.workersSeen.set(workerId, now);
      const meta = this.workerMeta.get(workerId);
      if (meta === undefined) {
        this.workerMeta.set(workerId, this.newWorkerMeta(now));
      } else {
        meta.lastSeen = now;
      }
    }
  }

  /** Merge descriptive fields from a worker heartbeat into its meta record. */
  private recordWorkerReport(workerId: string | undefined, report: PrismWorkerReport): void {
    if (workerId === undefined || workerId.length === 0) return;
    const now = this.now();
    const meta = this.workerMeta.get(workerId) ?? this.newWorkerMeta(now);
    meta.lastSeen = now;
    if (report.kind !== undefined) meta.kind = report.kind;
    if (report.signedIn !== undefined) meta.signedIn = report.signedIn;
    if (report.sandboxReady !== undefined) meta.sandboxReady = report.sandboxReady;
    if (report.version !== undefined) meta.version = report.version;
    this.workerMeta.set(workerId, meta);
  }

  // ── Worker eligibility (health + version floor) ────────────────────

  private isFresh(meta: WorkerMeta, now = this.now()): boolean {
    return now - meta.lastSeen <= this.workerStaleMs;
  }

  private versionAllowed(meta: WorkerMeta): boolean {
    if (this.minWorkerVersion === undefined) return true;
    if (meta.version === null) return false;
    return compareWorkerVersions(meta.version, this.minWorkerVersion) >= 0;
  }

  private isQuarantined(meta: WorkerMeta, now = this.now()): boolean {
    if (meta.quarantinedUntil === undefined) return false;
    if (now < meta.quarantinedUntil) return true;
    meta.quarantinedUntil = undefined;
    return false;
  }

  private ineligibleReason(
    workerId: string | undefined,
    now = this.now(),
  ): PrismWorkerStatus["ineligible_reason"] {
    if (workerId === undefined || workerId.length === 0) return null; // anonymous legacy worker
    const meta = this.workerMeta.get(workerId);
    if (meta === undefined)
      return this.minWorkerVersion === undefined ? null : "version_below_floor";
    if (!this.versionAllowed(meta)) return "version_below_floor";
    if (this.isQuarantined(meta, now)) return "quarantined";
    return null;
  }

  /** Fresh, non-quarantined, version-allowed worker ids (optionally excluding some). */
  private eligibleWorkerIds(exclude: ReadonlySet<string> = new Set()): string[] {
    const now = this.now();
    const out: string[] = [];
    for (const [id, meta] of this.workerMeta) {
      if (!this.isFresh(meta, now) || exclude.has(id)) continue;
      if (this.ineligibleReason(id, now) !== null) continue;
      out.push(id);
    }
    return out;
  }

  /** A worker may take this job when it is eligible and has not already failed it. */
  private canServe(workerId: string | undefined, record: JobRecord): boolean {
    if (workerId !== undefined && record.excludedWorkerIds.has(workerId)) return false;
    return this.ineligibleReason(workerId) === null;
  }

  /**
   * Update a worker's health from a delivered result. Quarantines the worker
   * after `quarantineAfter` consecutive worker-local failures — only when at
   * least one other eligible worker is online, so the last worker is never
   * silenced.
   */
  private noteWorkerOutcome(workerId: string | undefined, outcome: WorkerResultClass): void {
    if (workerId === undefined || workerId.length === 0) return;
    const meta = this.workerMeta.get(workerId);
    if (meta === undefined) return;
    if (outcome.kind === "ok") {
      meta.consecutiveFailures = 0;
      meta.jobsOk += 1;
      return;
    }
    if (!outcome.workerLocal) return;
    meta.jobsFailed += 1;
    meta.consecutiveFailures += 1;
    meta.lastFailureCode = outcome.code;
    if (meta.consecutiveFailures < this.quarantineAfter || meta.quarantinedUntil !== undefined)
      return;
    const others = this.eligibleWorkerIds(new Set([workerId]));
    if (others.length === 0) {
      log.warn("prism worker is failing but is the only worker; not quarantining", {
        workerId,
        consecutiveFailures: meta.consecutiveFailures,
        code: outcome.code,
      });
      return;
    }
    meta.quarantinedUntil = this.now() + this.quarantineMs;
    log.warn("prism worker quarantined after consecutive worker-local failures", {
      workerId,
      consecutiveFailures: meta.consecutiveFailures,
      code: outcome.code,
      quarantineMs: this.quarantineMs,
      otherEligibleWorkers: others.length,
    });
  }

  /** Lift quarantines when nobody else could serve — a quarantined worker beats none. */
  private releaseQuarantineIfAlone(): void {
    const now = this.now();
    const eligible = this.eligibleWorkerIds();
    if (eligible.length > 0) return;
    for (const [id, meta] of this.workerMeta) {
      if (!this.isFresh(meta, now) || meta.quarantinedUntil === undefined) continue;
      if (!this.versionAllowed(meta)) continue;
      meta.quarantinedUntil = undefined;
      meta.consecutiveFailures = 0;
      log.info("prism worker quarantine lifted (no other eligible worker)", { workerId: id });
    }
  }

  /** Worker that delivered the result for a job, if known. */
  workerForJob(jobId: string): string | undefined {
    return this.recentJobWorkers.get(jobId);
  }

  private rememberJobWorker(jobId: string, workerId: string | undefined): void {
    if (workerId === undefined || workerId.length === 0) return;
    this.recentJobWorkers.set(jobId, workerId);
    while (this.recentJobWorkers.size > MAX_RECENT_JOB_WORKERS) {
      const oldest = this.recentJobWorkers.keys().next().value;
      if (oldest === undefined) break;
      this.recentJobWorkers.delete(oldest);
    }
  }

  private workerStatuses(): PrismWorkerStatus[] {
    const now = this.now();
    const out: PrismWorkerStatus[] = [];
    for (const [id, meta] of this.workerMeta) {
      if (!this.isFresh(meta, now)) continue;
      const reason = this.ineligibleReason(id, now);
      out.push({
        id,
        kind: meta.kind,
        version: meta.version,
        signed_in: meta.signedIn,
        sandbox_ready: meta.sandboxReady,
        last_seen_ms_ago: now - meta.lastSeen,
        eligible: reason === null,
        ineligible_reason: reason,
        quarantined_for_ms:
          meta.quarantinedUntil !== undefined && now < meta.quarantinedUntil
            ? meta.quarantinedUntil - now
            : null,
        consecutive_failures: meta.consecutiveFailures,
        jobs_ok: meta.jobsOk,
        jobs_failed: meta.jobsFailed,
        last_failure_code: meta.lastFailureCode,
      });
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  /** Freshest non-stale worker's readiness, for health surfaces. */
  private sessionStatus(): PrismSessionStatus {
    const now = this.now();
    let freshest: WorkerMeta | undefined;
    let headlessOnline = false;
    for (const [id, meta] of this.workerMeta) {
      if (now - meta.lastSeen > this.workerStaleMs) continue;
      if (freshest === undefined || meta.lastSeen > freshest.lastSeen) freshest = meta;
      if (
        meta.kind === "headless" &&
        meta.signedIn === true &&
        meta.sandboxReady === true &&
        this.ineligibleReason(id, now) === null
      ) {
        headlessOnline = true;
      }
    }
    if (freshest === undefined) {
      return {
        online: false,
        kind: "unknown",
        headless_online: false,
        signed_in: null,
        sandbox_ready: null,
        worker_version: null,
        last_seen_ms_ago: this.lastWorkerSeenAt === undefined ? null : now - this.lastWorkerSeenAt,
      };
    }
    return {
      online: true,
      kind: freshest.kind,
      headless_online: headlessOnline,
      signed_in: freshest.signedIn,
      sandbox_ready: freshest.sandboxReady,
      worker_version: freshest.version,
      last_seen_ms_ago: now - freshest.lastSeen,
    };
  }

  workerOnline(): boolean {
    return (
      this.lastWorkerSeenAt !== undefined &&
      this.now() - this.lastWorkerSeenAt <= this.workerStaleMs
    );
  }

  private offlineError(): PrismError {
    const ago =
      this.lastWorkerSeenAt === undefined
        ? "never"
        : `${Math.round((this.now() - this.lastWorkerSeenAt) / 1000)}s ago`;
    return new PrismError(
      `No Prism worker is connected to Model-Proxy (last seen: ${ago}). Check the headless agent ` +
        "(systemctl --user status prism-agent) or, as a fallback, run the inject worker in a signed-in prism.openai.com tab.",
      503,
      "prism_worker_offline",
    );
  }

  private noEligibleWorkerError(): PrismError {
    const statuses = this.workerStatuses();
    const reasons = statuses
      .map((w) => `${w.id}:${w.ineligible_reason ?? "?"}${w.version ? `@${w.version}` : ""}`)
      .join(", ");
    return new PrismError(
      `Prism workers are connected but none may claim jobs (${reasons || "no fresh workers"})` +
        (this.minWorkerVersion !== undefined ? `; version floor ${this.minWorkerVersion}` : "") +
        ". Update/restart the headless agent (systemctl --user restart prism-agent).",
      503,
      "prism_worker_offline",
    );
  }

  // ── Provider side ──────────────────────────────────────────────────

  enqueue(job: PrismJob, options: EnqueueOptions): Promise<unknown> {
    this.sweep();
    return new Promise<unknown>((resolve, reject) => {
      if (options.signal?.aborted === true) {
        reject(abortError());
        return;
      }
      if (!this.workerOnline()) {
        reject(this.offlineError());
        return;
      }
      if (this.workerMeta.size > 0 && this.eligibleWorkerIds().length === 0) {
        // Only identified workers are tracked; anonymous legacy workers keep the
        // old "any worker online" behaviour.
        reject(this.noEligibleWorkerError());
        return;
      }
      const timeoutMs = Math.max(1, options.timeoutMs);
      const now = this.now();
      const record: JobRecord = {
        job,
        state: "queued",
        enqueuedAt: now,
        deadlineAt: now + timeoutMs,
        claimedAt: undefined,
        leaseExpiresAt: undefined,
        workerId: undefined,
        excludedWorkerIds: new Set(),
        failovers: 0,
        resolve,
        reject,
        timer: undefined,
        signal: options.signal,
        onAbort: undefined,
      };
      record.timer = setTimeout(() => {
        this.cancelRecord(record);
        this.failRecord(
          record,
          new ProviderTimeoutError(
            `Prism turn did not complete within ${Math.round(timeoutMs / 1000)}s`,
            timeoutMs,
          ),
        );
      }, timeoutMs);
      if (options.signal !== undefined) {
        record.onAbort = () => {
          this.cancelRecord(record);
          this.failRecord(record, abortError());
        };
        options.signal.addEventListener("abort", record.onAbort, { once: true });
      }
      this.records.set(job.id, record);
      this.offer(record);
    });
  }

  /** Hand a queued record to the first waiting worker that may serve it, else park it. */
  private offer(record: JobRecord): void {
    const idx = this.claimWaiters.findIndex((waiter) => this.canServe(waiter.workerId, record));
    if (idx !== -1) {
      const waiter = this.claimWaiters.splice(idx, 1)[0]!;
      clearTimeout(waiter.timer);
      this.markClaimed(record, waiter.workerId);
      waiter.resolve(record.job);
      return;
    }
    if (!this.queue.includes(record.job.id)) this.queue.push(record.job.id);
  }

  private markClaimed(record: JobRecord, workerId: string | undefined): void {
    const now = this.now();
    record.state = "claimed";
    record.claimedAt = now;
    record.leaseExpiresAt = now + this.claimTtlMs;
    record.workerId = workerId;
    const idx = this.queue.indexOf(record.job.id);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  private cleanupRecord(record: JobRecord): void {
    if (record.timer !== undefined) clearTimeout(record.timer);
    if (record.signal !== undefined && record.onAbort !== undefined) {
      record.signal.removeEventListener("abort", record.onAbort);
    }
    this.records.delete(record.job.id);
    const idx = this.queue.indexOf(record.job.id);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  private failRecord(record: JobRecord, err: unknown): void {
    if (!this.records.has(record.job.id)) return;
    this.cleanupRecord(record);
    record.reject(err);
  }

  /** Remember a claimed job as cancelled so the worker can abort the turn. */
  private cancelRecord(record: JobRecord): void {
    if (record.state !== "claimed") return;
    if (this.cancelledIds.size >= MAX_CANCELLED_IDS) {
      const first = this.cancelledIds.values().next().value;
      if (first !== undefined) this.cancelledIds.delete(first);
    }
    this.cancelledIds.add(record.job.id);
  }

  private drainCancelledIds(): string[] {
    const ids = Array.from(this.cancelledIds);
    this.cancelledIds.clear();
    return ids;
  }

  // ── Worker side ────────────────────────────────────────────────────

  /** Long-poll for the next queued job; resolves `undefined` after `waitMs`. */
  claimNext(options: { waitMs: number; workerId?: string }): Promise<PrismJob | undefined> {
    this.touchWorker(options.workerId);
    this.sweep();
    const waitMs = Math.max(0, Math.min(options.waitMs, WORKER_NEXT_MAX_WAIT_MS));
    // Ineligible workers (quarantined / below the version floor) are parked for
    // the poll window and never handed a job — keeps their loop from spinning.
    if (this.ineligibleReason(options.workerId) !== null) {
      if (waitMs === 0) return Promise.resolve(undefined);
      return new Promise<PrismJob | undefined>((resolve) => {
        setTimeout(() => {
          this.touchWorker(options.workerId);
          resolve(undefined);
        }, waitMs);
      });
    }
    for (let i = 0; i < this.queue.length; i++) {
      const record = this.records.get(this.queue[i]!);
      if (record === undefined) {
        this.queue.splice(i, 1);
        i -= 1;
        continue;
      }
      if (!this.canServe(options.workerId, record)) continue;
      this.markClaimed(record, options.workerId);
      return Promise.resolve(record.job);
    }
    if (waitMs === 0) return Promise.resolve(undefined);
    return new Promise<PrismJob | undefined>((resolve) => {
      const waiter: ClaimWaiter = {
        workerId: options.workerId,
        resolve: (job) => {
          if (job !== undefined) {
            const record = this.records.get(job.id);
            if (record !== undefined) record.workerId = options.workerId;
          }
          this.touchWorker(options.workerId);
          resolve(job);
        },
        timer: setTimeout(() => {
          const idx = this.claimWaiters.indexOf(waiter);
          if (idx !== -1) this.claimWaiters.splice(idx, 1);
          this.touchWorker(options.workerId);
          resolve(undefined);
        }, waitMs),
      };
      this.claimWaiters.push(waiter);
    });
  }

  /**
   * Deliver a worker result. Unknown/cancelled jobs are acknowledged but
   * ignored. A worker-local failure is retried once on a different eligible
   * worker while enough budget remains (`failover: true`); otherwise the
   * result is handed to the provider as-is.
   */
  complete(
    jobId: string,
    result: unknown,
    workerId?: string,
  ): { accepted: boolean; failover: boolean } {
    this.touchWorker(workerId);
    const record = this.records.get(jobId);
    if (record === undefined) {
      this.cancelledIds.delete(jobId);
      return { accepted: false, failover: false };
    }
    const deliveredBy = workerId ?? record.workerId;
    const outcome = classifyWorkerResult(result);
    this.noteWorkerOutcome(deliveredBy, outcome);

    if (
      outcome.kind === "failure" &&
      outcome.workerLocal &&
      record.failovers < MAX_FAILOVERS_PER_JOB
    ) {
      const exclude = new Set(record.excludedWorkerIds);
      if (deliveredBy !== undefined) exclude.add(deliveredBy);
      const remaining = record.deadlineAt - this.now();
      const others = this.eligibleWorkerIds(exclude);
      if (others.length > 0 && remaining >= this.failoverMinRemainingMs) {
        if (deliveredBy !== undefined) record.excludedWorkerIds.add(deliveredBy);
        record.failovers += 1;
        this.failoverCount += 1;
        record.job = {
          ...record.job,
          attempt: record.job.attempt + 1,
          deadline_ms: Math.max(
            5_000,
            Math.min(record.job.deadline_ms, remaining - FAILOVER_DEADLINE_GRACE_MS),
          ),
        };
        record.state = "queued";
        record.claimedAt = undefined;
        record.leaseExpiresAt = undefined;
        record.workerId = undefined;
        log.warn("prism job failed on worker; failing over to another worker", {
          jobId,
          failedWorker: deliveredBy ?? null,
          code: outcome.code,
          remainingMs: remaining,
          candidates: others.length,
        });
        this.offer(record);
        return { accepted: true, failover: true };
      }
    }

    this.rememberJobWorker(jobId, deliveredBy);
    this.cleanupRecord(record);
    record.resolve(result);
    return { accepted: true, failover: false };
  }

  /** Renew leases for jobs the worker is still working on; report cancellations. */
  heartbeat(input: { workerId?: string; activeJobIds?: string[] } & PrismWorkerReport = {}): {
    cancelledJobIds: string[];
  } {
    this.touchWorker(input.workerId);
    this.recordWorkerReport(input.workerId, {
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.signedIn !== undefined ? { signedIn: input.signedIn } : {}),
      ...(input.sandboxReady !== undefined ? { sandboxReady: input.sandboxReady } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
    });
    const now = this.now();
    for (const id of input.activeJobIds ?? []) {
      const record = this.records.get(id);
      if (record !== undefined && record.state === "claimed") {
        record.leaseExpiresAt = now + this.claimTtlMs;
      }
    }
    this.sweep();
    return { cancelledJobIds: this.drainCancelledIds() };
  }

  /** Ids the worker should abort (drained on read). */
  takeCancelledJobIds(): string[] {
    return this.drainCancelledIds();
  }

  // ── Housekeeping ───────────────────────────────────────────────────

  /** Expire lost claims and fail queued jobs once the worker disappears. */
  sweep(): void {
    const now = this.now();
    for (const [id, lastSeen] of this.workersSeen) {
      if (now - lastSeen > this.workerStaleMs) this.workersSeen.delete(id);
    }
    for (const [id, meta] of this.workerMeta) {
      if (now - meta.lastSeen > this.workerStaleMs) this.workerMeta.delete(id);
    }
    this.releaseQuarantineIfAlone();
    const online = this.workerOnline();
    for (const record of Array.from(this.records.values())) {
      if (record.state === "claimed") {
        if (record.leaseExpiresAt !== undefined && now > record.leaseExpiresAt) {
          if (record.job.attempt < this.maxAttempts && online) {
            record.job = { ...record.job, attempt: record.job.attempt + 1 };
            record.state = "queued";
            record.claimedAt = undefined;
            record.leaseExpiresAt = undefined;
            record.workerId = undefined;
            this.offer(record);
          } else {
            this.failRecord(
              record,
              new PrismError(
                "The Prism worker stopped heartbeating while working on this turn (tab closed or reloaded?). " +
                  "Re-run the inject worker on prism.openai.com and retry.",
                503,
                "prism_worker_lost",
              ),
            );
          }
        }
      } else if (!online) {
        this.failRecord(record, this.offlineError());
      }
    }
  }

  status(): PrismBrokerStatus {
    this.sweep();
    const now = this.now();
    let queued = 0;
    let claimed = 0;
    let oldestQueued: number | undefined;
    let oldestClaim: number | undefined;
    for (const record of this.records.values()) {
      if (record.state === "queued") {
        queued += 1;
        const age = now - record.enqueuedAt;
        if (oldestQueued === undefined || age > oldestQueued) oldestQueued = age;
      } else {
        claimed += 1;
        const age = now - (record.claimedAt ?? now);
        if (oldestClaim === undefined || age > oldestClaim) oldestClaim = age;
      }
    }
    return {
      ok: true,
      worker_online: this.workerOnline(),
      worker_count: this.workersSeen.size,
      eligible_worker_count: this.eligibleWorkerIds().length,
      min_worker_version: this.minWorkerVersion ?? null,
      worker_last_seen_ms_ago:
        this.lastWorkerSeenAt === undefined ? null : now - this.lastWorkerSeenAt,
      queued_jobs: queued,
      claimed_jobs: claimed,
      oldest_queued_ms: oldestQueued ?? null,
      oldest_claim_ms: oldestClaim ?? null,
      cancelled_pending: this.cancelledIds.size,
      failovers: this.failoverCount,
      sandbox: this.liveSandboxStatus(),
      session: this.sessionStatus(),
      workers: this.workerStatuses(),
    };
  }

  // ── Live sandbox capture (in-memory only) ──────────────────────────

  setLiveSandbox(sandboxUrl: unknown, sandboxToken: unknown): SandboxStatus {
    if (typeof sandboxUrl === "string" && sandboxUrl.trim().length > 0) {
      this.liveSandboxUrl = sandboxUrl.trim();
    }
    if (typeof sandboxToken === "string" && sandboxToken.trim().length > 0) {
      this.liveSandboxToken = sandboxToken.trim();
    }
    return this.liveSandboxStatus();
  }

  clearLiveSandbox(): void {
    this.liveSandboxUrl = "";
    this.liveSandboxToken = "";
  }

  /** Booleans and lengths only; never the values. */
  liveSandboxStatus(): SandboxStatus {
    return {
      set: this.liveSandboxUrl.length > 0 && this.liveSandboxToken.length > 0,
      sandbox_url_set: this.liveSandboxUrl.length > 0,
      sandbox_token_set: this.liveSandboxToken.length > 0,
      sandbox_url_len: this.liveSandboxUrl.length,
      sandbox_token_len: this.liveSandboxToken.length,
    };
  }

  /** Values for merging into Prism metadata. Never log the result. */
  getLiveSandbox(): { sandbox_url?: string; sandbox_token?: string } {
    const out: { sandbox_url?: string; sandbox_token?: string } = {};
    if (this.liveSandboxUrl.length > 0) out.sandbox_url = this.liveSandboxUrl;
    if (this.liveSandboxToken.length > 0) out.sandbox_token = this.liveSandboxToken;
    return out;
  }
}

function envMs(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

let sharedBroker: PrismJobBroker | undefined;

/** Process-wide broker shared by the provider and the worker routes. */
export function getPrismJobBroker(): PrismJobBroker {
  if (sharedBroker === undefined) {
    const options: PrismJobBrokerOptions = {};
    const claimTtl = envMs("PRISM_WORKER_CLAIM_TTL_MS");
    const stale = envMs("PRISM_WORKER_STALE_MS");
    const quarantineAfter = envMs("PRISM_WORKER_QUARANTINE_AFTER");
    const quarantineMs = envMs("PRISM_WORKER_QUARANTINE_MS");
    const minVersion = process.env["PRISM_WORKER_MIN_VERSION"]?.trim();
    if (claimTtl !== undefined) options.claimTtlMs = claimTtl;
    if (stale !== undefined) options.workerStaleMs = stale;
    if (quarantineAfter !== undefined) options.quarantineAfter = quarantineAfter;
    if (quarantineMs !== undefined) options.quarantineMs = quarantineMs;
    if (minVersion !== undefined && minVersion.length > 0) options.minWorkerVersion = minVersion;
    sharedBroker = new PrismJobBroker(options);
  }
  return sharedBroker;
}

/** Replace the shared broker (tests). */
export function setPrismJobBrokerForTests(broker: PrismJobBroker | undefined): void {
  if (sharedBroker !== undefined && sharedBroker !== broker) sharedBroker.dispose();
  sharedBroker = broker;
}
