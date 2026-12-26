import type {
  PrivacyAction,
  PrivacyCommandPolicyRule,
} from "@model-proxy/contracts/schemas/privacy.ts";

import type { PrivacyContext } from "./context.ts";
import { evaluateCommandPolicy, parseShellCommand } from "./detectors/command.ts";
import type { PrivacyRehydrateRule } from "./types.ts";

type DeniedAction = "block" | "keep" | "redact";

interface ToolCallResult {
  value: unknown;
  blocked: boolean;
  blockedRuleId?: string;
}

export interface ToolCallOptions {
  rehydrate?: boolean;
  recordFindings?: boolean;
  onBlocked?: (ruleId: string) => void;
}

interface RehydrateState {
  argsRoot: unknown;
  blocked: boolean;
  changed: boolean;
  rehydrate: boolean;
  recordFindings: boolean;
  blockReason?: string;
  blockRuleId?: string;
  blockKind?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // fall through to JSON clone
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function addToolFinding(
  ctx: PrivacyContext,
  options: {
    ruleId: string;
    kind: string;
    action: PrivacyAction;
    fieldPath?: string;
    spanLength?: number;
    confidence?: number;
  },
): void {
  ctx.addFinding({
    ruleId: options.ruleId,
    kind: options.kind,
    action: options.action,
    source: "tool",
    direction: "tool_call",
    ...(options.fieldPath !== undefined ? { fieldPath: options.fieldPath } : {}),
    spanLength: options.spanLength ?? 0,
    confidence: options.confidence ?? 1,
    at: new Date().toISOString(),
    requestId: ctx.requestId,
    ...(ctx.model !== undefined ? { model: ctx.model } : {}),
  });
}

function toolMatches(pattern: string, name: string): boolean {
  if (pattern === "*" || pattern === name) return true;
  if (pattern.endsWith(".*") && !pattern.slice(0, -2).includes("*")) {
    return name.startsWith(pattern.slice(0, -1));
  }
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(name);
}

function normalizePath(path: string): string {
  return path.replace(/\[(\d+)\]/g, ".$1");
}

function pathMatches(pattern: string, path: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  const normalizedPattern = normalizePath(pattern);
  const normalizedPath = normalizePath(path);
  if (normalizedPattern === normalizedPath) return true;
  if (!normalizedPattern.includes(".") && normalizedPath.endsWith(`.${normalizedPattern}`))
    return true;
  const patternParts = normalizedPattern.split(".");
  const pathParts = normalizedPath.length === 0 ? [] : normalizedPath.split(".");
  const match = (pi: number, si: number): boolean => {
    if (pi === patternParts.length) return si === pathParts.length;
    const part = patternParts[pi]!;
    if (part === "**") {
      for (let next = si; next <= pathParts.length; next++) {
        if (match(pi + 1, next)) return true;
      }
      return false;
    }
    if (si >= pathParts.length) return false;
    if (part === "*" || part === pathParts[si]) return match(pi + 1, si + 1);
    return false;
  };
  return match(0, 0);
}

function kindMatches(patterns: string[], kind: string): boolean {
  for (const pattern of patterns) {
    if (pattern === "*" || pattern === kind) return true;
    if (pattern.endsWith(".*") && kind.startsWith(pattern.slice(0, -1))) return true;
    if (!pattern.includes(".") && kind.startsWith(`${pattern}.`)) return true;
  }
  return false;
}

function resolveDeniedAction(ctx: PrivacyContext, kind: string): DeniedAction {
  const configured = ctx.policy.toolPolicy.onDeniedRehydrate;
  if (typeof configured === "string") return configured;
  const prefix = kind.split(".")[0] ?? kind;
  const exact = configured[kind];
  if (exact !== undefined) return exact;
  const byPrefix = configured[prefix];
  if (byPrefix !== undefined) return byPrefix;
  if (configured["secret"] !== undefined && kind.startsWith("secret.")) return configured["secret"];
  if (configured["pii"] !== undefined && kind.startsWith("pii.")) return configured["pii"];
  return kind.startsWith("pii.") ? "keep" : "block";
}

function findRehydrateRules(ctx: PrivacyContext, toolName: string): PrivacyRehydrateRule[] {
  return ctx.policy.toolPolicy.rehydrateRules.filter((rule) => toolMatches(rule.tool, toolName));
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      out.push(key);
      collectStrings(child, out);
    }
  }
  return out;
}

