import { RE2JS } from "re2js";
import type { PrivacyRegexRule } from "@model-proxy/contracts/schemas/privacy.ts";

import type { PrivacySpan } from "../types.ts";
import { runValidator, shannonEntropy } from "./validators.ts";

interface CompiledRegexRule {
  rule: PrivacyRegexRule;
  regex: RE2JS;
  allowlist: RE2JS[];
  keywordsLower: string[];
}

function compileFlags(flags: string | undefined): number {
  let out = 0;
  for (const flag of flags ?? "") {
    if (flag === "i") out |= RE2JS.CASE_INSENSITIVE;
    else if (flag === "m") out |= RE2JS.MULTILINE;
    else if (flag === "s") out |= RE2JS.DOTALL;
    else if (flag === "g") continue;
    else throw new Error(`Unsupported regex flag '${flag}'`);
  }
  return out;
}

function compileAllowlist(patterns: string[] | undefined): RE2JS[] {
  const out: RE2JS[] = [];
  for (const pattern of patterns ?? []) {
    try {
      out.push(RE2JS.compile(pattern));
    } catch {
      // Invalid allowlist entries are ignored; the rule still runs.
    }
  }
  return out;
}

export class RegexMatcher {
  private readonly compiled: CompiledRegexRule[] = [];
  readonly errors: string[] = [];

  constructor(rules: PrivacyRegexRule[]) {
    for (const rule of rules) {
      if (rule.enabled === false) continue;
      try {
        const regex = RE2JS.compile(rule.pattern, compileFlags(rule.flags));
        this.compiled.push({
          rule,
          regex,
          allowlist: compileAllowlist(rule.allowlist),
          keywordsLower: (rule.keywords ?? []).map((k) => k.toLowerCase()),
        });
      } catch (err) {
        this.errors.push(`${rule.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  get ruleCount(): number {
    return this.compiled.length;
  }

  find(text: string, options: { validatorsEnabled?: boolean } = {}): PrivacySpan[] {
    const spans: PrivacySpan[] = [];
    const lowerText = text.toLowerCase();
    const validatorsEnabled = options.validatorsEnabled !== false;
    for (const compiled of this.compiled) {
      const { rule, regex, allowlist, keywordsLower } = compiled;
      if (keywordsLower.length > 0 && !keywordsLower.some((keyword) => lowerText.includes(keyword))) {
        continue;
      }
      const secretGroup = rule.secret_group ?? 0;
      const matcher = regex.matcher(text);
      let searchFrom = 0;
      while (searchFrom <= text.length && matcher.find(searchFrom)) {
        const start = matcher.start(secretGroup);
        const end = matcher.end(secretGroup);
        if (start < 0 || end <= start) {
          searchFrom = Math.max(searchFrom + 1, end + 1);
          continue;
        }
        searchFrom = end;
        const value = text.slice(start, end);
        if (rule.entropy !== undefined && shannonEntropy(value) < rule.entropy) continue;
        const validated = rule.validator !== undefined && validatorsEnabled;
        if (validated && !runValidator(rule.validator!, value)) continue;
        if (allowlist.some((pattern) => pattern.test(value))) continue;
        spans.push({
          start,
          end,
          kind: rule.kind,
          ruleId: rule.id,
          source: validated ? "validator" : "regex",
          confidence: validated ? 0.95 : 0.8,
          ...(rule.action !== undefined ? { action: rule.action } : {}),
          priority: validated ? 90 : 70,
          value,
        });
      }
    }
    return spans;
  }
}
