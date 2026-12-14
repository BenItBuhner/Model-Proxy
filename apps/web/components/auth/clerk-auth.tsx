"use client";

import { ClerkProvider, SignIn, SignUp, useAuth } from "@clerk/clerk-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AuthCard, FormError } from "@/components/auth/auth-card";
import { NewKeyReveal } from "@/components/auth/new-key-reveal";
import { Button } from "@/components/ui/button";
import { ApiException } from "@/lib/api";
import { clerkExchange, type NewApiKey } from "@/lib/endpoints";

/**
 * Hosted profile sign-in/sign-up. Clerk's components run the whole flow
 * (email + password, verification codes, resets, social, MFA — whatever the
 * Clerk app enables); once Clerk has a session, it is traded once for this
 * server's session cookie.
 */
export default function ClerkAuth({
  publishableKey,
  mode,
  signedOut,
}: {
  publishableKey: string;
  mode: "sign-in" | "sign-up";
  signedOut: boolean;
}): React.ReactElement {
  return (
    <ClerkProvider publishableKey={publishableKey} afterSignOutUrl="/login">
      <ClerkFlow mode={mode} signedOut={signedOut} />
    </ClerkProvider>
  );
}

function ClerkFlow({
  mode,
  signedOut,
}: {
  mode: "sign-in" | "sign-up";
  signedOut: boolean;
}): React.ReactElement {
  const router = useRouter();
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const [error, setError] = useState<string | undefined>();
  const [newKey, setNewKey] = useState<NewApiKey | undefined>();
  const exchanged = useRef(false);
  const signingOut = useRef(false);

  useEffect(() => {
    if (!isLoaded) return;
    // Arriving from "sign out": end the Clerk session too, or the exchange
    // below would sign straight back in.
    if (signedOut && isSignedIn && !signingOut.current) {
      signingOut.current = true;
      void signOut().then(() => {
        signingOut.current = false;
        router.replace(mode === "sign-up" ? "/signup" : "/login");
      });
      return;
    }
    if (!isSignedIn || exchanged.current || signingOut.current) return;
    exchanged.current = true;
    void (async () => {
      try {
        const token = await getToken();
        if (token === null) throw new Error("Clerk returned no session token.");
        const result = await clerkExchange(token);
        if (result.api_key !== null) setNewKey(result.api_key);
        else router.replace("/");
      } catch (err) {
        setError(err instanceof ApiException || err instanceof Error ? err.message : String(err));
      }
    })();
  }, [isLoaded, isSignedIn, signedOut, getToken, signOut, router, mode]);

  if (newKey !== undefined) {
    return (
      <AuthCard title="You're in">
        <div className="space-y-4">
          <NewKeyReveal apiKey={newKey} />
          <Button size="lg" className="w-full" onClick={() => router.replace("/")}>
            continue
          </Button>
        </div>
      </AuthCard>
    );
  }
  if (error !== undefined) {
    return (
      <AuthCard title="Could not sign in">
        <div className="space-y-4">
          <FormError message={error} />
          <Button
            variant="outline"
            className="w-full"
            onClick={() => {
              void signOut().then(() => {
                exchanged.current = false;
                setError(undefined);
              });
            }}
          >
            use a different account
          </Button>
        </div>
      </AuthCard>
    );
  }
  if (!isLoaded || isSignedIn) {
    return (
      <div className="grid min-h-screen place-items-center text-sm text-bone-500">signing in…</div>
    );
  }
  return (
    <div className="grid min-h-screen place-items-center px-4 py-10">
      {mode === "sign-up" ? (
        <SignUp routing="hash" signInUrl="/login" />
      ) : (
        <SignIn routing="hash" signUpUrl="/signup" />
      )}
    </div>
  );
}
