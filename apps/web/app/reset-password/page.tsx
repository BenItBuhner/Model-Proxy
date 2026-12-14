"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { AuthCard, FormError, FormNote } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { ApiException } from "@/lib/api";
import { resetPassword } from "@/lib/endpoints";

export default function ResetPasswordPage(): React.ReactElement {
  return (
    <Suspense fallback={null}>
      <Reset />
    </Suspense>
  );
}

function Reset(): React.ReactElement {
  const search = useSearchParams();
  const token = search.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(undefined);
    if (password.length < 8) return setError("Use at least 8 characters.");
    if (password !== confirm) return setError("The two passwords don't match.");
    setSubmitting(true);
    try {
      await resetPassword(token, password);
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiException ? err.message : "Could not reset the password.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCard
      title={done ? "Password changed" : "Choose a new password"}
      footer={
        <Link href="/login" className="text-bone-900 underline underline-offset-4">
          {done ? "Sign in" : "Back to sign in"}
        </Link>
      }
    >
      {done ? (
        <FormNote>Your password is updated and other sessions were signed out.</FormNote>
      ) : (
        <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
          <div>
            <Label htmlFor="password" hint="8+ characters">
              New password
            </Label>
            <Input
              id="password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="confirm">Repeat it</Label>
            <Input
              id="confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
            />
          </div>
          <FormError message={error} />
          <Button type="submit" size="lg" className="w-full" disabled={submitting || !password}>
            {submitting ? "saving…" : "set new password"}
          </Button>
        </form>
      )}
    </AuthCard>
  );
}
