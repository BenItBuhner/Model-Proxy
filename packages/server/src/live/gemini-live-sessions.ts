import { createLogger } from "../observability/logger.ts";
import type { Principal } from "../storage/identity-store.ts";
import {
  resetLiveQuotaForTests,
  setLiveActiveCount,
  type LiveModelId,
  liveNow,
} from "./gemini-live-quota.ts";

const log = createLogger("gemini-live.sessions");

const DUPLEX_IDLE_MS = 60_000;
const LIVE_IDLE_MS = 60 * 60_000;
const SWEEP_MS = 15_000;

export interface LiveSession {
  id: string;
  model: LiveModelId;
  ownerId: string;
  envVar: string;
  key: string;
  createdAt: number;
  lastActivityAt: number;
  connected: number;
  /** Local Bidi sockets end with the socket; Interactions sessions outlive it. */
  endOnDisconnect: boolean;
  tokens: Set<string>;
}

const sessions = new Map<string, LiveSession>();
const tokens = new Map<string, string>();

let sweeper: ReturnType<typeof setInterval> | undefined;

function ensureSweeper(): void {
  if (sweeper !== undefined) return;
  sweeper = setInterval(() => {
    try {
      sweepLiveSessions();
    } catch (err) {
      log.warn("live session sweep failed", { err: String(err) });
    }
  }, SWEEP_MS);
  sweeper.unref?.();
}

export function principalOwnerId(principal: Principal | undefined): string {
  if (principal === undefined) return "";
  return principal.userId ?? principal.id;
}

export function registerLiveSession(input: {
  id: string;
  model: LiveModelId;
  ownerId: string;
  envVar: string;
  key: string;
  connected?: number;
  endOnDisconnect?: boolean;
}): LiveSession {
  ensureSweeper();
  const now = liveNow();
  const existing = sessions.get(input.id);
  if (existing !== undefined) {
    existing.lastActivityAt = now;
    existing.connected += input.connected ?? 0;
    return existing;
  }
  const session: LiveSession = {
    id: input.id,
    model: input.model,
    ownerId: input.ownerId,
    envVar: input.envVar,
    key: input.key,
    createdAt: now,
    lastActivityAt: now,
    connected: input.connected ?? 0,
    endOnDisconnect: input.endOnDisconnect ?? false,
    tokens: new Set(),
  };
  sessions.set(session.id, session);
  return session;
}

export function getLiveSession(id: string): LiveSession | undefined {
  return sessions.get(id);
}

export function sessionOwnedBy(session: LiveSession, principal: Principal | undefined): boolean {
  return session.ownerId.length > 0 && session.ownerId === principalOwnerId(principal);
}

export function touchLiveSession(id: string): void {
  const session = sessions.get(id);
  if (session === undefined) return;
  session.lastActivityAt = liveNow();
}

export function noteLiveConnection(id: string, delta: number): void {
  const session = sessions.get(id);
  if (session === undefined) return;
  session.connected = Math.max(0, session.connected + delta);
  session.lastActivityAt = liveNow();
  if (delta < 0 && session.endOnDisconnect && session.connected === 0) {
    endLiveSession(id);
  }
}

export function endLiveSession(id: string): void {
  const session = sessions.get(id);
  if (session === undefined) return;
  for (const token of session.tokens) tokens.delete(token);
  sessions.delete(id);
}

export function rememberAuthToken(sessionId: string, token: string): void {
  const session = sessions.get(sessionId);
  if (session === undefined) return;
  const trimmed = token.trim();
  if (trimmed.length === 0) return;
  session.tokens.add(trimmed);
  tokens.set(trimmed, sessionId);
  const hex = tokenHex(trimmed);
  if (hex.length > 0) {
    session.tokens.add(hex);
    tokens.set(hex, sessionId);
    const prefixed = `auth_tokens/${hex}`;
    session.tokens.add(prefixed);
    tokens.set(prefixed, sessionId);
  }
}

export function forgetAuthToken(sessionId: string, token: string): void {
  const session = sessions.get(sessionId);
  const hex = tokenHex(token);
  const variants = new Set([token.trim(), hex, hex.length > 0 ? `auth_tokens/${hex}` : ""]);
  for (const variant of variants) {
    if (variant.length === 0) continue;
    const owner = tokens.get(variant);
    if (owner === sessionId) tokens.delete(variant);
    session?.tokens.delete(variant);
  }
}

export function sessionForAuthToken(token: string | undefined | null): LiveSession | undefined {
  if (token === undefined || token === null) return undefined;
  const trimmed = token.trim();
  if (trimmed.length === 0) return undefined;
  const direct = tokens.get(trimmed) ?? tokens.get(tokenHex(trimmed));
  if (direct === undefined) return undefined;
  return sessions.get(direct);
}

export function tokenHex(token: string): string {
  const trimmed = token.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

export function activeLiveLeases(model: LiveModelId, envVar: string): number {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.model === model && session.envVar === envVar) count += 1;
  }
  return count;
}

setLiveActiveCount(activeLiveLeases);

export function sweepLiveSessions(nowMs: number = liveNow()): void {
  for (const session of [...sessions.values()]) {
    if (session.connected > 0) continue;
    const idleFor = nowMs - session.lastActivityAt;
    const limit = session.model === "gemini-live-duplex-1" ? DUPLEX_IDLE_MS : LIVE_IDLE_MS;
    if (idleFor >= limit) {
      log.info("releasing idle live session", {
        id: session.id,
        model: session.model,
        envVar: session.envVar,
        idleFor,
      });
      endLiveSession(session.id);
    }
  }
}

export function resetLiveSessionsForTests(): void {
  sessions.clear();
  tokens.clear();
  resetLiveQuotaForTests();
  setLiveActiveCount(activeLiveLeases);
}

export function inspectLiveSession(id: string):
  | {
      envVar: string;
      model: LiveModelId;
      ownerId: string;
      connected: number;
    }
  | undefined {
  const session = sessions.get(id);
  if (session === undefined) return undefined;
  return {
    envVar: session.envVar,
    model: session.model,
    ownerId: session.ownerId,
    connected: session.connected,
  };
}