function collectDestinationStrings(value: unknown, out: string[] = []): string[] {
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (
        ["url", "destination", "host", "origin", "endpoint", "target"].includes(
          key.toLowerCase(),
        ) &&
        typeof child === "string"
      ) {
        out.push(child);
      } else {
        collectDestinationStrings(child, out);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectDestinationStrings(item, out);
  }
  return out;
}

function hostMatches(pattern: string, host: string): boolean {
  const normalizedPattern = pattern.toLowerCase();
  const normalizedHost = host.toLowerCase();
  if (normalizedPattern === normalizedHost) return true;
  if (normalizedPattern.startsWith("*.")) {
    const suffix = normalizedPattern.slice(1);
    return normalizedHost.endsWith(suffix) || normalizedHost === normalizedPattern.slice(2);
  }
  if (normalizedPattern.includes("*")) {
    const escaped = normalizedPattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(normalizedHost);
  }
  return false;
}

function destinationAllowed(rule: PrivacyRehydrateRule, argsRoot: unknown): boolean {
  if (rule.destinations === undefined || rule.destinations.length === 0) return true;
  const candidates = collectDestinationStrings(argsRoot);
  if (candidates.length === 0) return false;
  return candidates.every((candidate) => {
    let host = candidate;
    try {
      host = new URL(candidate).hostname;
    } catch {
      // treat as hostname/path
    }
    return rule.destinations!.some((destination) => hostMatches(destination, host));
  });
}

function findToolSchema(
  requestTools: unknown[] | undefined,
  name: string,
): Record<string, unknown> | undefined {
  if (requestTools === undefined) return undefined;
  for (const tool of requestTools) {
    if (!isPlainObject(tool)) continue;
    const fn = tool["function"];
    if (isPlainObject(fn) && fn["name"] === name) {
      const parameters = fn["parameters"];
      if (isPlainObject(parameters)) return parameters;
    }
    if (tool["name"] === name) {
      const schema = tool["input_schema"] ?? tool["parameters"];
      if (isPlainObject(schema)) return schema;
    }
  }
  return undefined;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected: unknown, value: unknown): boolean {
  if (typeof expected === "string") {
    const actual = jsonTypeOf(value);
    if (expected === "number") return actual === "number" || actual === "integer";
    return actual === expected;
  }
  if (Array.isArray(expected)) return expected.some((entry) => typeMatches(entry, value));
  return true;
}

function validateSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path = "$",
  depth = 0,
): string[] {
  if (depth > 32) return [`${path}: schema validation depth limit exceeded`];
  const issues: string[] = [];
  const expectedType = schema["type"];
  if (expectedType !== undefined && !typeMatches(expectedType, value)) {
    issues.push(
      `${path}: expected ${Array.isArray(expectedType) ? expectedType.join("|") : String(expectedType)}, got ${jsonTypeOf(value)}`,
    );
    return issues;
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (JSON.stringify(schema["const"]) !== JSON.stringify(value)) {
      issues.push(`${path}: value does not match const`);
    }
  }
  const enumValues = schema["enum"];
  if (
    Array.isArray(enumValues) &&
    !enumValues.some((entry) => JSON.stringify(entry) === JSON.stringify(value))
  ) {
    issues.push(`${path}: value is not in enum`);
  }
  if (typeof value === "string" && typeof schema["pattern"] === "string") {
    try {
      if (!new RegExp(schema["pattern"]).test(value)) {
        issues.push(`${path}: value does not match pattern`);
      }
    } catch {
      issues.push(`${path}: schema pattern is invalid`);
    }
  }
  const anyOf = schema["anyOf"];
  if (Array.isArray(anyOf) && anyOf.length > 0) {
    const matched = anyOf.some(
      (candidate) =>
        isPlainObject(candidate) && validateSchema(candidate, value, path, depth + 1).length === 0,
    );
    if (!matched) issues.push(`${path}: value does not match anyOf`);
  }
  const oneOf = schema["oneOf"];
  if (Array.isArray(oneOf) && oneOf.length > 0) {
    const matches = oneOf.filter(
      (candidate) =>
        isPlainObject(candidate) && validateSchema(candidate, value, path, depth + 1).length === 0,
    ).length;
    if (matches !== 1) issues.push(`${path}: value must match exactly one oneOf schema`);
  }
  const allOf = schema["allOf"];
  if (Array.isArray(allOf)) {
    for (const candidate of allOf) {
      if (isPlainObject(candidate)) {
        issues.push(...validateSchema(candidate, value, path, depth + 1));
      }
    }
  }
  if (isPlainObject(value)) {
    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) {
          issues.push(`${path}.${key}: required property missing`);
        }
      }
    }
    const properties = schema["properties"];
    if (isPlainObject(properties)) {
      for (const [key, childSchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(value, key) && isPlainObject(childSchema)) {
          issues.push(...validateSchema(childSchema, value[key], `${path}.${key}`, depth + 1));
        }
      }
    }
    if (schema["additionalProperties"] === false) {
      const allowed = isPlainObject(properties) ? properties : {};
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(allowed, key)) {
          issues.push(`${path}.${key}: additional property not allowed`);
        }
      }
    }
  }
  if (Array.isArray(value)) {
    const items = schema["items"];
    if (isPlainObject(items)) {
      for (let i = 0; i < value.length; i++) {
        issues.push(...validateSchema(items, value[i], `${path}[${i}]`, depth + 1));
      }
    }
  }
  return issues;
}

