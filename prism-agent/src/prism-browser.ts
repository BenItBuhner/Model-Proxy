/**
 * Playwright-driven Prism transport.
 *
 * Owns a persistent, signed-in Chromium profile and fulfils Prism turns by
 * running the exact `response_with_tools_*` fetch cycle the UI uses — but from
 * a page context we control, with no human tab and no DevTools paste. Sandbox
 * credentials are provisioned natively via `POST /api/backend/1/new` (the same
 * call the app makes), removing the old "scrape from UI traffic" dependency.
 *
 * Cookies never leave the browser: Model-Proxy-facing HTTP happens in Node
 * (see proxy-client.ts); only Prism-origin calls run here with credentials.
 */

import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

import { extractSandboxCredentials } from "./sandbox.ts";
import type { AgentConfig } from "./config.ts";
import { log } from "./log.ts";
import type { PrismJob, SandboxPublish, TurnExecutor, WorkerResult } from "./types.ts";

const CLIENT_TOOL_PREFIX = "__client_tool__";

/**
 * True when Prism's inner error points at the sandbox rather than the model or
 * session: backend 5xx from `codex_v2_restore_start`, or an explicit failure of
 * the sandbox proxy (`…/sandboxes/proxy/codex/healthz` 502). Model rejections
 * (`prism_unsupported_model`, backend 400) are never retried.
 */
export function isDeadSandboxError(result: WorkerResult): boolean {
  if (result.ok) return false;
  const code = String(result.error.code ?? "");
  const message = String(result.error.message ?? "");
  if (/^prism_backend_50[234]$/.test(code)) return true;
  if (code === "sandbox_reconnecting") return true;
  return /\/sandboxes\/proxy\/|healthz/i.test(message);
}

interface PageTurnArgs {
  endpoints: { start: string; status: string; stop: string };
  body: Record<string, unknown>;
  deadlineMs: number;
  clientToolPrefix: string;
}

/**
 * Self-contained turn runner executed INSIDE the Prism page via
 * `page.evaluate`. It cannot reference module-scope helpers, so everything is
 * inlined. Mirrors the proven inject-worker `fulfillJob` semantics: start →
 * poll status → early-complete on client-tool carriers → stop, with reconnect
 * handling and a hard wall-clock deadline. Returns the Model-Proxy worker
 * result shape.
 */
