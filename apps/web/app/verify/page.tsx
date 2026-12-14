"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";

import { AuthCard, FormError } from "@/components/auth/auth-card";
import { NewKeyReveal } from "@/components/auth/new-key-reveal";
import { Button } from "@/components/ui/button";
import { ApiException } from "@/lib/api";
import { verifyEmail, type NewApiKey } from "@/lib/endpoints";

export default function VerifyPage(): React.ReactElement {
  return (
    <Suspense fallback={null}>
      <Verify />
    </Suspense>
  );
}

function Verify(): React.ReactElement {
  const router = useRouter();
  const search = useSearchParams();
  const token = search.get("token") ?? "";
  const started = useRef(false);
  const [state, setState] = useState<
    | { kind: "working" }
    | { kind: "done"; key: NewApiKey | null }
    | { kind: "failed"; message: string }
  >({ kind: "working" });

  useEffect(() => {
    // The token is single use: never send it twice (React strict mode re-runs effects).
    if (started.current) return;
    started.current = true;
    verifyEmail(token)
      .then((result) => {
        if (result.api_key === null) router.replace("/");
        else setState({ kind: "done", key: result.api_key });
      })
      .catch((err) =>
        setState({
          kind: "failed",
          message: err instanceof ApiException ? err.message : "Could not confirm this email.",
        }),
      );
  }, [router, token]);

  if (state.kind === "failed") {
    return (
      <AuthCard
        title="Link didn't work"
        footer={
          <Link href="/login" className="text-bone-900 underline underline-offset-4">
            Back to sign in
          </Link>
        }
      >
        <FormError message={state.message} />
        <p className="text-sm text-bone-500">
          Sign in with your email and password to get a new link.
        </p>
      </AuthCard>
    );
  }
  if (state.kind === "done" && state.key !== null) {
    return (
      <AuthCard title="Email confirmed" intro="You're signed in.">
        <NewKeyReveal apiKey={state.key} />
        <Button size="lg" className="w-full" onClick={() => router.replace("/")}>
          Continue
        </Button>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Confirming your email…">
      <p className="text-sm text-bone-500">One moment.</p>
    </AuthCard>
  );
}
