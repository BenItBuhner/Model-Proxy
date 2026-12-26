import type { AnalyticsSummary } from "@/lib/endpoints";

export type AnalyticsViewState = "loading" | "error" | "empty" | "data";

export function analyticsViewState(
  summary: AnalyticsSummary | undefined,
  error?: string,
): AnalyticsViewState {
  if (summary === undefined) return error === undefined ? "loading" : "error";
  return summary.totalRequests === 0 ? "empty" : "data";
}