/* eslint-disable */
async function pageTurn(args: PageTurnArgs): Promise<WorkerResult> {
  const { endpoints, body, deadlineMs, clientToolPrefix } = args;
  const deadlineAt = Date.now() + deadlineMs;
  const remaining = (): number => Math.max(0, deadlineAt - Date.now());
  const pastDeadline = (): boolean => Date.now() >= deadlineAt;
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const POLL_STATUS_MS = 1000;
  const START_HANG_MS = 30000;
  const MAX_RECONNECT = 2;

  const prismPost = async (
    url: string,
    payload: unknown,
    timeoutMs?: number,
  ): Promise<{ ok: boolean; status: number; json: any }> => {
    const ms = typeof timeoutMs === "number" ? timeoutMs : 30000;
    const fetchP = fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
    }).then(async (res) => {
      const text = await res.text();
      let json: any = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text };
      }
      return { ok: res.ok, status: res.status, json };
    });
    const timeoutP = new Promise<never>((_, reject) => {
      setTimeout(() => reject(Object.assign(new Error("prismPost timeout"), { name: "AbortError" })), ms);
    });
    return await Promise.race([fetchP, timeoutP]);
  };

  const looksReconnecting = (x: unknown): boolean => {
    try {
      return JSON.stringify(x).indexOf("sandbox_reconnecting") !== -1;
    } catch {
      return false;
    }
  };
  /**
   * Upstream (crixet backend) error message buried in
   * `response.payload.codexRequestDebug.error.bodyText` — e.g.
   * `{"error":{"message":"400: Unsupported assistant model"}}`. Returns the
   * inner message (or a truncated raw body), never tokens/headers.
   */
  const backendErrorMessage = (payload: any): string | null => {
    try {
      const dbg = payload && payload.codexRequestDebug;
      const err = dbg && dbg.error;
      const bodyText = err && typeof err.bodyText === "string" ? err.bodyText : "";
      if (!bodyText) return null;
      try {
        const parsed = JSON.parse(bodyText);
        const msg = parsed && parsed.error && typeof parsed.error.message === "string" ? parsed.error.message : null;
        if (msg) return msg.slice(0, 300);
      } catch {}
      return bodyText.slice(0, 200);
    } catch {
      return null;
    }
  };
  const classifyInnerError = (payload: any, backendMsg: string | null): string | null => {
    const http = payload && typeof payload.httpStatus === "number" ? payload.httpStatus : 0;
    if (backendMsg && /unsupported assistant model/i.test(backendMsg)) return "prism_unsupported_model";
    if (http === 502 || http === 503 || http === 504) return "prism_backend_" + http;
    if (http === 400) return "prism_backend_400";
    return null;
  };
  const prismInnerError = (env: any): { reason: string; message: string } | null => {
    try {
      const r = (env && env.response) || {};
      const payload = r.payload || {};
      if (r.status === "error" || payload.reason || env.error_reason) {
        const backendMsg = backendErrorMessage(payload);
        const classified = classifyInnerError(payload, backendMsg);
        const base = String(payload.message || env.message || "Prism completed with error");
        const detail = backendMsg ? " [backend: " + backendMsg + "]" : payload.rootCause ? " [rootCause: " + String(payload.rootCause).slice(0, 200) + "]" : "";
        return {
          reason: classified || String(payload.reason || env.error_reason || r.status || "error"),
          message: base + detail,
        };
      }
    } catch {}
    return null;
  };
  const summarizeCompleted = (env: any): string => {
    try {
      const err = prismInnerError(env);
      if (err) return "error:" + err.reason;
      const items = outputItems(env);
      let chars = 0;
      for (const it of items) {
        if (!it || typeof it !== "object") continue;
        if (it.type === "message") {
          const c = it.content;
          if (typeof c === "string") chars += c.length;
          else if (Array.isArray(c)) {
            for (const p of c) if (p && typeof p.text === "string") chars += p.text.length;
          }
        }
      }
      return "ok:outputItems=" + items.length + ":chars=" + chars;
    } catch {
      return "ok:unparsed";
    }
  };
  const isAbort = (e: any): boolean => !!(e && (e.name === "AbortError" || /abort/i.test(String(e.message || e))));
  const workerError = (message: string, code: string, status: number): WorkerResult => ({
    ok: false,
    error: { message, type: code, code, status },
  });

  const argsHaveCarrier = (a: any): boolean => {
    if (typeof a === "string") {
      const t = a.trim();
      if (t.indexOf(clientToolPrefix) === 0) return true;
      try {
        a = JSON.parse(t);
      } catch {
        return false;
      }
    }
    if (!a || typeof a !== "object") return false;
    return typeof a.cmd === "string" && a.cmd.trim().indexOf(clientToolPrefix) === 0;
  };
  const outputItems = (env: any): any[] => {
    const r = (env && env.response) || env || {};
    if (Array.isArray(r.output)) return r.output;
    if (r.payload && Array.isArray(r.payload.output)) return r.payload.output;
    if (r.response && Array.isArray(r.response.output)) return r.response.output;
    return [];
  };
  const progressToolCalls = (env: any): any[] => {
    const r = (env && env.response) || env || {};
    const progress = r.codex_live_progress || (env && env.codex_live_progress);
    if (!progress || typeof progress !== "object") return [];
    const raw = progress.toolCalls || progress.tool_calls || [];
    return Array.isArray(raw) ? raw : [];
  };
  const carrierCalls = (env: any): any[] => {
    const out: any[] = [];
    const seen: Record<string, boolean> = {};
    const consider = (item: any): void => {
      if (!item || typeof item !== "object") return;
      const a = item.arguments != null ? item.arguments : item.arguments_preview;
      if (!argsHaveCarrier(a)) return;
      const id = item.call_id || item.id || "call_" + Math.random().toString(16).slice(2);
      if (seen[id]) return;
      seen[id] = true;
      out.push({
        type: "function_call",
        call_id: id,
        name: item.name || "exec_command",
        arguments: typeof a === "string" ? a : JSON.stringify(a || {}),
      });
    };
    for (const it of outputItems(env)) if (it && it.type === "function_call") consider(it);
    for (const it of progressToolCalls(env)) consider(it);
    return out;
  };
  const earlyCarrierEnvelope = (env: any, carriers: any[]): Record<string, unknown> => ({
    status: "completed",
    request_id: env && env.request_id,
    conversation_id: env && env.conversation_id,
    response: { output: carriers },
    worker: { early_carrier: true, headless: true },
  });

  // ── Scrubbed diagnostics (never values: only presence/lengths/ids) ──
  const turnT0 = Date.now();
  const jlog = (tag: string, fields: Record<string, unknown>): void => {
    try {
      console.log("[prism-agent] " + tag + " " + JSON.stringify(fields));
    } catch {}
  };
  const describeStartRequest = (): Record<string, unknown> => {
    const m: any = (body as any).metadata || {};
    const input: any[] = Array.isArray((body as any).input) ? ((body as any).input as any[]) : [];
    const roles: Record<string, number> = {};
    let inputChars = 0;
    for (const it of input) {
      const role = it && typeof it.role === "string" ? it.role : it && it.type ? String(it.type) : "?";
      roles[role] = (roles[role] || 0) + 1;
      try { inputChars += JSON.stringify(it).length; } catch {}
    }
    return {
      model: m.model,
      reasoning_effort: m.reasoning_effort,
      projectIdPrefix: typeof m.projectId === "string" ? m.projectId.slice(0, 8) : null,
      userId: typeof m.userId === "string" && m.userId.length > 0 ? "set" : m.userId === null ? "null" : "absent",
      frontend_origin: m.frontend_origin,
      sandbox_url_len: typeof m.sandbox_url === "string" ? m.sandbox_url.length : 0,
      sandbox_token_len: typeof m.sandbox_token === "string" ? m.sandbox_token.length : 0,
      has_listen_snapshot: typeof m.codex_listen_snapshot === "string",
      metaKeys: Object.keys(m).sort(),
      inputItems: input.length,
      inputRoles: roles,
      inputChars,
      previousResponseId: (body as any).previousResponseId ?? null,
      conversationId: (body as any).conversationId ?? null,
    };
  };
  const describeEnvelope = (http: number, env: any): Record<string, unknown> => {
    const r = (env && env.response) || {};
    const payload = (r && r.payload) || {};
    const items = outputItems(env);
    const itemTypes: Record<string, number> = {};
    for (const it of items) {
      const t = it && typeof it.type === "string" ? it.type : "?";
      itemTypes[t] = (itemTypes[t] || 0) + 1;
    }
    return {
      http,
      status: env && env.status,
      keys: env && typeof env === "object" ? Object.keys(env).sort() : [],
      request_id: env && env.request_id,
      conversation_id: env && env.conversation_id,
      has_turn_state: !!(env && env.turn_state),
      has_listen_snapshot: !!(env && env.codex_listen_snapshot),
      inner_status: r && r.status,
      inner_keys: r && typeof r === "object" ? Object.keys(r).sort().slice(0, 30) : [],
      error_reason: (payload && payload.reason) || (env && env.error_reason) || null,
      error_message: typeof payload.message === "string" ? payload.message.slice(0, 300) : (env && typeof env.message === "string" ? env.message.slice(0, 300) : null),
      // Upstream detail (no tokens/headers): backend HTTP status, rootCause URL, parsed backend message.
      backend_http: typeof payload.httpStatus === "number" ? payload.httpStatus : null,
      root_cause: typeof payload.rootCause === "string" ? payload.rootCause.slice(0, 200) : null,
      backend_message: backendErrorMessage(payload),
      payload_keys: payload && typeof payload === "object" ? Object.keys(payload).sort().slice(0, 30) : [],
      outputItems: items.length,
      outputItemTypes: itemTypes,
      elapsedMs: Date.now() - turnT0,
    };
  };

  let requestId: string | null = null;
  let conversationId: string | null = null;
  let turnState: unknown = null;
  let reconnectTries = 0;
  let n = 0;
  const MAX_START_ATTEMPTS = 5;

  jlog("start-req", describeStartRequest());

  while (!pastDeadline()) {
    n++;
    if (n > MAX_START_ATTEMPTS) {
      return workerError("Prism start failed after " + MAX_START_ATTEMPTS + " attempts", "prism_start_exhausted", 502);
    }
    let sr: { ok: boolean; status: number; json: any };
    const attemptT0 = Date.now();
    try {
      try { console.log("[prism-agent] posting start", endpoints.start, "attempt", n); } catch {}
      sr = await prismPost(endpoints.start, body, Math.min(START_HANG_MS, remaining()));
    } catch (err) {
      jlog("start-threw", {
        attempt: n,
        message: String((err as any)?.message || err).slice(0, 200),
        attemptMs: Date.now() - attemptT0,
        elapsedMs: Date.now() - turnT0,
        hang: isAbort(err),
      });
      if (pastDeadline()) return workerError("Worker job deadline exceeded (start aborted)", "deadline_exceeded", 504);
      if (isAbort(err)) {
        await sleep(Math.min(1000, remaining()));
        continue;
      }
      await sleep(Math.min(5000, 1000 + n * 500));
      continue;
    }
    const start = sr.json || {};
    try { console.log("[prism-agent] start", sr.status, start && start.status, start && start.error_reason); } catch {}
    jlog("start-resp", { attempt: n, attemptMs: Date.now() - attemptT0, ...describeEnvelope(sr.status, start) });
    if (!sr.ok) {
      if (sr.status === 401 || sr.status === 403) {
        return workerError("Prism start HTTP " + sr.status + " (session expired or unauthorized)", "prism_session_expired", sr.status);
      }
      if (sr.status === 503 || looksReconnecting(start)) {
        reconnectTries++;
        if (pastDeadline() || reconnectTries > MAX_RECONNECT) {
          return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
        }
        await sleep(Math.min(5000, 1000 + n * 500));
        continue;
      }
      return workerError("Prism start HTTP " + sr.status, "prism_http_error", sr.status);
    }
    requestId = start.request_id || null;
    conversationId = start.conversation_id || null;
    turnState = start.turn_state;
    if (looksReconnecting(start)) {
      reconnectTries++;
      if (pastDeadline() || reconnectTries > MAX_RECONNECT) {
        return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
      }
      await sleep(Math.min(5000, 1000 + n * 500));
      continue;
    }
    const early = carrierCalls(start);
    if (early.length) {
      try {
        void prismPost(endpoints.stop, { request_id: requestId, conversation_id: conversationId, turn_state: turnState });
      } catch {}
      return { ok: true, envelope: earlyCarrierEnvelope(start, early) };
    }
    if (start.status === "completed") {
      try { console.log("[prism-agent] completed", summarizeCompleted(start)); } catch {}
      if (looksReconnecting(start)) {
        reconnectTries++;
        if (pastDeadline() || reconnectTries > MAX_RECONNECT) {
          return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
        }
        await sleep(Math.min(5000, 1000 + n * 500));
        continue;
      }
      const inner = prismInnerError(start);
      if (inner) {
        return workerError(inner.message, inner.reason || "prism_error", 502);
      }
      return { ok: true, envelope: start };
    }
    if (start.status !== "started" && start.status !== "pending") {
      return workerError("Unexpected Prism start status: " + start.status, "prism_bad_status", 502);
    }

    while (!pastDeadline()) {
      const waitMs = Math.min(POLL_STATUS_MS, remaining());
      if (waitMs <= 0) break;
      await sleep(waitMs);
      if (pastDeadline()) break;
      let s: any;
      try {
        const pr = await prismPost(endpoints.status, { request_id: requestId, turn_state: turnState });
        s = pr.json || {};
        if (!pr.ok) {
          if (pr.status === 401 || pr.status === 403) {
            return workerError("Prism status HTTP " + pr.status, "prism_session_expired", pr.status);
          }
          if (pr.status === 503 || looksReconnecting(s)) {
            return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
          }
          continue;
        }
      } catch (err) {
        if (pastDeadline()) return workerError("Worker job deadline exceeded (status aborted)", "deadline_exceeded", 504);
        continue;
      }
      if (looksReconnecting(s)) return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
      if (s.turn_state !== undefined) turnState = s.turn_state;
      const carriers = carrierCalls(s);
      if (carriers.length) {
        try {
          void prismPost(endpoints.stop, { request_id: requestId, conversation_id: conversationId, turn_state: turnState });
        } catch {}
        return { ok: true, envelope: earlyCarrierEnvelope(s, carriers) };
      }
      if (s.status === "completed") {
        try { console.log("[prism-agent] completed", summarizeCompleted(s)); } catch {}
        if (looksReconnecting(s)) return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
        const inner = prismInnerError(s);
        if (inner) return workerError(inner.message, inner.reason || "prism_error", 502);
        return { ok: true, envelope: s };
      }
      if (s.status !== "pending" && s.status !== "started") {
        return workerError("Unexpected Prism status: " + s.status, "prism_bad_status", 502);
      }
    }
  }
  return workerError("Worker job deadline exceeded (job wall time)", "deadline_exceeded", 504);
}
/* eslint-enable */

