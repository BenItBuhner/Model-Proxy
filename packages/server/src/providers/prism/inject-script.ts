/**
 * In-page worker for a signed-in https://prism.openai.com tab.
 *
 * Served verbatim at `GET /prism/worker/prism-inject.js`. Kept as a string
 * constant so it ships inside the bundled/compiled server without asset
 * plumbing. The script deliberately avoids template literals so it can live
 * inside `String.raw`.
 *
 * Contract with the server (all under `/prism/worker/*`, bearer-authenticated):
 *   GET  next?wait_ms=&worker_id=     -> 200 {job} | 204
 *   POST complete {id, worker_id, result}
 *   POST heartbeat {worker_id, active_job_ids, ...} -> {cancelled_job_ids}
 *   POST sandbox {sandbox_url, sandbox_token}
 *
 * `__MODEL_PROXY_BASE__` is replaced with the serving origin at request time.
 */

export const PRISM_INJECT_SCRIPT_VERSION = "1.0.0";

export const PRISM_INJECT_SCRIPT = String.raw`/**
 * Model-Proxy Prism worker (run ON https://prism.openai.com, signed in).
 *
 * Configure before loading (token = PRISM_WORKER_TOKEN or an owner API key):
 *   window.__MODEL_PROXY_PRISM = { token: '...', base: 'http://127.0.0.1:9876', concurrency: 2 };
 * then load this file, e.g.
 *   document.head.appendChild(Object.assign(document.createElement('script'),
 *     { src: 'http://127.0.0.1:9876/prism/worker/prism-inject.js' }));
 * Allow "local network access" when Chrome prompts.
 */
(function () {
  'use strict';
  var VERSION = '__MODEL_PROXY_INJECT_VERSION__';
  var DEFAULT_BASE = '__MODEL_PROXY_BASE__';
  var STORAGE_KEY = 'model_proxy_prism_worker';
  var WAIT_MS = 25000;
  var HEARTBEAT_MS = 10000;
  var POLL_STATUS_MS = 1000;
  var START_HANG_MS = 30000;
  var STATUS_POLL_MAX = 3000;
  var MAX_RECONNECT_RETRIES = 2;
  var DEFAULT_JOB_DEADLINE_MS = 120000;
  var CLIENT_TOOL_PREFIX = '__client_tool__';

  function LOG() { console.log.apply(console, ['[model-proxy-prism-worker]'].concat([].slice.call(arguments))); }
  function WARN() { console.warn.apply(console, ['[model-proxy-prism-worker]'].concat([].slice.call(arguments))); }

  if (window.__modelProxyPrismWorker) {
    LOG('already running (version ' + window.__modelProxyPrismWorker.version + ')');
    return;
  }

  // ---- configuration --------------------------------------------------
  function scriptOrigin() {
    try {
      var s = document.currentScript;
      if (s && s.src) return new URL(s.src).origin;
    } catch (_) { /* ignore */ }
    return '';
  }

  function loadConfig() {
    var cfg = {};
    try {
      var stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored) {
        var parsed = JSON.parse(stored);
        if (parsed && typeof parsed === 'object') cfg = parsed;
      }
    } catch (_) { /* ignore */ }
    var g = window.__MODEL_PROXY_PRISM;
    if (g && typeof g === 'object') {
      for (var k in g) if (Object.prototype.hasOwnProperty.call(g, k)) cfg[k] = g[k];
    }
    var base = cfg.base || scriptOrigin() || (DEFAULT_BASE.indexOf('__MODEL_PROXY') === 0 ? 'http://127.0.0.1:9876' : DEFAULT_BASE);
    cfg.base = String(base).replace(/\/+$/, '');
    cfg.token = typeof cfg.token === 'string' ? cfg.token.trim() : '';
    var conc = parseInt(cfg.concurrency, 10);
    cfg.concurrency = Math.max(1, Math.min(4, isFinite(conc) && conc > 0 ? conc : 2));
    if (g && g.remember === true) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ base: cfg.base, token: cfg.token, concurrency: cfg.concurrency }));
      } catch (_) { /* ignore */ }
    }
    return cfg;
  }

  var CONFIG = loadConfig();
  var WORKER_ID = 'w_' + Math.random().toString(16).slice(2, 10);
  if (!CONFIG.token) {
    WARN('no token configured; set window.__MODEL_PROXY_PRISM = { token: "<PRISM_WORKER_TOKEN or owner key>" } before loading (continuing in case auth is disabled)');
  }
  if (String(location.origin || '').indexOf('prism.openai.com') === -1) {
    WARN('this worker must run on prism.openai.com so Prism requests carry your session cookies');
  }

  // ---- live sandbox capture (memory only) ------------------------------
  var cachedSandboxUrl = '';
  var cachedSandboxToken = '';

  function hasCachedSandbox() { return !!(cachedSandboxUrl && cachedSandboxToken); }

  function cacheSandbox(url, token, source) {
    var u = typeof url === 'string' ? url.trim() : '';
    var t = typeof token === 'string' ? token.trim() : '';
    if (!u && !t) return false;
    var changed = false;
    if (u && u !== cachedSandboxUrl) { cachedSandboxUrl = u; changed = true; }
    if (t && t !== cachedSandboxToken) { cachedSandboxToken = t; changed = true; }
    if (changed) LOG('sandbox credentials cached from ' + (source || 'unknown') + ' (url_len=' + cachedSandboxUrl.length + ', token_set=' + !!cachedSandboxToken + ')');
    return changed;
  }

  function tryExtractSandbox(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var meta = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : obj;
    var url = meta.sandbox_url || meta.sandboxUrl || '';
    var token = meta.sandbox_token || meta.sandboxToken || '';
    if (url || token) return { url: String(url || ''), token: String(token || '') };
    return null;
  }

  function bootstrapSandboxFromStorage() {
    if (hasCachedSandbox()) return;
    var stores = [];
    try { stores.push(window.sessionStorage); } catch (_) { /* ignore */ }
    try { stores.push(window.localStorage); } catch (_) { /* ignore */ }
    for (var i = 0; i < stores.length; i++) {
      var store = stores[i];
      if (!store) continue;
      var keys = [];
      try { keys = Object.keys(store); } catch (_) { continue; }
      for (var j = 0; j < keys.length; j++) {
        if (!/sandbox/i.test(String(keys[j]))) continue;
        var raw = null;
        try { raw = store.getItem(keys[j]); } catch (_) { continue; }
        if (!raw) continue;
        try {
          var parsed = JSON.parse(raw);
          var hit = tryExtractSandbox(parsed);
          if (hit && cacheSandbox(hit.url, hit.token, 'storage')) return;
          if (parsed && typeof parsed === 'object') {
            var values = Object.keys(parsed).map(function (key) { return parsed[key]; });
            for (var v = 0; v < values.length; v++) {
              var h2 = tryExtractSandbox(values[v]);
              if (h2 && cacheSandbox(h2.url, h2.token, 'storage')) return;
            }
          }
        } catch (_) { /* ignore */ }
      }
    }
  }

  function postSandboxToProxy() {
    if (!hasCachedSandbox()) return;
    proxyFetch('/prism/worker/sandbox', {
      method: 'POST',
      body: JSON.stringify({ worker_id: WORKER_ID, sandbox_url: cachedSandboxUrl, sandbox_token: cachedSandboxToken })
    }).catch(function () { /* ignore */ });
  }

  function installFetchHookOnce() {
    if (window.__modelProxyPrismFetchHook) return;
    window.__modelProxyPrismFetchHook = true;
    var origFetch = window.fetch.bind(window);
    window.fetch = function modelProxyPrismFetch(input, init) {
      try {
        var url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
        if (url.indexOf('response_with_tools_start') !== -1) {
          var handle = function (text) {
            try {
              var hit = tryExtractSandbox(JSON.parse(text));
              if (hit && cacheSandbox(hit.url, hit.token, 'ui-fetch')) postSandboxToProxy();
            } catch (_) { /* ignore */ }
          };
          if (init && typeof init.body === 'string') handle(init.body);
          else if (input && typeof input === 'object' && typeof input.clone === 'function') {
            input.clone().text().then(handle).catch(function () { /* ignore */ });
          }
        }
      } catch (_) { /* never break page fetch */ }
      return origFetch(input, init);
    };
    LOG('fetch hook installed (captures sandbox credentials from UI traffic)');
  }

  function mergeSandboxIntoMetadata(meta) {
    var m = meta && typeof meta === 'object' ? meta : {};
    if (cachedSandboxUrl) m.sandbox_url = cachedSandboxUrl;
    if (cachedSandboxToken) m.sandbox_token = cachedSandboxToken;
    return m;
  }

  function detectProjectId() {
    try {
      var m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(location.pathname);
      if (m) return m[1];
    } catch (_) { /* ignore */ }
    return '';
  }

  // ---- Model-Proxy transport ------------------------------------------
  function proxyFetch(path, opts) {
    var headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (CONFIG.token) headers.Authorization = 'Bearer ' + CONFIG.token;
    var init = { credentials: 'omit', cache: 'no-store', headers: headers };
    if (opts) for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) init[k] = opts[k];
    return fetch(CONFIG.base + path, init);
  }

  var activeJobs = {}; // id -> { ac, requestId, conversationId, turnState, endpoints }

  function activeJobIds() { return Object.keys(activeJobs); }

  function heartbeat() {
    return proxyFetch('/prism/worker/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        worker_id: WORKER_ID,
        worker_kind: 'inject',
        version: VERSION,
        active_job_ids: activeJobIds(),
        concurrency: CONFIG.concurrency,
        sandbox_cached: hasCachedSandbox(),
        sandbox_ready: hasCachedSandbox(),
        signed_in: String(location.origin || '').indexOf('prism.openai.com') !== -1,
        project_id_detected: !!detectProjectId()
      })
    }).then(function (res) {
      if (res.status === 401) { WARN('heartbeat rejected (401): check the worker token'); return; }
      if (!res.ok) return;
      return res.json().then(function (data) {
        var ids = data && Array.isArray(data.cancelled_job_ids) ? data.cancelled_job_ids : [];
        for (var i = 0; i < ids.length; i++) cancelActiveJob(ids[i], 'cancelled by Model-Proxy');
      });
    }).catch(function (e) { WARN('heartbeat failed', e && e.message); });
  }

  function cancelActiveJob(id, why) {
    var entry = activeJobs[id];
    if (!entry) return;
    LOG('aborting job ' + id + ': ' + why);
    try { entry.ac.abort(); } catch (_) { /* ignore */ }
  }

  // ---- Prism transport -------------------------------------------------
  function prismPost(url, payload, signal) {
    return fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: signal
    }).then(function (res) {
      return res.text().then(function (text) {
        var json = {};
        try { json = text ? JSON.parse(text) : {}; } catch (_) { json = { raw: text }; }
        return { ok: res.ok, status: res.status, json: json };
      });
    });
  }

  function prismStop(entry) {
    if (!entry || !entry.requestId || !entry.endpoints || !entry.endpoints.stop) return Promise.resolve();
    var ac = new AbortController();
    setTimeout(function () { try { ac.abort(); } catch (_) { /* ignore */ } }, 5000);
    return prismPost(entry.endpoints.stop, {
      request_id: entry.requestId,
      conversation_id: entry.conversationId || null,
      turn_state: entry.turnState
    }, ac.signal).then(function () { /* ignore */ }, function () { /* ignore */ });
  }

  function looksReconnecting(x) {
    try { return JSON.stringify(x).indexOf('sandbox_reconnecting') !== -1; } catch (_) { return false; }
  }

  function isAbortError(err) {
    return !!(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || err))));
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---- carrier detection (server does the strict parsing) -------------
  function argsHaveCarrier(args) {
    if (typeof args === 'string') {
      var trimmed = args.trim();
      if (trimmed.indexOf(CLIENT_TOOL_PREFIX) === 0) return true;
      try { args = JSON.parse(trimmed); } catch (_) { return false; }
    }
    if (!args || typeof args !== 'object') return false;
    return typeof args.cmd === 'string' && args.cmd.trim().indexOf(CLIENT_TOOL_PREFIX) === 0;
  }

  function outputItems(env) {
    var r = (env && env.response) || env || {};
    if (Array.isArray(r.output)) return r.output;
    if (r.payload && Array.isArray(r.payload.output)) return r.payload.output;
    if (r.response && Array.isArray(r.response.output)) return r.response.output;
    return [];
  }

  function progressToolCalls(env) {
    var r = (env && env.response) || env || {};
    var progress = r.codex_live_progress || (env && env.codex_live_progress);
    if (!progress || typeof progress !== 'object') return [];
    var raw = progress.toolCalls || progress.tool_calls || [];
    return Array.isArray(raw) ? raw : [];
  }

  /** Native exec_command items whose args are __client_tool__ carriers. */
  function carrierCalls(env) {
    var out = [];
    var seen = {};
    var consider = function (item, idField) {
      if (!item || typeof item !== 'object') return;
      var args = item.arguments != null ? item.arguments : item.arguments_preview;
      if (!argsHaveCarrier(args)) return;
      var id = item[idField] || item.id || ('call_' + Math.random().toString(16).slice(2));
      if (seen[id]) return;
      seen[id] = true;
      out.push({
        type: 'function_call',
        call_id: id,
        name: item.name || 'exec_command',
        arguments: typeof args === 'string' ? args : JSON.stringify(args || {})
      });
    };
    var items = outputItems(env);
    for (var i = 0; i < items.length; i++) if (items[i] && items[i].type === 'function_call') consider(items[i], 'call_id');
    var progress = progressToolCalls(env);
    for (var j = 0; j < progress.length; j++) consider(progress[j], 'call_id');
    return out;
  }

  function earlyCarrierEnvelope(env, carriers) {
    return {
      status: 'completed',
      request_id: env && env.request_id,
      conversation_id: env && env.conversation_id,
      response: { output: carriers },
      worker: { early_carrier: true, version: VERSION }
    };
  }

  function workerError(message, code, status) {
    return { ok: false, error: { message: message, type: code, code: code, status: status } };
  }

  // ---- job fulfilment --------------------------------------------------
  function fulfillJob(job) {
    var q = job.request || {};
    var e = job.prism_endpoints || {};
    var meta = mergeSandboxIntoMetadata(Object.assign({}, q.metadata || {}));
    if (!meta.projectId) {
      var detected = detectProjectId();
      if (detected) meta.projectId = detected;
      else WARN('metadata.projectId is empty and no project id found in the URL; open a Prism project page');
    }
    var body = {
      input: q.input || [],
      previousResponseId: q.previous_response_id != null ? q.previous_response_id : null,
      metadata: meta,
      conversationId: q.conversation_id != null ? q.conversation_id : null
    };
    var wallMs = typeof job.deadline_ms === 'number' && job.deadline_ms > 0 ? job.deadline_ms : DEFAULT_JOB_DEADLINE_MS;
    var deadlineAt = Date.now() + wallMs;
    var ac = new AbortController();
    var entry = { ac: ac, requestId: null, conversationId: null, turnState: null, endpoints: e };
    activeJobs[job.id] = entry;
    var deadlineTimer = setTimeout(function () { try { ac.abort(); } catch (_) { /* ignore */ } }, wallMs);
    var remaining = function () { return Math.max(0, deadlineAt - Date.now()); };
    var pastDeadline = function () { return Date.now() >= deadlineAt || ac.signal.aborted; };
    var abortedResult = function (what) {
      return prismStop(entry).then(function () {
        return Date.now() >= deadlineAt
          ? workerError('Worker job deadline exceeded (' + what + ')', 'deadline_exceeded', 504)
          : workerError('Job cancelled (' + what + ')', 'cancelled', 499);
      });
    };

    var run = async function () {
      var reconnectTries = 0;
      var n = 0;
      while (!pastDeadline()) {
        n++;
        var startAc = new AbortController();
        var onJobAbort = function () { try { startAc.abort(); } catch (_) { /* ignore */ } };
        ac.signal.addEventListener('abort', onJobAbort);
        var startHangTimer = setTimeout(onJobAbort, Math.min(START_HANG_MS, remaining()));
        var sr;
        try {
          sr = await prismPost(e.start, body, startAc.signal);
        } catch (err) {
          if (pastDeadline()) return abortedResult('start aborted');
          if (isAbortError(err)) { await sleep(Math.min(1000, remaining())); continue; }
          await sleep(Math.min(5000, 1000 + n * 500));
          continue;
        } finally {
          clearTimeout(startHangTimer);
          ac.signal.removeEventListener('abort', onJobAbort);
        }
        var start = sr.json || {};
        if (!sr.ok) {
          if (sr.status === 401 || sr.status === 403) {
            return workerError('Prism start HTTP ' + sr.status + ' (session expired or unauthorized)', 'prism_session_expired', sr.status);
          }
          if (sr.status === 503 || looksReconnecting(start)) {
            reconnectTries++;
            if (pastDeadline() || reconnectTries > MAX_RECONNECT_RETRIES) {
              return workerError('sandbox_reconnecting', 'sandbox_reconnecting', 503);
            }
            await sleep(Math.min(5000, 1000 + n * 500));
            continue;
          }
          return workerError('Prism start HTTP ' + sr.status, 'prism_http_error', sr.status);
        }
        entry.requestId = start.request_id || null;
        entry.conversationId = start.conversation_id || null;
        entry.turnState = start.turn_state;
        if (looksReconnecting(start)) {
          reconnectTries++;
          if (pastDeadline() || reconnectTries > MAX_RECONNECT_RETRIES) {
            return workerError('sandbox_reconnecting', 'sandbox_reconnecting', 503);
          }
          await sleep(Math.min(5000, 1000 + n * 500));
          continue;
        }
        var early = carrierCalls(start);
        if (early.length) {
          LOG('client tool carrier on start; completing early (' + early.length + ')');
          prismStop(entry);
          return { ok: true, envelope: earlyCarrierEnvelope(start, early) };
        }
        if (start.status === 'completed') return { ok: true, envelope: start };
        if (start.status !== 'started' && start.status !== 'pending') {
          return workerError('Unexpected Prism start status: ' + start.status, 'prism_bad_status', 502);
        }
        for (var i = 0; i < STATUS_POLL_MAX && !pastDeadline(); i++) {
          var waitMs = Math.min(POLL_STATUS_MS, remaining());
          if (waitMs <= 0) break;
          await sleep(waitMs);
          if (pastDeadline()) break;
          var s;
          try {
            var pr = await prismPost(e.status, { request_id: entry.requestId, turn_state: entry.turnState }, ac.signal);
            s = pr.json || {};
            if (!pr.ok) {
              if (pr.status === 401 || pr.status === 403) {
                return workerError('Prism status HTTP ' + pr.status, 'prism_session_expired', pr.status);
              }
              if (pr.status === 503 || looksReconnecting(s)) {
                return workerError('sandbox_reconnecting', 'sandbox_reconnecting', 503);
              }
              continue; // transient; poll again
            }
          } catch (err) {
            if (isAbortError(err) || pastDeadline()) return abortedResult('status aborted');
            continue;
          }
          if (looksReconnecting(s)) return workerError('sandbox_reconnecting', 'sandbox_reconnecting', 503);
          if (s.turn_state !== undefined) entry.turnState = s.turn_state;
          var carriers = carrierCalls(s);
          if (carriers.length) {
            LOG('client tool carrier while pending; completing early (' + carriers.length + ')');
            prismStop(entry);
            return { ok: true, envelope: earlyCarrierEnvelope(s, carriers) };
          }
          if (s.status === 'completed') return { ok: true, envelope: s };
          if (s.status !== 'pending' && s.status !== 'started') {
            return workerError('Unexpected Prism status: ' + s.status, 'prism_bad_status', 502);
          }
        }
        return abortedResult('poll budget exhausted');
      }
      return abortedResult('job wall time');
    };

    return run().catch(function (err) {
      if (isAbortError(err)) return abortedResult('aborted');
      return workerError('fulfillJob error: ' + (err && err.message ? err.message : String(err)), 'worker_error', 502);
    }).then(function (result) {
      clearTimeout(deadlineTimer);
      delete activeJobs[job.id];
      return result;
    });
  }

  function complete(id, result) {
    return proxyFetch('/prism/worker/complete', {
      method: 'POST',
      body: JSON.stringify({ id: id, worker_id: WORKER_ID, result: result })
    }).then(function (res) {
      if (!res.ok) return res.text().then(function (t) { WARN('complete failed', res.status, t.slice(0, 200)); });
    }).catch(function (e) { WARN('complete threw', e && e.message); });
  }

  function nextJob() {
    return proxyFetch('/prism/worker/next?wait_ms=' + WAIT_MS + '&worker_id=' + encodeURIComponent(WORKER_ID), { method: 'GET' })
      .then(function (res) {
        if (res.status === 204) return null;
        if (res.status === 401) { WARN('next rejected (401): check the worker token'); return sleep(5000).then(function () { return null; }); }
        if (!res.ok) { WARN('next failed', res.status); return sleep(2000).then(function () { return null; }); }
        return res.json().then(function (data) { return data && data.job ? data.job : null; });
      });
  }

  async function loop(slot) {
    for (;;) {
      try {
        var job = await nextJob();
        if (!job || !job.id) { await sleep(250); continue; }
        LOG('slot ' + slot + ' claimed job ' + job.id + ' attempt=' + (job.attempt || 1) + ' deadline_ms=' + job.deadline_ms + ' tool_mode=' + (job.request && job.request.tool_mode));
        var result = await fulfillJob(job);
        await complete(job.id, result);
        LOG('slot ' + slot + ' completed job ' + job.id + ' ' + (result && result.ok === false ? 'error:' + (result.error && result.error.code) : 'ok'));
      } catch (e) {
        WARN('loop error', e && e.message);
        await sleep(2000);
      }
    }
  }

  installFetchHookOnce();
  bootstrapSandboxFromStorage();
  if (hasCachedSandbox()) postSandboxToProxy();

  window.__modelProxyPrismWorker = {
    version: VERSION,
    workerId: WORKER_ID,
    base: CONFIG.base,
    activeJobIds: activeJobIds,
    hasCachedSandbox: hasCachedSandbox
  };

  LOG('started version=' + VERSION + ' worker_id=' + WORKER_ID + ' base=' + CONFIG.base + ' concurrency=' + CONFIG.concurrency + ' sandbox_cached=' + hasCachedSandbox() + ' project=' + (detectProjectId() ? 'detected' : 'none'));
  heartbeat();
  setInterval(heartbeat, HEARTBEAT_MS);
  for (var slot = 1; slot <= CONFIG.concurrency; slot++) loop(slot);
})();
`;

/** Bake the serving origin into the script so the worker knows where to call back. */
export function renderPrismInjectScript(baseUrl: string): string {
  return PRISM_INJECT_SCRIPT.replace("__MODEL_PROXY_BASE__", baseUrl.replace(/\/+$/, "")).replace(
    "__MODEL_PROXY_INJECT_VERSION__",
    PRISM_INJECT_SCRIPT_VERSION,
  );
}
