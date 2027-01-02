import { randomUUID } from "node:crypto";

import type { ServerWebSocket } from "bun";

import { createLogger } from "../../observability/logger.ts";
import { ConfigNotFoundError, modelConfigLoader } from "../../config/model-loader.ts";
import { privacyConfigLoader } from "../../privacy/config.ts";
import type { PrivacyContext } from "../../privacy/context.ts";
import { createPrivacyContext } from "../../privacy/integration.ts";
import { boundInteractionId, principalFromLiveRequest } from "../../live/gemini-live-auth.ts";
import {
  classifyQuotaEvent,
  commitLiveSlot,
  exhaustLiveSlot,
  normalizeLiveModel,
  refundLiveSlot,
  reserveLiveSlot,
  type ExhaustKind,
  type LiveModelId,
  type ReservedSlot,
} from "../../live/gemini-live-quota.ts";
import {
  endLiveSession,
  getLiveSession,
  noteLiveConnection,
  principalOwnerId,
  registerLiveSession,
  sessionOwnedBy,
  touchLiveSession,
} from "../../live/gemini-live-sessions.ts";
import {
  BIDI_WS_PATH,
  LIVE_INTERACTIONS_WS_PATH,
  forceStoreFalse,
  geminiWebSocketOrigin,
} from "../../live/gemini-live-upstream.ts";
import { AccessDeniedError, assertCanUseLogicalModel } from "../../policy/access-control.ts";
import type { Principal } from "../../storage/identity-store.ts";

const log = createLogger("routes.gemini-live-ws");

export type GeminiLiveKind = "interactions" | "bidi";

export interface GeminiLiveSocketData {
  request: Request;
  principal?: Principal;
  geminiLive?: GeminiLiveKind;
}

type Frame = string | Uint8Array;

interface RelayState {
  client: ServerWebSocket<GeminiLiveSocketData>;
  kind: GeminiLiveKind;
  principal: Principal;
  phase: "idle" | "connecting" | "open" | "closed";
  generation: number;
  upstream: WebSocket | undefined;
  queue: Frame[];
  slot: ReservedSlot | undefined;
  slotOpen: boolean;
  sessionId: string | undefined;
  attached: boolean;
  allowRotate: boolean;
  established: boolean;
  reconnectAdvised: boolean;
  rotating: boolean;
  sentInitial: boolean;
  initialText: string | undefined;
  model: LiveModelId | undefined;
  tried: Set<string>;
  pinnedKey: { envVar: string; key: string } | undefined;
  privacy: PrivacyContext | undefined;
}

const relays = new WeakMap<ServerWebSocket<GeminiLiveSocketData>, RelayState>();

export function isGeminiLiveWsPath(pathname: string): boolean {
  return pathname === LIVE_INTERACTIONS_WS_PATH || pathname === BIDI_WS_PATH;
}

export function geminiLiveWsKind(pathname: string): GeminiLiveKind | undefined {
  if (pathname === LIVE_INTERACTIONS_WS_PATH) return "interactions";
  if (pathname === BIDI_WS_PATH) return "bidi";
  return undefined;
}

export function geminiLiveWsAuth(req: Request): Principal | undefined {
  return principalFromLiveRequest(req);
}

function isClosed(state: RelayState): boolean {
  return state.phase === "closed";
}

function asText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return Buffer.from(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return String(data);
}

