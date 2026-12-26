"use client";

import { MetricWidget } from "./metric-widget";
import { formatCount, formatDurationMs } from "@/lib/format";
import type { AnalyticsSummary } from "@/lib/endpoints";
import { analyticsViewState } from "./analytics-view-state";

function formatUsd(value: number | undefined) {
  return (value ?? 0).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value && Math.abs(value) < 0.01 ? 6 : 2,
  });
}
export function AnalyticsDashboard({
  summary,
  loading = false,
  error,
}: {
  summary: AnalyticsSummary | undefined;
  loading?: boolean;
  error?: string;
}): React.ReactElement {
  const view = analyticsViewState(summary, error);
  const unresolved = summary === undefined;
  const placeholder = view === "error" ? "—" : "…";
  const unavailableLabel =
    view === "error"
      ? "usage unavailable"
      : loading || view === "loading"
        ? "Loading current usage"
        : "Usage unavailable";
  const cacheRate =
    summary !== undefined && summary.completedRequests > 0
      ? Math.round((summary.cacheHits / summary.completedRequests) * 100)
      : 0;

  return (
    <div
      className="grid grid-cols-2 gap-y-5 border-y border-ink-500 py-6 md:grid-cols-4"
      aria-busy={unresolved && view === "loading"}
    >
      <MetricWidget
        label="Total tokens"
        value={unresolved ? placeholder : formatCount(summary.totalTokens)}
        sublabel={
          unresolved
            ? unavailableLabel
            : `${formatCount(summary.promptTokens)} in · ${formatCount(summary.completionTokens)} out`
        }
      />
      <MetricWidget
        label="Saved"
        value={unresolved ? placeholder : formatUsd(summary.savedCostUsd)}
        sublabel={
          unresolved
            ? unavailableLabel
            : `${formatUsd(summary.userCostUsd)} spend · ${formatUsd(summary.typicalCostUsd)} typical`
        }
      />
      <MetricWidget
        label="Cache hits"
        value={unresolved ? placeholder : `${cacheRate}%`}
        sublabel={
          unresolved
            ? unavailableLabel
            : `${formatCount(summary.cacheReadTokens)} cached · ${formatCount(summary.matchedTokens)} matched`
        }
      />
      <MetricWidget
        label="Requests"
        value={unresolved ? placeholder : formatCount(summary.totalRequests)}
        sublabel={
          unresolved
            ? unavailableLabel
            : view === "empty"
              ? "no requests in this window"
              : `${formatCount(summary.activeRequests)} running · p95 ${formatDurationMs(summary.p95LatencyMs)}`
        }
      />
    </div>
  );
}
