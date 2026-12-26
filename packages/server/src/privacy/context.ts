import type { RequestEvent } from "@model-proxy/contracts/api/events.ts";
import type { PrivacyAction } from "@model-proxy/contracts/schemas/privacy.ts";

import { eventSink, type Emitter } from "../observability/event-sink.ts";
import { decodeProxyCompaction, encodeProxyCompaction } from "../format/compaction.ts";
import type { PrivacyRuleSet } from "./config.ts";
import { recordPrivacyFindings } from "./audit.ts";
import {
  recordPrivacyBlocked,
  recordPrivacyClassifier,
  recordPrivacyFinding,
  recordPrivacyFinished,
  recordPrivacyRehydration,
  recordPrivacyRequestStart,
} from "./metrics.ts";
import {
  ClassifierService,
  NoopClassifierBackend,
  classifierSpansToPrivacySpans,
} from "./detectors/classifier.ts";
import { shannonEntropy } from "./detectors/validators.ts";
import { processToolCalls } from "./tool-calls.ts";
import type {
  PrivacyBlock,
  PrivacyDirection,
  PrivacyFindingRecord,
  PrivacyProtocol,
  PrivacySpan,
  ResolvedPrivacyPolicy,
} from "./types.ts";
import type { PrivacyVault } from "./vault.ts";

export interface PrivacyContextOptions {
  requestId: string;
  model?: string;
  policy: ResolvedPrivacyPolicy;
  ruleSet: PrivacyRuleSet;
  vault: PrivacyVault;
  classifier?: ClassifierService;
  principalId?: string;
  sessionSeed?: string;
  recordAudit?: boolean;
}

export interface SanitizeTextOptions {
  direction: PrivacyDirection;
  fieldPath?: string;
  rehydrate?: boolean;
  channel?: "content" | "reasoning";
  recordFindings?: boolean;
  ignoreDirection?: boolean;
}

export interface SanitizeTextResult {
  text: string;
  findings: PrivacyFindingRecord[];
  changed: boolean;
}

export interface SanitizeJsonOptions {
  direction: PrivacyDirection;
  fieldPath?: string;
  skipToolArgs?: boolean;
  rehydrate?: boolean;
  recordFindings?: boolean;
}

export interface SanitizeRequestResult {
  request: Record<string, unknown>;
  findings: PrivacyFindingRecord[];
  blocked?: PrivacyBlock;
}

export interface SanitizeResponseResult {
  response: unknown;
  findings: PrivacyFindingRecord[];
  blocked?: PrivacyBlock;
}

interface WalkState {
  direction: PrivacyDirection;
  path: string;
  skipToolArgs: boolean;
  rehydrate?: boolean;
  recordFindings?: boolean;
  inTools: boolean;
  inToolArgs?: boolean;
  channel?: "content" | "reasoning";
  media?: "image" | "audio";
  metadata?: boolean;
  depth?: number;
  seen?: WeakSet<object>;
}

const STRUCTURAL_KEYS = new Set([
  "model",
  "role",
  "type",
  "id",
  "tool_call_id",
  "call_id",
  "item_id",
  "response_id",
  "previous_response_id",
  "object",
  "created",
  "created_at",
  "finish_reason",
  "stop_reason",
  "finish_details",
  "index",
  "usage",
  "system_fingerprint",
  "service_tier",
  "stream",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "n",
  "seed",
  "presence_penalty",
  "frequency_penalty",
  "logit_bias",
  "tool_choice",
  "parallel_tool_calls",
  "store",
  "background",
  "truncation",
  "include",
  "reasoning_effort",
  "status",
  "sequence_number",
  "output_index",
  "content_index",
  "summary_index",
  "encrypted_content",
  "signature",
  "strict",
  "cache_control",
  "input_audio",
  "b64_json",
]);

const SCHEMA_KEYS = new Set(["parameters", "input_schema", "schema", "format", "response_format"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenIdFromToken(token: string): string | undefined {
  const match = /^mpv1_[a-z]{2,6}_([0-9a-f]{16})_[0-9a-f]{4}$/i.exec(token);
  return match?.[1];
}

function overlaps(
  start: number,
  end: number,
  regions: Array<{ start: number; end: number }>,
): boolean {
  for (const region of regions) {
    if (start < region.end && end > region.start) return true;
  }
  return false;
}

const ZERO_WIDTH_CHARS = new Set([
  "\u200B",
  "\u200C",
  "\u200D",
  "\u2060",
  "\uFEFF",
  "\u00AD",
  "\u180E",
  "\u200E",
  "\u200F",
  "\u202A",
  "\u202B",
  "\u202C",
  "\u202D",
  "\u202E",
  "\u2066",
  "\u2067",
  "\u2068",
  "\u2069",
  "\u034F",
  "\u061C",
  "\u2061",
  "\u2062",
  "\u2063",
  "\u2064",
  "\uFE00",
  "\uFE01",
  "\uFE02",
  "\uFE03",
  "\uFE04",
  "\uFE05",
  "\uFE06",
  "\uFE07",
  "\uFE08",
  "\uFE09",
  "\uFE0A",
  "\uFE0B",
  "\uFE0C",
  "\uFE0D",
  "\uFE0E",
  "\uFE0F",
]);

function normalizeDetectionText(text: string): { normalized: string; map: number[] } | undefined {
  let hasZeroWidth = false;
  for (let i = 0; i < text.length; i++) {
    if (ZERO_WIDTH_CHARS.has(text[i]!)) {
      hasZeroWidth = true;
      break;
    }
  }
  if (!hasZeroWidth) return undefined;
  let normalized = "";
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ZERO_WIDTH_CHARS.has(ch)) continue;
    normalized += ch;
    map.push(i);
  }
  map.push(text.length);
  return { normalized, map };
}