function extractCommandStrings(args: unknown): string[] {
  const out: string[] = [];
  const commandKeys = new Set([
    "command",
    "cmd",
    "script",
    "code",
    "input",
    "args",
    "arguments",
    "shell",
    "exec",
  ]);
  const visit = (value: unknown, depth: number): void => {
    if (depth > 16) return;
    if (typeof value === "string") {
      if (value.trim().length > 0) out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isPlainObject(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (commandKeys.has(key.toLowerCase())) {
        visit(child, depth + 1);
      } else if (isPlainObject(child) || Array.isArray(child)) {
        visit(child, depth + 1);
      }
    }
  };
  if (typeof args === "string") {
    if (args.trim().length > 0) out.push(args);
    return out;
  }
  visit(args, 0);
  return out;
}

function blockedArgs(originalWasString: boolean, reason: string): unknown {
  const payload = { error: `Privacy Shield blocked tool call: ${reason}` };
  return originalWasString ? JSON.stringify(payload) : payload;
}

export function blockedToolNotice(ruleId: string | undefined): string {
  return ruleId !== undefined
    ? `Tool call blocked by privacy policy (rule: ${ruleId}). No command was executed.`
    : "Tool call blocked by privacy policy. No command was executed.";
}

function blockedResult(
  ctx: PrivacyContext,
  originalWasString: boolean,
  reason: string,
  ruleId: string,
  options: ToolCallOptions,
): ToolCallResult {
  options.onBlocked?.(ruleId);
  return {
    value: blockedArgs(originalWasString, ctx.sanitizeError(reason)),
    blocked: true,
    blockedRuleId: ruleId,
  };
}

function appendOpenAiMessageText(message: Record<string, unknown>, text: string): void {
  const content = message["content"];
  if (typeof content === "string") {
    message["content"] = content.length > 0 ? `${content}\n\n${text}` : text;
    return;
  }
  if (Array.isArray(content)) {
    content.push({ type: "text", text });
    return;
  }
  message["content"] = text;
}

function applyBlock(
  ctx: PrivacyContext,
  reason: string,
  ruleId: string,
  kind: string,
  toolName: string,
): void {
  if (ctx.findingsSuppressed) return;
  if (ctx.policy.toolPolicy.blockResponse === "http_403") {
    ctx.block(reason, ruleId, kind, 403, toolName);
  } else {
    ctx.noteToolBlocked(reason, ruleId, kind, toolName);
  }
}

function evaluateBlockRules(
  ctx: PrivacyContext,
  toolName: string,
  args: unknown,
  options: { auditOnly?: boolean } = {},
): { blocked: boolean; reason?: string; ruleId?: string; kind?: string } {
  const auditOnly = options.auditOnly === true;
  const strings = collectStrings(args);
  const tokens = strings.flatMap((text) => ctx.vault.findTokensInText(text));
  const surrogates = strings.flatMap((text) => ctx.vault.findSurrogatesInText(text));
  const rawSecret = strings.some((text) =>
    ctx.detect(text).some((span) => span.kind.startsWith("secret.")),
  );
  const hasSecret =
    rawSecret ||
    tokens.some(({ entry }) => !entry.kind.startsWith("pii.")) ||
    surrogates.some(({ entry }) => !entry.kind.startsWith("pii."));
  const hasAny = rawSecret || tokens.length > 0 || surrogates.length > 0;

  for (const rule of ctx.policy.toolPolicy.blockRules) {
    if (!toolMatches(rule.tool, toolName)) continue;
    if (rule.deny_if === "contains_secret_token" && hasSecret) {
      const reason = rule.reason ?? `tool '${toolName}' may not receive secret tokens`;
      addToolFinding(ctx, {
        ruleId: `tool.block.${rule.tool}`,
        kind: "tool.secret_token",
        action: auditOnly ? "audit" : "block",
        fieldPath: "arguments",
      });
      if (!auditOnly)
        return {
          blocked: true,
          reason,
          ruleId: `tool.block.${rule.tool}`,
          kind: "tool.secret_token",
        };
      continue;
    }
    if (rule.deny_if === "contains_any_token" && hasAny) {
      const reason = rule.reason ?? `tool '${toolName}' may not receive vault tokens`;
      addToolFinding(ctx, {
        ruleId: `tool.block.${rule.tool}`,
        kind: "tool.vault_token",
        action: auditOnly ? "audit" : "block",
        fieldPath: "arguments",
      });
      if (!auditOnly)
        return {
          blocked: true,
          reason,
          ruleId: `tool.block.${rule.tool}`,
          kind: "tool.vault_token",
        };
      continue;
    }
    if (rule.command_policy !== undefined) {
      const commands = extractCommandStrings(args);
      const policyRules: PrivacyCommandPolicyRule[] =
        ctx.ruleSet.commandRuleSets.get(rule.command_policy) ?? [];
      if (policyRules.length === 0 && ctx.policy.toolPolicy.failClosedOnParseError) {
        const reason = `command policy '${rule.command_policy}' is not configured`;
        addToolFinding(ctx, {
          ruleId: "tool.command_policy_missing",
          kind: "tool.command",
          action: auditOnly ? "audit" : "block",
          fieldPath: "command",
        });
        if (!auditOnly) {
          return {
            blocked: true,
            reason,
            ruleId: "tool.command_policy_missing",
            kind: "tool.command",
          };
        }
      }
      for (const command of commands) {
        const parsed = parseShellCommand(command);
        const findings = evaluateCommandPolicy(parsed, policyRules, {
          failClosedOnParseError: ctx.policy.toolPolicy.failClosedOnParseError,
        });
        for (const finding of findings) {
          const action: PrivacyAction =
            finding.action === "block" && !auditOnly ? "block" : "audit";
          addToolFinding(ctx, {
            ruleId: finding.ruleId,
            kind: "tool.command",
            action,
            fieldPath: "command",
            spanLength: command.length,
          });
          if (finding.action === "block" && !auditOnly) {
            const reason = rule.reason ?? finding.reason;
            return { blocked: true, reason, ruleId: finding.ruleId, kind: "tool.command" };
          }
        }
      }
    }
  }
  return { blocked: false };
}

function processStringValue(
  ctx: PrivacyContext,
  value: string,
  path: string,
  rules: PrivacyRehydrateRule[],
  state: RehydrateState,
): string {
  if (value.length === 0) return value;
  let current = value;
  const rawSanitized = ctx.sanitizeText(current, {
    direction: "tool_call",
    fieldPath: path,
    recordFindings: state.recordFindings,
  }).text;
  if (rawSanitized !== current) {
    current = rawSanitized;
    state.changed = true;
  }
  const tokens = ctx.vault.findTokensInText(current);
  const surrogates = ctx.vault.findSurrogatesInText(current);
  if (tokens.length === 0 && surrogates.length === 0) return current;

  const seen = new Set<string>();
  const replacements: Array<{ needle: string; entryKind: string; allowed: boolean }> = [];
  for (const { token, entry } of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    const allowed =
      rules.some(
        (rule) =>
          rule.arg_paths.some((pattern) => pathMatches(pattern, path)) &&
          kindMatches(rule.secret_kinds, entry.kind) &&
          destinationAllowed(rule, state.argsRoot),
      ) ||
      (rules.length === 0 && ctx.policy.toolPolicy.defaultRehydrate === "allow");
    replacements.push({ needle: token, entryKind: entry.kind, allowed });
  }
  for (const { surrogate, entry } of surrogates) {
    if (seen.has(surrogate)) continue;
    seen.add(surrogate);
    const allowed =
      rules.some(
        (rule) =>
          rule.arg_paths.some((pattern) => pathMatches(pattern, path)) &&
          kindMatches(rule.secret_kinds, entry.kind) &&
          destinationAllowed(rule, state.argsRoot),
      ) ||
      (rules.length === 0 && ctx.policy.toolPolicy.defaultRehydrate === "allow");
    replacements.push({ needle: surrogate, entryKind: entry.kind, allowed });
  }

  let out = current;
  for (const replacement of replacements) {
    const entry =
      ctx.vault.lookupToken(replacement.needle) ?? ctx.vault.lookupSurrogate(replacement.needle);
    if (entry === undefined) continue;
    const kind = entry.kind;
    if (replacement.allowed) {
      if (!state.rehydrate) continue;
      const raw = entry.value.toString("utf8");
      out = out.split(replacement.needle).join(raw);
      state.changed = true;
      ctx.recordRehydration("tool", 1);
      addToolFinding(ctx, {
        ruleId: "tool.rehydrate.allowed",
        kind: "tool.rehydrate",
        action: "keep",
        fieldPath: path,
        spanLength: replacement.needle.length,
      });
      continue;
    }
    const denied = resolveDeniedAction(ctx, kind);
    if (denied === "block") {
      addToolFinding(ctx, {
        ruleId: "tool.rehydrate.denied",
        kind: kind.startsWith("secret.") ? "tool.secret_token" : "tool.pii_token",
        action: "block",
        fieldPath: path,
        spanLength: replacement.needle.length,
      });
      state.blocked = true;
      state.blockReason = `rehydration of ${kind} is not allowed for this tool`;
      state.blockRuleId = "tool.rehydrate.denied";
      state.blockKind = kind.startsWith("secret.") ? "tool.secret_token" : "tool.pii_token";
      return current;
    }
    if (denied === "redact") {
      out = out.split(replacement.needle).join(`[REDACTED:${kind}]`);
      state.changed = true;
      addToolFinding(ctx, {
        ruleId: "tool.rehydrate.denied",
        kind: kind.startsWith("secret.") ? "tool.secret_token" : "tool.pii_token",
        action: "redact",
        fieldPath: path,
        spanLength: replacement.needle.length,
      });
      continue;
    }
    addToolFinding(ctx, {
      ruleId: "tool.rehydrate.denied",
      kind: kind.startsWith("secret.") ? "tool.secret_token" : "tool.pii_token",
      action: "keep",
      fieldPath: path,
      spanLength: replacement.needle.length,
    });
  }
  return out;
}

function processArgsValue(
  ctx: PrivacyContext,
  value: unknown,
  path: string,
  rules: PrivacyRehydrateRule[],
  state: RehydrateState,
): unknown {
  if (state.blocked) return value;
  if (typeof value === "string") {
    return processStringValue(ctx, value, path, rules, state);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      processArgsValue(ctx, item, `${path}[${index}]`, rules, state),
    );
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      const processedKey = processStringValue(ctx, key, childPath, rules, state);
      if (state.blocked) break;
      out[processedKey] = processArgsValue(ctx, child, childPath, rules, state);
      if (state.blocked) break;
    }
    return out;
  }
  return value;
}

