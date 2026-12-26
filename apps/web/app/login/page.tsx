"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { AuthCard, deliveryHint, FormError, FormNote } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { ApiException } from "@/lib/api";
import {
  authStatus,
  errorCode,
  resendVerification,
  signIn,
  type AuthStatus,
} from "@/lib/endpoints";

// Loaded only when the server reports Clerk, so local installs never fetch it.
const ClerkAuth = dynamic(() => import("@/components/auth/clerk-auth"), { ssr: false });

export default function LoginPage(): React.ReactElement {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm(): React.ReactElement {
  const router = useRouter();
  const signedOut = useSearchParams().get("signed_out") === "1";
  const [status, setStatus] = useState<AuthStatus | undefined>();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [unverified, setUnverified] = useState(false);
  const [note, setNote] = useState<string | undefined>();

  useEffect(() => {
    let cancelled = false;
    authStatus()
      .then((result) => {
        if (cancelled) return;
        if (result.authenticated && !signedOut) router.replace("/");
        else if (result.auth_provider !== "clerk" && result.needs_owner === true) {
          router.replace("/owner-setup");
        } else setStatus(result);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [router, signedOut]);

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(undefined);
    setNote(undefined);
    setUnverified(false);
    setSubmitting(true);
    try {
      await signIn(email.trim(), password);
      router.replace("/");
    } catch (err) {
      if (errorCode(err) === "email_not_verified") setUnverified(true);
      setError(err instanceof ApiException ? err.message : "Could not sign in.");
    } finally {
      setSubmitting(false);
    }
  }

  async function resend(): Promise<void> {
    const result = await resendVerification(email.trim());
    setError(undefined);
    setNote(`We sent a new confirmation link. ${deliveryHint(result.delivery)}`);
  }

  if (status?.auth_provider === "clerk" && status.clerk_publishable_key) {
    return (
      <ClerkAuth
        publishableKey={status.clerk_publishable_key}
        mode="sign-in"
        signedOut={signedOut}
      />
    );
  }

  const canSignUp = status?.open_signup === true;
  return (
    <AuthCard
      title="Sign in"
      footer={
        canSignUp ? (
          <>
            New here?{" "}
            <Link href="/signup" className="text-bone-900 underline underline-offset-4">
              Create an account
            </Link>
          </>
        ) : (
          "Accounts are by invitation on this server."
        )
      }
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        <div>
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={submitting}
          />
        </div>
        <div>
          <div className="flex items-baseline justify-between">
            <Label htmlFor="password">Password</Label>
            <Link
              href={`/forgot-password${email.trim() ? `?email=${encodeURIComponent(email.trim())}` : ""}`}
              className="text-xs text-bone-500 underline underline-offset-4 hover:text-bone-900"
            >
              Forgot password?
            </Link>
          </div>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={submitting}
          />
        </div>
        <FormError message={error} />
        {unverified ? (
          <Button type="button" variant="outline" size="sm" onClick={() => void resend()}>
            Send a new confirmation link
          </Button>
        ) : null}
        {note !== undefined ? <FormNote>{note}</FormNote> : null}
        <Button
          type="submit"
          size="lg"
          className="w-full"
          disabled={submitting || email.trim().length === 0 || password.length === 0}
        >
          {submitting ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </AuthCard>
  );
}
