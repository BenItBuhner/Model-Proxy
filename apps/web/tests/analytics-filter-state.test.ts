import { describe, expect, it } from "bun:test";
import {
  analyticsTextDraft,
  mergeAnalyticsFilterDraft,
} from "../components/observability/analytics-filter-state.ts";

describe("analytics filter draft commits", () => {
  it("preserves all current text drafts when cache hits are toggled on", () => {
    const committed = { provider: "openai", cacheHit: undefined, since: "2026-01-01" };
    const draft = {
      provider: "anthropic",
      model: "claude-sonnet",
      apiKeyEnvVar: "ANTHROPIC_API_KEY_2",
      search: "timeout",
    };

    expect(mergeAnalyticsFilterDraft(committed, draft, { cacheHit: true })).toEqual({
      provider: "anthropic",
      model: "claude-sonnet",
      apiKeyEnvVar: "ANTHROPIC_API_KEY_2",
      search: "timeout",
      cacheHit: true,
      since: "2026-01-01",
    });
  });

  it("preserves drafts when cache filtering is toggled off and does not mutate committed filters", () => {
    const committed = { cacheHit: true, model: "old-model" };
    const draft = analyticsTextDraft({ provider: "groq", model: "new-model", search: "500" });
    const next = mergeAnalyticsFilterDraft(committed, draft, { cacheHit: undefined });

    expect(next).toEqual({
      cacheHit: undefined,
      model: "new-model",
      provider: "groq",
      apiKeyEnvVar: undefined,
      search: "500",
    });
    expect(committed).toEqual({ cacheHit: true, model: "old-model" });
  });

  it("folds a model preset into other uncommitted text and clears only that model", () => {
    const next = mergeAnalyticsFilterDraft(
      { cacheHit: true },
      { provider: "openai", model: "gpt-old", apiKeyEnvVar: "KEY", search: "retry" },
      { model: undefined },
    );

    expect(next.model).toBeUndefined();
    expect(next.provider).toBe("openai");
    expect(next.apiKeyEnvVar).toBe("KEY");
    expect(next.search).toBe("retry");
    expect(next.cacheHit).toBe(true);
  });

  it("normalizes blank text without dropping non-text window filters", () => {
    expect(
      mergeAnalyticsFilterDraft(
        { since: "start", until: "end" },
        { provider: "  ", model: " model ", apiKeyEnvVar: "", search: "\t" },
      ),
    ).toEqual({
      since: "start",
      until: "end",
      provider: undefined,
      model: "model",
      apiKeyEnvVar: undefined,
      search: undefined,
    });
  });
});