function processSingleToolCall(
  ctx: PrivacyContext,
  toolName: string,
  argsValue: unknown,
  requestTools: unknown[] | undefined,
  options: ToolCallOptions,
  parseJsonArgs = true,
): ToolCallResult {
  const originalWasString = typeof argsValue === "string";
  const customString = !parseJsonArgs && typeof argsValue === "string";
  let args: unknown = argsValue;
  if (customString) {
    args = { input: argsValue };
  } else if (typeof argsValue === "string") {
    try {
      args = argsValue.trim().length === 0 ? {} : (JSON.parse(argsValue) as unknown);
    } catch {
      const action: PrivacyAction =
        ctx.isAudit || !ctx.policy.toolPolicy.failClosedOnParseError ? "audit" : "block";
      addToolFinding(ctx, {
        ruleId: "tool.parse_error",
        kind: "tool.parse_error",
        action,
        fieldPath: "arguments",
        spanLength: argsValue.length,
      });
      if (action === "block") {
        const reason = `arguments for tool '${toolName}' are not valid JSON`;
        applyBlock(ctx, reason, "tool.parse_error", "tool.parse_error", toolName);
        return blockedResult(ctx, originalWasString, reason, "tool.parse_error", options);
      }
      const sanitized = ctx.sanitizeText(argsValue, {
        direction: "tool_call",
        fieldPath: "arguments",
        recordFindings: options.recordFindings !== false,
      }).text;
      return { value: sanitized, blocked: false };
    }
  }

  if (ctx.isAudit) {
    const strings = collectStrings(args);
    for (const text of strings) {
      ctx.sanitizeText(text, {
        direction: "tool_call",
        fieldPath: "arguments",
        recordFindings: options.recordFindings !== false,
      });
    }
    const hasToken = strings.some(
      (text) =>
        ctx.vault.findTokensInText(text).length > 0 ||
        ctx.vault.findSurrogatesInText(text).length > 0,
    );
    if (hasToken) {
      addToolFinding(ctx, {
        ruleId: "tool.audit",
        kind: "tool.vault_token",
        action: "audit",
        fieldPath: "arguments",
      });
    }
    const auditSchema = customString ? undefined : findToolSchema(requestTools, toolName);
    if (auditSchema !== undefined && ctx.policy.toolPolicy.schemaValidation !== "off") {
      const issues = validateSchema(auditSchema, args);
      if (issues.length > 0) {
        addToolFinding(ctx, {
          ruleId: "tool.schema",
          kind: "tool.schema",
          action: "audit",
          fieldPath: "arguments",
          spanLength: 0,
        });
      }
    }
    evaluateBlockRules(ctx, toolName, args, { auditOnly: true });
    return { value: argsValue, blocked: false };
  }

  const rules = findRehydrateRules(ctx, toolName);
  if (ctx.policy.toolPolicy.defaultAction === "block" && rules.length === 0) {
    const reason = `tool '${toolName}' is blocked by default tool policy`;
    applyBlock(ctx, reason, "tool.default_block", "tool.block", toolName);
    return blockedResult(ctx, originalWasString, reason, "tool.default_block", options);
  }

  const blockResult = evaluateBlockRules(ctx, toolName, args);
  if (blockResult.blocked) {
    const reason = blockResult.reason ?? `tool '${toolName}' is blocked by policy`;
    const ruleId = blockResult.ruleId ?? "tool.block";
    applyBlock(ctx, reason, ruleId, blockResult.kind ?? "tool.block", toolName);
    return blockedResult(ctx, originalWasString, reason, ruleId, options);
  }

  const state: RehydrateState = {
    argsRoot: args,
    blocked: false,
    changed: false,
    rehydrate: options.rehydrate !== false,
    recordFindings: options.recordFindings !== false,
  };
  const processed = processArgsValue(ctx, args, "", rules, state);
  if (state.blocked) {
    const reason = state.blockReason ?? `tool '${toolName}' may not receive secret tokens`;
    const ruleId = state.blockRuleId ?? "tool.rehydrate.denied";
    applyBlock(ctx, reason, ruleId, state.blockKind ?? "tool.secret_token", toolName);
    return blockedResult(ctx, originalWasString, reason, ruleId, options);
  }

  const schema = customString ? undefined : findToolSchema(requestTools, toolName);
  if (schema !== undefined && ctx.policy.toolPolicy.schemaValidation !== "off") {
    const issues = validateSchema(schema, processed);
    if (issues.length > 0) {
      const action: PrivacyAction =
        ctx.policy.toolPolicy.schemaValidation === "block" ? "block" : "audit";
      addToolFinding(ctx, {
        ruleId: "tool.schema",
        kind: "tool.schema",
        action,
        fieldPath: "arguments",
        spanLength: 0,
      });
      if (action === "block") {
        const reason = `arguments for tool '${toolName}' failed schema validation: ${issues[0]}`;
        applyBlock(ctx, reason, "tool.schema", "tool.schema", toolName);
        return blockedResult(ctx, originalWasString, reason, "tool.schema", options);
      }
    }
  }

  const postBlock = evaluateBlockRules(ctx, toolName, processed);
  if (postBlock.blocked) {
    const reason = postBlock.reason ?? `tool '${toolName}' is blocked by policy`;
    const ruleId = postBlock.ruleId ?? "tool.block";
    applyBlock(ctx, reason, ruleId, postBlock.kind ?? "tool.block", toolName);
    return blockedResult(ctx, originalWasString, reason, ruleId, options);
  }

  if (customString) {
    const processedObj = isPlainObject(processed) ? processed : {};
    const out = processedObj["input"];
    return { value: typeof out === "string" ? out : argsValue, blocked: false };
  }
  if (!state.changed) return { value: argsValue, blocked: false };
  return { value: originalWasString ? JSON.stringify(processed) : processed, blocked: false };
}

