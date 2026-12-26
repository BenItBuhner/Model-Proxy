"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export function Panel({
  children,
  className,
  bodyClassName,
  title,
  subtitle,
  badge,
  accent: _accent = false,
  toolbar,
}: {
  children: React.ReactNode;
  className?: string;
  /** Wrapper around `children` (below the optional header). */
  bodyClassName?: string;
  title?: string;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  /** Kept for compatibility; panels no longer carry a decorative accent. */
  accent?: boolean;
  toolbar?: React.ReactNode;
}): React.ReactElement {
  return (
    <section
      className={cn("relative overflow-hidden rounded-xl bg-ink-800 shadow-edge", className)}
    >
      {(title !== undefined || toolbar !== undefined) && (
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-ink-500 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            {title !== undefined ? (
              <h2 className="text-sm font-semibold text-bone-900">{title}</h2>
            ) : null}
            {badge !== undefined ? <span>{badge}</span> : null}
            {subtitle !== undefined ? (
              <span className="truncate text-[13px] text-bone-500">{subtitle}</span>
            ) : null}
          </div>
          {toolbar !== undefined ? <div className="flex items-center gap-2">{toolbar}</div> : null}
        </header>
      )}
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

export function PanelBody({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return <div className={cn("p-5", className)}>{children}</div>;
}