function asFrame(data: string | Buffer | Uint8Array): Frame {
  if (typeof data === "string") return data;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function sendFrame(ws: { send: (data: string | Uint8Array) => unknown }, frame: Frame): void {
  try {
    ws.send(frame);
  } catch {
    // socket already closed
  }
}

function failClient(state: RelayState, status: number, message: string, statusName: string): void {
  if (state.phase === "closed") return;
  sendFrame(state.client, JSON.stringify({ error: { code: status, message, status: statusName } }));
  state.phase = "closed";
  try {
    state.client.close(status === 1011 ? 1011 : 1008, statusName.slice(0, 120));
  } catch {
    // already closed
  }
}

function assertModelAccess(model: LiveModelId, principal: Principal): string | undefined {
  try {
    modelConfigLoader.loadConfig(model);
  } catch (err) {
    if (err instanceof ConfigNotFoundError) return `Model '${model}' is not configured`;
    throw err;
  }
  try {
    assertCanUseLogicalModel(principal, model);
  } catch (err) {
    if (err instanceof AccessDeniedError) return `Access denied for model '${model}'`;
    throw err;
  }
  return undefined;
}

function liveMediaBlocked(model: LiveModelId): boolean {
  try {
    const modelConfig = modelConfigLoader.loadConfig(model);
    const policy = privacyConfigLoader.resolveForModel(modelConfig.privacy);
    return policy.mode === "enforce" && (policy.audio === "block" || policy.images === "block");
  } catch {
    return false;
  }
}

function attachPrivacy(state: RelayState, model: LiveModelId): void {
  try {
    const modelConfig = modelConfigLoader.loadConfig(model);
    const request = state.client.data.request;
    const headerMode =
      request.headers.get("x-privacy-mode") ??
      request.headers.get("x-model-proxy-privacy-mode") ??
      undefined;
    const sessionSeed =
      request.headers.get("x-privacy-session") ??
      request.headers.get("x-session-id") ??
      request.headers.get("x-conversation-id") ??
      undefined;
    state.privacy = createPrivacyContext({
      requestId: randomUUID(),
      model,
      modelConfig,
      requestDict: {},
      ...(headerMode !== undefined ? { headerMode } : {}),
      principalId: principalOwnerId(state.principal),
      ...(sessionSeed !== undefined ? { sessionSeed } : {}),
      register: false,
    });
  } catch {
    state.privacy = undefined;
  }
}

function isLiveTextKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower === "text" ||
    lower.includes("transcript") ||
    lower === "systeminstruction" ||
    lower === "system_instruction"
  );
}