function processOpenAiChat(
  ctx: PrivacyContext,
  response: Record<string, unknown>,
  requestTools: unknown[] | undefined,
  options: ToolCallOptions,
): void {
  const choices = response["choices"];
  if (!Array.isArray(choices)) return;
  for (const choice of choices) {
    if (!isPlainObject(choice)) continue;
    const message = choice["message"];
    if (!isPlainObject(message)) continue;
    let blockedRuleId: string | undefined;
    const toolCalls = message["tool_calls"];
    if (Array.isArray(toolCalls)) {
      const kept: unknown[] = [];
      for (const toolCall of toolCalls) {
        if (!isPlainObject(toolCall)) {
          kept.push(toolCall);
          continue;
        }
        const fn = toolCall["function"];
        if (isPlainObject(fn) && typeof fn["name"] === "string") {
          const result = processSingleToolCall(
            ctx,
            fn["name"],
            fn["arguments"],
            requestTools,
            options,
          );
          if (result.blocked) {
            blockedRuleId ??= result.blockedRuleId;
            continue;
          }
          fn["arguments"] = result.value;
          kept.push(toolCall);
          continue;
        }
        const custom = toolCall["custom"];
        if (isPlainObject(custom) && typeof custom["name"] === "string") {
          const result = processSingleToolCall(
            ctx,
            custom["name"],
            custom["input"],
            requestTools,
            options,
            false,
          );
          if (result.blocked) {
            blockedRuleId ??= result.blockedRuleId;
            continue;
          }
          custom["input"] = result.value;
          kept.push(toolCall);
          continue;
        }
        kept.push(toolCall);
      }
      if (kept.length === 0) delete message["tool_calls"];
      else message["tool_calls"] = kept;
    }
    const functionCall = message["function_call"];
    if (isPlainObject(functionCall) && typeof functionCall["name"] === "string") {
      const result = processSingleToolCall(
        ctx,
        functionCall["name"],
        functionCall["arguments"],
        requestTools,
        options,
      );
      if (result.blocked) {
        blockedRuleId ??= result.blockedRuleId;
        delete message["function_call"];
      } else {
        functionCall["arguments"] = result.value;
      }
    }
    if (blockedRuleId !== undefined) {
      appendOpenAiMessageText(message, blockedToolNotice(blockedRuleId));
      const remainingToolCalls = Array.isArray(message["tool_calls"])
        ? message["tool_calls"].length
        : 0;
      if (remainingToolCalls === 0 && message["function_call"] === undefined) {
        choice["finish_reason"] = "stop";
      }
    }
  }
}

