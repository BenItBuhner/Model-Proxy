"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { AuthCard, deliveryHint, FormError, FormNote } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { ApiException } from "@/lib/api";
import { authStatus, resendVerification, signUp, type AuthStatus } from "@/lib/endpoints";

const ClerkAuth = dynamic(() => import("@/components/auth/clerk-auth"), { ssr: false });

export default function SignupPage(): React.ReactElement {
  return (
    <Suspense fallback={null}>
      <SignupForm />
    </Suspense>
  );
}

function SignupForm(): React.ReactElement {
  const [status, setStatus] = useState<AuthStatus | undefined>();
  useEffect(() => {
    authStatus()
      .then(setStatus)
      .catch(() => undefined);
  }, []);
  if (status?.auth_provider === "clerk" && status.clerk_publishable_key) {
    return (
      <ClerkAuth publishableKey={status.clerk_publishable_key} mode="sign-up" signedOut={false} />
    );
  }
  return <LocalSignupForm />;
}

function LocalSignupForm(): React.ReactElement {
  const search = useSearchParams();
  const invite = search.get("invite_token") ?? search.get("invite") ?? undefined;
  const [email, setEmail] = useState(search.get("email") ?? "");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [sent, setSent] = useState<{ delivery: "smtp" | "console" | undefined } | undefined>();
  const [resent, setResent] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(undefined);
    if (password.length < 8) {
      setError("Use at least 8 characters for the password.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await signUp({
        email: email.trim(),
        password,
        ...(invite !== undefined ? { invite_token: invite } : {}),
      });
      setSent({ delivery: result.delivery });
    } catch (err) {
      setError(err instanceof ApiException ? err.message : "Could not create the account.");
    } finally {
      setSubmitting(false);
    }
  }

  if (sent !== undefined) {
    return (
      <AuthCard
        title="Check your email"
        intro={
          <>
            We sent a confirmation link to <span className="text-bone-900">{email.trim()}</span>.
          </>
        }
        footer={
          <Link href="/login" className="text-bone-900 underline underline-offset-4">
            Back to sign in
          </Link>
        }
      >
        <FormNote>{deliveryHint(sent.delivery)}</FormNote>
        <Button
          variant="outline"
          size="sm"
          disabled={resent}
          onClick={() => void resendVerification(email.trim()).then(() => setResent(true))}
        >
          {resent ? "New link sent" : "Send the link again"}
        </Button>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Create your account"
      intro={invite !== undefined ? "You were invited to this Model Proxy server." : undefined}
      footer={
        <>
          Already have an account?{" "}
          <Link href="/login" className="text-bone-900 underline underline-offset-4">
            Sign in
          </Link>
        </>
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
          <Label htmlFor="password" hint="8+ characters">
            Password
          </Label>
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={submitting}
          />
        </div>
        <FormError message={error} />
        <Button
          type="submit"
          size="lg"
          className="w-full"
          disabled={submitting || email.trim().length === 0 || password.length === 0}
        >
          {submitting ? "Creating…" : "Create account"}
        </Button>
      </form>
    </AuthCard>
  );
}
