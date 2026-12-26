import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  PrivacyConfigSchema,
  PrivacyRuleSchema,
  type PrivacyCommandPolicyRule,
  type PrivacyCommandRule,
  type PrivacyConfig,
  type PrivacyLiteralRule,
  type PrivacyRegexRule,
  type PrivacyRule,
} from "@model-proxy/contracts/schemas/privacy.ts";
import {
  openCredential,
  openCredentialWithAad,
  sealCredentialWithAad,
} from "../accounts/secret-box.ts";
import { getConfigSearchPaths, getWritableConfigDir } from "../config/paths.ts";
import { createLogger } from "../observability/logger.ts";
import { DEFAULT_REGEX_RULES } from "./rules/default-rules.ts";
import { DEFAULT_COMMAND_POLICY_RULES } from "./detectors/command.ts";
import { LiteralMatcher } from "./detectors/literals.ts";
import { RegexMatcher } from "./detectors/regex.ts";
import { resolvePrivacyPolicy } from "./policy.ts";
import type { ResolvedPrivacyPolicy } from "./types.ts";

const log = createLogger("privacy.config");

export interface PrivacyRuleSet {
  literalMatcher: LiteralMatcher;
  regexMatcher: RegexMatcher;
  literalRules: PrivacyLiteralRule[];
  regexRules: PrivacyRegexRule[];
  commandRules: PrivacyCommandRule[];
  commandRuleSets: Map<string, PrivacyCommandPolicyRule[]>;
  errors: string[];
}

export interface PrivacySnapshot {
  globalConfig: PrivacyConfig;
  policy: ResolvedPrivacyPolicy;
  rules: PrivacyRule[];
  ruleSet: PrivacyRuleSet;
  errors: string[];
  version: string;
}

