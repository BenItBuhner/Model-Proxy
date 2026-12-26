"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  monospace?: boolean;
}

const field =
  "w-full rounded-md border border-ink-500 bg-transparent text-sm text-bone-900 " +
  "placeholder:text-bone-300 transition-shadow focus:outline-none focus:border-phosphor-500 " +
  "focus:ring-2 focus:ring-phosphor-500/20 disabled:cursor-not-allowed disabled:opacity-50";

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, monospace = false, ...props }, ref) => {
    return (
      <input
        ref={ref}
        className={cn("h-9 px-3", field, monospace && "font-mono text-[13px]", className)}
        {...props}
      />
    );
  },
);
Input.displayName = "Input";

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  monospace?: boolean;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, monospace = true, ...props }, ref) => {
    return (
      <textarea
        ref={ref}
        className={cn(
          "min-h-[120px] resize-y px-3 py-2",
          field,
          monospace && "font-mono text-[12px] leading-6",
          className,
        )}
        {...props}
      />
    );
  },
);
Textarea.displayName = "Textarea";

export function Label({
  htmlFor,
  children,
  hint,
  className,
}: {
  htmlFor?: string;
  children: React.ReactNode;
  hint?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  return (
    <div className={cn("flex items-baseline justify-between pb-1.5", className)}>
      <label htmlFor={htmlFor} className="text-[13px] font-medium text-bone-700">
        {children}
      </label>
      {hint !== undefined ? <span className="text-xs text-bone-300">{hint}</span> : null}
    </div>
  );
}
