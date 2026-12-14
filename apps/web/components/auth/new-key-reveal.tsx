"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import type { NewApiKey } from "@/lib/endpoints";

/** Shows a freshly generated API key once, with copy-to-clipboard. */
export function NewKeyReveal({ apiKey }: { apiKey: NewApiKey }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(apiKey.key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="space-y-3">
      <div className="text-sm text-bone-700">
        Your first API key was generated for you. Copy it now: it is shown only once. You can create
        and revoke keys later under <span className="text-bone-900">Account</span>.
      </div>
      <div className="flex items-stretch gap-2">
        <code
          className="flex-1 select-all break-all bg-ink-900 px-3 py-2 font-mono text-xs text-bone-900"
          aria-label="New API key"
        >
          {apiKey.key}
        </code>
        <Button size="sm" variant="outline" onClick={() => void copy()}>
          {copied ? "copied" : "copy"}
        </Button>
      </div>
    </div>
  );
}
