"use client";

import { Logo } from "../logo";
import Link from "next/link";

import { StatusDot } from "@/components/ui/badge";

/** Centered card shared by every signed-out page (sign in, sign up, setup, reset). */
export function AuthCard({
  title,
  intro,
  children,
  footer,
}: {
  title: string;
  intro?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}): React.ReactElement {
  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-[360px] animate-flicker-in">
        <div className="mb-8 space-y-3 text-center">
          <Link
            href="/login"
            aria-label="Model Proxy"
            className="mx-auto inline-flex items-center gap-2 text-base font-semibold tracking-tight text-bone-900"
          >
            <Logo /> Model Proxy
          </Link>
          <h1 className="pt-5 text-2xl font-semibold tracking-tight text-bone-900">{title}</h1>
          {intro !== undefined ? (
            <p className="mx-auto max-w-[38ch] text-sm text-bone-500">{intro}</p>
          ) : null}
        </div>
        <div className="space-y-5">{children}</div>
        {footer !== undefined ? (
          <div className="mt-6 text-center text-sm text-bone-500">{footer}</div>
        ) : null}
      </div>
    </main>
  );
}

export function FormError({ message }: { message: string | undefined }): React.ReactElement | null {
  if (message === undefined) return null;
  return (
    <div role="alert" className="flex items-start gap-2 text-sm text-alert-500">
      <StatusDot tone="danger" />
      <span>{message}</span>
    </div>
  );
}

export function FormNote({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div role="status" className="rounded-md bg-ink-700 px-3 py-2 text-sm text-bone-700">
      {children}
    </div>
  );
}

/** Where a mailed link went, in words a person can act on. */
export function deliveryHint(delivery: "smtp" | "console" | undefined): string {
  return delivery === "console"
    ? "This server has no mail server configured, so the link was printed to the server console (and the owner can see it under Users → Mail outbox)."
    : "Check your inbox. The link expires soon, so use it shortly.";
}
