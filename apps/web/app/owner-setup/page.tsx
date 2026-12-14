"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { AuthCard, FormError, FormNote } from "@/components/auth/auth-card";
import { NewKeyReveal } from "@/components/auth/new-key-reveal";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { ApiException } from "@/lib/api";
import { authStatus, errorCode, signUp, type NewApiKey } from "@/lib/endpoints";

/** First run: the person holding the console setup link creates the owner account. */
export default function SetupPage(): React.ReactElement {
  return (
    <Suspense fallback={null}>
      <SetupForm />
    </Suspense>
  );
}

function SetupForm(): React.ReactElement {
  const router = useRouter();
  const search = useSearchParams();
  const [code, setCode] = useState(search.get("code") ?? "");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [created, setCreated] = useState<NewApiKey | undefined>();

  useEffect(() => {
    authStatus()
      .then((status) => {
        if (status.needs_owner !== true) router.replace(status.authenticated ? "/" : "/login");
      })
      .catch(() => undefined);
  }, [router]);

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(undefined);
    if (password.length < 8) {
      setError("Use at least 8 characters for the password.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await signUp({ email: email.trim(), password, setup_code: code.trim() });
      if (result.api_key !== undefined) setCreated(result.api_key);
      else router.replace("/");
    } catch (err) {
      const c = errorCode(err);
      setError(
        c === "setup_code_required"
          ? "That setup link is not valid. Use the newest link printed in the server console."
          : err instanceof ApiException
            ? err.message
            : "Could not create the owner account.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (created !== undefined) {
    return (
      <AuthCard title="You're the owner" intro="Your account is ready and you are signed in.">
        <NewKeyReveal apiKey={created} />
        <Button size="lg" className="w-full" onClick={() => router.replace("/")}>
          open the dashboard
        </Button>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Set up Model Proxy"
      intro="Create the owner account. You'll use this email and password to sign in from now on."
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        {search.get("code") === null ? (
          <div>
            <Label htmlFor="code" hint="from the server console">
              Setup code
            </Label>
            <Input
              id="code"
              monospace
              autoComplete="off"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </div>
        ) : (
          <FormNote>Setup link accepted. It works once.</FormNote>
        )}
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
          disabled={
            submitting || code.trim().length === 0 || email.trim().length === 0 || !password
          }
        >
          {submitting ? "creating…" : "create owner account"}
        </Button>
      </form>
    </AuthCard>
  );
}
