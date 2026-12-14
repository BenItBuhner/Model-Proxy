"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "./ui/button";

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (status === "idle") return;
    const timer = setTimeout(() => setStatus("idle"), 2500);
    return () => clearTimeout(timer);
  }, [status]);
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setStatus("copied");
        } catch {
          setStatus("failed");
        }
      }}
    >
      {status === "copied" ? <Check size={15} /> : <Copy size={15} />}
      <span aria-live="polite">
        {status === "failed" ? "Select and copy manually" : status === "copied" ? "Copied" : ""}
      </span>
    </Button>
  );
}

export function ConnectionExample() {
  const [url, setUrl] = useState("");
  const [language, setLanguage] = useState("cURL");
  useEffect(() => setUrl(window.location.origin + "/v1"), []);
  const examples: Record<string, string> = {
    cURL: `curl "${url}/models" \\
  -H "Authorization: Bearer $MODEL_PROXY_API_KEY"`,
    Python: `import os
from openai import OpenAI

client = OpenAI(base_url="${url}", api_key=os.environ["MODEL_PROXY_API_KEY"])
print(client.models.list())`,
    JavaScript: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${url}",
  apiKey: process.env.MODEL_PROXY_API_KEY,
});
console.log(await client.models.list());`,
  };
  const snippet = examples[language] ?? "";
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold tracking-tight text-bone-900">Connect a client</h2>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="mr-2 text-bone-500">Base URL</span>
        <code className="select-all break-all text-[13px]">{url}</code>
        <CopyButton label="Copy base URL" value={url} />
      </div>
      <div className="overflow-hidden rounded-xl border border-ink-500 bg-ink-850">
        <div className="flex flex-wrap items-center justify-between border-b border-ink-500 px-3">
          <div className="flex gap-3 sm:gap-6 sm:pl-2">
            {Object.keys(examples).map((name) => (
              <button
                type="button"
                key={name}
                aria-pressed={language === name}
                onClick={() => setLanguage(name)}
                className="border-b-2 border-transparent py-3 text-[13px] font-medium text-bone-300 hover:text-bone-900 aria-pressed:border-phosphor-500 aria-pressed:text-bone-900"
              >
                {name}
              </button>
            ))}
          </div>
          <CopyButton label="Copy example" value={snippet} />
        </div>
        <pre className="overflow-x-auto whitespace-pre-wrap break-all px-5 py-5 font-mono text-[13px] leading-6">
          <code>
            {snippet.split(/(MODEL_PROXY_API_KEY|https?:\/\/[^"]+)/g).map((part, i) => (
              <span key={i} className={i % 2 ? "text-phosphor-500" : ""}>
                {part}
              </span>
            ))}
          </code>
        </pre>
      </div>
      <p className="text-[13px] text-bone-500">
        Set <code className="text-xs text-bone-700">MODEL_PROXY_API_KEY</code> in your environment,
        then run the example to list available models.
      </p>
    </section>
  );
}
