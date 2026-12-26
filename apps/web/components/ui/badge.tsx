"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type BadgeTone = "phosphor" | "bone" | "warning" | "danger" | "muted";

const toneClasses: Record<BadgeTone, string> = {
  phosphor: "bg-success-500/10 text-success-500 ring-success-500/20",
  bone: "bg-ink-700 text-bone-700 ring-ink-500",
  warning: "bg-warn-500/10 text-warn-500 ring-warn-500/25",
  danger: "bg-alert-500/10 text-alert-500 ring-alert-500/25",
  muted: "bg-transparent text-bone-500 ring-ink-500",
};

export function Badge({
  children,
  tone = "bone",
  className,
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}): React.ReactElement {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-[11px] font-medium ring-1 ring-inset",
        toneClasses[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

const dotClasses: Record<BadgeTone, string> = {
  phosphor: "bg-success-500",
  bone: "bg-bone-500",
  warning: "bg-warn-500",
  danger: "bg-alert-500",
  muted: "bg-bone-300",
};

export function StatusDot({ tone = "phosphor" }: { tone?: BadgeTone }): React.ReactElement {
  return (
    <span className={cn("inline-block h-1.5 w-1.5 shrink-0 rounded-full", dotClasses[tone])} />
  );
}
