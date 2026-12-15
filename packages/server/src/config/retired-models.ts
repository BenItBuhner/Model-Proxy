import { readFileSync, statSync } from "node:fs";
import { findConfigFile } from "./paths.ts";

/**
 * Logical models that were deliberately retired (their upstream reached end of
 * life and no same-model route exists). Clients get a clear 404 naming the
 * retirement and a suggested replacement instead of a generic "not found" or a
 * silent swap to a different model family.
 *
 * File: `<config root>/retired-models.json`
 *   { "kimi-k3": { "retired_at": "2026-12-03", "reason": "...", "replacement": "kimi-k3.1-pro" } }
 */
export interface RetiredModelInfo {
  retired_at?: string;
  reason?: string;
  replacement?: string;
}

const FILE = "retired-models.json";
let cache: { path: string; mtimeMs: number; data: Record<string, RetiredModelInfo> } | undefined;

function load(): Record<string, RetiredModelInfo> {
  const path = findConfigFile(FILE);
  if (path === undefined) return {};
  try {
    const mtimeMs = statSync(path).mtimeMs;
    if (cache !== undefined && cache.path === path && cache.mtimeMs === mtimeMs) return cache.data;
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const data: Record<string, RetiredModelInfo> = {};
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (name.startsWith("_")) continue;
        if (value !== null && typeof value === "object") data[name] = value as RetiredModelInfo;
      }
    }
    cache = { path, mtimeMs, data };
    return data;
  } catch {
    return cache?.data ?? {};
  }
}

export function retiredModelInfo(logicalModel: string): RetiredModelInfo | undefined {
  return load()[logicalModel];
}

export function retiredModelMessage(logicalModel: string, info: RetiredModelInfo): string {
  const parts = [`Model '${logicalModel}' has been retired`];
  if (typeof info.retired_at === "string" && info.retired_at.length > 0)
    parts[0] += ` (${info.retired_at})`;
  parts[0] += ".";
  if (typeof info.reason === "string" && info.reason.length > 0) parts.push(info.reason);
  if (typeof info.replacement === "string" && info.replacement.length > 0) {
    parts.push(`Use '${info.replacement}' instead.`);
  }
  return parts.join(" ");
}

export const RETIRED_MODEL_STATUS = 404;
export const RETIRED_MODEL_CODE = "model_retired";