function processOpenAiResponses(
  ctx: PrivacyContext,
  response: Record<string, unknown>,
  requestTools: unknown[] | undefined,
  options: ToolCallOptions,
): void {
  const output = response["output"];
  if (!Array.isArray(output)) return;
  let blockedRuleId: string | undefined;
  const kept: unknown[] = [];
  for (const item of output) {
    if (!isPlainObject(item)) {
      kept.push(item);
      continue;
    }
    const type = item["type"];
    let result: ToolCallResult | undefined;
    if (type === "function_call" && typeof item["name"] === "string") {
      result = processSingleToolCall(ctx, item["name"], item["arguments"], requestTools, options);
      if (!result.blocked) item["arguments"] = result.value;
    } else if (type === "custom_tool_call" && typeof item["name"] === "string") {
      result = processSingleToolCall(
        ctx,
        item["name"],
        item["input"],
        requestTools,
        options,
        false,
      );
      if (!result.blocked) item["input"] = result.value;
    } else if (
      (type === "mcp_call" || type === "mcp_approval_request") &&
      typeof item["name"] === "string"
    ) {
      result = processSingleToolCall(ctx, item["name"], item["arguments"], requestTools, options);
      if (!result.blocked) item["arguments"] = result.value;
    } else if (type === "local_shell_call" || type === "shell_call") {
      const toolName = type;
      result = processSingleToolCall(
        ctx,
        toolName,
        item["action"] ?? item["command"] ?? {},
        requestTools,
        options,
      );
      if (!result.blocked) {
        if (item["action"] !== undefined) item["action"] = result.value;
        else item["command"] = result.value;
      }
    }
    if (result?.blocked === true) {
      blockedRuleId ??= result.blockedRuleId;
      continue;
    }
    kept.push(item);
  }
  if (blockedRuleId !== undefined) {
    const notice = blockedToolNotice(blockedRuleId);
    kept.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: notice, annotations: [] }],
    });
    if (typeof response["output_text"] === "string") {
      response["output_text"] =
        response["output_text"].length > 0 ? `${response["output_text"]}\n\n${notice}` : notice;
    }
  }
  response["output"] = kept;
}

