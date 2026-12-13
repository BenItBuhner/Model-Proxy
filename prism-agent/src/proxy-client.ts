/**
 * Thin client for Model-Proxy's `/prism/worker/*` protocol. All calls run from
 * Node (not the browser), so there is no CORS / Local-Network-Access prompt and
 * the worker bearer token stays out of the page context entirely.
 */

import type { AgentConfig } from "./config.ts";
import { log } from "./log.ts";
import type { PrismJob, SandboxPublish, WorkerResult } from "./types.ts";

export interface HeartbeatReport {
  workerId: string;
  activeJobIds: string[];
  signedIn: boolean;
  sandboxReady: boolean;
  version: string;
}

export class ProxyClient {
  constructor(
    private readonly cfg: AgentConfig,
    private readonly workerId: string,
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.cfg.workerToken.length > 0) h["Authorization"] = `Bearer ${this.cfg.workerToken}`;
    return h;
  }

  private url(path: string): string {
    return `${this.cfg.proxyBase}${path}`;
  }

  /** Long-poll for the next job. Returns undefined on 204/empty/timeout. */
  async next(signal?: AbortSignal): Promise<PrismJob | undefined> {
    const path = `/prism/worker/next?wait_ms=${this.cfg.nextWaitMs}&worker_id=${encodeURIComponent(this.workerId)}`;
    const res = await fetch(this.url(path), {
      method: "GET",
      headers: this.headers(),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (res.status === 204) return undefined;
    if (res.status === 401) {
      log.warn("next rejected (401): check PRISM_WORKER_TOKEN");
      return undefined;
    }
    if (!res.ok) {
      log.warn("next failed", { status: res.status });
      return undefined;
    }
    const data = (await res.json().catch(() => undefined)) as { job?: PrismJob } | undefined;
    return data?.job ?? undefined;
  }

  async complete(jobId: string, result: WorkerResult): Promise<void> {
    const res = await fetch(this.url("/prism/worker/complete"), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ id: jobId, worker_id: this.workerId, result }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      log.warn("complete failed", { status: res.status, body: text.slice(0, 200) });
    }
  }

  async heartbeat(report: HeartbeatReport): Promise<{ cancelledJobIds: string[] }> {
    const res = await fetch(this.url("/prism/worker/heartbeat"), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        worker_id: report.workerId,
        worker_kind: "headless",
        version: report.version,
        active_job_ids: report.activeJobIds,
        signed_in: report.signedIn,
        sandbox_ready: report.sandboxReady,
      }),
    });
    if (!res.ok) {
      if (res.status === 401) log.warn("heartbeat rejected (401): check PRISM_WORKER_TOKEN");
      return { cancelledJobIds: [] };
    }
    const data = (await res.json().catch(() => undefined)) as
      { cancelled_job_ids?: string[] } | undefined;
    return {
      cancelledJobIds: Array.isArray(data?.cancelled_job_ids) ? data.cancelled_job_ids : [],
    };
  }

  /** Publish sandbox credentials (kept in memory server-side; never logged). */
  async publishSandbox(creds: SandboxPublish): Promise<void> {
    const res = await fetch(this.url("/prism/worker/sandbox"), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        worker_id: this.workerId,
        sandbox_url: creds.sandbox_url,
        sandbox_token: creds.sandbox_token,
      }),
    });
    if (!res.ok) {
      log.warn("sandbox publish failed", { status: res.status });
    }
  }

  async status(): Promise<Record<string, unknown> | undefined> {
    const res = await fetch(this.url("/prism/worker/status"), { headers: this.headers() });
    if (!res.ok) return undefined;
    return (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  }
}
