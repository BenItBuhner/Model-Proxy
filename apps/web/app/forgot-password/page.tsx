"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { AuthCard, deliveryHint, FormNote } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { forgotPassword } from "@/lib/endpoints";

export default function ForgotPasswordPage(): React.ReactElement {
  return (
    <Suspense fallback={null}>
      <Forgot />
    </Suspense>
  );
}

function Forgot(): React.ReactElement {
  const search = useSearchParams();
  const [email, setEmail] = useState(search.get("email") ?? "");
  const [sent, setSent] = useState<"smtp" | "console" | undefined>();
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitting(true);
    try {
      const result = await forgotPassword(email.trim());
      setSent(result.delivery);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthCard
      title="Reset your password"
      intro="We'll send a link to set a new password."
      footer={
        <Link href="/login" className="text-bone-900 underline underline-offset-4">
          Back to sign in
        </Link>
      }
    >
      {sent !== undefined ? (
        <FormNote>
          If an account exists for <span className="text-bone-900">{email.trim()}</span>, a reset
          link is on its way. {deliveryHint(sent)}
        </FormNote>
      ) : (
        <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
          <div>
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            size="lg"
            className="w-full"
            disabled={submitting || email.trim().length === 0}
          >
            {submitting ? "sending…" : "send reset link"}
          </Button>
        </form>
      )}
    </AuthCard>
  );
}
