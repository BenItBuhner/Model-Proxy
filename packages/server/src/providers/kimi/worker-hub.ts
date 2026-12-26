/**
 * Hub for kimi-web bridge workers. The bridge (on another host) dials OUT to
 * `wss://<proxy>/kimi/worker/ws` with `Authorization: Bearer $KIMI_WORKER_TOKEN`
 * — same "worker connects out" idea as the Prism inject worker, so the bridge
 * never listens publicly. Requests are multiplexed over the socket as JSON text
 * frames and surfaced to the provider as ordinary `Response` objects whose body
 * streams as the worker relays it.
 *
 *   proxy -> worker  {t:"welcome", instance}  {t:"req", id, path, method, headers, body}  {t:"cancel", id}  {t:"ping"}  {t:"reconnect"}
 *   worker -> proxy  {t:"hello", worker, version, models}  {t:"head", id, status, headers}
 *                    {t:"data", id, d}  {t:"end", id}  {t:"pong"}
 *
 * Cancel: aborting the caller's signal sends {t:"cancel"} — the bridge aborts
 * its local request, which stops generation at Kimi and frees the account slot.
 * Blue/green: when this process starts draining it sends {t:"reconnect"}; the
 * bridge dials a fresh socket (Caddy routes it to the new color) and retires
 * this one after its in-flight requests finish. The bridge also probes every
 * ~30 s with a second socket; when the probe's `welcome.instance` differs (a
 * swap happened while the old color is still draining long requests), it
 * promotes the probe, so the new color gets a worker without waiting for SIGTERM.
 */
import { randomUUID } from "node:crypto";

import { createLogger } from "../../observability/logger.ts";
import { isDraining } from "../../server/lifecycle.ts";

const log = createLogger("providers.kimi.worker-hub");

/** Minimal shape of Bun's ServerWebSocket that the hub needs. */
export interface WorkerSocket {
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}

interface Pending {
  socket: WorkerSocket;
  resolveHead: (r: Response) => void;
  rejectHead: (e: Error) => void;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  headDone: boolean;
  closed: boolean;
}

interface WorkerEntry {
  socket: WorkerSocket;
  workerId: string;
  connectedAt: number;
  lastSeen: number;
  version?: number;
  models: string[];
  active: number;
  served: number;
  draining: boolean;
}

const PING_MS = 20_000;
const DEAD_MS = 75_000;
const DEFAULT_WAIT_MS = Number.parseInt(process.env["KIMI_WORKER_WAIT_MS"] ?? "", 10) || 45_000;
const INSTANCE = `${process.env["MODEL_PROXY_INSTANCE_COLOR"] ?? "single"}:${process.env["MODEL_PROXY_BUILD_ID"] ?? "local"}:${process.pid}`;

