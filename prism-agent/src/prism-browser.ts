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

import { readFileSync, writeFileSync, renameSync, chmodSync, copyFileSync } from "node:fs";
import { existsSync } from "node:fs";

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

import { extractSandboxCredentials } from "./sandbox.ts";
import type { AgentConfig } from "./config.ts";
import { log } from "./log.ts";
import type { PrismJob, SandboxPublish, TurnExecutor, WorkerResult } from "./types.ts";

const CLIENT_TOOL_PREFIX = "__client_tool__";

/**
 * Next.js server-action ids from the Prism bundle (2026-09-18). They change
 * whenever Prism ships a new build, so the executor re-discovers them from the
 * live bundle at startup and only falls back to these constants.
 */
const FALLBACK_SERVER_ACTIONS: Record<ServerActionName, string> = {
  createProjectConversation: "60f6ef46a6584bd2320328016a144c15d9401a47e1",
  deleteConversation: "406cd18c070e794e1e1bb927b7e06482fede627bbd",
};
type ServerActionName = "createProjectConversation" | "deleteConversation";
const SERVER_ACTION_NAMES: ServerActionName[] = ["createProjectConversation", "deleteConversation"];

/** Extract `createServerReference("<id>", …, "<name>")` ids from bundle text. */
export function extractServerActionIds(
  bundleText: string,
): Partial<Record<ServerActionName, string>> {
  const out: Partial<Record<ServerActionName, string>> = {};
  for (const name of SERVER_ACTION_NAMES) {
    const re = new RegExp(
      String.raw`createServerReference\)\("([0-9a-f]{20,})",[^)]{0,200}?"${name}"\)`,
    );
    const match = re.exec(bundleText);
    if (match?.[1]) out[name] = match[1];
  }
  return out;
}

