import { describe, expect, it } from "bun:test";
import { analyticsViewState } from "../components/observability/analytics-view-state.ts";
import type { AnalyticsSummary } from "../lib/endpoints.ts";

function summary(totalRequests: number, totalTokens: number): AnalyticsSummary {
  return {
    totalRequests,
    completedRequests: totalRequests,
    failedRequests: 0,
    activeRequests: 0,
    totalTokens,
    promptTokens: 0,
    completionTokens: totalTokens,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    matchedTokens: 0,
    cacheHits: 0,
    userCostUsd: 0,
    typicalCostUsd: 0,
    savedCostUsd: 0,
    byProviderKey: [],
  };
}

describe("analytics display states", () => {
  it("distinguishes initial loading and request errors from a zero summary", () => {
    expect(analyticsViewState(undefined)).toBe("loading");
    expect(analyticsViewState(undefined, "offline")).toBe("error");
    expect(analyticsViewState(summary(0, 0))).toBe("empty");
  });

  it("keeps explicit zero token and cost values in the data state when requests exist", () => {
    expect(analyticsViewState(summary(3, 0))).toBe("data");
  });

  it("keeps the last loaded data visible if a later refresh fails", () => {
    expect(analyticsViewState(summary(2, 20), "refresh failed")).toBe("data");
  });
});