export class KimiWorkerHub {
  private readonly workers = new Map<WorkerSocket, WorkerEntry>();
  private readonly pending = new Map<string, Pending>();
  private readonly waiters = new Set<() => void>();
  private readonly enc = new TextEncoder();
  private drainNotified = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  private ensureTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.tick(), 2_000);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private lastPing = 0;
  private tick(): void {
    const now = Date.now();
    if (isDraining() && !this.drainNotified) {
      this.drainNotified = true;
      for (const w of this.workers.values()) {
        w.draining = true;
        this.sendTo(w.socket, { t: "reconnect" });
      }
      log.info("draining: asked kimi workers to reconnect to the new color", {
        workers: this.workers.size,
      });
    }
    if (now - this.lastPing >= PING_MS) {
      this.lastPing = now;
      for (const w of this.workers.values()) {
        if (now - w.lastSeen > DEAD_MS) {
          log.warn("kimi worker silent; dropping socket", { workerId: w.workerId });
          try {
            w.socket.close(4001, "silent");
          } catch {
            /* ignore */
          }
          this.onClose(w.socket);
          continue;
        }
        this.sendTo(w.socket, { t: "ping" });
      }
    }
  }

  private sendTo(socket: WorkerSocket, msg: unknown): boolean {
    try {
      socket.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  onOpen(socket: WorkerSocket, workerId: string): void {
    this.ensureTimer();
    const now = Date.now();
    this.workers.set(socket, {
      socket,
      workerId,
      connectedAt: now,
      lastSeen: now,
      models: [],
      active: 0,
      served: 0,
      draining: false,
    });
    this.sendTo(socket, { t: "welcome", instance: INSTANCE, draining: isDraining() });
    log.info("kimi worker connected", { workerId, workers: this.workers.size });
    for (const wake of [...this.waiters]) wake();
  }

  onMessage(socket: WorkerSocket, raw: string | Buffer | ArrayBuffer | Uint8Array): void {
    const w = this.workers.get(socket);
    if (w !== undefined) w.lastSeen = Date.now();
    let m: Record<string, unknown>;
    try {
      const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw as Uint8Array);
      m = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const t = m["t"];
    if (t === "hello" && w !== undefined) {
      if (typeof m["version"] === "number") w.version = m["version"];
      if (Array.isArray(m["models"]))
        w.models = m["models"].filter((x): x is string => typeof x === "string");
      if (typeof m["worker"] === "string") w.workerId = m["worker"].slice(0, 64);
      return;
    }
    if (t === "pong") return;
    const id = typeof m["id"] === "string" ? m["id"] : undefined;
    const p = id !== undefined ? this.pending.get(id) : undefined;
    if (id === undefined || p === undefined || p.socket !== socket) return;
    if (t === "head" && !p.headDone) {
      p.headDone = true;
      const headers = new Headers();
      const h = m["headers"];
      if (h !== null && typeof h === "object")
        for (const [k, v] of Object.entries(h)) if (typeof v === "string") headers.set(k, v);
      const status = typeof m["status"] === "number" ? m["status"] : 502;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          p.controller = controller;
        },
        cancel: () => {
          this.cancel(id, "body-cancelled");
        },
      });
      p.resolveHead(new Response(body, { status, headers }));
      return;
    }
    if (t === "data" && typeof m["d"] === "string") {
      try {
        p.controller?.enqueue(this.enc.encode(m["d"]));
      } catch {
        /* reader gone */
      }
      return;
    }
    if (t === "end") this.finish(id, undefined);
  }

  onClose(socket: WorkerSocket): void {
    const w = this.workers.get(socket);
    if (w === undefined) return;
    this.workers.delete(socket);
    log.info("kimi worker disconnected", { workerId: w.workerId, workers: this.workers.size });
    for (const [id, p] of this.pending)
      if (p.socket === socket) this.finish(id, new Error("kimi worker disconnected mid-request"));
  }

  private finish(id: string, err: Error | undefined): void {
    const p = this.pending.get(id);
    if (p === undefined || p.closed) return;
    p.closed = true;
    this.pending.delete(id);
    const w = this.workers.get(p.socket);
    if (w !== undefined) w.active = Math.max(0, w.active - 1);
    if (!p.headDone) {
      p.headDone = true;
      p.rejectHead(err ?? new Error("kimi worker ended without a response"));
      return;
    }
    try {
      if (err !== undefined) p.controller?.error(err);
      else p.controller?.close();
    } catch {
      /* already closed */
    }
  }

  /** Tell the worker to abort this request (cancels generation at Kimi). */
  cancel(id: string, reason = "cancelled"): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    this.sendTo(p.socket, { t: "cancel", id, reason });
    this.finish(id, new Error(`kimi request ${reason}`));
  }

  private pick(): WorkerEntry | undefined {
    let best: WorkerEntry | undefined;
    for (const w of this.workers.values()) {
      if (w.draining) continue;
      // Newest connection wins (after a bridge restart the old socket may linger until it times out).
      if (best === undefined || w.connectedAt > best.connectedAt) best = w;
    }
    return best;
  }

  private async waitForWorker(
    ms: number,
    signal: AbortSignal | undefined,
  ): Promise<WorkerEntry | undefined> {
    const now = this.pick();
    if (now !== undefined || ms <= 0) return now;
    return await new Promise<WorkerEntry | undefined>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        signal?.removeEventListener("abort", done);
        resolve(this.pick());
      };
      const wake = () => {
        if (this.pick() !== undefined) done();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(wake);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * Send one HTTP-shaped request through a worker. Resolves with the worker's
   * response head; the body streams afterwards. Waits briefly for a worker to
   * (re)connect so a bridge restart or color swap does not fail requests.
   */
  async request(
    init: { path: string; method?: string; headers?: Record<string, string>; body?: string },
    opts: { signal?: AbortSignal | undefined; waitMs?: number } = {},
  ): Promise<Response> {
    const { signal } = opts;
    if (signal?.aborted) throw new Error("aborted");
    const w = await this.waitForWorker(opts.waitMs ?? DEFAULT_WAIT_MS, signal);
    if (signal?.aborted) throw new Error("aborted");
    if (w === undefined) {
      return new Response(
        JSON.stringify({
          error: {
            message: "kimi-web bridge worker is not connected",
            type: "service_unavailable",
          },
        }),
        {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "10" },
        },
      );
    }
    const id = `kw-${randomUUID()}`;
    const head = new Promise<Response>((resolveHead, rejectHead) => {
      this.pending.set(id, {
        socket: w.socket,
        resolveHead,
        rejectHead,
        headDone: false,
        closed: false,
      });
    });
    w.active++;
    w.served++;
    const onAbort = () => this.cancel(id, "client-gone");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (
      !this.sendTo(w.socket, {
        t: "req",
        id,
        path: init.path,
        method: init.method ?? "POST",
        headers: init.headers ?? {},
        body: init.body ?? null,
      })
    ) {
      this.finish(id, new Error("failed to send to kimi worker"));
    }
    try {
      // The abort listener stays armed for the body phase; cancel() is a no-op once finished.
      return await head;
    } catch (e) {
      signal?.removeEventListener("abort", onAbort);
      throw e;
    }
  }

  status(): Record<string, unknown> {
    const now = Date.now();
    return {
      workers: [...this.workers.values()].map((w) => ({
        worker_id: w.workerId,
        version: w.version ?? null,
        models: w.models,
        connected_s: Math.round((now - w.connectedAt) / 1000),
        last_seen_s: Math.round((now - w.lastSeen) / 1000),
        active: w.active,
        served: w.served,
        draining: w.draining,
      })),
      pending: this.pending.size,
      instance: INSTANCE,
      worker_token_configured: kimiWorkerToken() !== undefined,
    };
  }

  connected(): boolean {
    return this.pick() !== undefined;
  }
}

export function kimiWorkerToken(): string | undefined {
  const raw = process.env["KIMI_WORKER_TOKEN"];
  if (raw === undefined || raw.trim().length === 0) return undefined;
  return raw.trim();
}

let hub: KimiWorkerHub | undefined;
export function getKimiWorkerHub(): KimiWorkerHub {
  hub ??= new KimiWorkerHub();
  return hub;
}
