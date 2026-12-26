"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function PageHeader({
  eyebrow: _eyebrow,
  title,
  description,
  actions,
  className,
}: {
  /** Kept for compatibility; the sidebar already shows where you are. */
  eyebrow?: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <header
      className={cn(
        "mb-6 flex gap-3",
        description === undefined
          ? "flex-wrap items-center justify-between"
          : "flex-col md:flex-row md:items-center md:justify-between",
        className,
      )}
    >
      <div className="space-y-1">
        <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.04em] text-bone-900">
          {title}
        </h1>
        {description !== undefined ? (
          <p className="max-w-[70ch] text-sm text-bone-500">{description}</p>
        ) : null}
      </div>
      {actions !== undefined ? (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </header>
  );
}
