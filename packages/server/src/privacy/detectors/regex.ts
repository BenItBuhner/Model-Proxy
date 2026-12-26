import { RE2JS } from "re2js";
import type { PrivacyRegexRule } from "@model-proxy/contracts/schemas/privacy.ts";

import type { PrivacySpan } from "../types.ts";
import { runValidator, shannonEntropy } from "./validators.ts";

interface CompiledRegexRule {
  rule: PrivacyRegexRule;
  regex: RE2JS;
  allowlist: RE2JS[];
  keywordsLower: string[];
  pack?: string;
}

const DEFAULT_RULE_PACKS: Record<string, string> = {
  "pem-private-key": "default-crypto",
  "pem-private-key-header": "default-crypto",
  jwt: "default-crypto",
  "aws-access-key": "default-secrets",
  "github-token": "default-secrets",
  "openai-api-key": "default-secrets",
  "anthropic-api-key": "default-secrets",
  "slack-token": "default-secrets",
  "stripe-key": "default-secrets",
  "google-api-key": "default-secrets",
  "bearer-token": "default-secrets",
  "connection-string": "default-secrets",
  "generic-secret-assignment": "default-secrets",
  email: "default-pii",
  "credit-card": "default-pii",
  iban: "default-pii",
  "us-ssn": "default-pii",
  "us-phone": "default-pii",
  "e164-phone": "default-pii",
  ipv4: "default-network",
  ipv6: "default-network",
  "mac-address": "default-network",
};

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
        const pack = DEFAULT_RULE_PACKS[rule.id];
        this.compiled.push({
          rule,
          regex,
          allowlist: compileAllowlist(rule.allowlist),
          keywordsLower: (rule.keywords ?? []).map((k) => k.toLowerCase()),
          ...(pack !== undefined ? { pack } : {}),
        });
      } catch (err) {
        this.errors.push(`${rule.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  get ruleCount(): number {
    return this.compiled.length;
  }

  find(
    text: string,
    options: { validatorsEnabled?: boolean; packs?: string[] } = {},
  ): PrivacySpan[] {
    const spans: PrivacySpan[] = [];
    const lowerText = text.toLowerCase();
    const validatorsEnabled = options.validatorsEnabled !== false;
    const packs = options.packs;
    for (const compiled of this.compiled) {
      const { rule, regex, allowlist, keywordsLower, pack } = compiled;
      if (packs !== undefined && pack !== undefined && !packs.includes(pack)) continue;
      if (
        keywordsLower.length > 0 &&
        !keywordsLower.some((keyword) => lowerText.includes(keyword))
      ) {
        continue;
      }
      const secretGroup = rule.secret_group ?? 0;
      const matcher = regex.matcher(text);
      let searchFrom = 0;
      while (searchFrom <= text.length && matcher.find(searchFrom)) {
        let start: number;
        let end: number;
        try {
          start = matcher.start(secretGroup);
          end = matcher.end(secretGroup);
        } catch (err) {
          this.errors.push(
            `${rule.id}: invalid secret_group ${secretGroup} (${err instanceof Error ? err.message : String(err)})`,
          );
          break;
        }
        if (start < 0 || end <= start) {
          const fullEnd = matcher.end(0);
          searchFrom = Math.max(searchFrom + 1, fullEnd > searchFrom ? fullEnd : searchFrom + 1);
          continue;
        }
        let value = text.slice(start, end);
        if (rule.id === "credit-card") {
          const trimmed = value.replace(/[\s-]+$/g, "");
          end = start + trimmed.length;
          value = trimmed;
        }
        if (end <= start) {
          searchFrom = Math.max(searchFrom + 1, end + 1);
          continue;
        }
        if (rule.entropy !== undefined && shannonEntropy(value) < rule.entropy) {
          searchFrom = start + 1;
          continue;
        }
        const validated = rule.validator !== undefined && validatorsEnabled;
        if (validated && !runValidator(rule.validator!, value)) {
          searchFrom = start + 1;
          continue;
        }
        if (allowlist.some((pattern) => pattern.test(value))) {
          searchFrom = start + 1;
          continue;
        }
        searchFrom = Math.max(searchFrom + 1, end);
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