export class PrivacyContext {
  readonly requestId: string;
  readonly model: string | undefined;
  readonly policy: ResolvedPrivacyPolicy;
  readonly ruleSet: PrivacyRuleSet;
  readonly vault: PrivacyVault;
  readonly classifier: ClassifierService;
  readonly principalId: string | undefined;
  readonly sessionSeed: string | undefined;
  readonly recordAudit: boolean;
  readonly startedAt = Date.now();
  readonly findings: PrivacyFindingRecord[] = [];
  blocked: PrivacyBlock | undefined;
  findingsSuppressed = false;
  private emitter: Emitter | undefined;
  private finished = false;
  private toolBlockedCount = 0;
  private rehydrations = 0;
  private readonly stageLatencyMs = { inbound: 0, outbound: 0, tool: 0, storage: 0 };
  private readonly classifierSpans = new Map<string, PrivacySpan[]>();

  constructor(options: PrivacyContextOptions) {
    this.requestId = options.requestId;
    this.model = options.model;
    this.policy = options.policy;
    this.ruleSet = options.ruleSet;
    this.vault = options.vault;
    this.classifier = options.classifier ?? new ClassifierService(new NoopClassifierBackend());
    this.principalId = options.principalId;
    this.sessionSeed = options.sessionSeed;
    this.recordAudit = options.recordAudit !== false;
    if (this.recordAudit && this.policy.mode !== "off") {
      recordPrivacyRequestStart({
        mode: this.policy.mode,
        profile: this.policy.profile,
        ...(this.model !== undefined ? { model: this.model } : {}),
      });
      this.emitPrivacy({
        type: "privacy.started",
        at: new Date().toISOString(),
        mode: this.policy.mode,
        profile: this.policy.profile,
        ...(this.model !== undefined ? { model: this.model } : {}),
      });
    }
  }

  private emitPrivacy(event: RequestEvent): void {
    if (!this.recordAudit || this.policy.mode === "off" || !this.policy.audit.emitEvents) return;
    if (this.emitter === undefined) this.emitter = eventSink.start(this.requestId);
    this.emitter.emit(event);
  }

  private recordStage(stage: keyof PrivacyContext["stageLatencyMs"], startedAt: number): void {
    this.stageLatencyMs[stage] += Math.max(0, performance.now() - startedAt);
  }

  get mode(): ResolvedPrivacyPolicy["mode"] {
    return this.policy.mode;
  }

  get isOff(): boolean {
    return this.policy.mode === "off";
  }

  get isAudit(): boolean {
    return this.policy.mode === "audit";
  }

  get isEnforce(): boolean {
    return this.policy.mode === "enforce";
  }

  private directionEnabled(direction: PrivacyDirection): boolean {
    if (direction === "inbound") return this.policy.directions.inbound;
    if (direction === "outbound") return this.policy.directions.outbound;
    if (direction === "tool_call") return this.policy.directions.toolCalls;
    return this.policy.directions.storage;
  }

  private knownRegions(text: string): Array<{ start: number; end: number }> {
    const regions: Array<{ start: number; end: number }> = [];
    for (const { token } of this.vault.findTokensInText(text)) {
      let from = 0;
      while (from <= text.length) {
        const start = text.indexOf(token, from);
        if (start < 0) break;
        regions.push({ start, end: start + token.length });
        from = start + token.length;
      }
    }
    for (const { surrogate } of this.vault.findSurrogatesInText(text)) {
      let from = 0;
      while (from <= text.length) {
        const start = text.indexOf(surrogate, from);
        if (start < 0) break;
        regions.push({ start, end: start + surrogate.length });
        from = start + surrogate.length;
      }
    }
    return regions;
  }

