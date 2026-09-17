/**
 * Orchestrates the headless worker: keeps the Prism session + sandbox ready,
 * heartbeats to Model-Proxy, and runs `concurrency` claim/fulfil loops. The
 * broker is only touched once the transport is ready (signed in + sandbox), so
 * an un-bootstrapped agent never registers as a worker and never wedges the
 * fast-fail path for callers.
 */

import { AGENT_VERSION } from "./version.ts";
import type { AgentConfig } from "./config.ts";
import { log } from "./log.ts";
import { ProxyClient } from "./proxy-client.ts";
import type { SandboxPublish, TurnExecutor } from "./types.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class WorkerLoop {
  private readonly proxy: ProxyClient;
  private readonly workerId: string;
  private signedIn = false;
  private sandboxReady = false;
  private lastSandboxAt = 0;
  private readonly activeJobIds = new Set<string>();
  private stopping = false;
  private loggedAwaitingBootstrap = false;

  constructor(
    private readonly cfg: AgentConfig,
    private readonly executor: TurnExecutor,
  ) {
    this.workerId = `hl_${Math.random().toString(16).slice(2, 10)}`;
    this.proxy = new ProxyClient(cfg, this.workerId);
  }

  private ready(): boolean {
    return this.signedIn && this.sandboxReady;
  }

  async run(): Promise<void> {
    await this.executor.start();
    log.info("worker starting", { workerId: this.workerId, transport: this.executor.label, version: AGENT_VERSION });

    // Kick an immediate readiness pass so we bootstrap fast, then background it.
    await this.refreshReadiness();

    void this.readinessTimer();
    void this.heartbeatTimer();
    const claimers: Promise<void>[] = [];
    for (let i = 0; i < this.cfg.concurrency; i++) claimers.push(this.claimLoop(i + 1));
    await Promise.all(claimers);
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    await this.executor.stop().catch(() => {});
  }

  // ── Readiness: session + sandbox ────────────────────────────────────

  private async refreshReadiness(): Promise<void> {
    let signedIn = false;
    try {
      signedIn = await this.executor.isSignedIn();
    } catch (err) {
      log.warn("session check failed", { message: (err as Error).message });
    }
    this.signedIn = signedIn;
    if (!signedIn) {
      this.sandboxReady = false;
      if (!this.loggedAwaitingBootstrap) {
        log.warn(
          "AWAITING BOOTSTRAP: Prism session is not authenticated. Seed the profile once " +
            "(see HEADLESS_BOOTSTRAP.md), then this agent runs unattended.",
          { profileDir: this.cfg.profileDir },
        );
        this.loggedAwaitingBootstrap = true;
      }
      return;
    }
    this.loggedAwaitingBootstrap = false;

    const stale = Date.now() - this.lastSandboxAt > this.cfg.sandboxRefreshMs;
    const creds = await this.executor.ensureSandbox(stale || !this.sandboxReady);
    if (creds !== undefined) {
      await this.publishSandbox(creds);
      this.sandboxReady = true;
      this.lastSandboxAt = Date.now();
    } else if (!this.sandboxReady) {
      log.warn("sandbox not ready yet; will retry");
    }
  }

  private async publishSandbox(creds: SandboxPublish): Promise<void> {
    try {
      await this.proxy.publishSandbox(creds);
    } catch (err) {
      log.warn("sandbox publish threw", { message: (err as Error).message });
    }
  }

  private async readinessTimer(): Promise<void> {
    while (!this.stopping) {
      await sleep(Math.min(this.cfg.sessionCheckMs, this.cfg.sandboxRefreshMs));
      if (this.stopping) break;
      await this.refreshReadiness().catch((err) =>
        log.warn("readiness refresh threw", { message: (err as Error).message }),
      );
    }
  }

  // ── Heartbeat ───────────────────────────────────────────────────────

  private async heartbeatTimer(): Promise<void> {
    while (!this.stopping) {
      if (this.ready()) {
        try {
          const { cancelledJobIds } = await this.proxy.heartbeat({
            workerId: this.workerId,
            activeJobIds: Array.from(this.activeJobIds),
            signedIn: this.signedIn,
            sandboxReady: this.sandboxReady,
            version: AGENT_VERSION,
          });
          if (cancelledJobIds.length > 0) {
            log.info("server requested cancellation (best-effort; in-page deadline enforces)", {
              count: cancelledJobIds.length,
            });
          }
        } catch (err) {
          log.warn("heartbeat threw", { message: (err as Error).message });
        }
      }
      await sleep(this.cfg.heartbeatMs);
    }
  }

  // ── Claim + fulfil ──────────────────────────────────────────────────

  private async claimLoop(slot: number): Promise<void> {
    log.info("claim loop online", { slot });
    while (!this.stopping) {
      if (!this.ready()) {
        await sleep(1500);
        continue;
      }
      try {
        const job = await this.proxy.next();
        if (job === undefined || !job.id) {
          await sleep(250);
          continue;
        }
        const deadlineMs = job.deadline_ms > 0 ? job.deadline_ms : this.cfg.defaultTurnDeadlineMs;
        log.info("claimed job", {
          slot,
          jobId: job.id,
          attempt: job.attempt,
          model: job.request.model,
          toolMode: job.request.tool_mode,
          deadlineMs,
        });
        this.activeJobIds.add(job.id);
        let result;
        try {
          result = await this.executor.runTurn(job, deadlineMs);
        } finally {
          this.activeJobIds.delete(job.id);
        }
        await this.proxy.complete(job.id, result);
        const summary = result.ok ? "ok" : `error:${result.error.code}`;
        log.info("completed job", { slot, jobId: job.id, result: summary });
        if (!result.ok && result.error.code === "prism_session_expired") {
          this.signedIn = false;
          this.sandboxReady = false;
        }
        if (!result.ok && result.error.code === "sandbox_reconnecting") {
          this.sandboxReady = false;
          this.lastSandboxAt = 0;
        }
        // Backend 5xx (sandbox proxy healthz / restore_start gateway errors):
        // force a fresh sandbox on the next readiness pass.
        if (!result.ok && /^prism_backend_50[234]$/.test(String(result.error.code ?? ""))) {
          this.lastSandboxAt = 0;
        }
      } catch (err) {
        log.warn("claim loop error", { slot, message: (err as Error).message });
        await sleep(2000);
      }
    }
  }
}