/** Parse the return value of a React flight response (`1:"cdx1_…"`). */
export function parseFlightReturnValue(text: string): unknown {
  for (const line of text.split("\n")) {
    const match = /^(\d+):(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === "0") continue;
    try {
      return JSON.parse(match[2] ?? "");
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

export const CODEX_CONVERSATION_ID_RE =
  /^cdx\d+_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  // Oversized turn: crixet says "Failed to launch Codex in sandbox" but the
  // sandbox is fine — re-provisioning never helped (0/44 live). Request-class.
  if (code === "prism_request_too_large") return false;
  if (/^prism_backend_50[234]$/.test(code)) return true;
  if (code === "sandbox_reconnecting") return true;
  return /\/sandboxes\/proxy\/|healthz/i.test(message);
}

interface PageTurnArgs {
  endpoints: { start: string; status: string; stop: string };
  body: Record<string, unknown>;
  deadlineMs: number;
  clientToolPrefix: string;
  toolMode?: "client_tools" | "chat";
  /**
   * Bodies at/above this many UTF-8 bytes that die with "Failed to launch
   * Codex in sandbox" are reported as `prism_request_too_large` (413) instead
   * of a dead sandbox. Live cliff ≈128 KB (2026-09-18).
   */
  payloadLimitBytes: number;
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
  const { endpoints, body, deadlineMs, clientToolPrefix, toolMode, payloadLimitBytes } = args;
  const clientToolsMode = toolMode === "client_tools";
  let bodyBytes = 0;
  try {
    bodyBytes = new TextEncoder().encode(JSON.stringify(body)).length;
  } catch {}
  const oversized = payloadLimitBytes > 0 && bodyBytes >= payloadLimitBytes;
  const deadlineAt = Date.now() + deadlineMs;
  const remaining = (): number => Math.max(0, deadlineAt - Date.now());
  const pastDeadline = (): boolean => Date.now() >= deadlineAt;
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const POLL_STATUS_MS = 1000;
  const START_HANG_MS = 30000;
  const MAX_RECONNECT = 2;

  /**
   * Mint a fresh `openai-sentinel-token` exactly like the UI's header provider
   * (`Z()` in live bundle `24fr0eqvgn5yi.js`, 2026-09-19): reuse
   * `window.SentinelSDK` or lazy-load it from sentinel.openai.com (10 s), then
   * `token("prism_inference")` under a 10 s cap. On ANY failure the UI still
   * sends `{"e":"prism_sdk_unavailable","flow":"prism_inference"}` — so do we,
   * rather than a bare start (which is answered completed+403). The UI attaches
   * this header ONLY to `response_with_tools_start`; status/stop go without.
   * Logs carry length/timing only — never any slice of the token value.
   */
  const SENTINEL_FLOW = "prism_inference";
  const SENTINEL_SDK_URL = "https://sentinel.openai.com/backend-api/sentinel/sdk.js";
  const SENTINEL_TIMEOUT_MS = 10000;
  let sentinelSdkLoad: Promise<any> | undefined;
  const loadSentinelSdk = (): Promise<any> => {
    const w: any = window as any;
    if (w.SentinelSDK && typeof w.SentinelSDK.token === "function")
      return Promise.resolve(w.SentinelSDK);
    if (sentinelSdkLoad) return sentinelSdkLoad;
    sentinelSdkLoad = new Promise<any>((resolve, reject) => {
      const s = document.createElement("script");
      const fail = (): void => {
        clearTimeout(timer);
        s.remove();
        sentinelSdkLoad = undefined;
        reject(new Error("Sentinel SDK unavailable"));
      };
      const timer = setTimeout(fail, SENTINEL_TIMEOUT_MS);
      s.async = true;
      s.src = SENTINEL_SDK_URL;
      s.onerror = fail;
      s.onload = (): void => {
        if (w.SentinelSDK && typeof w.SentinelSDK.token === "function") {
          clearTimeout(timer);
          resolve(w.SentinelSDK);
        } else fail();
      };
      document.head.appendChild(s);
    });
    return sentinelSdkLoad;
  };
  const mintSentinelToken = async (): Promise<string> => {
    const t0 = Date.now();
    let timer: any;
    try {
      const tok: unknown = await Promise.race([
        loadSentinelSdk().then((sdk: any) => sdk.token(SENTINEL_FLOW)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Sentinel SDK timeout")), SENTINEL_TIMEOUT_MS);
        }),
      ]);
      if (!tok) throw new Error("Sentinel SDK returned no token");
      const value = typeof tok === "string" ? tok : JSON.stringify(tok);
      let flow: unknown = null;
      try {
        flow = JSON.parse(value).flow;
      } catch {}
      try {
        console.log(
          "[prism-agent] sentinel minted",
          JSON.stringify({ len: value.length, flow, ms: Date.now() - t0 }),
        );
      } catch {}
      return value;
    } catch (err) {
      try {
        console.log(
          "[prism-agent] sentinel fallback",
          JSON.stringify({
            err: String((err as any)?.message || err).slice(0, 120),
            ms: Date.now() - t0,
          }),
        );
      } catch {}
      return JSON.stringify({ e: "prism_sdk_unavailable", flow: SENTINEL_FLOW });
    } finally {
      clearTimeout(timer);
    }
  };

  const prismPost = async (
    url: string,
    payload: unknown,
    timeoutMs?: number,
    withSentinel?: boolean,
  ): Promise<{ ok: boolean; status: number; json: any }> => {
    const ms = typeof timeoutMs === "number" ? timeoutMs : 30000;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    // Fresh openai-sentinel-token on `response_with_tools_start` only (UI wire
    // shape; status/stop polls never carry it). Without it Prism answers
    // completed+403 even with a valid session (2026-09-19 prove).
    if (withSentinel) headers["openai-sentinel-token"] = await mintSentinelToken();
    const fetchP = fetch(url, {
      method: "POST",
      credentials: "include",
      headers,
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
      setTimeout(
        () => reject(Object.assign(new Error("prismPost timeout"), { name: "AbortError" })),
        ms,
      );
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
        const msg =
          parsed && parsed.error && typeof parsed.error.message === "string"
            ? parsed.error.message
            : null;
        if (msg) return msg.slice(0, 300);
      } catch {}
      return bodyText.slice(0, 200);
    } catch {
      return null;
    }
  };
  const classifyInnerError = (payload: any, backendMsg: string | null): string | null => {
    const http = payload && typeof payload.httpStatus === "number" ? payload.httpStatus : 0;
    if (backendMsg && /unsupported assistant model/i.test(backendMsg))
      return "prism_unsupported_model";
    // An inner 403 on response_with_tools_start while the session JWT is valid
    // and the sandbox is synced is Prism's account-level usage cap ("We've had
    // to limit AI use, temporarily"), NOT an expired session — surface it as a
    // distinct usage-limit code so clients get an accurate, actionable error.
    if (http === 403) return "prism_usage_limited";
    if (http === 401) return "prism_session_expired";
    if (http === 502 || http === 503 || http === 504) return "prism_backend_" + http;
    if (http === 400) return "prism_backend_400";
    return null;
  };
  const innerHttpStatus = (env: any): number => {
    try {
      const payload = env && env.response && env.response.payload;
      return payload && typeof payload.httpStatus === "number" ? payload.httpStatus : 0;
    } catch {
      return 0;
    }
  };
  const prismInnerError = (env: any): { reason: string; message: string; http?: number } | null => {
    try {
      const r = (env && env.response) || {};
      const payload = r.payload || {};
      if (r.status === "error" || payload.reason || env.error_reason) {
        const backendMsg = backendErrorMessage(payload);
        const classified = classifyInnerError(payload, backendMsg);
        const base = String(payload.message || env.message || "Prism completed with error");
        const detail = backendMsg
          ? " [backend: " + backendMsg + "]"
          : payload.rootCause
            ? " [rootCause: " + String(payload.rootCause).slice(0, 200) + "]"
            : "";
        let message = base + detail;
        const http = typeof payload.httpStatus === "number" ? payload.httpStatus : 0;
        if (http === 403 || http === 401) {
          message =
            "Prism Codex rejected the turn (" +
            http +
            '). If Prism UI shows "We\'ve had to limit AI use, temporarily", wait and retry; ' +
            "otherwise re-auth / re-provision sandbox. " +
            message;
        }
        return {
          reason: classified || String(payload.reason || env.error_reason || r.status || "error"),
          message,
          http,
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
  const isAbort = (e: any): boolean =>
    !!(e && (e.name === "AbortError" || /abort/i.test(String(e.message || e))));
  /** Redact anything token/JWT/URL-credential shaped before it reaches logs. */
  const scrub = (s: string): string =>
    s
      .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "<jwt>")
      .replace(
        /("?(?:sandbox_token|token|access_token|authorization)"?\s*[:=]\s*"?)[^",}\s]{12,}/gi,
        "$1<redacted>",
      )
      .replace(/https?:\/\/[^\s"']*(?:token|key)=[^\s"'&]+/gi, "<url-with-credential>");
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
    if (typeof a.cmd === "string" && a.cmd.trim().indexOf(clientToolPrefix) === 0) return true;
    // Recovered exec JS input: only a COMPLETE preview can be a trusted carrier.
    return (
      typeof a.exec_input === "string" &&
      a.truncated === false &&
      a.exec_input.indexOf(clientToolPrefix) !== -1
    );
  };
  /** Arguments text of a native item, including `custom_tool_call.input` from completed output. */
  const nativeArgsOf = (item: any): any => {
    if (item.arguments != null) return item.arguments;
    if (item.arguments_preview != null) return item.arguments_preview;
    if (typeof item.input === "string")
      return JSON.stringify({
        exec_input: item.input,
        truncated: false,
        exec_name: item.name || "exec",
      });
    return undefined;
  };
  const outputItems = (env: any): any[] => {
    const r = (env && env.response) || env || {};
    if (Array.isArray(r.output)) return r.output;
    if (r.payload && Array.isArray(r.payload.output)) return r.payload.output;
    if (r.response && Array.isArray(r.response.output)) return r.response.output;
    return [];
  };
  const liveProgress = (env: any): any => {
    const r = (env && env.response) || env || {};
    const progress = r.codex_live_progress || (env && env.codex_live_progress);
    return progress && typeof progress === "object" ? progress : undefined;
  };
  /**
   * Live wire shape (verified 2026-09-18): Prism's native tool is a
   * `custom_tool_call` named `exec` whose `input` is JavaScript source; the
   * `toolCalls[]` entry only has `arguments_preview: "{}"`. The real input is
   * in `eventPreviews[].raw` (same `line_index`), a JSON string Prism
   * truncates to ~360 chars with a trailing `...`. Recover what is there and
   * flag truncation so the proxy never trusts a partial carrier.
   */
  const execInputFor = (
    env: any,
    lineIndex: unknown,
  ): { input: string; truncated: boolean } | undefined => {
    const progress = liveProgress(env);
    const previews: any[] =
      progress && Array.isArray(progress.eventPreviews) ? progress.eventPreviews : [];
    for (const ev of previews) {
      if (!ev || typeof ev !== "object" || ev.line_index !== lineIndex) continue;
      if (!/custom_tool_call$|function_call$/.test(String(ev.payload_type || ""))) continue;
      const raw =
        typeof ev.raw === "string" ? ev.raw : ev.raw != null ? JSON.stringify(ev.raw) : "";
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        const payload = parsed && parsed.payload ? parsed.payload : parsed;
        const input =
          payload &&
          (typeof payload.input === "string"
            ? payload.input
            : typeof payload.arguments === "string"
              ? payload.arguments
              : undefined);
        if (typeof input === "string") return { input, truncated: false };
      } catch {}
      // Truncated raw: pull the tail of "input":"…" and undo JSON escapes best-effort.
      const m = raw.match(/"(?:input|arguments)":"([\s\S]*)$/);
      if (m) {
        let tail = m[1].replace(/\.\.\.\s*$/, "");
        try {
          tail = JSON.parse('"' + tail.replace(/(?<!\\)"$/, "") + '"');
        } catch {
          tail = tail.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
        }
        return { input: tail, truncated: true };
      }
      return { input: "", truncated: true };
    }
    return undefined;
  };
  /**
   * Arguments text for a live tool call: real JSON args when Prism gives them,
   * otherwise `{"exec_input": <js>, "truncated": bool}` recovered from the
   * event preview so the proxy can parse a complete carrier or explain a
   * rejected shell call back to the model.
   */
  const enrichedArgsOf = (env: any, it: any): string => {
    const direct = it.arguments != null ? it.arguments : it.arguments_preview;
    const directText =
      typeof direct === "string" ? direct : direct != null ? JSON.stringify(direct) : "";
    const trimmed = directText.trim();
    if (trimmed && trimmed !== "{}") return directText;
    const exec = execInputFor(env, it.line_index);
    if (exec === undefined) return trimmed || "{}";
    return JSON.stringify({
      exec_input: exec.input,
      truncated: exec.truncated,
      exec_name: it.name || "exec",
    });
  };
  const progressToolCalls = (env: any): any[] => {
    const progress = liveProgress(env);
    if (!progress) return [];
    const raw = progress.toolCalls || progress.tool_calls || [];
    if (!Array.isArray(raw)) return [];
    return raw.map((it: any) =>
      it && typeof it === "object"
        ? Object.assign({}, it, { arguments: enrichedArgsOf(env, it) })
        : it,
    );
  };
  const carrierCalls = (env: any): any[] => {
    const out: any[] = [];
    const seen: Record<string, boolean> = {};
    const consider = (item: any): void => {
      if (!item || typeof item !== "object") return;
      const a = nativeArgsOf(item);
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
  /**
   * All native tool items (carrier or real shell) — for client_tools early-stop.
   * A live `exec` custom_tool_call is a complete event the moment it appears
   * (Prism reports it `completed` with its output right behind), so in
   * client_tools mode ANY such call stops the turn — the `{}` preview must
   * never be mistaken for "not ready yet" (that let the sandbox run to
   * completion and feed stdout back to the model).
   */
  const isNativeToolItem = (item: any): boolean => {
    if (!item || typeof item !== "object") return false;
    const name = String(item.name || "");
    if (/^(functions\.)?exec(_command)?$/.test(name)) return true;
    const callType = String(item.call_type || item.type || "");
    return /custom_tool_call$|^function_call$/.test(callType);
  };
  const allNativeFunctionCalls = (env: any): any[] => {
    const out: any[] = [];
    const seen: Record<string, boolean> = {};
    const consider = (item: any): void => {
      if (!isNativeToolItem(item)) return;
      const a = nativeArgsOf(item);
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
    for (const it of outputItems(env))
      if (it && (it.type === "function_call" || it.type === "custom_tool_call")) consider(it);
    for (const it of progressToolCalls(env)) consider(it);
    return out;
  };
  const earlyNativeEnvelope = (env: any, calls: any[]): Record<string, unknown> => ({
    status: "completed",
    request_id: env && env.request_id,
    conversation_id: env && env.conversation_id,
    response: { output: calls },
    worker: { early_native: true, client_tools_block_sandbox: true, headless: true },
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
      const role =
        it && typeof it.role === "string" ? it.role : it && it.type ? String(it.type) : "?";
      roles[role] = (roles[role] || 0) + 1;
      try {
        inputChars += JSON.stringify(it).length;
      } catch {}
    }
    return {
      model: m.model,
      reasoning_effort: m.reasoning_effort,
      projectIdPrefix: typeof m.projectId === "string" ? m.projectId.slice(0, 8) : null,
      userId:
        typeof m.userId === "string" && m.userId.length > 0
          ? "set"
          : m.userId === null
            ? "null"
            : "absent",
      frontend_origin: m.frontend_origin,
      sandbox_url_len: typeof m.sandbox_url === "string" ? m.sandbox_url.length : 0,
      sandbox_token_len: typeof m.sandbox_token === "string" ? m.sandbox_token.length : 0,
      // Prism returns the listen snapshot as an OBJECT (user_id, project_id,
      // conversation_id, codex_session_id, transcript_cursor …); log presence
      // for either shape.
      has_listen_snapshot:
        m.codex_listen_snapshot !== undefined && m.codex_listen_snapshot !== null,
      listen_snapshot_type:
        m.codex_listen_snapshot === undefined || m.codex_listen_snapshot === null
          ? null
          : typeof m.codex_listen_snapshot,
      metaKeys: Object.keys(m).sort(),
      inputItems: input.length,
      inputRoles: roles,
      inputChars,
      bodyBytes,
      oversized,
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
    const ts = env && env.turn_state && typeof env.turn_state === "object" ? env.turn_state : {};
    return {
      http,
      status: env && env.status,
      keys: env && typeof env === "object" ? Object.keys(env).sort() : [],
      request_id: env && env.request_id,
      conversation_id: env && env.conversation_id,
      has_turn_state: !!(env && env.turn_state),
      // What Prism actually applied (echoed back in turn_state). Proves the
      // effort/model mapping end-to-end; neither value is a secret.
      ts_model: typeof ts.model === "string" ? ts.model : null,
      ts_effort: typeof ts.reasoning_effort === "string" ? ts.reasoning_effort : null,
      has_listen_snapshot: !!(env && env.codex_listen_snapshot),
      snapshot: snapshotSummary(env && env.codex_listen_snapshot),
      inner_status: r && r.status,
      inner_keys: r && typeof r === "object" ? Object.keys(r).sort().slice(0, 30) : [],
      error_reason: (payload && payload.reason) || (env && env.error_reason) || null,
      error_message:
        typeof payload.message === "string"
          ? payload.message.slice(0, 300)
          : env && typeof env.message === "string"
            ? env.message.slice(0, 300)
            : null,
      // Upstream detail (no tokens/headers): backend HTTP status, rootCause URL, parsed backend message.
      backend_http: typeof payload.httpStatus === "number" ? payload.httpStatus : null,
      root_cause: typeof payload.rootCause === "string" ? payload.rootCause.slice(0, 200) : null,
      backend_message: backendErrorMessage(payload),
      payload_keys:
        payload && typeof payload === "object" ? Object.keys(payload).sort().slice(0, 30) : [],
      outputItems: items.length,
      outputItemTypes: itemTypes,
      elapsedMs: Date.now() - turnT0,
    };
  };

  let requestId: string | null = null;
  let conversationId: string | null = null;
  let turnState: unknown = null;
  // Continuity (verified against the live Prism bundle, 2026-09-18): the UI
  // continues a conversation with `previousResponseId = response.payload.id`
  // of the COMPLETED turn and `metadata.codex_listen_snapshot =
  // JSON.stringify(response.payload.codexListenSnapshot)` (the post-turn
  // snapshot: codex_session_id + advanced transcript_cursor). The `started`
  // response / status polls carry a snake_case `codex_listen_snapshot` whose
  // cursor is PRE-turn — resuming with that (or with request_id as the
  // previous response id) restores nothing. Track the freshest of each.
  let listenSnapshot: unknown = null;
  let previousResponseId: string | null = null;
  const snapshotSummary = (snap: any): Record<string, unknown> | null => {
    if (!snap || typeof snap !== "object") return null;
    return {
      conversation_id: snap.conversation_id ?? null,
      codex_session_id:
        typeof snap.codex_session_id === "string" ? snap.codex_session_id.slice(0, 8) + "…" : null,
      workspace_session_id:
        typeof snap.workspace_session_id === "string"
          ? snap.workspace_session_id.slice(0, 8) + "…"
          : null,
      last_turn_id: snap.last_turn_id ?? null,
      transcript_cursor: snap.transcript_cursor ?? null,
      updated_at: snap.updated_at ?? null,
    };
  };
  /** Pull continuity out of a COMPLETED envelope's `response.payload`. */
  const absorbCompletedPayload = (env: any, phase: string): void => {
    try {
      const payload = env && env.response && env.response.payload;
      if (!payload || typeof payload !== "object") return;
      if (payload.codexListenSnapshot && typeof payload.codexListenSnapshot === "object") {
        listenSnapshot = payload.codexListenSnapshot;
      }
      if (typeof payload.conversationId === "string" && payload.conversationId)
        conversationId = payload.conversationId;
      if (typeof payload.id === "string" && payload.id) previousResponseId = payload.id;
      jlog("completed-continuity", {
        phase,
        payload_id: typeof payload.id === "string" ? payload.id : null,
        payload_conversation_id:
          typeof payload.conversationId === "string" ? payload.conversationId : null,
        has_completed_snapshot: !!(
          payload.codexListenSnapshot && typeof payload.codexListenSnapshot === "object"
        ),
        snapshot: snapshotSummary(listenSnapshot),
      });
    } catch {}
  };
  // Native sandbox tool calls (`exec_command` etc.) only show up in
  // `codex_live_progress.toolCalls` while the turn is pending; the completed
  // envelope drops them. Keep them so the proxy can tell when the model used
  // the Prism sandbox instead of the client's tools.
  const seenNativeCalls: any[] = [];
  const seenNativeIndex: Record<string, number> = {};
  let progressShapeLogged = 0;
  const argsOf = (it: any): string =>
    typeof it.arguments === "string"
      ? it.arguments
      : it.arguments != null
        ? JSON.stringify(it.arguments)
        : typeof it.arguments_preview === "string"
          ? it.arguments_preview
          : "{}";
  const rememberNativeCalls = (env: any): void => {
    const calls = progressToolCalls(env);
    if (clientToolsMode && calls.length > 0 && progressShapeLogged < 3) {
      // Bounded diagnostic: the real wire shape of live tool calls (names,
      // keys, argument text). Commands are not secrets; sandbox output is
      // never included here.
      progressShapeLogged++;
      const r = (env && env.response) || env || {};
      const progress = r.codex_live_progress || (env && env.codex_live_progress) || {};
      const previews = Array.isArray(progress.eventPreviews) ? progress.eventPreviews : [];
      jlog("progress-toolcalls", {
        progressKeys: Object.keys(progress).sort().slice(0, 30),
        calls: calls.slice(0, 6).map((it: any) => ({
          keys: it && typeof it === "object" ? Object.keys(it).sort().slice(0, 20) : [],
          name: it && it.name,
          call_type: it && it.call_type,
          source: it && it.source,
          status: it && it.status,
          args: argsOf(it).slice(0, 300),
        })),
        // Where the real command text lives is unknown; dump bounded previews.
        previewCount: previews.length,
        previewLineRange: previews.length
          ? [
              previews[0] && previews[0].line_index,
              previews[previews.length - 1] && previews[previews.length - 1].line_index,
            ]
          : null,
        previewTypes: previews.map((ev: any) => ev && ev.payload_type).slice(0, 40),
        toolEvents: previews
          .filter(
            (ev: any) => ev && /custom_tool_call|function_call/.test(String(ev.payload_type || "")),
          )
          .slice(-3)
          .map((ev: any) => {
            const raw = typeof ev.raw === "string" ? ev.raw : JSON.stringify(ev.raw || null);
            return {
              line_index: ev.line_index,
              payload_type: ev.payload_type,
              rawLen: raw.length,
              rawEndsWithEllipsis: /\.\.\.\s*"?\}?\s*$/.test(raw),
              raw: scrub(raw).slice(0, 3500),
            };
          }),
      });
    }
    for (const it of calls) {
      if (!it || typeof it !== "object") continue;
      const key = String(
        it.call_id ||
          it.id ||
          (it.line_index !== undefined ? "line:" + it.line_index : "") ||
          JSON.stringify(it).slice(0, 200),
      );
      const args = argsOf(it);
      const idx = seenNativeIndex[key];
      if (idx !== undefined) {
        // Live progress streams arguments incrementally (arguments_preview);
        // always keep the MOST complete text so the proxy sees the full
        // carrier (or the full rejected shell cmd it echoes back for repair).
        const prev = seenNativeCalls[idx];
        if (args.length > String(prev.arguments || "").length) prev.arguments = args;
        if (it.name && !prev.name) prev.name = it.name;
        continue;
      }
      seenNativeIndex[key] = seenNativeCalls.length;
      seenNativeCalls.push({
        call_id: it.call_id || it.id || key,
        name: it.name || "exec_command",
        arguments: args,
      });
    }
  };

  // Reasoning summaries are only on `codex_live_progress.reasoningSummaries`
  // while the turn is pending. The completed envelope's output is message-only
  // and drops them, same as native tool calls. Keep the summary text (never
  // encrypted_content) and put it back on the envelope the proxy reads.
  const seenReasoningTexts: string[] = [];
  const summaryTextOf = (entry: any): string => {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return "";
    if (entry.type === "encrypted_content" || entry.type === "reasoning_text") return "";
    if (typeof entry.encrypted_content === "string" && typeof entry.text !== "string") return "";
    return typeof entry.text === "string" ? entry.text : "";
  };
  const progressSummaryTexts = (env: any): string[] => {
    const progress = liveProgress(env);
    if (!progress) return [];
    const raw = progress.reasoningSummaries || progress.reasoning_summaries;
    if (!Array.isArray(raw)) return [];
    const texts: string[] = [];
    for (const entry of raw) {
      const text = summaryTextOf(entry);
      if (text.length > 0) texts.push(text);
    }
    return texts;
  };
  /** What the proxy reads: top-level progress wins over `response.codex_live_progress`. */
  const proxyVisibleProgress = (env: any): any => {
    if (env && env.codex_live_progress && typeof env.codex_live_progress === "object")
      return env.codex_live_progress;
    const response = env && env.response;
    if (
      response &&
      response.codex_live_progress &&
      typeof response.codex_live_progress === "object"
    )
      return response.codex_live_progress;
    return undefined;
  };
  const textsOfProgress = (progress: any): string[] => {
    if (!progress || typeof progress !== "object") return [];
    const raw = progress.reasoningSummaries || progress.reasoning_summaries;
    if (!Array.isArray(raw)) return [];
    const texts: string[] = [];
    for (const entry of raw) {
      const text = summaryTextOf(entry);
      if (text.length > 0) texts.push(text);
    }
    return texts;
  };
  const rememberReasoningSummaries = (env: any): void => {
    const next = progressSummaryTexts(env);
    if (next.length === 0) return;
    // Polls are snapshots. Keep the most complete text, like streamed tool args.
    // An empty or shorter poll must not wipe a fuller mid-poll summary.
    const nextJoined = next.join("\n\n");
    const prevJoined = seenReasoningTexts.join("\n\n");
    if (nextJoined.length < prevJoined.length) return;
    seenReasoningTexts.length = 0;
    for (const text of next) seenReasoningTexts.push(text);
  };

  let reconnectTries = 0;
  let n = 0;
  const MAX_START_ATTEMPTS = 5;
  const withContinuity = (env: any): Record<string, unknown> => {
    const out: any = Object.assign({}, env || {});
    if ((out.request_id === undefined || out.request_id === null) && requestId)
      out.request_id = requestId;
    if ((out.conversation_id === undefined || out.conversation_id === null) && conversationId)
      out.conversation_id = conversationId;
    // Always surface the FRESHEST snapshot (the completed payload's, when we
    // have it) — the top-level snake_case one on the envelope is pre-turn.
    if (listenSnapshot !== null && listenSnapshot !== undefined)
      out.codex_listen_snapshot = listenSnapshot;
    if (previousResponseId) out.previous_response_id = previousResponseId;
    if (
      (out.turn_state === undefined || out.turn_state === null) &&
      turnState !== null &&
      turnState !== undefined
    )
      out.turn_state = turnState;
    // Capture this envelope before tool-call retention replaces top-level progress.
    rememberReasoningSummaries(out);
    if (seenNativeCalls.length > 0 && progressToolCalls(out).length === 0) {
      out.codex_live_progress = Object.assign({}, out.codex_live_progress || {}, {
        toolCalls: seenNativeCalls.slice(),
      });
    }
    const visibleProgress = proxyVisibleProgress(out);
    const visibleTexts = textsOfProgress(visibleProgress);
    const visibleJoined = visibleTexts.join("\n\n");
    const rememberedJoined = seenReasoningTexts.join("\n\n");
    const best =
      rememberedJoined.length >= visibleJoined.length ? seenReasoningTexts : visibleTexts;
    const bestJoined = best.join("\n\n");
    const visibleRaw =
      visibleProgress &&
      (visibleProgress.reasoningSummaries || visibleProgress.reasoning_summaries);
    const visibleHasEncrypted =
      Array.isArray(visibleRaw) &&
      visibleRaw.some(
        (entry: any) =>
          !!entry &&
          typeof entry === "object" &&
          (typeof entry.encrypted_content === "string" || entry.type === "encrypted_content"),
      );
    let attachedSummaries = false;
    // Publish text-only summaries where the proxy looks first. A toolCalls-only
    // top-level progress object would hide response.codex_live_progress.
    // Rewrite when the kept text differs, or to drop encrypted_content.
    if (best.length > 0 && (bestJoined !== visibleJoined || visibleHasEncrypted)) {
      out.codex_live_progress = Object.assign({}, out.codex_live_progress || {}, {
        reasoningSummaries: best.map((text) => ({ text })),
      });
      attachedSummaries = true;
    }

    jlog("reasoning-summaries", {
      remembered: seenReasoningTexts.length,
      rememberedChars: rememberedJoined.length,
      visibleChars: visibleJoined.length,
      attached: attachedSummaries,
      preview: bestJoined.slice(0, 80),
    });
    return out;
  };

  jlog("start-req", describeStartRequest());

  while (!pastDeadline()) {
    n++;
    if (n > MAX_START_ATTEMPTS) {
      return workerError(
        "Prism start failed after " + MAX_START_ATTEMPTS + " attempts",
        "prism_start_exhausted",
        502,
      );
    }
    let sr: { ok: boolean; status: number; json: any };
    const attemptT0 = Date.now();
    try {
      try {
        console.log("[prism-agent] posting start", endpoints.start, "attempt", n);
      } catch {}
      sr = await prismPost(endpoints.start, body, Math.min(START_HANG_MS, remaining()), true);
    } catch (err) {
      jlog("start-threw", {
        attempt: n,
        message: String((err as any)?.message || err).slice(0, 200),
        attemptMs: Date.now() - attemptT0,
        elapsedMs: Date.now() - turnT0,
        hang: isAbort(err),
      });
      if (pastDeadline())
        return workerError(
          "Worker job deadline exceeded (start aborted)",
          "deadline_exceeded",
          504,
        );
      if (isAbort(err)) {
        await sleep(Math.min(1000, remaining()));
        continue;
      }
      await sleep(Math.min(5000, 1000 + n * 500));
      continue;
    }
    const start = sr.json || {};
    try {
      console.log(
        "[prism-agent] start",
        sr.status,
        start && start.status,
        start && start.error_reason,
      );
    } catch {}
    jlog("start-resp", {
      attempt: n,
      attemptMs: Date.now() - attemptT0,
      ...describeEnvelope(sr.status, start),
    });
    if (!sr.ok) {
      if (sr.status === 401 || sr.status === 403) {
        return workerError(
          "Prism start HTTP " + sr.status + " (session expired or unauthorized)",
          "prism_session_expired",
          sr.status,
        );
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
    if (start.codex_listen_snapshot !== undefined && start.codex_listen_snapshot !== null)
      listenSnapshot = start.codex_listen_snapshot;
    rememberNativeCalls(start);
    rememberReasoningSummaries(start);
    if (looksReconnecting(start)) {
      reconnectTries++;
      if (pastDeadline() || reconnectTries > MAX_RECONNECT) {
        return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
      }
      await sleep(Math.min(5000, 1000 + n * 500));
      continue;
    }
    // client_tools: stop on ANY function_call (carrier OR real shell) — never let
    // Prism execute sandbox exec_command and feed stdout back into the model.
    // Real shell calls are returned verbatim (early_native) so the proxy can
    // REPAIR the model toward the __client_tool__ carrier; nothing is remapped.
    if (clientToolsMode) {
      const natives = allNativeFunctionCalls(start);
      if (natives.length) {
        try {
          void prismPost(endpoints.stop, {
            request_id: requestId,
            conversation_id: conversationId,
            turn_state: turnState,
          });
        } catch {}
        const carriers = natives.filter((c) => argsHaveCarrier(c.arguments));
        const envOut =
          carriers.length === natives.length
            ? earlyCarrierEnvelope(start, carriers)
            : earlyNativeEnvelope(start, natives);
        return { ok: true, envelope: withContinuity(envOut) };
      }
    } else {
      const early = carrierCalls(start);
      if (early.length) {
        try {
          void prismPost(endpoints.stop, {
            request_id: requestId,
            conversation_id: conversationId,
            turn_state: turnState,
          });
        } catch {}
        return { ok: true, envelope: withContinuity(earlyCarrierEnvelope(start, early)) };
      }
    }
    if (start.status === "completed") {
      try {
        console.log("[prism-agent] completed", summarizeCompleted(start));
      } catch {}
      absorbCompletedPayload(start, "start");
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
        // "Failed to launch Codex in sandbox" from codex_v2_restore_start:
        // live data (2026-09-18, 101/101) ties it to request bodies past the
        // crixet transport limit, never to sandbox health, and no retry or
        // re-provision ever recovered one. Oversized → 413 request-class,
        // immediately. Small-body launch failures have never been observed;
        // allow ONE cheap in-page retry, then hand off to the outer
        // re-provision path as a bounded hedge.
        const launchFail = /Failed to launch Codex in sandbox/i.test(inner.message || "");
        if (launchFail && oversized) {
          jlog("launch-codex-oversized", { attempt: n, bodyBytes, payloadLimitBytes });
          return workerError(
            inner.message + " [bodyBytes=" + bodyBytes + " limit=" + payloadLimitBytes + "]",
            "prism_request_too_large",
            413,
          );
        }
        if (launchFail && n < 2) {
          jlog("launch-codex-retry", {
            attempt: n,
            bodyBytes,
            message: String(inner.message).slice(0, 160),
          });
          await sleep(Math.min(5000, remaining()));
          continue;
        }
        var _ih = typeof inner.http === "number" ? inner.http : 0;
        return workerError(
          inner.message,
          inner.reason || "prism_error",
          _ih === 401 || _ih === 403 ? _ih : 502,
        );
      }
      return { ok: true, envelope: withContinuity(start) };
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
        const pr = await prismPost(endpoints.status, {
          request_id: requestId,
          turn_state: turnState,
        });
        s = pr.json || {};
        if (!pr.ok) {
          if (pr.status === 401 || pr.status === 403) {
            return workerError(
              "Prism status HTTP " + pr.status,
              "prism_session_expired",
              pr.status,
            );
          }
          if (pr.status === 503 || looksReconnecting(s)) {
            return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
          }
          continue;
        }
      } catch (err) {
        if (pastDeadline())
          return workerError(
            "Worker job deadline exceeded (status aborted)",
            "deadline_exceeded",
            504,
          );
        continue;
      }
      if (looksReconnecting(s))
        return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
      if (s.turn_state !== undefined && s.turn_state !== null) turnState = s.turn_state;
      if (s.codex_listen_snapshot !== undefined && s.codex_listen_snapshot !== null)
        listenSnapshot = s.codex_listen_snapshot;
      if (typeof s.conversation_id === "string" && s.conversation_id)
        conversationId = s.conversation_id;
      rememberNativeCalls(s);
      rememberReasoningSummaries(s);
      if (clientToolsMode) {
        const natives = allNativeFunctionCalls(s);
        if (natives.length) {
          try {
            void prismPost(endpoints.stop, {
              request_id: requestId,
              conversation_id: conversationId,
              turn_state: turnState,
            });
          } catch {}
          const carriers = natives.filter((c) => argsHaveCarrier(c.arguments));
          const envOut =
            carriers.length === natives.length
              ? earlyCarrierEnvelope(s, carriers)
              : earlyNativeEnvelope(s, natives);
          return { ok: true, envelope: withContinuity(envOut) };
        }
      } else {
        const carriers = carrierCalls(s);
        if (carriers.length) {
          try {
            void prismPost(endpoints.stop, {
              request_id: requestId,
              conversation_id: conversationId,
              turn_state: turnState,
            });
          } catch {}
          return { ok: true, envelope: withContinuity(earlyCarrierEnvelope(s, carriers)) };
        }
      }
      if (s.status === "completed") {
        try {
          console.log("[prism-agent] completed", summarizeCompleted(s));
        } catch {}
        absorbCompletedPayload(s, "status");
        if (clientToolsMode) {
          try {
            const fc = outputItems(s).filter(
              (it: any) =>
                it &&
                (it.type === "function_call" ||
                  it.type === "function_call_output" ||
                  it.type === "custom_tool_call"),
            );
            const payload = (s && s.response && s.response.payload) || {};
            const dump = (v: any, n: number): string | null => {
              if (v === undefined || v === null) return null;
              try {
                return scrub(JSON.stringify(v)).slice(0, n);
              } catch {
                return String(v).slice(0, n);
              }
            };
            jlog("completed-shape", {
              ...describeEnvelope(200, s),
              execMeta: dump(payload.codexExecMeta, 1500),
              codexDebugKeys:
                payload.codexDebug && typeof payload.codexDebug === "object"
                  ? Object.keys(payload.codexDebug).sort().slice(0, 30)
                  : null,
              codexDebug: dump(payload.codexDebug, 1500),
              outputItemTypesFull: outputItems(s).map((it: any) => it && it.type),
              progressCalls: progressToolCalls(s).length,
              rememberedCalls: seenNativeCalls
                .map((c) => ({ name: c.name, args: String(c.arguments).slice(0, 200) }))
                .slice(0, 6),
              functionItems: fc.slice(0, 6).map((it: any) => ({
                type: it.type,
                name: it.name,
                args: argsOf(it).slice(0, 200),
                outputLen: typeof it.output === "string" ? it.output.length : null,
              })),
            });
          } catch {}
        }
        if (looksReconnecting(s))
          return workerError("sandbox_reconnecting", "sandbox_reconnecting", 503);
        const inner = prismInnerError(s);
        if (inner) {
          if (oversized && /Failed to launch Codex in sandbox/i.test(inner.message || "")) {
            jlog("launch-codex-oversized", {
              attempt: n,
              bodyBytes,
              payloadLimitBytes,
              phase: "status",
            });
            return workerError(
              inner.message + " [bodyBytes=" + bodyBytes + " limit=" + payloadLimitBytes + "]",
              "prism_request_too_large",
              413,
            );
          }
          var _ih = typeof inner.http === "number" ? inner.http : 0;
          return workerError(
            inner.message,
            inner.reason || "prism_error",
            _ih === 401 || _ih === 403 ? _ih : 502,
          );
        }
        return { ok: true, envelope: withContinuity(s) };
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
  // Login persistence (2026-10-29): the in-memory context renews Prism cookies, but
  // they were never written back, so every restart reloaded a stale storageState.
  private persistTimer: ReturnType<typeof setInterval> | undefined;
  private persistPath: string | undefined;

  private static sessionExp(cookies: { name: string; value: string; domain?: string }[]): number {
    const c = cookies.find(
      (x) => x.name === "prism_session_token" && (x.domain ?? "").includes("prism.openai.com"),
    );
    if (c === undefined) return 0;
    try {
      const part = c.value.split(".")[1] ?? "";
      const json = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: number };
      return typeof json.exp === "number" ? json.exp : 0;
    } catch {
      return 0;
    }
  }

  private startStoragePersist(path: string): void {
    if (process.env["PRISM_AGENT_PERSIST_STORAGE"] === "false") return;
    this.persistPath = path;
    const every = Math.max(
      60_000,
      Number(process.env["PRISM_AGENT_PERSIST_MS"] ?? 900_000) || 900_000,
    );
    setTimeout(() => void this.persistStorageNow("initial"), 90_000);
    this.persistTimer = setInterval(() => void this.persistStorageNow("periodic"), every);
    log.info("storage persist enabled", { everyMs: every });
  }

  /** Write the live login back to disk; never regress to an older/expired session. */
  private async persistStorageNow(reason: string): Promise<void> {
    const path = this.persistPath;
    const ctx = this.context;
    if (path === undefined || ctx === undefined) return;
    try {
      const state = await ctx.storageState();
      const nowS = Date.now() / 1000;
      const newExp = PrismBrowserExecutor.sessionExp(state.cookies as never);
      if (newExp <= nowS + 300) {
        log.warn("storage persist skipped: live session not fresh", { reason });
        return;
      }
      let oldExp = 0;
      try {
        const old = JSON.parse(readFileSync(path, "utf8")) as { cookies?: never[] };
        oldExp = PrismBrowserExecutor.sessionExp(old.cookies ?? []);
      } catch {
        /* missing/corrupt old file: allow write */
      }
      if (newExp < oldExp) {
        log.info("storage persist skipped: disk session newer", { reason });
        return;
      }
      if (newExp === oldExp && reason === "periodic") return;
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      try {
        copyFileSync(path, `${path}.bak-last-good`);
        chmodSync(`${path}.bak-last-good`, 0o600);
      } catch {
        /* first write */
      }
      renameSync(tmp, path);
      log.info("persisted storage state", {
        reason,
        sessionTtlH: Math.round(((newExp - nowS) / 3600) * 10) / 10,
      });
    } catch (err) {
      log.warn("storage persist failed", { reason, message: (err as Error).message });
    }
  }
  /** Serialize ensureSandbox so idle refresh and dead-sandbox retry cannot interleave. */
  private provisionLock: Promise<void> = Promise.resolve();
  private lastProvisionAt = 0;
  private turnInFlight = false;
  /** Page-recycle state (disk-leak guard, see recycleIfDue). */
  private lastRecycleAt = Date.now();
  private recycling: Promise<void> | undefined;
  private serverActions: Record<ServerActionName, string> = { ...FALLBACK_SERVER_ACTIONS };
  private serverActionsDiscovered = false;
  /** Prism UI identity (`user.app_metadata.user_id`); the UI sends this as `metadata.userId`. */
  private uiUserId: string | undefined;

  constructor(private readonly cfg: AgentConfig) {}

  async start(): Promise<void> {
    if (!existsSync(this.cfg.chromePath)) {
      throw new Error(
        `Chrome executable not found at ${this.cfg.chromePath} (set PRISM_AGENT_CHROME_PATH)`,
      );
    }
    const cdpUrl = process.env["PRISM_AGENT_CDP_URL"]?.trim();
    const storagePath = process.env["PRISM_AGENT_STORAGE_STATE"];
    const useStorage =
      storagePath !== undefined && storagePath.trim().length > 0 && existsSync(storagePath);
    const launchArgs = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];
    if (this.cfg.debugCdpPort > 0) {
      // Loopback-only operator debugging: connectOverCDP into THIS context.
      launchArgs.push(
        `--remote-debugging-port=${this.cfg.debugCdpPort}`,
        "--remote-debugging-address=127.0.0.1",
      );
      log.info("chromium remote debugging enabled (loopback only)", {
        port: this.cfg.debugCdpPort,
      });
    }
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
      this.startStoragePersist(storagePath as string);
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
    await this.discoverServerActions().catch((err) =>
      log.warn("server action discovery threw; using fallback ids", {
        message: (err as Error).message,
      }),
    );
  }

  /**
   * Read the live Prism bundle for the conversation server-action ids. The
   * fallback constants are only used when discovery finds nothing.
   */
  private async discoverServerActions(): Promise<void> {
    const page = await this.ensureApiPage();
    const found = await page.evaluate(
      async (names: string[]): Promise<{ scripts: number; found: Record<string, string> }> => {
        const out: Record<string, string> = {};
        const srcs = Array.from(document.scripts)
          .map((s) => s.src)
          .filter((s) => typeof s === "string" && s.length > 0);
        for (const src of srcs) {
          if (Object.keys(out).length === names.length) break;
          let text = "";
          try {
            const r = await fetch(src, { credentials: "same-origin" });
            if (!r.ok) continue;
            text = await r.text();
          } catch {
            continue;
          }
          for (const name of names) {
            if (out[name]) continue;
            const re = new RegExp(
              'createServerReference\\)\\("([0-9a-f]{20,})",[^)]{0,200}?"' + name + '"\\)',
            );
            const m = re.exec(text);
            if (m && m[1]) out[name] = m[1];
          }
        }
        return { scripts: srcs.length, found: out };
      },
      SERVER_ACTION_NAMES,
    );
    const changed: string[] = [];
    for (const name of SERVER_ACTION_NAMES) {
      const id = found.found[name];
      if (typeof id === "string" && id.length > 0) {
        if (id !== this.serverActions[name]) changed.push(name);
        this.serverActions[name] = id;
      }
    }
    this.serverActionsDiscovered = Object.keys(found.found).length > 0;
    log.info("server actions resolved", {
      scripts: found.scripts,
      discovered: Object.keys(found.found).sort(),
      changedFromFallback: changed,
      usingFallbackFor: SERVER_ACTION_NAMES.filter((n) => !found.found[n]),
    });
  }

  /** Invoke a Prism Next.js server action from the signed-in page. */
  private async callServerAction(
    name: ServerActionName,
    args: unknown[],
  ): Promise<{ status: number; value: unknown; raw: string }> {
    const page = await this.ensureApiPage();
    const actionId = this.serverActions[name];
    const projectId = this.cfg.projectId;
    const res = await page.evaluate(
      async (input: {
        actionId: string;
        args: unknown[];
        projectId: string;
      }): Promise<{ status: number; text: string }> => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        try {
          const path = input.projectId ? `/?u=${encodeURIComponent(input.projectId)}` : "/";
          const r = await fetch(path, {
            method: "POST",
            credentials: "include",
            headers: {
              "Next-Action": input.actionId,
              Accept: "text/x-component",
              "Content-Type": "text/plain;charset=UTF-8",
            },
            body: JSON.stringify(input.args),
            signal: ctrl.signal,
          });
          const text = await r.text();
          return { status: r.status, text: text.slice(0, 4000) };
        } finally {
          clearTimeout(timer);
        }
      },
      { actionId, args, projectId },
    );
    return { status: res.status, value: parseFlightReturnValue(res.text), raw: res.text };
  }

  /**
   * Register a new project conversation (`cdx1_…`). Returns undefined when the
   * action fails — callers then run the turn stateless (no continuation).
   */
  async createConversation(): Promise<string | undefined> {
    if (!this.cfg.projectId) {
      log.warn("cannot create Prism conversation without PRISM_PROJECT_ID");
      return undefined;
    }
    try {
      const res = await this.callServerAction("createProjectConversation", [this.cfg.projectId]);
      if (
        res.status === 200 &&
        typeof res.value === "string" &&
        CODEX_CONVERSATION_ID_RE.test(res.value)
      ) {
        log.info("prism conversation registered", { conversationId: res.value });
        return res.value;
      }
      log.warn("createProjectConversation returned no conversation id", {
        status: res.status,
        valueType: typeof res.value,
        rawHead: res.raw.slice(0, 160),
        discovered: this.serverActionsDiscovered,
      });
      return undefined;
    } catch (err) {
      log.warn("createProjectConversation threw", { message: (err as Error).message });
      return undefined;
    }
  }

  async deleteConversations(conversationIds: string[]): Promise<void> {
    for (const id of conversationIds) {
      if (!CODEX_CONVERSATION_ID_RE.test(id)) continue;
      try {
        const res = await this.callServerAction("deleteConversation", [id]);
        log.info("prism conversation deleted", { conversationId: id, status: res.status });
      } catch (err) {
        log.warn("deleteConversation threw", {
          conversationId: id,
          message: (err as Error).message,
        });
      }
    }
  }

  /** `user.app_metadata.user_id` (what the Prism UI sends as `metadata.userId`), cached. */
  private async resolveUiUserId(): Promise<string | undefined> {
    if (this.uiUserId !== undefined) return this.uiUserId;
    try {
      const page = await this.ensureApiPage();
      const id = await page.evaluate(async (): Promise<string> => {
        try {
          const r = await fetch("/api/auth/session", { credentials: "include" });
          if (!r.ok) return "";
          const j = await r.json();
          const app = j && j.user && j.user.app_metadata;
          const appId = app && typeof app.user_id === "string" ? app.user_id : "";
          if (appId) return appId;
          const id = j && j.user && typeof j.user.id === "string" ? j.user.id : "";
          return id;
        } catch {
          return "";
        }
      });
      if (id) {
        this.uiUserId = id;
        log.info("prism ui user id resolved", { idPrefix: id.slice(0, 5), len: id.length });
      }
      return this.uiUserId;
    } catch {
      return undefined;
    }
  }

  /** Navigate the dedicated API page to Prism (prefer project SPA for SentinelSDK). */
  private async navigateApi(page: Page): Promise<void> {
    // Project SPA is required for Sentinel to self-load; bare `/` never exposes SentinelSDK
    // on headless. ensureSentinelReady also injects scripts as a hard fallback.
    const pid = this.cfg.projectId;
    const target = pid
      ? `${this.cfg.prismOrigin}/?u=${encodeURIComponent(pid)}`
      : `${this.cfg.prismOrigin}/`;
    try {
      await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(1500);
    } catch (err) {
      log.warn("api page navigation issue (continuing)", { message: (err as Error).message });
    }
  }

  /**
   * Ensure window.SentinelSDK.token is available on the API page.
   * Headless bare `/` never loads the SPA's sentinel scripts — inject the
   * URLs the headed UI uses (2026-09-19 capture), wait for token(), optionally
   * init("prism_inference"). Never logs token values.
   */
  private async ensureSentinelReady(page: Page): Promise<boolean> {
    const SENTINEL_SCRIPT_URLS = [
      "https://sentinel.openai.com/backend-api/sentinel/sdk.js",
      "https://sentinel.openai.com/sentinel/20260219f9f6/sdk.js",
    ];
    const hasSdk = async (): Promise<boolean> => {
      try {
        return await page.evaluate(() => {
          const sdk = (window as any).SentinelSDK;
          return !!(sdk && typeof sdk.token === "function");
        });
      } catch {
        return false;
      }
    };
    const pageDiag = async (): Promise<Record<string, unknown>> => {
      try {
        return await page.evaluate(() => {
          const keys = Object.keys(window).filter((k) => /sentinel|Sentinel/i.test(k));
          const scripts = [...document.scripts]
            .map((s) => s.src)
            .filter((s) => /sentinel/i.test(s));
          return {
            href: String(location.href).slice(0, 120),
            title: document.title.slice(0, 80),
            readyState: document.readyState,
            sentinelKeys: keys.slice(0, 10),
            sentinelScripts: scripts.slice(0, 5),
            typeofSDK: typeof (window as any).SentinelSDK,
          };
        });
      } catch (err) {
        return { diagError: String((err as Error).message || err).slice(0, 120) };
      }
    };
    if (await hasSdk()) {
      log.info("SentinelSDK already present", await pageDiag());
      return true;
    }
    // Prefer project SPA (SPA may self-inject), then force-inject both SDK URLs.
    const pid = this.cfg.projectId;
    const target = pid
      ? `${this.cfg.prismOrigin}/?u=${encodeURIComponent(pid)}`
      : `${this.cfg.prismOrigin}/`;
    const cur = (() => {
      try {
        return page.url();
      } catch {
        return "";
      }
    })();
    const onProject = pid
      ? cur.includes("u=" + pid) || cur.includes("u%3D" + pid)
      : cur.startsWith(this.cfg.prismOrigin);
    if (!onProject) {
      log.info("SentinelSDK missing; navigating to Prism project before inject", {
        hasProjectId: !!pid,
        path: pid ? "/?u=…" : "/",
      });
      try {
        await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await page.waitForTimeout(1000);
      } catch (err) {
        log.warn("SentinelSDK project navigate failed", { message: (err as Error).message });
      }
    }
    if (await hasSdk()) {
      log.info("SentinelSDK ready after project navigate", await pageDiag());
      return true;
    }
    log.info("injecting Sentinel SDK scripts", {
      urls: SENTINEL_SCRIPT_URLS.map((u) =>
        u.replace(/https:\/\/sentinel\.openai\.com/, "sentinel:"),
      ),
      before: await pageDiag(),
    });
    for (const url of SENTINEL_SCRIPT_URLS) {
      try {
        await page.addScriptTag({ url });
      } catch (err) {
        // Fallback: createElement (addScriptTag can fail on cross-origin quirks).
        try {
          await page.evaluate((src) => {
            return new Promise<void>((resolve, reject) => {
              const existing = [...document.scripts].some((s) => s.src === src);
              if (existing) {
                resolve();
                return;
              }
              const el = document.createElement("script");
              el.src = src;
              el.async = true;
              el.onload = () => resolve();
              el.onerror = () => reject(new Error("script load failed: " + src.slice(0, 80)));
              document.head.appendChild(el);
            });
          }, url);
        } catch (err2) {
          log.warn("Sentinel script inject failed", {
            urlTail: url.slice(-40),
            message: String((err2 as Error).message || err || "").slice(0, 160),
          });
        }
      }
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      if (await hasSdk()) {
        // Optional init — UI probe showed init("prism_inference") returns null but is safe.
        try {
          await page.evaluate(async () => {
            const sdk = (window as any).SentinelSDK;
            if (sdk && typeof sdk.init === "function") {
              try {
                await sdk.init("prism_inference");
              } catch {}
            }
          });
        } catch {}
        log.info("SentinelSDK ready after inject", {
          waitedMs: Date.now() - t0,
          ...(await pageDiag()),
        });
        return true;
      }
      await page.waitForTimeout(250);
    }
    log.warn("SentinelSDK still missing after inject", {
      waitedMs: Date.now() - t0,
      ...(await pageDiag()),
    });
    return false;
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

  /**
   * Disk-leak guard (2026-11-10). Chrome runs with --disable-dev-shm-usage, so
   * the renderer's shared-memory segments are 2 MiB /tmp/.com.google.Chrome.*
   * files that are unlinked but stay open. The single long-lived api page
   * (Prism SPA + 60 s auth probes + 5 min sandbox provisions) piled them up at
   * ~10 MiB/min (1.1 GiB in 90 min). Closing the page ends that renderer and
   * frees them, so recycle it on a schedule, only while no turn is running.
   * PRISM_AGENT_RECYCLE_MS (default 30 min; 0 disables).
   */
  async recycleIfDue(): Promise<void> {
    const raw = Number(process.env["PRISM_AGENT_RECYCLE_MS"] ?? 1_800_000);
    const every = Number.isFinite(raw) ? raw : 1_800_000;
    if (every <= 0 || this.context === undefined) return;
    if (this.turnInFlight || this.recycling !== undefined) return;
    if (Date.now() - this.lastRecycleAt < Math.max(300_000, every)) return;
    this.recycling = (async () => {
      // Never swap the page under a provision.
      let release!: () => void;
      const prev = this.provisionLock;
      this.provisionLock = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        if (this.turnInFlight) return;
        const old = [...this.pages];
        if (this.apiPage !== undefined && !old.includes(this.apiPage)) old.push(this.apiPage);
        this.apiPage = undefined;
        this.pages = [];
        // Close first so Chrome cannot reuse the leaking renderer for the new page.
        for (const p of old) await p.close().catch(() => {});
        const page = await this.ensureApiPage();
        // ensureApiPage only fills slot 0; restore any extra concurrency slots.
        for (let i = 1; i < Math.max(1, this.cfg.concurrency); i++) {
          const extra = await this.context!.newPage();
          await this.navigateApi(extra);
          this.pages.push(extra);
        }
        log.info("recycled api page (frees renderer /tmp shm)", {
          closed: old.length,
          pages: this.pages.length,
          ok: !page.isClosed(),
        });
      } catch (err) {
        log.warn("api page recycle failed; will recreate on demand", {
          message: (err as Error).message,
        });
        this.apiPage = undefined;
      } finally {
        this.lastRecycleAt = Date.now();
        release();
      }
    })();
    try {
      await this.recycling;
    } finally {
      this.recycling = undefined;
    }
  }

  async stop(): Promise<void> {
    if (this.persistTimer !== undefined) clearInterval(this.persistTimer);
    this.persistTimer = undefined;
    await this.persistStorageNow("shutdown");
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
        const probe =
          pid && pid.length > 0 ? `/api/projects/${encodeURIComponent(pid)}` : "/api/projects";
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
    // Serialize provisions (idle refresh vs dead-sandbox retry).
    let release!: () => void;
    const prev = this.provisionLock;
    this.provisionLock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      if (!force && this.cachedSandbox !== undefined) return this.cachedSandbox;
      return await this.ensureSandboxLocked(force);
    } finally {
      release();
    }
  }

  private async ensureSandboxLocked(force: boolean): Promise<SandboxPublish | undefined> {
    const projectId = this.cfg.projectId;
    const page = await this.ensureApiPage();
    try {
      // Load SentinelSDK before minting sandboxes (same gate as chat starts).
      await this.ensureSentinelReady(page).catch(() => false);
      const healthzTimeoutMs = this.cfg.codexHealthzTimeoutMs;
      const result = await page.evaluate(
        async (args: {
          pid: string;
          healthzTimeoutMs: number;
        }): Promise<{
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
          healthzStatus: number;
          healthzMs: number;
          healthzOk: boolean;
        }> => {
          const pid = args.pid;
          const healthzTimeoutMs = args.healthzTimeoutMs;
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
            healthzStatus: 0,
            healthzMs: 0,
            healthzOk: false,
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
            // Sandbox mint also requires openai-sentinel-token (2026-09-20:
            // without it Prism returns 403 {"error":"Request verification failed"}).
            let sentinelHdr: Record<string, string> = {};
            try {
              const sdk: any = (window as any).SentinelSDK;
              if (sdk && typeof sdk.token === "function") {
                const tok = await sdk.token("prism_inference");
                const value = typeof tok === "string" ? tok : JSON.stringify(tok);
                if (value && value.length > 20) sentinelHdr["openai-sentinel-token"] = value;
              }
            } catch {}
            const res = await fetch("/api/backend/1/new", {
              method: "POST",
              credentials: "include",
              headers: sentinelHdr,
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
                const rtHeaders: Record<string, string> = {
                  "content-type": "application/json",
                  ...sentinelHdr,
                };
                const rt = await fetch(
                  `/api/projects/${encodeURIComponent(pid)}/sandbox/resources-token`,
                  {
                    method: "POST",
                    credentials: "include",
                    headers: rtHeaders,
                    body: JSON.stringify(rtBody),
                    signal: ctrl.signal,
                  },
                );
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
                    } else if (
                      status === "synced" &&
                      hasCurrent &&
                      (hasProvider || tokens?.hasSyncedYSweetProvider === undefined) &&
                      capsOk
                    ) {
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
            // Codex launch gate. Live Prism historically exposes
            // GET {sandboxUrl}codex/healthz (502 when Codex is down). Some
            // sandboxes 404 the route — treat 404/501 as "no probe" and fall
            // back to a settle delay rather than blocking forever (2.5.0
            // initially required 200 and left the worker never-ready).
            let healthzStatus = 0;
            let healthzMs = 0;
            let healthzOk = false;
            let healthzUnsupported = false;
            if (compiled && sandboxUrl) {
              const hzT0 = Date.now();
              const hzDeadline = hzT0 + healthzTimeoutMs;
              const paths = ["codex/healthz", "healthz", "v1/codex/healthz"];
              let pathIdx = 0;
              while (Date.now() < hzDeadline) {
                const path = paths[Math.min(pathIdx, paths.length - 1)]!;
                try {
                  const headerVariants: Record<string, string>[] = [];
                  if (tok) {
                    headerVariants.push({ authorization: "Bearer " + tok });
                    headerVariants.push({ "x-crixet-sandbox-token": tok });
                  } else {
                    headerVariants.push({});
                  }
                  let hzStatus = 0;
                  for (const headers of headerVariants) {
                    const hz = await fetch(sandboxUrl + path + "?prism_cache_bust=" + Date.now(), {
                      method: "GET",
                      credentials: "include",
                      headers,
                      signal: AbortSignal.timeout(8000),
                    });
                    hzStatus = hz.status;
                    await hz.text().catch(() => "");
                    if (hz.status === 200) break;
                  }
                  healthzStatus = hzStatus;
                  if (hzStatus === 200) {
                    healthzOk = true;
                    break;
                  }
                  // 401/404/501: probe auth or route missing — do not block readiness
                  // once sync is compiled (2026-09-20: healthz 401 with Bearer blocked claims).
                  if (hzStatus === 401 || hzStatus === 404 || hzStatus === 501) {
                    if (pathIdx < paths.length - 1) {
                      pathIdx += 1;
                      continue;
                    }
                    healthzUnsupported = true;
                    healthzOk = true;
                    break;
                  }
                  // 502/503/etc: Codex not ready yet; keep polling same path.
                } catch {
                  healthzStatus = 0;
                }
                await new Promise((r) => setTimeout(r, 750));
              }
              healthzMs = Date.now() - hzT0;
              // Settle: even when healthz 404s, give Codex a moment after sync.
              await new Promise((r) => setTimeout(r, healthzUnsupported ? 3000 : 1500));
            }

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
              healthzStatus,
              healthzMs,
              healthzOk,
            };
          } catch {
            return fail(0);
          } finally {
            clearTimeout(timer);
          }
        },
        { pid: projectId, healthzTimeoutMs },
      );
      if (!result.ok) {
        log.warn("sandbox acquisition failed", { status: result.status });
        return undefined;
      }
      if (!result.healthzOk) {
        log.warn("sandbox provisioned but codex/healthz never became ready", {
          healthzStatus: result.healthzStatus,
          healthzMs: result.healthzMs,
          syncReady: result.syncReady,
          compiled: result.compiled,
        });
        const partial = extractSandboxCredentials(result.json, this.cfg.prismOrigin);
        if (partial !== undefined) this.cachedSandbox = partial;
        return undefined;
      }
      const creds = extractSandboxCredentials(result.json, this.cfg.prismOrigin);
      if (creds === undefined) {
        log.warn("sandbox response missing url/token");
        return undefined;
      }
      this.cachedSandbox = creds;
      this.lastProvisionAt = Date.now();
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
        healthzStatus: result.healthzStatus,
        healthzMs: result.healthzMs,
        healthzOk: result.healthzOk,
      });
      return creds;
    } catch (err) {
      log.warn("sandbox provisioning threw", { message: (err as Error).message });
      return undefined;
    }
  }

  /**
   * UI attaches metadata.proxy_request_debug from a recent sandbox proxy call
   * (GET {sandboxUrl}logs with x-crixet-sandbox-token → 200). Fresh sandboxes
   * under the "limit AI use" banner sometimes return /logs 500 and then Codex
   * start 403s. Only attach debug when the probe is 200.
   */
  private async probeSandboxProxyDebug(
    creds: SandboxPublish,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      const page = await this.ensureApiPage();
      const result = await page.evaluate(
        async (args: { sandboxUrl: string; token: string; origin: string }) => {
          const bust = String(Math.floor(Math.random() * 1e16));
          const requestUrl = args.sandboxUrl + "logs?prism_cache_bust=" + bust;
          const preview = (tok: string) =>
            tok && tok.length >= 6 ? tok.slice(0, 4) + "***" + tok.slice(-2) : null;
          try {
            const res = await fetch(requestUrl, {
              method: "GET",
              credentials: "same-origin",
              headers: { "x-crixet-sandbox-token": args.token },
            });
            await res.text().catch(() => "");
            return {
              requestUrl,
              requestMethod: "GET",
              requestOrigin: args.origin,
              requestHeaderNames: ["x-crixet-sandbox-token"],
              hasAuthorizationHeader: false,
              authorizationHeaderPreview: null,
              hasSandboxTokenHeader: true,
              sandboxTokenHeaderPreview: preview(args.token),
              requestCredentials: "same-origin",
              responseStatus: res.status,
              responseStatusText: res.statusText || "",
              responseUrl: res.url || requestUrl,
              responseAt: new Date().toISOString(),
            };
          } catch (e) {
            return {
              requestUrl,
              requestMethod: "GET",
              requestOrigin: args.origin,
              requestHeaderNames: ["x-crixet-sandbox-token"],
              hasAuthorizationHeader: false,
              authorizationHeaderPreview: null,
              hasSandboxTokenHeader: true,
              sandboxTokenHeaderPreview: preview(args.token),
              requestCredentials: "same-origin",
              responseStatus: 0,
              responseStatusText: String(e).slice(0, 80),
              responseUrl: requestUrl,
              responseAt: new Date().toISOString(),
            };
          }
        },
        {
          sandboxUrl: creds.sandbox_url,
          token: creds.sandbox_token,
          origin: this.cfg.prismOrigin,
        },
      );
      return result;
    } catch (err) {
      log.warn("sandbox /logs probe threw", { message: (err as Error).message });
      return undefined;
    }
  }

  async runTurn(job: PrismJob, deadlineMs: number): Promise<WorkerResult> {
    if (this.recycling !== undefined) await this.recycling.catch(() => {});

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
    // UI never sends metadata.tool_mode (tool_mode stays on the job for pageTurn).
    delete metadata["tool_mode"];

    // UI userId is ChatGPT id (user.app_metadata.user_id / snapshot user_id), NOT
    // the Prism auth user UUID. document.cookie cannot see httpOnly session JWT.
    const uiUserId = await this.resolveUiUserId();
    if (uiUserId) {
      metadata["userId"] = uiUserId;
    } else {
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
                  if (typeof snap.user_id === "string" && snap.user_id)
                    return snap.user_id as string;
                }
              } catch {}
              try {
                const r = await fetch("/api/auth/session", { credentials: "include" });
                if (r.ok) {
                  const j = await r.json();
                  const app = j && j.user && j.user.app_metadata;
                  const appId = app && typeof app.user_id === "string" ? app.user_id : "";
                  if (appId) return appId;
                  const id = j && j.user && typeof j.user.id === "string" ? j.user.id : "";
                  return id;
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
    }

    // UI attaches proxy_request_debug only after a successful sandbox proxy call.
    if (this.cachedSandbox !== undefined) {
      let debug = await this.probeSandboxProxyDebug(this.cachedSandbox);
      if (!debug || debug["responseStatus"] !== 200) {
        log.warn("sandbox /logs probe not 200; re-provisioning once", {
          status: debug ? debug["responseStatus"] : null,
        });
        await this.ensureSandbox(true);
        applySandbox(metadata);
        if (this.cachedSandbox !== undefined) {
          debug = await this.probeSandboxProxyDebug(this.cachedSandbox);
        }
      }
      if (debug && debug["responseStatus"] === 200) {
        // UI sends proxy_request_debug as a JSON STRING (fresh capture 2026-09-19).
        metadata["proxy_request_debug"] = JSON.stringify(debug);
      } else {
        log.warn("sandbox /logs still not 200 after re-provision; Codex start may 403", {
          status: debug ? debug["responseStatus"] : null,
        });
      }
    }

    // Continuity wire shape (Prism bundle, 2026-09-18): the UI sends
    // `metadata.codex_listen_snapshot` as a JSON STRING of the previous
    // turn's `response.payload.codexListenSnapshot`, plus
    // `previousResponseId = payload.id` and the `cdx1_…` conversationId. An
    // object-valued snapshot is silently ignored upstream (verified live:
    // same conversation_id, zero memory).
    //
    // sandbox_token (bundle `tJ`/`tY`, 2026-09-18): the UI keeps the completed
    // snapshot INTACT in memory and only the sessionStorage fallback copy gets
    // `sandbox_token: null`, so a live follow-up ships whatever the payload
    // carried. Live payload snapshots carry NO token key at all (keys logged
    // below), so we forward the snapshot as-is and only fill a token when one
    // is absent and the snapshot points at the sandbox we hold.
    //
    // REAL continuity requirement (live, 2026-09-18 19:35Z): a `cdx1_…` id
    // that `response_with_tools_start` mints for `conversationId: null` is
    // NOT a backend conversation (`/api/codex/conversation-history` →
    // `backendConversationFound: false`, zero items), so resuming it restores
    // nothing — same id, `transcript_cursor: 0`, zero memory. The UI always
    // registers the conversation first (`createProjectConversation`) and
    // passes that id into the FIRST start. `createConversation()` below does
    // the same for fresh turns (see `register_conversation`).
    let conversationId: string | null = q.conversation_id ?? null;
    let registeredConversation = false;
    if (!conversationId && q.register_conversation !== false) {
      const created = await this.createConversation();
      if (created) {
        conversationId = created;
        registeredConversation = true;
      }
    }
    const rawSnapshot = q.listen_snapshot ?? metadata["codex_listen_snapshot"];
    let snapshotSummary: Record<string, unknown> | null = null;
    if (q.conversation_id && rawSnapshot !== undefined && rawSnapshot !== null) {
      let snapObj: Record<string, unknown> | undefined;
      if (typeof rawSnapshot === "string") {
        try {
          const parsed = JSON.parse(rawSnapshot) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            snapObj = parsed as Record<string, unknown>;
        } catch {
          /* keep the string as-is below */
        }
      } else if (typeof rawSnapshot === "object" && !Array.isArray(rawSnapshot)) {
        snapObj = rawSnapshot as Record<string, unknown>;
      }
      if (snapObj !== undefined) {
        const wire: Record<string, unknown> = { ...snapObj };
        const snapUrl =
          typeof wire["sandbox_url"] === "string" ? (wire["sandbox_url"] as string) : undefined;
        const hadToken =
          typeof wire["sandbox_token"] === "string" && (wire["sandbox_token"] as string).length > 0;
        let tokenSource: "snapshot" | "cached" | "none" = hadToken ? "snapshot" : "none";
        if (
          !hadToken &&
          this.cachedSandbox !== undefined &&
          (snapUrl === undefined || snapUrl === this.cachedSandbox.sandbox_url)
        ) {
          wire["sandbox_token"] = this.cachedSandbox.sandbox_token;
          if (snapUrl === undefined) wire["sandbox_url"] = this.cachedSandbox.sandbox_url;
          tokenSource = "cached";
        }
        metadata["codex_listen_snapshot"] = JSON.stringify(wire);
        snapshotSummary = {
          conversation_id: snapObj["conversation_id"] ?? null,
          codex_session_id:
            typeof snapObj["codex_session_id"] === "string"
              ? `${(snapObj["codex_session_id"] as string).slice(0, 8)}…`
              : null,
          last_turn_id: snapObj["last_turn_id"] ?? null,
          transcript_cursor: snapObj["transcript_cursor"] ?? null,
          keys: Object.keys(snapObj).sort(),
          sandbox_url_matches_cached:
            snapUrl === undefined ? null : snapUrl === this.cachedSandbox?.sandbox_url,
          token_source: tokenSource,
        };
      } else if (typeof rawSnapshot === "string") {
        metadata["codex_listen_snapshot"] = rawSnapshot;
      }
    } else {
      delete metadata["codex_listen_snapshot"];
    }

    // Fresh UI turns still send codex_listen_snapshot (JSON string) even with no
    // prior turn — seed a minimal snapshot matching Prism sessionStorage shape.
    if (typeof metadata["codex_listen_snapshot"] !== "string") {
      const uid =
        typeof metadata["userId"] === "string" ? (metadata["userId"] as string) : undefined;
      const proj =
        typeof metadata["projectId"] === "string"
          ? (metadata["projectId"] as string)
          : this.cfg.projectId;
      const sandUrl =
        typeof metadata["sandbox_url"] === "string"
          ? (metadata["sandbox_url"] as string)
          : this.cachedSandbox?.sandbox_url;
      let workspaceSessionId: string | null = null;
      if (typeof conversationId === "string" && conversationId.startsWith("cdx1_")) {
        workspaceSessionId = conversationId.slice("cdx1_".length);
      }
      const seed: Record<string, unknown> = {
        user_id: uid ?? null,
        project_id: proj ?? null,
        conversation_id: conversationId,
        sandbox_url: sandUrl ?? null,
        sandbox_token: null,
        workspace_session_id: workspaceSessionId,
        codex_session_id: null,
        last_turn_id: null,
        endpoint_identity: null,
        transcript_cursor: 0,
      };
      metadata["codex_listen_snapshot"] = JSON.stringify(seed);
      snapshotSummary = {
        seeded: true,
        conversation_id: conversationId,
        workspace_session_id: workspaceSessionId,
      };
    }

    // UI fresh body keys: input, metadata, conversationId — omit previousResponseId when absent.
    const body: Record<string, unknown> = {
      input: q.input ?? [],
      metadata,
      conversationId,
    };
    if (q.previous_response_id !== undefined && q.previous_response_id !== null) {
      body["previousResponseId"] = q.previous_response_id;
    }
    log.info("runTurn begin", {
      jobId: job.id,
      model: q.model,
      metaModel: metadata["model"],
      startPath: (job.prism_endpoints?.start || "").slice(0, 120),
      hasSandbox: metadata["sandbox_url"] != null && metadata["sandbox_token"] != null,
      metaKeys: Object.keys(metadata).slice(0, 20),
      inputItems: Array.isArray(q.input) ? q.input.length : 0,
      toolMode: q.tool_mode,
      conversationId,
      registeredConversation,
      previousResponseId: q.previous_response_id ?? null,
      hasListenSnapshot: typeof metadata["codex_listen_snapshot"] === "string",
      listenSnapshotBytes:
        typeof metadata["codex_listen_snapshot"] === "string"
          ? (metadata["codex_listen_snapshot"] as string).length
          : 0,
      snapshot: snapshotSummary,
    });
    const runOnce = async (turnDeadline: number): Promise<WorkerResult> => {
      const sentinelOk = await this.ensureSentinelReady(page);
      if (!sentinelOk) {
        log.warn(
          "SentinelSDK unavailable; refusing turn (would 403 without openai-sentinel-token)",
          {
            jobId: job.id,
          },
        );
        return {
          ok: false,
          error: {
            message:
              "Prism SentinelSDK failed to load in headless page; cannot mint openai-sentinel-token",
            type: "worker_error",
            code: "prism_sentinel_missing",
            status: 502,
          },
        };
      }
      const turnP = page.evaluate(pageTurn, {
        endpoints: job.prism_endpoints,
        body,
        deadlineMs: turnDeadline,
        clientToolPrefix: CLIENT_TOOL_PREFIX,
        toolMode: q.tool_mode,
        payloadLimitBytes: this.cfg.payloadLimitBytes,
      }) as Promise<WorkerResult>;
      const capP = new Promise<WorkerResult>((resolve) =>
        setTimeout(
          () =>
            resolve({
              ok: false,
              error: {
                message: "headless turn hard-capped at " + Math.round(turnDeadline / 1000) + "s",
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
      const turnDeadline = Math.min(deadlineMs, this.cfg.turnCapMs);
      let last = await runOnce(turnDeadline);
      if (last.ok || !isDeadSandboxError(last)) return last;
      // Codex launch / healthz 5xx: re-provision + retry up to 3 times with backoff.
      const REPROVISION_CAP_MS = 60_000;
      const RETRY_TURN_CAP_MS = 90_000;
      const MAX_SANDBOX_RETRIES = 3;
      const BACKOFFS_MS = [2_000, 5_000, 12_000];
      for (let attempt = 1; attempt <= MAX_SANDBOX_RETRIES; attempt++) {
        const remaining = deadlineMs - (Date.now() - startedAt);
        if (remaining < REPROVISION_CAP_MS + 20_000) return last;
        const backoff = BACKOFFS_MS[Math.min(attempt - 1, BACKOFFS_MS.length - 1)]!;
        log.warn("sandbox appears dead; re-provisioning and retrying turn", {
          jobId: job.id,
          code: last.error.code,
          attempt,
          backoffMs: backoff,
        });
        await new Promise((r) => setTimeout(r, backoff));
        const reprovisionT0 = Date.now();
        const fresh = await Promise.race([
          this.ensureSandbox(true),
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), REPROVISION_CAP_MS),
          ),
        ]);
        if (fresh === undefined) {
          log.warn("sandbox re-provision did not complete in time", {
            jobId: job.id,
            attempt,
            waitedMs: Date.now() - reprovisionT0,
          });
          continue;
        }
        applySandbox(metadata);
        const retryBudget = Math.min(deadlineMs - (Date.now() - startedAt), RETRY_TURN_CAP_MS);
        if (retryBudget < 15_000) return last;
        const next = await runOnce(retryBudget);
        log.info("sandbox retry result", {
          jobId: job.id,
          attempt,
          ok: next.ok,
          code: next.ok ? null : next.error.code,
          reprovisionMs: Date.now() - reprovisionT0,
        });
        if (next.ok) return next;
        if (next.error.code === "deadline_exceeded") return last;
        last = next;
        if (!isDeadSandboxError(next)) return next;
      }
      return last;
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      log.warn("runTurn evaluate threw; recreating api page", { message });
      this.apiPage = undefined;
      await this.ensureApiPage().catch(() => {});
      return {
        ok: false,
        error: {
          message: `headless turn failed: ${message}`,
          type: "worker_error",
          code: "worker_error",
          status: 502,
        },
      };
    } finally {
      this.turnInFlight = false;
    }
  }
}