  private detectHighEntropy(text: string): PrivacySpan[] {
    const cfg = this.policy.detectors.entropy;
    if (!cfg.enabled) return [];
    const spans: PrivacySpan[] = [];
    const minLength = Math.max(1, Math.min(4096, Math.floor(cfg.minLength)));
    const re = new RegExp(`[A-Za-z0-9+/=_-]{${minLength},}`, "g");
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const value = match[0];
      if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) continue;
      if (shannonEntropy(value) < cfg.threshold) continue;
      spans.push({
        start: match.index,
        end: match.index + value.length,
        kind: "secret.high_entropy",
        ruleId: "entropy.high",
        source: "entropy",
        confidence: 0.6,
        priority: 60,
        value,
      });
    }
    return spans;
  }

  private baseActionForSpan(span: PrivacySpan): PrivacyAction {
    return (
      span.action ??
      this.policy.actions[span.kind] ??
      this.policy.actions[span.kind.split(".")[0]!] ??
      "vault"
    );
  }

  private stricterAction(a: PrivacyAction, b: PrivacyAction): PrivacyAction {
    const rank: Record<PrivacyAction, number> = {
      block: 5,
      redact: 4,
      vault: 3,
      surrogate: 2,
      audit: 1,
      keep: 0,
    };
    return rank[a] >= rank[b] ? a : b;
  }

  private subtractRegions(
    span: PrivacySpan,
    regions: Array<{ start: number; end: number }>,
  ): PrivacySpan[] {
    let segments: Array<{ start: number; end: number }> = [{ start: span.start, end: span.end }];
    for (const region of regions) {
      const next: Array<{ start: number; end: number }> = [];
      for (const segment of segments) {
        if (region.end <= segment.start || region.start >= segment.end) {
          next.push(segment);
          continue;
        }
        if (region.start > segment.start) {
          next.push({ start: segment.start, end: region.start });
        }
        if (region.end < segment.end) {
          next.push({ start: region.end, end: segment.end });
        }
      }
      segments = next;
      if (segments.length === 0) break;
    }
    return segments
      .filter((segment) => segment.end > segment.start)
      .map((segment) => ({
        ...span,
        start: segment.start,
        end: segment.end,
        ...(span.value !== undefined
          ? { value: span.value.slice(segment.start - span.start, segment.end - span.start) }
          : {}),
      }));
  }

  private mergeSpans(spans: PrivacySpan[]): PrivacySpan[] {
    const sorted = [...spans].sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return b.end - b.start - (a.end - a.start);
    });
    const out: PrivacySpan[] = [];
    for (const span of sorted) {
      const last = out[out.length - 1];
      if (last === undefined || span.start >= last.end) {
        out.push({ ...span });
        continue;
      }
      const spanLen = span.end - span.start;
      const lastLen = last.end - last.start;
      const mergedEnd = Math.max(last.end, span.end);
      const mergedAction = this.stricterAction(
        this.baseActionForSpan(last),
        this.baseActionForSpan(span),
      );
      if (span.priority > last.priority || (span.priority === last.priority && spanLen > lastLen)) {
        out[out.length - 1] = {
          ...span,
          start: last.start,
          end: mergedEnd,
          action: mergedAction,
        };
      } else {
        last.start = Math.min(last.start, span.start);
        last.end = mergedEnd;
        last.action = mergedAction;
      }
    }
    return out;
  }

  detect(text: string): PrivacySpan[] {
    if (this.isOff || text.length === 0) return [];
    const normalized = normalizeDetectionText(text);
    const detectionText = normalized?.normalized ?? text;
    const spans: PrivacySpan[] = [];
    if (this.policy.detectors.literals.enabled) {
      spans.push(...this.ruleSet.literalMatcher.find(detectionText));
    }
    if (this.policy.detectors.regex.enabled) {
      spans.push(
        ...this.ruleSet.regexMatcher.find(detectionText, {
          validatorsEnabled: this.policy.detectors.validators.enabled,
          packs: this.policy.detectors.regex.packs,
        }),
      );
    }
    if (this.policy.detectors.entropy.enabled) {
      spans.push(...this.detectHighEntropy(detectionText));
    }
    if (this.policy.detectors.classifier.enabled) {
      const cached = this.classifierSpans.get(text);
      if (cached !== undefined) spans.push(...cached);
    }
    const mapped =
      normalized === undefined
        ? spans
        : spans.map((span) => {
            const start = normalized.map[span.start] ?? span.start;
            const end = normalized.map[span.end] ?? span.end;
            return {
              ...span,
              start,
              end,
              value: text.slice(start, end),
            };
          });
    const regions = this.knownRegions(text);
    const filtered: PrivacySpan[] = [];
    for (const span of mapped) {
      if (span.value !== undefined && this.vault.isKnownTokenOrSurrogate(span.value)) continue;
      if (!overlaps(span.start, span.end, regions)) {
        filtered.push(span);
        continue;
      }
      filtered.push(...this.subtractRegions(span, regions));
    }
    return this.mergeSpans(filtered);
  }

  private actionFor(span: PrivacySpan, direction: PrivacyDirection): PrivacyAction {
    if (this.policy.mode === "audit") return "audit";
    const base =
      span.action ??
      this.policy.actions[span.kind] ??
      this.policy.actions[span.kind.split(".")[0]!] ??
      "vault";
    if (direction === "inbound") return base;
    if (direction === "outbound") {
      if (base === "vault" || base === "surrogate") return "redact";
      return base;
    }
    if (direction === "storage" || direction === "tool_call") {
      if (base === "vault" || base === "surrogate" || base === "block") return "redact";
      return base;
    }
    return base;
  }

  private applyAction(
    value: string,
    span: PrivacySpan,
    action: PrivacyAction,
  ): { replacement: string; tokenId?: string } {
    if (action === "vault") {
      const token = this.vault.tokenize(value, span.kind, "vault");
      return {
        replacement: token,
        ...(tokenIdFromToken(token) !== undefined ? { tokenId: tokenIdFromToken(token)! } : {}),
      };
    }
    if (action === "surrogate") {
      const surrogate = this.vault.surrogate(value, span.kind);
      const entry = this.vault.lookupSurrogate(surrogate);
      const tokenId = entry?.tokenId ?? tokenIdFromToken(surrogate);
      return { replacement: surrogate, ...(tokenId !== undefined ? { tokenId } : {}) };
    }
    if (action === "redact") {
      return { replacement: `[REDACTED:${span.kind}]` };
    }
    if (action === "block") {
      return { replacement: `[BLOCKED:${span.kind}]` };
    }
    return { replacement: value };
  }

  private findingPreview(text: string, span: PrivacySpan): string {
    const start = Math.max(0, span.start - 24);
    const end = Math.min(text.length, span.end + 24);
    const raw = `${start > 0 ? "…" : ""}${text.slice(start, span.start)}[REDACTED:${span.kind}]${text.slice(span.end, end)}${end < text.length ? "…" : ""}`;
    return this.sanitizeText(raw, {
      direction: "storage",
      fieldPath: "audit.preview",
      recordFindings: false,
      ignoreDirection: true,
    }).text.slice(0, 160);
  }

  private sanitizeFieldPath(fieldPath: string): string {
    if (this.isOff || fieldPath.length === 0) return fieldPath;
    const spans = this.detect(fieldPath);
    if (spans.length === 0) return fieldPath;
    let out = "";
    let cursor = 0;
    for (const span of spans) {
      out += fieldPath.slice(cursor, span.start) + `[REDACTED:${span.kind}]`;
      cursor = span.end;
    }
    out += fieldPath.slice(cursor);
    return out;
  }

  addFinding(finding: PrivacyFindingRecord): void {
    if (this.findingsSuppressed) return;
    const safeFinding: PrivacyFindingRecord =
      finding.fieldPath !== undefined
        ? { ...finding, fieldPath: this.sanitizeFieldPath(finding.fieldPath) }
        : finding;
    this.findings.push(safeFinding);
    if (this.findings.length > 500) this.findings.splice(0, this.findings.length - 500);
    if (this.recordAudit) {
      recordPrivacyFindings([safeFinding], this.policy.audit.retentionDays);
      recordPrivacyFinding(safeFinding);
    }
    this.emitPrivacy({
      type: "privacy.finding",
      at: safeFinding.at,
      ruleId: safeFinding.ruleId,
      kind: safeFinding.kind,
      action: safeFinding.action,
      source: safeFinding.source,
      direction: safeFinding.direction,
      ...(safeFinding.fieldPath !== undefined ? { fieldPath: safeFinding.fieldPath } : {}),
      spanLength: safeFinding.spanLength,
      ...(safeFinding.confidence !== undefined ? { confidence: safeFinding.confidence } : {}),
      ...(safeFinding.tokenId !== undefined ? { tokenId: safeFinding.tokenId } : {}),
      ...(safeFinding.preview !== undefined ? { preview: safeFinding.preview } : {}),
    });
  }

  private recordSpan(
    span: PrivacySpan,
    action: PrivacyAction,
    direction: PrivacyDirection,
    fieldPath: string | undefined,
    tokenId?: string,
    preview?: string,
  ): void {
    this.addFinding({
      ruleId: span.ruleId,
      kind: span.kind,
      action,
      source: span.source,
      direction,
      ...(fieldPath !== undefined ? { fieldPath } : {}),
      spanLength: span.end - span.start,
      confidence: span.confidence,
      ...(tokenId !== undefined ? { tokenId } : {}),
      ...(preview !== undefined ? { preview } : {}),
      at: new Date().toISOString(),
      requestId: this.requestId,
      ...(this.model !== undefined ? { model: this.model } : {}),
    });
  }

  private blockMedia(
    message: string,
    ruleId: string,
    kind: string,
    direction: PrivacyDirection,
    fieldPath: string,
    recordFindings = true,
  ): void {
    if (recordFindings) {
      this.addFinding({
        ruleId,
        kind,
        action: this.isAudit ? "audit" : direction === "storage" ? "redact" : "block",
        source: "media",
        direction,
        fieldPath,
        spanLength: 0,
        at: new Date().toISOString(),
        requestId: this.requestId,
        ...(this.model !== undefined ? { model: this.model } : {}),
      });
    }
    if (this.isAudit || direction === "storage") return;
    this.block(message, ruleId, kind, 403);
  }

  block(message: string, ruleId?: string, kind?: string, status = 403, tool?: string): void {
    if (this.blocked !== undefined) return;
    const safeMessage = this.sanitizeFieldPath(message);
    const safeTool = tool !== undefined ? this.sanitizeFieldPath(tool) : undefined;
    this.blocked = {
      message: safeMessage,
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(kind !== undefined ? { kind } : {}),
      status,
    };
    if (this.recordAudit) recordPrivacyBlocked({ tool: safeTool !== undefined });
    this.emitPrivacy({
      type: "privacy.blocked",
      at: new Date().toISOString(),
      reason: safeMessage,
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(safeTool !== undefined ? { tool: safeTool } : {}),
      status,
    });
  }

  noteToolBlocked(message: string, ruleId: string, kind: string, tool: string): void {
    this.toolBlockedCount++;
    if (this.recordAudit) recordPrivacyBlocked({ tool: true });
    const safeMessage = this.sanitizeFieldPath(message);
    const safeTool = this.sanitizeFieldPath(tool);
    this.emitPrivacy({
      type: "privacy.blocked",
      at: new Date().toISOString(),
      reason: safeMessage,
      ruleId,
      kind,
      tool: safeTool,
      status: 200,
    });
  }

  recordRehydration(context: string, count: number): void {
    if (count <= 0) return;
    this.rehydrations += count;
    if (this.recordAudit) recordPrivacyRehydration(context, count);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const latencyMs = Date.now() - this.startedAt;
    const byKind: Record<string, number> = {};
    const byAction: Record<string, number> = {};
    for (const finding of this.findings) {
      byKind[finding.kind] = (byKind[finding.kind] ?? 0) + 1;
      byAction[finding.action] = (byAction[finding.action] ?? 0) + 1;
    }
    const vaultEntries = this.vault.size();
    if (this.recordAudit && this.policy.mode !== "off") {
      recordPrivacyFinished({
        latencyMs,
        stageLatencyMs: this.stageLatencyMs,
        vaultEntries,
      });
    }
    this.emitPrivacy({
      type: "privacy.finished",
      at: new Date().toISOString(),
      findings: this.findings.length,
      blocked: this.blocked !== undefined,
      blockedToolCalls: this.toolBlockedCount,
      latencyMs,
      rehydrations: this.rehydrations,
      vaultEntries,
      byKind,
      byAction,
    });
  }

  private rehydrateOutbound(text: string, channel: "content" | "reasoning" | undefined): string {
    if (channel === "reasoning" && !this.policy.vault.rehydrateInReasoning) return text;
    const context = channel ?? "content";
    if (this.policy.vault.rehydrateInCodeBlocks) {
      const result = this.vault.rehydrateText(text);
      this.recordRehydration(context, result.rehydrated);
      return result.text;
    }
    const parts = text.split(/(```[\s\S]*?```)/g);
    return parts
      .map((part) => {
        if (part.startsWith("```")) return part;
        const result = this.vault.rehydrateText(part);
        this.recordRehydration(context, result.rehydrated);
        return result.text;
      })
      .join("");
  }

  private collectClassifierTexts(value: unknown, out: Set<string>, depth = 0): void {
    if (depth > 12) return;
    if (typeof value === "string") {
      if (
        value.length >= 3 &&
        value.length <= this.policy.detectors.classifier.maxChars &&
        !value.startsWith("data:")
      ) {
        out.add(value);
        const trimmed = value.trim();
        if (
          (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
          trimmed.length <= this.policy.detectors.classifier.maxChars
        ) {
          try {
            this.collectClassifierTexts(JSON.parse(trimmed) as unknown, out, depth + 1);
          } catch {
            // not JSON; keep the raw string
          }
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) this.collectClassifierTexts(item, out, depth + 1);
      return;
    }
    if (!isPlainObject(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (SCHEMA_KEYS.has(key) || key === "encrypted_content" || key === "signature") continue;
      this.collectClassifierTexts(child, out, depth + 1);
    }
  }

  async prepareClassifier(texts: Iterable<string>): Promise<void> {
    if (this.isOff || !this.policy.detectors.classifier.enabled) return;
    const cfg = this.policy.detectors.classifier;
    const unique = [...new Set(texts)].filter(
      (text) => text.length >= 3 && text.length <= cfg.maxChars,
    );
    if (unique.length === 0) return;
    for (let offset = 0; offset < unique.length; offset += cfg.batchSize) {
      const batch = unique.slice(offset, offset + cfg.batchSize);
      const started = performance.now();
      const result = await this.classifier.classify(batch, {
        threshold: cfg.threshold,
        timeoutMs: cfg.timeoutMs,
      });
      const latencyMs = performance.now() - started;
      if (this.recordAudit) {
        recordPrivacyClassifier({
          latencyMs,
          timeout: result.timedOut,
          degraded: result.error !== undefined,
        });
      }
      this.emitPrivacy({
        type: "privacy.classifier",
        at: new Date().toISOString(),
        model: cfg.model,
        latencyMs: Math.round(latencyMs * 1000) / 1000,
        timeout: result.timedOut,
        degraded: result.error !== undefined,
      });
      if (result.error !== undefined) {
        if (!this.isAudit && cfg.requireClassifier && this.policy.failMode === "closed") {
          this.block(
            `Privacy classifier unavailable: ${result.error}`,
            "classifier.unavailable",
            "classifier.unavailable",
            503,
          );
        }
        continue;
      }
      for (let i = 0; i < batch.length; i++) {
        const text = batch[i]!;
        const spans = (result.spans[i] ?? []).filter(
          (span) => span.start >= 0 && span.end > span.start && span.end <= text.length,
        );
        this.classifierSpans.set(text, classifierSpansToPrivacySpans(spans));
      }
    }
  }

  async prepareRequest(request: Record<string, unknown>): Promise<void> {
    if (this.isOff || !this.policy.detectors.classifier.enabled) return;
    const texts = new Set<string>();
    this.collectClassifierTexts(request, texts);
    await this.prepareClassifier(texts);
  }

  async prepareResponse(response: unknown): Promise<void> {
    if (this.isOff || !this.policy.detectors.classifier.enabled) return;
    const texts = new Set<string>();
    this.collectClassifierTexts(response, texts);
    await this.prepareClassifier(texts);
  }

  sanitizeText(text: string, options: SanitizeTextOptions): SanitizeTextResult {
    if (
      this.isOff ||
      text.length === 0 ||
      (!options.ignoreDirection && !this.directionEnabled(options.direction))
    ) {
      return { text, findings: [], changed: false };
    }
    const spans = this.detect(text);
    const localFindings: PrivacyFindingRecord[] = [];
    if (spans.length === 0) {
      if (!this.isAudit && options.direction === "outbound" && options.rehydrate !== false) {
        const rehydrated = this.rehydrateOutbound(text, options.channel);
        return { text: rehydrated, findings: [], changed: rehydrated !== text };
      }
      return { text, findings: [], changed: false };
    }
    let out = "";
    let cursor = 0;
    let changed = false;
    for (const span of spans) {
      out += text.slice(cursor, span.start);
      const value = text.slice(span.start, span.end);
      const action = this.actionFor(span, options.direction);
      if (action === "audit" || action === "keep") {
        out += value;
        if (options.recordFindings !== false) {
          const before = this.findings.length;
          this.recordSpan(
            span,
            action,
            options.direction,
            options.fieldPath,
            undefined,
            this.policy.audit.logPreview ? this.findingPreview(text, span) : undefined,
          );
          localFindings.push(...this.findings.slice(before));
        }
      } else {
        if (action === "block" && options.recordFindings !== false) {
          this.block(
            `Privacy Shield blocked ${span.kind} (${span.ruleId})`,
            span.ruleId,
            span.kind,
            403,
          );
        }
        const applied = this.applyAction(value, span, action);
        out += applied.replacement;
        changed = changed || applied.replacement !== value;
        if (options.recordFindings !== false) {
          const before = this.findings.length;
          this.recordSpan(
            span,
            action,
            options.direction,
            options.fieldPath,
            applied.tokenId,
            this.policy.audit.logPreview ? this.findingPreview(text, span) : undefined,
          );
          localFindings.push(...this.findings.slice(before));
        }
      }
      cursor = span.end;
    }
    out += text.slice(cursor);
    if (!this.isAudit && options.direction === "outbound" && options.rehydrate !== false) {
      const rehydrated = this.rehydrateOutbound(out, options.channel);
      changed = changed || rehydrated !== out;
      out = rehydrated;
    }
    return { text: out, findings: localFindings, changed };
  }

  private sanitizeString(value: string, state: WalkState): string {
    const trimmed = value.trimStart();
    if (state.media === "image" && /^data:image\//i.test(trimmed)) {
      if (this.policy.images !== "allow") {
        this.blockMedia(
          "Privacy Shield blocked an image input",
          "media.image",
          "media.image",
          state.direction,
          state.path,
          state.recordFindings !== false,
        );
      }
      return value;
    }
    if (state.media === "audio" && /^data:audio\//i.test(trimmed)) {
      if (this.policy.audio !== "allow") {
        this.blockMedia(
          "Privacy Shield blocked an audio input",
          "media.audio",
          "media.audio",
          state.direction,
          state.path,
          state.recordFindings !== false,
        );
      }
      return value;
    }
    const result = this.sanitizeText(value, {
      direction: state.direction,
      fieldPath: state.path,
      ...(state.rehydrate !== undefined ? { rehydrate: state.rehydrate } : {}),
      ...(state.recordFindings !== undefined ? { recordFindings: state.recordFindings } : {}),
      ...(state.channel !== undefined ? { channel: state.channel } : {}),
    });
    return result.text;
  }

  private sanitizeTools(tools: unknown[], state: WalkState): unknown[] {
    return tools.map((tool, index) => {
      if (!isPlainObject(tool))
        return this.walkJson(tool, { ...state, path: `${state.path}[${index}]` });
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(tool)) {
        const path = `${state.path}[${index}].${key}`;
        if (key === "description" && typeof value === "string") {
          out[key] = this.sanitizeString(value, { ...state, path, inTools: true });
        } else if (key === "function" && isPlainObject(value)) {
          const fnOut: Record<string, unknown> = {};
          for (const [fnKey, fnValue] of Object.entries(value)) {
            if (fnKey === "description" && typeof fnValue === "string") {
              fnOut[fnKey] = this.sanitizeString(fnValue, {
                ...state,
                path: `${path}.description`,
                inTools: true,
              });
            } else if (fnKey === "parameters" || fnKey === "name" || fnKey === "strict") {
              fnOut[fnKey] = fnValue;
            } else {
              fnOut[fnKey] = this.walkJson(fnValue, {
                ...state,
                path: `${path}.${fnKey}`,
                inTools: true,
              });
            }
          }
          out[key] = fnOut;
        } else if (
          key === "parameters" ||
          key === "input_schema" ||
          key === "name" ||
          key === "type" ||
          key === "strict"
        ) {
          out[key] = value;
        } else {
          out[key] = this.walkJson(value, { ...state, path, inTools: true });
        }
      }
      return out;
    });
  }

  private shouldSkipKey(key: string, state: WalkState): boolean {
    if (state.inToolArgs === true || state.metadata === true) return false;
    if (STRUCTURAL_KEYS.has(key)) return true;
    if (SCHEMA_KEYS.has(key)) return true;
    if (
      key === "name" &&
      (state.inTools ||
        state.path.includes("tool_calls") ||
        state.path.includes("function_call") ||
        state.path.includes("tool_use") ||
        state.path.includes("mcp_call") ||
        state.path.includes("mcp_tool_use") ||
        state.path.includes("server_tool_use") ||
        state.path.includes("custom_tool_call"))
    ) {
      return true;
    }
    if (
      key === "arguments" &&
      state.skipToolArgs &&
      (state.path.includes("tool_calls") ||
        state.path.includes("function_call") ||
        state.path.includes("mcp_call") ||
        state.path.includes("mcp_approval_request") ||
        state.path.includes("local_shell_call") ||
        state.path.includes("shell_call"))
    ) {
      return true;
    }
    if (
      key === "input" &&
      state.skipToolArgs &&
      (state.path.includes("tool_use") ||
        state.path.includes("mcp_tool_use") ||
        state.path.includes("server_tool_use") ||
        state.path.includes("custom_tool_call"))
    ) {
      return true;
    }
    return false;
  }

  private walkJson(value: unknown, state: WalkState): unknown {
    const depth = state.depth ?? 0;
    if (depth > 64) return value;
    const seen = state.seen ?? new WeakSet<object>();
    if (typeof value === "string") return this.sanitizeString(value, state);
    if (Array.isArray(value)) {
      if (seen.has(value)) return value;
      seen.add(value);
      return value.map((item, index) =>
        this.walkJson(item, {
          ...state,
          path: `${state.path}[${index}]`,
          depth: depth + 1,
          seen,
        }),
      );
    }
    if (!isPlainObject(value)) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = {};
    const isToolCallObject =
      state.skipToolArgs &&
      (value["type"] === "function_call" ||
        value["type"] === "custom_tool_call" ||
        value["type"] === "mcp_call" ||
        value["type"] === "mcp_approval_request" ||
        value["type"] === "local_shell_call" ||
        value["type"] === "shell_call" ||
        value["type"] === "tool_use" ||
        value["type"] === "mcp_tool_use" ||
        value["type"] === "server_tool_use");
    const mediaType = typeof value["type"] === "string" ? value["type"] : undefined;
    const isImageObject =
      mediaType === "image" || mediaType === "input_image" || mediaType === "image_url";
    const isAudioObject = mediaType === "input_audio" || mediaType === "audio";
    const media = isImageObject ? "image" : isAudioObject ? "audio" : state.media;
    if (isImageObject && this.policy.images !== "allow") {
      this.blockMedia(
        "Privacy Shield blocked an image input",
        "media.image",
        "media.image",
        state.direction,
        state.path,
        state.recordFindings !== false,
      );
    }
    if (isAudioObject && this.policy.audio !== "allow") {
      this.blockMedia(
        "Privacy Shield blocked an audio input",
        "media.audio",
        "media.audio",
        state.direction,
        state.path,
        state.recordFindings !== false,
      );
    }
    for (const [key, child] of Object.entries(value)) {
      const path = `${state.path}.${key}`;
      const safeKey =
        state.metadata === true
          ? this.sanitizeString(key, { ...state, path, rehydrate: false })
          : key;
      if (isToolCallObject && (key === "arguments" || key === "input")) {
        out[safeKey] = child;
        continue;
      }
      if (key === "tools" && Array.isArray(child)) {
        out[safeKey] = this.sanitizeTools(child, { ...state, path });
        continue;
      }
      if (key === "input_audio") {
        if (this.policy.audio !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an audio input",
            "media.audio",
            "media.audio",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        out[safeKey] = child;
        continue;
      }
      if (
        key === "audio" &&
        isPlainObject(child) &&
        (typeof child["data"] === "string" ||
          typeof child["id"] === "string" ||
          child["type"] === "audio")
      ) {
        if (this.policy.audio !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an audio input",
            "media.audio",
            "media.audio",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        out[safeKey] = child;
        continue;
      }
      if (key === "b64_json") {
        if (this.policy.images !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an image response",
            "media.image",
            "media.image",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        out[safeKey] = child;
        continue;
      }
      if (
        media === "image" &&
        (key === "url" || key === "image_url") &&
        typeof child === "string" &&
        /^data:image\//i.test(child.trimStart())
      ) {
        if (this.policy.images !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an image input",
            "media.image",
            "media.image",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        out[safeKey] = child;
        continue;
      }
      if (
        media === "audio" &&
        (key === "url" || key === "audio" || key === "input_audio") &&
        typeof child === "string" &&
        /^data:audio\//i.test(child.trimStart())
      ) {
        if (this.policy.audio !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an audio input",
            "media.audio",
            "media.audio",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        out[safeKey] = child;
        continue;
      }
      if (key === "data" && typeof child === "string" && (media === "image" || media === "audio")) {
        if (media === "image" && this.policy.images !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an image input",
            "media.image",
            "media.image",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        if (media === "audio" && this.policy.audio !== "allow") {
          this.blockMedia(
            "Privacy Shield blocked an audio input",
            "media.audio",
            "media.audio",
            state.direction,
            path,
            state.recordFindings !== false,
          );
        }
        out[safeKey] = child;
        continue;
      }
      if (isImageObject && key === "source" && isPlainObject(child)) {
        const sourceOut: Record<string, unknown> = {};
        for (const [sourceKey, sourceValue] of Object.entries(child)) {
          if (sourceKey === "data" && typeof sourceValue === "string") {
            sourceOut[sourceKey] = sourceValue;
          } else {
            sourceOut[sourceKey] = this.walkJson(sourceValue, {
              ...state,
              path: `${path}.${sourceKey}`,
              depth: depth + 1,
              seen,
            });
          }
        }
        out[safeKey] = sourceOut;
        continue;
      }
      if ((isImageObject || isAudioObject) && key === "data" && typeof child === "string") {
        out[safeKey] = child;
        continue;
      }
      if (
        key === "encrypted_content" &&
        typeof child === "string" &&
        child.startsWith("mpx-compaction.v1.")
      ) {
        const summary = decodeProxyCompaction(child);
        if (summary !== undefined) {
          const sanitized = this.sanitizeText(summary, {
            direction: state.direction,
            fieldPath: path,
            ...(state.rehydrate !== undefined ? { rehydrate: state.rehydrate } : {}),
            ...(state.recordFindings !== undefined ? { recordFindings: state.recordFindings } : {}),
          }).text;
          out[safeKey] = encodeProxyCompaction(sanitized);
          continue;
        }
      }
      if (this.shouldSkipKey(key, state)) {
        out[safeKey] = child;
        continue;
      }
      if (key === "metadata" || key === "headers") {
        if (isPlainObject(child)) {
          const nested: Record<string, unknown> = {};
          const childMetadata = true;
          for (const [metaKey, metaValue] of Object.entries(child)) {
            const metaPath = `${path}.${metaKey}`;
            const safeMetaKey = this.sanitizeString(metaKey, {
              ...state,
              path: metaPath,
              rehydrate: false,
            });
            nested[safeMetaKey] = this.walkJson(metaValue, {
              ...state,
              path: metaPath,
              depth: depth + 1,
              seen,
              metadata: childMetadata,
            });
          }
          out[safeKey] = nested;
        } else {
          out[safeKey] = child;
        }
        continue;
      }
      if (
        key === "arguments" &&
        typeof child === "string" &&
        (path.includes("tool_calls") ||
          path.includes("function_call") ||
          path.includes("mcp_call") ||
          path.includes("mcp_approval_request") ||
          path.includes("local_shell_call") ||
          path.includes("shell_call"))
      ) {
        if (state.direction === "outbound" && state.skipToolArgs) {
          out[safeKey] = child;
          continue;
        }
        const parsed = this.tryParseJson(child);
        if (parsed !== undefined) {
          out[safeKey] = JSON.stringify(
            this.walkJson(parsed, {
              ...state,
              path,
              depth: depth + 1,
              seen,
              inToolArgs: true,
            }),
          );
        } else {
          out[safeKey] = this.sanitizeString(child, { ...state, path, inToolArgs: true });
        }
        continue;
      }
      if (
        key === "input" &&
        typeof child === "string" &&
        (path.includes("tool_use") ||
          path.includes("mcp_tool_use") ||
          path.includes("server_tool_use") ||
          path.includes("custom_tool_call"))
      ) {
        if (state.direction === "outbound" && state.skipToolArgs) {
          out[safeKey] = child;
          continue;
        }
        const parsed = this.tryParseJson(child);
        if (parsed !== undefined) {
          out[safeKey] = JSON.stringify(
            this.walkJson(parsed, {
              ...state,
              path,
              depth: depth + 1,
              seen,
              inToolArgs: true,
            }),
          );
        } else {
          out[safeKey] = this.sanitizeString(child, { ...state, path, inToolArgs: true });
        }
        continue;
      }
      const childChannel =
        key === "reasoning" ||
        key === "reasoning_content" ||
        key === "thinking" ||
        key === "reasoning_text" ||
        key === "summary_text"
          ? "reasoning"
          : state.channel;
      out[safeKey] = this.walkJson(child, {
        ...state,
        path,
        depth: depth + 1,
        seen,
        ...(media !== undefined ? { media } : {}),
        ...(childChannel !== undefined ? { channel: childChannel } : {}),
      });
    }
    return out;
  }

  private tryParseJson(text: string): unknown | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  }

  sanitizeJson(value: unknown, options: SanitizeJsonOptions): unknown {
    if (this.isOff || !this.directionEnabled(options.direction)) return value;
    return this.walkJson(value, {
      direction: options.direction,
      path: options.fieldPath ?? "$",
      skipToolArgs: options.skipToolArgs ?? false,
      ...(options.rehydrate !== undefined ? { rehydrate: options.rehydrate } : {}),
      ...(options.recordFindings !== undefined ? { recordFindings: options.recordFindings } : {}),
      inTools: false,
    });
  }

  sanitizeRequest(
    request: Record<string, unknown>,
    _protocol: PrivacyProtocol,
  ): SanitizeRequestResult {
    if (this.isOff || !this.policy.directions.inbound) {
      return {
        request,
        findings: [],
        ...(this.blocked !== undefined ? { blocked: this.blocked } : {}),
      };
    }
    const started = performance.now();
    const sanitized = this.walkJson(request, {
      direction: "inbound",
      path: "$",
      skipToolArgs: false,
      inTools: false,
    }) as Record<string, unknown>;
    this.recordStage("inbound", started);
    return {
      request: sanitized,
      findings: [...this.findings],
      ...(this.blocked !== undefined ? { blocked: this.blocked } : {}),
    };
  }

  sanitizeResponse(
    response: unknown,
    _protocol: PrivacyProtocol,
    options: { requestTools?: unknown[]; rehydrate?: boolean; recordFindings?: boolean } = {},
  ): SanitizeResponseResult {
    if (this.isOff)
      return {
        response,
        findings: [],
        ...(this.blocked !== undefined ? { blocked: this.blocked } : {}),
      };
    let out = response;
    if (this.policy.directions.outbound) {
      const started = performance.now();
      out = this.walkJson(response, {
        direction: "outbound",
        path: "$",
        skipToolArgs: true,
        ...(options.rehydrate !== undefined ? { rehydrate: options.rehydrate } : {}),
        ...(options.recordFindings !== undefined ? { recordFindings: options.recordFindings } : {}),
        inTools: false,
      });
      this.recordStage("outbound", started);
    }
    if (this.policy.directions.toolCalls) {
      const started = performance.now();
      out = processToolCalls(this, out, options.requestTools, {
        ...(options.rehydrate !== undefined ? { rehydrate: options.rehydrate } : {}),
        ...(options.recordFindings !== undefined ? { recordFindings: options.recordFindings } : {}),
      });
      this.recordStage("tool", started);
    }
    return {
      response: out,
      findings: [...this.findings],
      ...(this.blocked !== undefined ? { blocked: this.blocked } : {}),
    };
  }

  sanitizeForStorage(value: unknown, options: { recordFindings?: boolean } = {}): unknown {
    if (this.isOff || !this.policy.directions.storage) return value;
    const started = performance.now();
    const out = this.walkJson(value, {
      direction: "storage",
      path: "$",
      skipToolArgs: false,
      ...(options.recordFindings !== undefined ? { recordFindings: options.recordFindings } : {}),
      inTools: false,
    });
    this.recordStage("storage", started);
    return out;
  }

  sanitizeForResponseStore(value: unknown, options: { recordFindings?: boolean } = {}): unknown {
    if (!this.policy.storage.redactResponseStore) return value;
    return this.sanitizeForStorage(value, options);
  }

  sanitizeError(message: string): string {
    if (this.isOff || !this.policy.storage.redactErrors) return message;
    return this.sanitizeText(message, {
      direction: "storage",
      fieldPath: "error",
      ignoreDirection: true,
    }).text;
  }

  rehydrateText(text: string): string {
    return this.vault.rehydrateText(text).text;
  }

  streamingHoldback(): number {
    const base = Math.max(
      this.policy.streaming.holdbackChars,
      this.policy.detectors.classifier.enabled ? this.policy.streaming.holdbackCharsClassifier : 0,
      64,
      this.vault.maxSurrogateLength(),
      this.vault.maxTokenLength(),
    );
    return Math.min(4096, base);
  }

  stats(): Record<string, unknown> {
    const byKind: Record<string, number> = {};
    const byAction: Record<string, number> = {};
    for (const finding of this.findings) {
      byKind[finding.kind] = (byKind[finding.kind] ?? 0) + 1;
      byAction[finding.action] = (byAction[finding.action] ?? 0) + 1;
    }
    return {
      requestId: this.requestId,
      mode: this.policy.mode,
      profile: this.policy.profile,
      findings: this.findings.length,
      byKind,
      byAction,
      blocked: this.blocked !== undefined,
      vaultBackend: this.vault.backendKind,
      latencyMs: Date.now() - this.startedAt,
    };
  }
}