function sanitizeLiveValue(
  value: unknown,
  privacy: PrivacyContext,
  direction: "inbound" | "outbound",
  fieldPath: string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      sanitizeLiveValue(item, privacy, direction, `${fieldPath}[${index}]`),
    );
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${fieldPath}.${key}`;
      if (typeof child === "string" && isLiveTextKey(key)) {
        out[key] = privacy.sanitizeText(child, { direction, fieldPath: childPath }).text;
      } else {
        out[key] = sanitizeLiveValue(child, privacy, direction, childPath);
      }
    }
    return out;
  }
  return value;
}

function blockedOf(privacy: PrivacyContext): PrivacyContext["blocked"] {
  return privacy.blocked;
}

function sanitizeLiveFrame(
  state: RelayState,
  text: string,
  direction: "inbound" | "outbound",
): string | undefined {
  const privacy = state.privacy;
  if (privacy === undefined || privacy.isOff) return text;
  const before = blockedOf(privacy);
  if (before !== undefined) {
    failClient(state, 403, before.message, "PERMISSION_DENIED");
    return undefined;
  }
  const record = eventRecord(text);
  if (record === undefined) return text;
  const sanitized = sanitizeLiveValue(record, privacy, direction, "live") as Record<
    string,
    unknown
  >;
  const after = blockedOf(privacy);
  if (after !== undefined) {
    failClient(state, 403, after.message, "PERMISSION_DENIED");
    return undefined;
  }
  return JSON.stringify(sanitized);
}

function eventRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function eventType(record: Record<string, unknown>): string {
  const value = record["event_type"] ?? record["type"];
  return typeof value === "string" ? value : "";
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function createdInteractionId(record: Record<string, unknown>): string | undefined {
  const direct = stringField(record, "interaction_id") ?? stringField(record, "id");
  if (direct !== undefined) return direct;
  const nested = record["interaction"];
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    return stringField(nested as Record<string, unknown>, "id");
  }
  return undefined;
}

function connectInteractionId(record: Record<string, unknown>): string | undefined {
  const direct =
    stringField(record, "id") ??
    stringField(record, "interaction_id") ??
    stringField(record, "interactionId");
  if (direct !== undefined) return direct;
  const nested = record["interaction"];
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    return stringField(nested as Record<string, unknown>, "id");
  }
  return undefined;
}

export function onGeminiLiveOpen(ws: ServerWebSocket<GeminiLiveSocketData>): void {
  const kind = ws.data.geminiLive;
  const principal = ws.data.principal;
  if (kind === undefined || principal === undefined) {
    try {
      ws.close(1008, "unauthorized");
    } catch {
      // already closed
    }
    return;
  }
  relays.set(ws, {
    client: ws,
    kind,
    principal,
    phase: "idle",
    generation: 0,
    upstream: undefined,
    queue: [],
    slot: undefined,
    slotOpen: false,
    sessionId: undefined,
    attached: false,
    allowRotate: false,
    established: false,
    reconnectAdvised: false,
    rotating: false,
    sentInitial: false,
    initialText: undefined,
    model: undefined,
    tried: new Set(),
    pinnedKey: undefined,
    privacy: undefined,
  });
}

export function onGeminiLiveMessage(
  ws: ServerWebSocket<GeminiLiveSocketData>,
  raw: string | Buffer | Uint8Array,
): void {
  const state = relays.get(ws);
  if (state === undefined || state.phase === "closed") return;
  const frame = asFrame(raw);
  if (state.phase === "open") {
    const upstream = state.upstream;
    const outbound = typeof frame === "string" ? sanitizeLiveFrame(state, frame, "inbound") : frame;
    if (outbound === undefined) return;
    if (upstream !== undefined && upstream.readyState === WebSocket.OPEN) {
      sendFrame(upstream, outbound);
    } else {
      state.queue.push(outbound);
    }
    if (state.sessionId !== undefined) touchLiveSession(state.sessionId);
    return;
  }
  if (state.phase === "connecting") {
    // Once the setup frame is on the wire, further client audio must not wait
    // for the first server event or duplex/VAD streams stall. Sending it also
    // commits the key: a later 429 cannot be replayed cleanly.
    if (state.sentInitial && state.upstream?.readyState === WebSocket.OPEN) {
      const outbound =
        typeof frame === "string" ? sanitizeLiveFrame(state, frame, "inbound") : frame;
      if (outbound === undefined) return;
      sendFrame(state.upstream, outbound);
      state.established = true;
      state.allowRotate = false;
      state.phase = "open";
      if (state.sessionId !== undefined && !state.attached) {
        noteLiveConnection(state.sessionId, 1);
        state.attached = true;
      }
      return;
    }
    const outbound = typeof frame === "string" ? sanitizeLiveFrame(state, frame, "inbound") : frame;
    if (outbound === undefined) return;
    state.queue.push(outbound);
    return;
  }
  const text = typeof frame === "string" ? frame : asText(frame);
  state.phase = "connecting";
  void begin(state, text).catch((err) => {
    log.warn("live websocket setup failed", { err: String(err) });
    failClient(state, 500, "Live websocket setup failed", "INTERNAL");
    releaseSocket(state);
  });
}

export function onGeminiLiveClose(ws: ServerWebSocket<GeminiLiveSocketData>): void {
  const state = relays.get(ws);
  if (state === undefined) return;
  state.phase = "closed";
  state.generation += 1;
  state.privacy?.finish();
  const upstream = state.upstream;
  state.upstream = undefined;
  try {
    upstream?.close();
  } catch {
    // already closed
  }
  releaseSocket(state);
  relays.delete(ws);
}

function releaseSocket(state: RelayState): void {
  if (state.slotOpen && state.slot !== undefined) {
    if (state.sentInitial) commitLiveSlot(state.slot);
    else refundLiveSlot(state.slot);
    state.slotOpen = false;
  }
  if (state.attached && state.sessionId !== undefined) {
    noteLiveConnection(state.sessionId, -1);
    state.attached = false;
  }
}

async function begin(state: RelayState, text: string): Promise<void> {
  const record = eventRecord(text);
  if (record === undefined) {
    failClient(state, 400, "First live frame must be JSON", "INVALID_ARGUMENT");
    return;
  }

  if (state.kind === "bidi") {
    const setup = record["setup"];
    const setupRecord =
      setup !== null && typeof setup === "object" && !Array.isArray(setup)
        ? (setup as Record<string, unknown>)
        : undefined;
    const model = normalizeLiveModel(setupRecord?.["model"]);
    if (setupRecord === undefined || model === undefined) {
      failClient(
        state,
        400,
        "BidiGenerateContent requires setup.model gemini-live-1",
        "INVALID_ARGUMENT",
      );
      return;
    }
    if (model !== "gemini-live-1") {
      failClient(
        state,
        400,
        `${model} is only available on the Live Interactions API`,
        "INVALID_ARGUMENT",
      );
      return;
    }
    const denied = assertModelAccess(model, state.principal);
    if (denied !== undefined) {
      failClient(state, 403, denied, "PERMISSION_DENIED");
      return;
    }
    if (liveMediaBlocked(model)) {
      failClient(state, 403, "Privacy Shield blocked live media input", "PERMISSION_DENIED");
      return;
    }
    state.model = model;
    attachPrivacy(state, model);
    const initial = sanitizeLiveFrame(state, text, "inbound");
    if (initial === undefined) return;
    state.allowRotate = true;
    state.initialText = initial;
    await dialPooled(state);
    return;
  }

  const type = eventType(record);
  if (type === "interaction.create") {
    const model = normalizeLiveModel(record["model"]);
    if (model === undefined) {
      failClient(
        state,
        400,
        "interaction.create requires model gemini-live-1 or gemini-live-duplex-1",
        "INVALID_ARGUMENT",
      );
      return;
    }
    const denied = assertModelAccess(model, state.principal);
    if (denied !== undefined) {
      failClient(state, 403, denied, "PERMISSION_DENIED");
      return;
    }
    if (liveMediaBlocked(model)) {
      failClient(state, 403, "Privacy Shield blocked live media input", "PERMISSION_DENIED");
      return;
    }
    state.model = model;
    attachPrivacy(state, model);
    const initial = sanitizeLiveFrame(state, JSON.stringify(forceStoreFalse(record)), "inbound");
    if (initial === undefined) return;
    state.allowRotate = true;
    state.initialText = initial;
    await dialPooled(state);
    return;
  }

  if (type === "interaction.connect") {
    const id = connectInteractionId(record);
    if (id === undefined) {
      failClient(state, 400, "interaction.connect requires an interaction id", "INVALID_ARGUMENT");
      return;
    }
    const session = getLiveSession(id);
    if (session === undefined) {
      failClient(state, 404, "Unknown interaction", "NOT_FOUND");
      return;
    }
    const bound = boundInteractionId(state.principal);
    if (bound !== undefined && bound !== session.id) {
      failClient(
        state,
        403,
        "Auth token is scoped to a different interaction",
        "PERMISSION_DENIED",
      );
      return;
    }
    if (!sessionOwnedBy(session, state.principal)) {
      failClient(state, 403, "Interaction belongs to another account", "PERMISSION_DENIED");
      return;
    }
    if (liveMediaBlocked(session.model)) {
      failClient(state, 403, "Privacy Shield blocked live media input", "PERMISSION_DENIED");
      return;
    }
    state.model = session.model;
    attachPrivacy(state, session.model);
    const initial = sanitizeLiveFrame(state, text, "inbound");
    if (initial === undefined) return;
    state.sessionId = session.id;
    state.allowRotate = false;
    state.pinnedKey = { envVar: session.envVar, key: session.key };
    state.initialText = initial;
    await dialPinned(state);
    return;
  }

  failClient(
    state,
    400,
    "First frame must be interaction.connect, interaction.create, or Bidi setup",
    "INVALID_ARGUMENT",
  );
}

async function dialPooled(state: RelayState): Promise<void> {
  if (state.rotating || isClosed(state) || state.model === undefined) return;
  state.rotating = true;
  try {
    while (!isClosed(state) && !state.established) {
      const reserved = reserveLiveSlot(state.model);
      if (reserved === "no_keys") {
        failClient(state, 503, "No Gemini API keys are configured", "UNAVAILABLE");
        return;
      }
      if (reserved === "exhausted") {
        failClient(
          state,
          429,
          `All Gemini keys are at the free-tier cap for ${state.model}`,
          "RESOURCE_EXHAUSTED",
        );
        return;
      }
      if (state.tried.has(reserved.envVar)) {
        refundLiveSlot(reserved);
        failClient(
          state,
          429,
          `All Gemini keys are at the free-tier cap for ${state.model}`,
          "RESOURCE_EXHAUSTED",
        );
        return;
      }
      state.tried.add(reserved.envVar);
      state.slot = reserved;
      state.slotOpen = true;
      state.pinnedKey = { envVar: reserved.envVar, key: reserved.key };
      const opened = await openAndSend(state);
      if (isClosed(state)) return;
      if (opened) return;
      if (state.slotOpen && state.slot !== undefined) {
        refundLiveSlot(state.slot);
        state.slotOpen = false;
      }
    }
  } finally {
    state.rotating = false;
  }
}

async function dialPinned(state: RelayState): Promise<void> {
  const opened = await openAndSend(state);
  if (!opened && state.phase !== "closed") {
    failClient(state, 502, "Upstream Gemini websocket handshake failed", "BAD_GATEWAY");
  }
}

async function openAndSend(state: RelayState): Promise<boolean> {
  const key = state.pinnedKey;
  const initial = state.initialText;
  if (key === undefined || initial === undefined) return false;
  const generation = ++state.generation;
  const previous = state.upstream;
  state.upstream = undefined;
  try {
    previous?.close();
  } catch {
    // already closed
  }

  const base = geminiWebSocketOrigin();
  const path = state.kind === "bidi" ? BIDI_WS_PATH : LIVE_INTERACTIONS_WS_PATH;
  const url = `${base}${path}`;
  const headers: Record<string, string> = { "x-goog-api-key": key.key };
  // BidiGenerateContent clients pass the key on the query string. Send the header too.
  const bidiUrl = state.kind === "bidi" ? `${url}?key=${encodeURIComponent(key.key)}` : url;

  let upstream: WebSocket;
  try {
    upstream = new WebSocket(bidiUrl, { headers } as unknown as string[]);
  } catch (err) {
    log.warn("upstream websocket construct failed", { err: String(err), envVar: key.envVar });
    return false;
  }
  if (generation !== state.generation || isClosed(state)) {
    try {
      upstream.close();
    } catch {
      // already closed
    }
    return false;
  }
  state.upstream = upstream;

  const opened = await new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => resolve(ok);
    upstream.addEventListener("open", () => finish(true), { once: true });
    upstream.addEventListener("error", () => finish(false), { once: true });
    upstream.addEventListener("close", () => finish(false), { once: true });
  });
  if (generation !== state.generation || isClosed(state)) return false;
  if (!opened || upstream.readyState !== WebSocket.OPEN) {
    try {
      upstream.close();
    } catch {
      // already closed
    }
    if (state.upstream === upstream) state.upstream = undefined;
    return false;
  }

  upstream.addEventListener("message", (event) => {
    if (generation !== state.generation || state.phase === "closed") return;
    onUpstreamFrame(state, event.data, generation);
  });
  upstream.addEventListener("close", (event) => {
    if (generation !== state.generation) return;
    onUpstreamClosed(state, event.code, generation);
  });

  state.sentInitial = true;
  sendFrame(upstream, initial);
  if (state.queue.length > 0) {
    flushQueue(state);
    state.established = true;
    state.allowRotate = false;
    state.phase = "open";
    if (state.sessionId !== undefined && !state.attached) {
      noteLiveConnection(state.sessionId, 1);
      state.attached = true;
    }
  }
  log.info("gemini live upstream connected", {
    kind: state.kind,
    model: state.model,
    envVar: key.envVar,
    sessionId: state.sessionId,
  });
  return true;
}

function onUpstreamFrame(state: RelayState, data: unknown, generation: number): void {
  if (generation !== state.generation || state.phase === "closed") return;
  const text = asText(data);
  const record = eventRecord(text);
  const quota = record !== undefined ? classifyQuotaEvent(record) : undefined;
  if (quota !== undefined && state.allowRotate && !state.established) {
    void rotate(state, quota);
    return;
  }

  const type = record !== undefined ? eventType(record) : "";
  if (type === "interaction.requires_reconnection") state.reconnectAdvised = true;
  if (record !== undefined && type === "interaction.created") {
    const id = createdInteractionId(record);
    if (
      id !== undefined &&
      state.sessionId === undefined &&
      state.model !== undefined &&
      state.pinnedKey !== undefined
    ) {
      registerLiveSession({
        id,
        model: state.model,
        ownerId: principalOwnerId(state.principal),
        envVar: state.pinnedKey.envVar,
        key: state.pinnedKey.key,
      });
      state.sessionId = id;
    }
  }
  if (
    state.kind === "bidi" &&
    state.sessionId === undefined &&
    state.model !== undefined &&
    state.pinnedKey !== undefined &&
    quota === undefined
  ) {
    const id = `bidi_${randomUUID()}`;
    registerLiveSession({
      id,
      model: state.model,
      ownerId: principalOwnerId(state.principal),
      envVar: state.pinnedKey.envVar,
      key: state.pinnedKey.key,
      endOnDisconnect: true,
    });
    state.sessionId = id;
  }

  if (state.slotOpen && state.slot !== undefined && state.sessionId !== undefined) {
    commitLiveSlot(state.slot);
    state.slotOpen = false;
  }
  if (state.sessionId !== undefined && !state.attached) {
    noteLiveConnection(state.sessionId, 1);
    state.attached = true;
  }
  if (
    (type === "interaction.completed" || type === "interaction.cancelled") &&
    state.sessionId !== undefined
  ) {
    const id = state.sessionId;
    state.attached = false;
    endLiveSession(id);
  }

  state.established = true;
  state.allowRotate = false;
  state.phase = "open";
  const sanitizedText = record !== undefined ? sanitizeLiveFrame(state, text, "outbound") : text;
  if (sanitizedText === undefined) return;
  const outbound: Frame =
    typeof data === "string"
      ? sanitizedText
      : data instanceof Uint8Array
        ? sanitizedText === text
          ? data
          : new TextEncoder().encode(sanitizedText)
        : sanitizedText;
  sendFrame(state.client, outbound);
  flushQueue(state);
}

async function rotate(state: RelayState, kind: ExhaustKind): Promise<void> {
  if (state.phase === "closed" || state.established || !state.allowRotate) return;
  if (state.slotOpen && state.slot !== undefined) {
    exhaustLiveSlot(state.slot, kind);
    state.slotOpen = false;
  }
  state.sentInitial = false;
  state.generation += 1;
  const old = state.upstream;
  state.upstream = undefined;
  try {
    old?.close();
  } catch {
    // already closed
  }
  await dialPooled(state);
}

function flushQueue(state: RelayState): void {
  const upstream = state.upstream;
  if (upstream === undefined || upstream.readyState !== WebSocket.OPEN) return;
  const pending = state.queue.splice(0);
  for (const frame of pending) sendFrame(upstream, frame);
}

function onUpstreamClosed(state: RelayState, code: number, generation: number): void {
  if (generation !== state.generation || state.phase === "closed") return;
  if (!state.established && state.allowRotate) {
    const retryable = code === 1006 || code === 1008 || code === 1011 || code === 1013;
    if (retryable) {
      void rotate(state, "rpm");
      return;
    }
  }
  if (state.reconnectAdvised) {
    state.phase = "closed";
    releaseSocket(state);
    try {
      state.client.close(1000, "requires_reconnection");
    } catch {
      // already closed
    }
    return;
  }
  state.phase = "closed";
  releaseSocket(state);
  try {
    state.client.close(code === 1000 ? 1000 : 1011, "upstream closed");
  } catch {
    // already closed
  }
}
