"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export type ButtonVariant = "primary" | "ghost" | "outline" | "danger";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: "sm" | "md" | "lg";
}

const base =
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg font-medium " +
  "transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50 " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-phosphor-500/40 " +
  "focus-visible:ring-offset-1 focus-visible:ring-offset-ink-900";

const sizes: Record<NonNullable<ButtonProps["size"]>, string> = {
  sm: "h-7 px-2.5 text-xs",
  md: "h-9 px-3.5 text-[13px]",
  lg: "h-10 px-4 text-sm",
};

const variants: Record<ButtonVariant, string> = {
  // Monochrome primary: reads as the main action in either theme.
  primary: "bg-bone-900 text-ink-900 hover:bg-bone-700",
  ghost: "bg-transparent text-bone-500 hover:bg-ink-700 hover:text-bone-900",
  outline: "bg-ink-800 text-bone-900 shadow-edge hover:bg-ink-700",
  danger: "bg-transparent text-alert-500 shadow-edge hover:bg-alert-500/10",
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "primary", size = "md", ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={cn(base, sizes[size], variants[variant], className)}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";
