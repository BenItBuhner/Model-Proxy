/**
 * Environment-driven configuration for the headless Prism agent.
 *
 * Secrets (the worker token) are read but never logged. Everything has a
 * sensible default so the agent boots with only `PRISM_WORKER_TOKEN` and
 * `PRISM_PROJECT_ID` set (both already present in the Model-Proxy `.env`).
 */

import { homedir } from "node:os";
import { join } from "node:path";

export interface AgentConfig {
  /** Model-Proxy base URL the agent calls back to (worker protocol). */
  proxyBase: string;
  /** Bearer token for `/prism/worker/*` (PRISM_WORKER_TOKEN or an owner key). */
  workerToken: string;
  /** Prism project UUID used in turn metadata + auth probe. */
  projectId: string;
  /** Prism origin (for same-origin fetches inside the page). */
  prismOrigin: string;
  /** Persistent Chromium user-data-dir (seeded once by the operator). */
  profileDir: string;
  /** Path to the Chromium/Chrome executable Playwright drives. */
  chromePath: string;
  /** Run the browser headless (false only for the one-time login bootstrap). */
  headless: boolean;
  /** Number of concurrent Prism pages/turns. */
  concurrency: number;
  /** Long-poll wait for `/prism/worker/next` (ms). */
  nextWaitMs: number;
  /** Heartbeat cadence (ms). */
  heartbeatMs: number;
  /** Re-check the Prism session at least this often (ms). */
  sessionCheckMs: number;
  /**
   * Re-provision the sandbox once it has been IDLE (no provision, no
   * completed turn) this long (ms). Live Prism expires idle sandboxes after
   * ~10 min; refreshing before that removes the 502 + re-provision tax from
   * the first request after a quiet period.
   */
  sandboxRefreshMs: number;
  /** Per-turn wall-clock ceiling if the job carries no deadline (ms). */
  defaultTurnDeadlineMs: number;
  /** Hard cap on one in-page Prism turn regardless of job deadline (ms). */
  turnCapMs: number;
  /**
   * Floor between sandbox provisions (ms). Prevents thrashing Prism when
   * codex_v2_restore_start flaps — rapid /api/backend/1/new made launch
   * failures worse (idleMs≈1.79e12 after lastSandboxAt=0).
   */
  minProvisionIntervalMs: number;
  /** Max wait for GET {sandbox}/codex/healthz after provision (ms). */
  codexHealthzTimeoutMs: number;
  /**
   * Turn bodies at/above this many UTF-8 bytes that fail with "Failed to
   * launch Codex in sandbox" are reported as `prism_request_too_large` (413,
   * request-class: no retry, no re-provision, no quarantine). Live crixet
   * cliff ≈128 KB (2026-09-18); Model-Proxy compacts transcripts well below it.
   */
  payloadLimitBytes: number;
  /**
   * Optional Chromium remote-debugging port bound to 127.0.0.1 so an
   * operator can `connectOverCDP` into the agent's OWN signed-in context
   * (inspect Prism API responses without cloning cookies). 0 = disabled.
   */
  debugCdpPort: number;
}

function envStr(name: string, fallback = ""): string {
  const raw = process.env[name];
  return raw !== undefined && raw.trim().length > 0 ? raw.trim() : fallback;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function firstExistingChrome(): string {
  const explicit = envStr("PRISM_AGENT_CHROME_PATH") || envStr("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH");
  if (explicit) return explicit;
  // Common Debian/Ubuntu locations; the box has google-chrome-stable.
  return "/usr/bin/google-chrome-stable";
}

function defaultDataDir(): string {
  return envStr("MODEL_PROXY_DATA_DIR") || join(homedir(), ".model-proxy");
}

export function loadConfig(): AgentConfig {
  const proxyBase = envStr("PRISM_AGENT_PROXY_BASE", "http://127.0.0.1:9876").replace(/\/+$/, "");
  const workerToken = envStr("PRISM_WORKER_TOKEN") || envStr("CLIENT_API_KEY");
  const projectId = envStr("PRISM_PROJECT_ID");
  const prismOrigin = envStr("PRISM_ORIGIN", "https://prism.openai.com").replace(/\/+$/, "");
  const profileDir =
    envStr("PRISM_AGENT_PROFILE_DIR") || join(defaultDataDir(), "prism-profile");
  return {
    proxyBase,
    workerToken,
    projectId,
    prismOrigin,
    profileDir,
    chromePath: firstExistingChrome(),
    headless: envStr("PRISM_AGENT_HEADLESS", "true") !== "false",
    concurrency: Math.max(1, Math.min(4, envInt("PRISM_AGENT_CONCURRENCY", 1))),
    nextWaitMs: envInt("PRISM_AGENT_NEXT_WAIT_MS", 25_000),
    heartbeatMs: envInt("PRISM_AGENT_HEARTBEAT_MS", 10_000),
    sessionCheckMs: envInt("PRISM_AGENT_SESSION_CHECK_MS", 60_000),
    sandboxRefreshMs: envInt("PRISM_AGENT_SANDBOX_REFRESH_MS", 300_000),
    defaultTurnDeadlineMs: envInt("PRISM_AGENT_TURN_DEADLINE_MS", 180_000),
    turnCapMs: envInt("PRISM_AGENT_TURN_CAP_MS", 600_000),
    minProvisionIntervalMs: envInt("PRISM_AGENT_MIN_PROVISION_INTERVAL_MS", 45_000),
    codexHealthzTimeoutMs: envInt("PRISM_AGENT_CODEX_HEALTHZ_TIMEOUT_MS", 45_000),
    payloadLimitBytes: envInt("PRISM_AGENT_PAYLOAD_LIMIT_BYTES", 120_000),
    debugCdpPort: envInt("PRISM_AGENT_DEBUG_CDP_PORT", 0),
  };
}

/** A redacted view safe to log at startup. */
export function describeConfig(cfg: AgentConfig): Record<string, unknown> {
  return {
    proxyBase: cfg.proxyBase,
    projectId: cfg.projectId ? `${cfg.projectId.slice(0, 8)}…` : "(unset)",
    prismOrigin: cfg.prismOrigin,
    profileDir: cfg.profileDir,
    chromePath: cfg.chromePath,
    headless: cfg.headless,
    concurrency: cfg.concurrency,
    workerTokenConfigured: cfg.workerToken.length > 0,
    nextWaitMs: cfg.nextWaitMs,
    heartbeatMs: cfg.heartbeatMs,
    sessionCheckMs: cfg.sessionCheckMs,
    sandboxRefreshMs: cfg.sandboxRefreshMs,
    turnCapMs: cfg.turnCapMs,
    minProvisionIntervalMs: cfg.minProvisionIntervalMs,
    codexHealthzTimeoutMs: cfg.codexHealthzTimeoutMs,
    payloadLimitBytes: cfg.payloadLimitBytes,
    debugCdpPort: cfg.debugCdpPort || null,
  };
}
