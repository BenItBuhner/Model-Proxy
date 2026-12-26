import type { PrivacyAction, PrivacyLiteralRule } from "@model-proxy/contracts/schemas/privacy.ts";

import type { PrivacySpan } from "../types.ts";

interface LiteralPattern {
  value: string;
  ruleId: string;
  kind: string;
  action?: PrivacyAction;
  caseSensitive: boolean;
}

interface TrieNode {
  next: Map<string, number>;
  fail: number;
  outputs: LiteralPattern[];
}

function createNode(): TrieNode {
  return { next: new Map(), fail: 0, outputs: [] };
}

function buildAutomaton(patterns: LiteralPattern[]): TrieNode[] {
  const nodes: TrieNode[] = [createNode()];
  for (const pattern of patterns) {
    let state = 0;
    for (let i = 0; i < pattern.value.length; i++) {
      const ch = pattern.value[i]!;
      let next = nodes[state]!.next.get(ch);
      if (next === undefined) {
        next = nodes.length;
        nodes[state]!.next.set(ch, next);
        nodes.push(createNode());
      }
      state = next;
    }
    nodes[state]!.outputs.push(pattern);
  }
  const queue: number[] = [];
  for (const child of nodes[0]!.next.values()) {
    nodes[child]!.fail = 0;
    queue.push(child);
  }
  let queueIndex = 0;
  while (queueIndex < queue.length) {
    const state = queue[queueIndex++]!;
    for (const [ch, child] of nodes[state]!.next) {
      let fail = nodes[state]!.fail;
      while (fail !== 0 && !nodes[fail]!.next.has(ch)) {
        fail = nodes[fail]!.fail;
      }
      const failNext = nodes[fail]!.next.get(ch);
      nodes[child]!.fail = failNext !== undefined && failNext !== child ? failNext : 0;
      nodes[child]!.outputs.push(...nodes[nodes[child]!.fail]!.outputs);
      queue.push(child);
    }
  }
  return nodes;
}

function scanAutomaton(
  nodes: TrieNode[],
  text: string,
  originalText: string,
  caseInsensitive: boolean,
): PrivacySpan[] {
  const spans: PrivacySpan[] = [];
  let state = 0;
  for (let i = 0; i < text.length; i++) {
    const raw = text[i]!;
    const ch = caseInsensitive ? (raw.toLowerCase()[0] ?? raw) : raw;
    while (state !== 0 && !nodes[state]!.next.has(ch)) {
      state = nodes[state]!.fail;
    }
    state = nodes[state]!.next.get(ch) ?? 0;
    for (const output of nodes[state]!.outputs) {
      if (output.caseSensitive === caseInsensitive) continue;
      const start = i - output.value.length + 1;
      const end = i + 1;
      if (start < 0) continue;
      spans.push({
        start,
        end,
        kind: output.kind,
        ruleId: output.ruleId,
        source: "literal",
        confidence: 1,
        ...(output.action !== undefined ? { action: output.action } : {}),
        priority: 100,
        value: originalText.slice(start, end),
      });
    }
  }
  return spans;
}

/**
 * Aho-Corasick matcher for exact literal secrets/phrases. Case-sensitive and
 * case-insensitive patterns are compiled into separate automata; the
 * case-insensitive scan lowercases the input (offsets are preserved for ASCII
 * and the common Unicode cases used by secrets).
 */
export class LiteralMatcher {
  private readonly sensitive: TrieNode[];
  private readonly insensitive: TrieNode[];

  constructor(patterns: LiteralPattern[]) {
    const sensitive = patterns.filter((p) => p.caseSensitive);
    const insensitive = patterns
      .filter((p) => !p.caseSensitive)
      .map((p) => ({ ...p, value: p.value.toLowerCase() }));
    this.sensitive = buildAutomaton(sensitive);
    this.insensitive = buildAutomaton(insensitive);
  }

  static fromRules(rules: PrivacyLiteralRule[]): LiteralMatcher {
    const patterns: LiteralPattern[] = [];
    for (const rule of rules) {
      if (rule.enabled === false) continue;
      for (const value of rule.values) {
        if (value.length < 4) continue;
        patterns.push({
          value,
          ruleId: rule.id,
          kind: rule.kind,
          ...(rule.action !== undefined ? { action: rule.action } : {}),
          caseSensitive: rule.case_sensitive !== false,
        });
      }
    }
    return new LiteralMatcher(patterns);
  }

  get patternCount(): number {
    return (
      this.sensitive.reduce((sum, node) => sum + node.outputs.length, 0) +
      this.insensitive.reduce((sum, node) => sum + node.outputs.length, 0)
    );
  }

  find(text: string): PrivacySpan[] {
    const spans: PrivacySpan[] = [];
    if (this.sensitive.length > 1) {
      spans.push(...scanAutomaton(this.sensitive, text, text, false));
    }
    if (this.insensitive.length > 1) {
      spans.push(...scanAutomaton(this.insensitive, text, text, true));
    }
    return spans;
  }
}