function processAnthropic(
  ctx: PrivacyContext,
  response: Record<string, unknown>,
  requestTools: unknown[] | undefined,
  options: ToolCallOptions,
): void {
  const content = response["content"];
  if (!Array.isArray(content)) return;
  let blockedRuleId: string | undefined;
  const kept: unknown[] = [];
  for (const block of content) {
    if (!isPlainObject(block)) {
      kept.push(block);
      continue;
    }
    if (
      (block["type"] === "tool_use" ||
        block["type"] === "mcp_tool_use" ||
        block["type"] === "server_tool_use") &&
      typeof block["name"] === "string"
    ) {
      const result = processSingleToolCall(
        ctx,
        block["name"],
        block["input"],
        requestTools,
        options,
      );
      if (result.blocked) {
        blockedRuleId ??= result.blockedRuleId;
        continue;
      }
      block["input"] = result.value;
    }
    kept.push(block);
  }
  if (blockedRuleId !== undefined) {
    kept.push({ type: "text", text: blockedToolNotice(blockedRuleId) });
    const hasToolUse = kept.some(
      (block) =>
        isPlainObject(block) &&
        (block["type"] === "tool_use" ||
          block["type"] === "mcp_tool_use" ||
          block["type"] === "server_tool_use"),
    );
    if (!hasToolUse && response["stop_reason"] === "tool_use") {
      response["stop_reason"] = "end_turn";
    }
  }
  response["content"] = kept;
}

export function processToolCalls(
  ctx: PrivacyContext,
  response: unknown,
  requestTools?: unknown[],
  options: ToolCallOptions = {},
): unknown {
  if (!isPlainObject(response)) return response;
  const previousSuppressed = ctx.findingsSuppressed;
  if (options.recordFindings === false) ctx.findingsSuppressed = true;
  try {
    const cloned = cloneValue(response);
    processOpenAiChat(ctx, cloned, requestTools, options);
    processOpenAiResponses(ctx, cloned, requestTools, options);
    processAnthropic(ctx, cloned, requestTools, options);
    return cloned;
  } finally {
    ctx.findingsSuppressed = previousSuppressed;
  }
}
