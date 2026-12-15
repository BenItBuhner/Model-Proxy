"use client";

import { StatusDot } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export function MetricCard({
  label,
  value,
  sublabel,
  tone,
  delta,
  deltaTitle,
}: {
  label: string;
  value: string;
  sublabel?: string;
  tone?: "phosphor";
  /** Percent change vs the previous window; rendered as a neutral chip. */
  delta?: number;
  deltaTitle?: string;
}): React.ReactElement {
  return (
    <div className="rounded-xl bg-ink-800 px-5 py-4 shadow-edge">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[13px] text-bone-500">{label}</div>
        {delta !== undefined ? (
          <span
            title={deltaTitle}
            className={cn(
              "text-xs font-medium tabular-nums",
              delta > 0.05
                ? "text-success-500"
                : delta < -0.05
                  ? "text-alert-500"
                  : "text-bone-300",
            )}
          >
            {delta > 0 ? "+" : delta < 0 ? "−" : ""}
            {Math.abs(delta) >= 100 ? Math.round(Math.abs(delta)) : Math.abs(delta).toFixed(1)}%
          </span>
        ) : tone === "phosphor" ? (
          <StatusDot />
        ) : null}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight text-bone-900 tabular-nums">
        {value}
      </div>
      {sublabel !== undefined ? <div className="mt-1 text-xs text-bone-300">{sublabel}</div> : null}
    </div>
  );
}

export function KV({
  label,
  value,
  emphasis = false,
}: {
  label: string;
  value: string;
  emphasis?: boolean;
}): React.ReactElement {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="text-[13px] text-bone-500">{label}</span>
      <span
        className={
          emphasis
            ? "text-lg font-semibold text-bone-900 tabular-nums"
            : "break-all text-right text-[13px] text-bone-900 tabular-nums"
        }
      >
        {value}
      </span>
    </div>
  );
}