export function privacyConfigDir(): string {
  const dir = join(getWritableConfigDir(), "privacy");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function findPrivacyPath(relative: string): string | undefined {
  for (const root of getConfigSearchPaths()) {
    const candidate = join(root, "privacy", relative);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

const LITERAL_AAD = "privacy-literal-v1";
const sealedLiteralRules = new WeakSet<PrivacyLiteralRule>();

function openLiteralValue(value: string): string {
  try {
    return openCredentialWithAad(value, LITERAL_AAD);
  } catch {
    return openCredential(value) ?? value;
  }
}

function isSealedLiteralValue(value: string): boolean {
  if (!value.startsWith("enc:v1:")) return false;
  try {
    openLiteralValue(value);
    return true;
  } catch {
    return false;
  }
}

function decryptLiteralValues(rule: PrivacyLiteralRule, errors: string[]): PrivacyLiteralRule {
  const values: string[] = [];
  let sealed = false;
  for (const value of rule.values) {
    if (value.startsWith("enc:v1:")) {
      try {
        const opened = openLiteralValue(value);
        if (opened.length > 0) values.push(opened);
        sealed = true;
      } catch (err) {
        errors.push(
          `literal rule '${rule.id}': failed to decrypt a sealed value (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    } else {
      values.push(value);
    }
  }
  const decrypted = { ...rule, values };
  if (sealed) sealedLiteralRules.add(decrypted);
  return decrypted;
}

function loadRuleFiles(errors: string[]): PrivacyRule[] {
  const byId = new Map<string, PrivacyRule>();
  for (const rule of DEFAULT_REGEX_RULES) byId.set(rule.id, rule);

  const seenDirs = new Set<string>();
  for (const root of [...getConfigSearchPaths()].reverse()) {
    const dir = join(root, "privacy", "rules");
    if (seenDirs.has(dir) || !existsSync(dir)) continue;
    seenDirs.add(dir);
    let files: string[] = [];
    try {
      files = readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .sort();
    } catch (err) {
      errors.push(
        `failed to read privacy rules dir '${dir}': ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    for (const file of files) {
      const path = join(dir, file);
      let raw: unknown;
      try {
        raw = readJson(path);
      } catch (err) {
        errors.push(`invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const entries = Array.isArray(raw) ? raw : [raw];
      for (const entry of entries) {
        const parsed = PrivacyRuleSchema.safeParse(entry);
        if (!parsed.success) {
          errors.push(`invalid rule in ${path}: ${parsed.error.message}`);
          continue;
        }
        let rule = parsed.data;
        if (rule.type === "literal") rule = decryptLiteralValues(rule, errors);
        byId.set(rule.id, rule);
      }
    }
  }
  return [...byId.values()];
}

function compileRuleSet(rules: PrivacyRule[]): PrivacyRuleSet {
  const literalRules = rules.filter((rule): rule is PrivacyLiteralRule => rule.type === "literal");
  const regexRules = rules.filter((rule): rule is PrivacyRegexRule => rule.type === "regex");
  const commandRules = rules.filter((rule): rule is PrivacyCommandRule => rule.type === "command");
  const literalMatcher = LiteralMatcher.fromRules(literalRules);
  const regexMatcher = new RegexMatcher(regexRules);
  const commandRuleSets = new Map<string, PrivacyCommandPolicyRule[]>();
  commandRuleSets.set("default-commands", DEFAULT_COMMAND_POLICY_RULES);
  for (const rule of commandRules) {
    if (rule.enabled === false) continue;
    commandRuleSets.set(rule.id, rule.command_rules);
  }
  return {
    literalMatcher,
    regexMatcher,
    literalRules,
    regexRules,
    commandRules,
    commandRuleSets,
    errors: [...regexMatcher.errors],
  };
}

function loadSnapshot(): PrivacySnapshot {
  const errors: string[] = [];
  let globalConfig: PrivacyConfig = {};
  const policyPath = findPrivacyPath("policy.json");
  if (policyPath !== undefined) {
    try {
      const parsed = PrivacyConfigSchema.safeParse(readJson(policyPath));
      if (parsed.success) globalConfig = parsed.data;
      else {
        errors.push(`invalid privacy policy ${policyPath}: ${parsed.error.message}`);
        globalConfig = { mode: "enforce" };
      }
    } catch (err) {
      errors.push(
        `failed to read privacy policy ${policyPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      globalConfig = { mode: "enforce" };
    }
  }
  const rules = loadRuleFiles(errors);
  const ruleSet = compileRuleSet(rules);
  errors.push(...ruleSet.errors);
  const policy = resolvePrivacyPolicy(globalConfig, undefined);
  const version = createHash("sha256")
    .update(JSON.stringify({ globalConfig, rules: rules.map((rule) => rule.id) }))
    .digest("hex")
    .slice(0, 16);
  return { globalConfig, policy, rules, ruleSet, errors, version };
}

function mtimeSignature(): string {
  const parts: string[] = [];
  for (const root of getConfigSearchPaths()) {
    const policyPath = join(root, "privacy", "policy.json");
    if (existsSync(policyPath)) {
      try {
        parts.push(`${policyPath}:${statSync(policyPath).mtimeMs}`);
      } catch {
        // ignore
      }
    }
    const rulesDir = join(root, "privacy", "rules");
    if (!existsSync(rulesDir)) continue;
    try {
      for (const file of readdirSync(rulesDir)
        .filter((f) => f.endsWith(".json"))
        .sort()) {
        const path = join(rulesDir, file);
        try {
          parts.push(`${path}:${statSync(path).mtimeMs}`);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return parts.join("|");
}

export class PrivacyConfigLoader {
  private cache: { signature: string; snapshot: PrivacySnapshot } | undefined;

  getSnapshot(force = false): PrivacySnapshot {
    const signature = mtimeSignature();
    if (!force && this.cache !== undefined && this.cache.signature === signature) {
      return this.cache.snapshot;
    }
    const snapshot = loadSnapshot();
    if (this.cache !== undefined && snapshot.errors.length > 0) {
      const kept: PrivacySnapshot = { ...this.cache.snapshot, errors: snapshot.errors };
      this.cache = { signature, snapshot: kept };
      log.warn("privacy config reload rejected; keeping previous snapshot", {
        errors: snapshot.errors.slice(0, 5),
      });
      return kept;
    }
    this.cache = { signature, snapshot };
    if (snapshot.errors.length > 0) {
      log.warn("privacy config loaded with errors", { errors: snapshot.errors.slice(0, 5) });
    }
    return snapshot;
  }

  reload(): PrivacySnapshot {
    return this.getSnapshot(true);
  }

  resolveForModel(
    modelConfig: PrivacyConfig | undefined,
    headerMode?: string,
  ): ResolvedPrivacyPolicy {
    const snapshot = this.getSnapshot();
    return resolvePrivacyPolicy(snapshot.globalConfig, modelConfig, {
      ...(headerMode !== undefined ? { headerMode } : {}),
    });
  }
}

export const privacyConfigLoader = new PrivacyConfigLoader();

export function writePrivacyPolicyFile(config: PrivacyConfig): PrivacyConfig {
  const parsed = PrivacyConfigSchema.safeParse(config);
  if (!parsed.success) throw new Error(`Invalid privacy policy: ${parsed.error.message}`);
  const dir = privacyConfigDir();
  const path = join(dir, "policy.json");
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(parsed.data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, path);
  privacyConfigLoader.reload();
  return parsed.data;
}

export function sealLiteralRule(rule: PrivacyLiteralRule): PrivacyLiteralRule {
  return {
    ...rule,
    values: rule.values.map((value) =>
      isSealedLiteralValue(value) ? value : sealCredentialWithAad(value, LITERAL_AAD),
    ),
  };
}

function validateRuleForWrite(rule: PrivacyRule): void {
  if (rule.type === "literal") {
    for (const value of rule.values) {
      if (value.length < 4) {
        throw new Error(
          `Invalid privacy rule '${rule.id}': literal values must be at least 4 characters`,
        );
      }
    }
    return;
  }
  if (rule.type === "regex") {
    const matcher = new RegexMatcher([rule]);
    if (matcher.errors.length > 0) {
      throw new Error(`Invalid privacy rule '${rule.id}': ${matcher.errors.join("; ")}`);
    }
  }
}

export function writeCustomRulesFile(rules: PrivacyRule[]): PrivacyRule[] {
  const sealed: PrivacyRule[] = [];
  for (const rule of rules) {
    const parsed = PrivacyRuleSchema.safeParse(rule);
    if (!parsed.success) throw new Error(`Invalid privacy rule: ${parsed.error.message}`);
    validateRuleForWrite(parsed.data);
    sealed.push(parsed.data.type === "literal" ? sealLiteralRule(parsed.data) : parsed.data);
  }
  const dir = privacyConfigDir();
  const rulesDir = join(dir, "rules");
  if (!existsSync(rulesDir)) mkdirSync(rulesDir, { recursive: true });
  const path = join(rulesDir, "custom.json");
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(sealed, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
  privacyConfigLoader.reload();
  return sealed;
}

export function readCustomRulesFile(): PrivacyRule[] {
  const path = findPrivacyPath("rules/custom.json");
  if (path === undefined) return [];
  try {
    const raw = readJson(path);
    const entries = Array.isArray(raw) ? raw : [raw];
    const out: PrivacyRule[] = [];
    for (const entry of entries) {
      const parsed = PrivacyRuleSchema.safeParse(entry);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  } catch {
    return [];
  }
}

export function readAllCustomRulesFiles(): PrivacyRule[] {
  const byId = new Map<string, PrivacyRule>();
  const seenDirs = new Set<string>();
  for (const root of [...getConfigSearchPaths()].reverse()) {
    const dir = join(root, "privacy", "rules");
    if (seenDirs.has(dir) || !existsSync(dir)) continue;
    seenDirs.add(dir);
    let files: string[] = [];
    try {
      files = readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .sort();
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const raw = readJson(join(dir, file));
        const entries = Array.isArray(raw) ? raw : [raw];
        for (const entry of entries) {
          const parsed = PrivacyRuleSchema.safeParse(entry);
          if (parsed.success) byId.set(parsed.data.id, parsed.data);
        }
      } catch {
        // skip unreadable rule files
      }
    }
  }
  return [...byId.values()];
}

export function mergeCustomRulesFile(rules: PrivacyRule[]): PrivacyRule[] {
  const byId = new Map<string, PrivacyRule>();
  for (const existing of readCustomRulesFile()) byId.set(existing.id, existing);
  for (const rule of rules) {
    const parsed = PrivacyRuleSchema.safeParse(rule);
    if (!parsed.success) throw new Error(`Invalid privacy rule: ${parsed.error.message}`);
    validateRuleForWrite(parsed.data);
    byId.set(parsed.data.id, parsed.data);
  }
  return writeCustomRulesFile([...byId.values()]);
}

export function ruleMetadata(rule: PrivacyRule): Record<string, unknown> {
  if (rule.type === "literal") {
    return {
      id: rule.id,
      type: rule.type,
      kind: rule.kind,
      action: rule.action,
      enabled: rule.enabled !== false,
      value_count: rule.values.length,
      values_sealed:
        sealedLiteralRules.has(rule) || rule.values.every((value) => value.startsWith("enc:v1:")),
    };
  }
  if (rule.type === "regex") {
    return {
      id: rule.id,
      type: rule.type,
      kind: rule.kind,
      action: rule.action,
      enabled: rule.enabled !== false,
      pattern: rule.pattern,
      flags: rule.flags,
      validator: rule.validator,
      entropy: rule.entropy,
    };
  }
  return {
    id: rule.id,
    type: rule.type,
    kind: rule.kind,
    enabled: rule.enabled !== false,
    command_rule_count: rule.command_rules.length,
  };
}