export class PrismBrowserExecutor implements TurnExecutor {
  readonly label = "headless-chromium";
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private pages: Page[] = [];
  /** Stable same-origin page used for credentialed fetches; never the live SPA tab. */
  private apiPage: Page | undefined;
  private roundRobin = 0;
  private cachedSandbox: SandboxPublish | undefined;
  private turnInFlight = false;

  constructor(private readonly cfg: AgentConfig) {}

  async start(): Promise<void> {
    if (!existsSync(this.cfg.chromePath)) {
      throw new Error(`Chrome executable not found at ${this.cfg.chromePath} (set PRISM_AGENT_CHROME_PATH)`);
    }
    const cdpUrl = process.env["PRISM_AGENT_CDP_URL"]?.trim();
    const storagePath = process.env["PRISM_AGENT_STORAGE_STATE"];
    const useStorage =
      storagePath !== undefined && storagePath.trim().length > 0 && existsSync(storagePath);
    const launchArgs = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];
    if (cdpUrl) {
      log.info("attaching to Chromium via CDP", { cdpUrl });
      this.browser = await chromium.connectOverCDP(cdpUrl);
      this.context = this.browser.contexts()[0] ?? (await this.browser.newContext());
    } else if (useStorage) {
      // Proven path: newContext({ storageState }) authenticates; addCookies-into-
      // persistent-profile often yields Prism 503 on the auth probe.
      log.info("launching Chromium with storageState", {
        storagePath,
        headless: this.cfg.headless,
        chromePath: this.cfg.chromePath,
      });
      this.browser = await chromium.launch({
        headless: this.cfg.headless,
        executablePath: this.cfg.chromePath,
        args: launchArgs,
      });
      this.context = await this.browser.newContext({
        storageState: storagePath,
        viewport: { width: 1280, height: 900 },
      });
    } else {
      log.info("launching persistent Chromium", {
        profileDir: this.cfg.profileDir,
        headless: this.cfg.headless,
        chromePath: this.cfg.chromePath,
      });
      this.context = await chromium.launchPersistentContext(this.cfg.profileDir, {
        headless: this.cfg.headless,
        executablePath: this.cfg.chromePath,
        viewport: { width: 1280, height: 900 },
        args: launchArgs,
      });
      await this.maybeSeedFromStorageState();
    }

