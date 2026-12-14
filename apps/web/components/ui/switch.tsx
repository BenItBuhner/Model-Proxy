"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export function Switch({
  checked,
  onChange,
  disabled = false,
  label,
  hint,
  id,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
  hint?: string;
  id?: string;
}): React.ReactElement {
  return (
    <label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer items-center gap-3",
        disabled && "pointer-events-none opacity-50",
      )}
    >
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40",
          checked ? "bg-bone-900" : "bg-ink-400",
        )}
      >
        <span
          className={cn(
            "block h-4 w-4 rounded-full bg-ink-850 shadow-sm transition-transform duration-150",
            checked ? "translate-x-[18px]" : "translate-x-0.5",
          )}
        />
      </button>
      {(label !== undefined || hint !== undefined) && (
        <span className="flex flex-col">
          {label !== undefined ? (
            <span className="text-[13px] font-medium text-bone-900">{label}</span>
          ) : null}
          {hint !== undefined ? <span className="text-xs text-bone-500">{hint}</span> : null}
        </span>
      )}
    </label>
  );
}