    // Capture sandbox creds opportunistically from any app-initiated provision.
    this.context.on("response", (res) => {
      const url = res.url();
      if (url.indexOf("/api/backend/1/new") === -1) return;
      res
        .json()
        .then((json: unknown) => {
          const creds = extractSandboxCredentials(json, this.cfg.prismOrigin);
          if (creds !== undefined) {
            this.cachedSandbox = creds;
            log.debug("captured sandbox creds from app traffic");
          }
        })
        .catch(() => {});
    });

    // Always use a dedicated worker page. In CDP mode, do NOT adopt/navigate the
    // user's live Prism SPA tab — SPA soft-navs destroy in-page fetch contexts mid-turn.
    const count = Math.max(1, this.cfg.concurrency);
    for (let i = 0; i < count; i++) {
      const page = await this.context.newPage();
      page.on("console", (msg) => {
        const text = msg.text();
        if (text.indexOf("[prism-agent]") === 0) log.info("page", { text: text.slice(0, 1200) });
      });
      await this.navigateApi(page);
      this.pages.push(page);
    }
    this.apiPage = this.pages[0];
    log.info("browser ready", { pages: this.pages.length, dedicatedApiPage: true });
  }

  /** Navigate the dedicated API page to Prism origin (same-origin cookies). */
  private async navigateApi(page: Page): Promise<void> {
    // Prefer bare origin so the heavy project SPA is not what we evaluate against.
    const target = `${this.cfg.prismOrigin}/`;
    try {
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(1500);
    } catch (err) {
      log.warn("api page navigation issue (continuing)", { message: (err as Error).message });
    }
  }

  private async ensureApiPage(): Promise<Page> {
    if (this.context === undefined) throw new Error("no browser context");
    if (this.apiPage !== undefined && !this.apiPage.isClosed()) {
      try {
        // Touch URL; if context is dead this throws.
        void this.apiPage.url();
        return this.apiPage;
      } catch {
        /* recreate below */
      }
    }
    const page = await this.context.newPage();
    page.on("console", (msg) => {
      const text = msg.text();
      if (text.indexOf("[prism-agent]") === 0) log.info("page", { text: text.slice(0, 1200) });
    });
    await this.navigateApi(page);
    this.apiPage = page;
    if (this.pages.length === 0) this.pages.push(page);
    else this.pages[0] = page;
    return page;
  }

  /** One-time bootstrap: import cookies (+ optional localStorage) from a storageState JSON. */
  private async maybeSeedFromStorageState(): Promise<void> {
    const path = process.env["PRISM_AGENT_STORAGE_STATE"];
    if (path === undefined || path.trim().length === 0 || !existsSync(path)) return;
    if (this.context === undefined) return;
    try {
      const state = JSON.parse(readFileSync(path, "utf8")) as {
        cookies?: unknown[];
        origins?: { origin: string; localStorage?: { name: string; value: string }[] }[];
      };
      if (Array.isArray(state.cookies) && state.cookies.length > 0) {
        // Playwright's Cookie type; cast is safe for a well-formed storageState.
        await this.context.addCookies(state.cookies as never);
        log.info("seeded cookies from storage state", { count: state.cookies.length });
      }
      if (Array.isArray(state.origins)) {
        for (const origin of state.origins) {
          if (!Array.isArray(origin.localStorage) || origin.localStorage.length === 0) continue;
          const page = await this.context.newPage();
          try {
            await page.goto(origin.origin, { waitUntil: "domcontentloaded", timeout: 30_000 });
            await page.evaluate((entries) => {
              for (const e of entries) {
                try {
                  window.localStorage.setItem(e.name, e.value);
                } catch {}
              }
            }, origin.localStorage);
          } catch {
            /* best effort */
          } finally {
            await page.close();
          }
        }
      }
    } catch (err) {
      log.warn("storage-state seed failed", { message: (err as Error).message });
    }
  }

  async stop(): Promise<void> {
    try {
      await this.context?.close();
      await this.browser?.close();
      this.browser = undefined;
    } catch {
      /* ignore */
    }
    this.context = undefined;
    this.pages = [];
  }

  private anyPage(): Page {
    if (this.pages.length === 0) throw new Error("no page available");
    const page = this.pages[this.roundRobin % this.pages.length]!;
    this.roundRobin += 1;
    return page;
  }

  async isSignedIn(): Promise<boolean> {
    let page: Page;
    try {
      page = await this.ensureApiPage();
    } catch {
      return false;
    }
    const projectId = this.cfg.projectId;
    try {
      const result = await page.evaluate(async (pid: string): Promise<{ status: number }> => {
        const probe = pid && pid.length > 0 ? `/api/projects/${encodeURIComponent(pid)}` : "/api/projects";
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        try {
          const res = await fetch(probe, {
            credentials: "include",
            headers: { accept: "application/json" },
            signal: ctrl.signal,
          });
          return { status: res.status };
        } catch {
          return { status: 0 };
        } finally {
          clearTimeout(timer);
        }
      }, projectId);
      if (result.status === 200) {
        log.info("prism auth probe ok", { probeStatus: result.status });
        return true;
      }
      if (result.status === 401 || result.status === 403) {
        log.warn("prism session not authenticated", { probeStatus: result.status });
        return false;
      }
      log.warn("prism auth probe inconclusive", { probeStatus: result.status });
      return false;
    } catch (err) {
      log.warn("auth probe threw", { message: (err as Error).message });
      return false;
    }
  }

  async ensureSandbox(force: boolean): Promise<SandboxPublish | undefined> {
    if (!force && this.cachedSandbox !== undefined) return this.cachedSandbox;
    const projectId = this.cfg.projectId;
    const page = await this.ensureApiPage();
    try {
      const result = await page.evaluate(
        async (pid: string): Promise<{
          ok: boolean;
          status: number;
          json: unknown;
          resourcesStatus: number;
          accessTokenLen: number;
          proxyStatus: number;
          tokenStatus: number;
          syncStatus: number;
          syncReady: boolean;
          compiled: boolean;
          resourceBaseUrlLen: number;
        }> => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 180000);
          const fail = (status: number, json: unknown = null) => ({
            ok: false,
            status,
            json,
            resourcesStatus: 0,
            accessTokenLen: 0,
            proxyStatus: 0,
            tokenStatus: 0,
            syncStatus: 0,
            syncReady: false,
            compiled: false,
            resourceBaseUrlLen: 0,
          });

          const ensureSlash = (u: string) => (u.endsWith("/") ? u : `${u}/`);
          const deriveResourceBase = (sandboxUrl: string): string => {
            // Fallback from Prism bundle: rewrite …/s/sandboxes/proxy → …/s/sandbox-resources/
            try {
              const u = new URL(sandboxUrl);
              u.pathname = u.pathname.replace(/\/s\/sandboxes\/proxy\/?$/, "/s/sandbox-resources/");
              if (!u.pathname.includes("/s/sandbox-resources")) {
                u.pathname = "/s/sandbox-resources/";
              }
              u.search = "";
              u.hash = "";
              return ensureSlash(u.toString());
            } catch {
              return "https://prism.openai.com/s/sandbox-resources/";
            }
          };

          try {
            const res = await fetch("/api/backend/1/new", {
              method: "POST",
              credentials: "include",
              signal: ctrl.signal,
            });
            const text = await res.text();
            let json: unknown = null;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {
              json = null;
            }
            if (!res.ok || !json || typeof json !== "object") return fail(res.status, json);

            const raw = json as {
              url?: string;
              token?: string;
              sandbox_session_id?: string | null;
            };
            const tok = typeof raw.token === "string" ? raw.token : "";
            const rawUrl = typeof raw.url === "string" ? raw.url : "";
            const sandboxUrl = rawUrl ? ensureSlash(rawUrl) : "";
            // Forward server-issued session id; null/absent when missing (do not invent).
            const sessionId =
              typeof raw.sandbox_session_id === "string" && raw.sandbox_session_id.length > 0
                ? raw.sandbox_session_id
                : null;

            let resourcesStatus = 0;
            let accessToken = "";
            let resourceBaseUrl = "";
            let proxyStatus = 0;
            let tokenStatus = 0;
            let syncStatus = 0;
            let syncReady = false;

            if (pid && tok) {
              try {
                const rtBody: Record<string, unknown> = {
                  sandbox_token: tok,
                  sandbox_session_id: sessionId,
                };
                const rt = await fetch(`/api/projects/${encodeURIComponent(pid)}/sandbox/resources-token`, {
                  method: "POST",
                  credentials: "include",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(rtBody),
                  signal: ctrl.signal,
                });
                resourcesStatus = rt.status;
                const rtText = await rt.text();
                try {
                  const rtJson = JSON.parse(rtText) as {
                    access_token?: string;
                    resources_base_url?: string;
                  };
                  accessToken = typeof rtJson.access_token === "string" ? rtJson.access_token : "";
                  if (typeof rtJson.resources_base_url === "string" && rtJson.resources_base_url) {
                    resourceBaseUrl = ensureSlash(rtJson.resources_base_url);
                  }
                } catch {
                  /* ignore */
                }
              } catch {
                resourcesStatus = 0;
              }

              if (!resourceBaseUrl && sandboxUrl) resourceBaseUrl = deriveResourceBase(sandboxUrl);

              if (sandboxUrl && accessToken) {
                const bust = Date.now();
                const proxyUrl = `${sandboxUrl}resources-token?prism_cache_bust=${bust}`;
                try {
                  const pr = await fetch(proxyUrl, {
                    method: "POST",
                    credentials: "include",
                    headers: {
                      "content-type": "application/json",
                      "X-Crixet-Sandbox-Token": tok,
                    },
                    body: JSON.stringify({
                      token: accessToken,
                      resourceBaseUrl,
                      projectId: pid,
                    }),
                    signal: ctrl.signal,
                  });
                  proxyStatus = pr.status;
                  await pr.text().catch(() => "");
                } catch {
                  proxyStatus = 0;
                }

                // Yjs session from POST /api/y — this object IS the proxy /token body
                // (authorization is often the literal "full", token is Yjs opaque, not sandbox).
                let yBody: Record<string, unknown> | null = null;
                // Live Prism requires { docId } (project/document id).
                const yBodies = [
                  JSON.stringify({ docId: pid }),
                  JSON.stringify({ docId: pid, projectId: pid }),
                ];
                for (const yb of yBodies) {
                  try {
                    const yr = await fetch("/api/y", {
                      method: "POST",
                      credentials: "include",
                      headers: { "content-type": "application/json" },
                      body: yb,
                      signal: ctrl.signal,
                    });
                    if (!yr.ok) continue;
                    const yj = (await yr.json()) as Record<string, unknown>;
                    if (
                      typeof yj.url === "string" &&
                      typeof yj.token === "string" &&
                      typeof yj.authorization === "string"
                    ) {
                      yBody = {
                        authorization: yj.authorization,
                        baseUrl: yj.baseUrl,
                        docId: yj.docId ?? pid,
                        token: yj.token,
                        url: yj.url,
                      };
                      break;
                    }
                  } catch {
                    /* try next */
                  }
                }

                // Register Yjs token with sandbox proxy
                if (yBody) {
                  try {
                    const tr = await fetch(`${sandboxUrl}token`, {
                      method: "POST",
                      credentials: "include",
                      headers: {
                        "content-type": "application/json",
                        "X-Crixet-Sandbox-Token": tok,
                      },
                      body: JSON.stringify(yBody),
                      signal: ctrl.signal,
                    });
                    tokenStatus = tr.status;
                    await tr.text().catch(() => "");
                  } catch {
                    tokenStatus = 0;
                  }
                }

                // Poll wait-for-sync until status=synced + YSweet token flags
                for (let i = 0; i < 12; i++) {
                  try {
                    const bust = Date.now();
                    const sr = await fetch(
                      `${sandboxUrl}wait-for-sync?wait_ms=5000&prism_cache_bust=${bust}`,
                      {
                        method: "GET",
                        credentials: "include",
                        headers: { "X-Crixet-Sandbox-Token": tok },
                        signal: ctrl.signal,
                      },
                    );
                    syncStatus = sr.status;
                    // 404/501 = legacy unsupported wait endpoint → treat as ready
                    if (sr.status === 404 || sr.status === 501) {
                      syncReady = true;
                      break;
                    }
                    const st = await sr.text();
                    let sj: Record<string, unknown> | null = null;
                    try {
                      sj = st ? (JSON.parse(st) as Record<string, unknown>) : null;
                    } catch {
                      sj = null;
                    }
                    const status = sj && typeof sj.status === "string" ? sj.status : "";
                    const tokens =
                      sj && sj.tokens && typeof sj.tokens === "object"
                        ? (sj.tokens as Record<string, unknown>)
                        : null;
                    const hasCurrent = !!(tokens && tokens.hasCurrentYSweetToken === true);
                    const hasProvider = !!(tokens && tokens.hasSyncedYSweetProvider === true);
                    const caps = sj && sj.readinessCapabilities;
                    const capsOk =
                      !caps ||
                      (Array.isArray(caps)
                        ? caps.indexOf("current_y_sweet_provider") !== -1
                        : true);
                    if (status === "syncing") {
                      /* keep polling */
                    } else if (status === "synced" && hasCurrent && (hasProvider || tokens?.hasSyncedYSweetProvider === undefined) && capsOk) {
                      syncReady = true;
                      break;
                    } else if (status === "failed" || sr.status === 409) {
                      break;
                    }
                  } catch {
                    syncStatus = 0;
                  }
                  await new Promise((r) => setTimeout(r, 500));
                }
              }
            }

            const compiled = syncReady || (proxyStatus === 200 && tokenStatus === 200);
            return {
              ok: true,
              status: res.status,
              json,
              resourcesStatus,
              accessTokenLen: accessToken.length,
              proxyStatus,
              tokenStatus,
              syncStatus,
              syncReady,
              compiled,
              resourceBaseUrlLen: resourceBaseUrl.length,
            };
          } catch {
            return fail(0);
          } finally {
            clearTimeout(timer);
          }
        },
        projectId,
      );
      if (!result.ok) {
        log.warn("sandbox acquisition failed", { status: result.status });
        return undefined;
      }
      const creds = extractSandboxCredentials(result.json, this.cfg.prismOrigin);
      if (creds === undefined) {
        log.warn("sandbox response missing url/token");
        return undefined;
      }
      this.cachedSandbox = creds;
      log.info("sandbox provisioned", {
        urlLen: creds.sandbox_url.length,
        tokenLen: creds.sandbox_token.length,
        sandboxId: creds.sandbox_id ?? null,
        resourcesStatus: result.resourcesStatus,
        accessTokenLen: result.accessTokenLen,
        proxyStatus: result.proxyStatus,
        tokenStatus: result.tokenStatus,
        syncStatus: result.syncStatus,
        syncReady: result.syncReady,
        compiled: result.compiled,
        resourceBaseUrlLen: result.resourceBaseUrlLen,
      });
      return creds;
    } catch (err) {
      log.warn("sandbox provisioning threw", { message: (err as Error).message });
      return undefined;
    }
  }

  async runTurn(job: PrismJob, deadlineMs: number): Promise<WorkerResult> {
    const page = await this.ensureApiPage();
    this.turnInFlight = true;
    const q = job.request;
    const metadata: Record<string, unknown> = { ...(q.metadata ?? {}) };
    // The provider embeds the broker's *live* sandbox, which is whatever ANY
    // worker published last (possibly a dead one from another worker). This
    // worker completed the /api/y + wait-for-sync handshake only for its own
    // sandbox, so always prefer it; fall back to the job's creds otherwise.
    const applySandbox = (m: Record<string, unknown>): void => {
      if (this.cachedSandbox === undefined) return;
      m["sandbox_url"] = this.cachedSandbox.sandbox_url;
      m["sandbox_token"] = this.cachedSandbox.sandbox_token;
    };
    applySandbox(metadata);
    if (!metadata["projectId"] && this.cfg.projectId) metadata["projectId"] = this.cfg.projectId;
    if (!metadata["model"] && q.model) metadata["model"] = q.model;
    if (!metadata["frontend_origin"]) metadata["frontend_origin"] = this.cfg.prismOrigin;
    // UI successful starts include userId; pull from Prism session snapshot when absent.
    // Provider may send userId: null when PRISM_USER_ID unset — treat null/"" as absent.
    const uid = metadata["userId"];
    if (uid === undefined || uid === null || uid === "") {
      delete metadata["userId"];
      try {
        const page = this.apiPage ?? this.pages[0];
        if (page) {
          const userId = await page.evaluate(async () => {
            try {
              for (let i = 0; i < sessionStorage.length; i++) {
                const k = sessionStorage.key(i) || "";
                if (!k.startsWith("prism:codex:snapshot:")) continue;
                const snap = JSON.parse(sessionStorage.getItem(k) || "{}");
                if (typeof snap.user_id === "string" && snap.user_id) return snap.user_id as string;
              }
            } catch {}
            try {
              const r = await fetch("/api/auth/session", { credentials: "include" });
              if (r.ok) {
                const j = await r.json();
                const id = j && j.user && typeof j.user.id === "string" ? j.user.id : "";
                if (id) return id as string;
              }
            } catch {}
            try {
              const m = document.cookie.match(/(?:^|; )prism_session_token=([^;]+)/);
              if (m) {
                const payload = (m[1] || "").split(".")[1];
                if (payload) {
                  const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
                  if (typeof json.sub === "string" && json.sub) return json.sub as string;
                }
              }
            } catch {}
            return "";
          });
          if (userId) metadata["userId"] = userId;
        }
      } catch {
        /* ignore */
      }
    }

    const body = {
      input: q.input ?? [],
      previousResponseId: q.previous_response_id ?? null,
      metadata,
      conversationId: q.conversation_id ?? null,
    };
    log.info("runTurn begin", {
      jobId: job.id,
      model: q.model,
      metaModel: metadata["model"],
      startPath: (job.prism_endpoints?.start || "").slice(0, 120),
      hasSandbox: metadata["sandbox_url"] != null && metadata["sandbox_token"] != null,
      metaKeys: Object.keys(metadata).slice(0, 20),
      inputItems: Array.isArray(q.input) ? q.input.length : 0,
    });
    const runOnce = async (turnDeadline: number): Promise<WorkerResult> => {
      const turnP = page.evaluate(pageTurn, {
        endpoints: job.prism_endpoints,
        body,
        deadlineMs: turnDeadline,
        clientToolPrefix: CLIENT_TOOL_PREFIX,
      }) as Promise<WorkerResult>;
      const capP = new Promise<WorkerResult>((resolve) =>
        setTimeout(
          () =>
            resolve({
              ok: false,
              error: {
                message: "headless turn hard-capped at 150s",
                type: "deadline_exceeded",
                code: "deadline_exceeded",
                status: 504,
              },
            }),
          turnDeadline + 5_000,
        ),
      );
      return await Promise.race([turnP, capP]);
    };
    try {
      const startedAt = Date.now();
      const turnDeadline = Math.min(deadlineMs, 150_000);
      const first = await runOnce(turnDeadline);
      if (first.ok || !isDeadSandboxError(first)) return first;
      // The sandbox behind our creds is gone (backend healthz 5xx). Provision a
      // fresh one and retry exactly once within the remaining budget.
      // Bounded: a globally degraded Prism must still fail fast for callers.
      const REPROVISION_CAP_MS = 45_000;
      const RETRY_TURN_CAP_MS = 60_000;
      const remaining = deadlineMs - (Date.now() - startedAt);
      if (remaining < REPROVISION_CAP_MS + 20_000) return first;
      log.warn("sandbox appears dead; re-provisioning and retrying turn once", {
        jobId: job.id,
        code: first.error.code,
      });
      const reprovisionT0 = Date.now();
      const fresh = await Promise.race([
        this.ensureSandbox(true),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), REPROVISION_CAP_MS)),
      ]);
      if (fresh === undefined) {
        log.warn("sandbox re-provision did not complete in time; returning original error", {
          jobId: job.id,
          waitedMs: Date.now() - reprovisionT0,
        });
        return first;
      }
      applySandbox(metadata);
      const retryBudget = Math.min(deadlineMs - (Date.now() - startedAt), RETRY_TURN_CAP_MS);
      if (retryBudget < 15_000) return first;
      const second = await runOnce(retryBudget);
      log.info("sandbox retry result", {
        jobId: job.id,
        ok: second.ok,
        code: second.ok ? null : second.error.code,
        reprovisionMs: Date.now() - reprovisionT0,
      });
      // If the retry merely timed out, the original diagnosis is more useful to callers.
      if (!second.ok && second.error.code === "deadline_exceeded") return first;
      return second;
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      log.warn("runTurn evaluate threw; recreating api page", { message });
      this.apiPage = undefined;
      await this.ensureApiPage().catch(() => {});
      return { ok: false, error: { message: `headless turn failed: ${message}`, type: "worker_error", code: "worker_error", status: 502 } };
    }
  }
}

