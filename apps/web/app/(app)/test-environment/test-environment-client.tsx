"use client";

import { useCallback, useMemo } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { EnvBody } from "@/components/env/env-body";
import { TestBody } from "@/components/test/test-body";
import { AudioBody } from "@/components/audio/audio-body";
import { cn } from "@/lib/utils";

type LabTab = "env" | "test" | "audio";

export function TestEnvironmentClient(): React.ReactElement {
  const router = useRouter();
  const pathname = usePathname() ?? "/test-environment";
  const searchParams = useSearchParams();

  const tab: LabTab = useMemo(() => {
    const raw = searchParams.get("tab");
    if (raw === "audio") return "audio";
    return raw === "env" ? "env" : "test";
  }, [searchParams]);

  const setTab = useCallback(
    (next: LabTab) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("tab", next);
      const q = params.toString();
      router.replace(q.length > 0 ? `${pathname}?${q}` : pathname, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  return (
    <>
      <PageHeader
        eyebrow="lab"
        title="Test environment"
        description="Edit runtime .env values and exercise the request workbench against your routed models - secrets apply live, and the workbench streams per-request proxy events."
      />

      <div className="mb-8 flex flex-wrap gap-6 border-b border-ink-500">
        <button
          type="button"
          onClick={() => setTab("env")}
          className={cn(
            "-mb-px border-b-2 pb-3 text-sm transition-colors",
            tab === "env"
              ? "border-bone-900 font-medium text-bone-900"
              : "border-transparent text-bone-500 hover:text-bone-900",
          )}
        >
          Environment
        </button>
        <button
          type="button"
          onClick={() => setTab("test")}
          className={cn(
            "-mb-px border-b-2 pb-3 text-sm transition-colors",
            tab === "test"
              ? "border-bone-900 font-medium text-bone-900"
              : "border-transparent text-bone-500 hover:text-bone-900",
          )}
        >
          Test
        </button>
        <button
          type="button"
          onClick={() => setTab("audio")}
          className={cn(
            "-mb-px border-b-2 pb-3 text-sm transition-colors",
            tab === "audio"
              ? "border-bone-900 font-medium text-bone-900"
              : "border-transparent text-bone-500 hover:text-bone-900",
          )}
        >
          Audio
        </button>
      </div>

      {tab === "env" ? (
        <EnvBody embedded />
      ) : tab === "audio" ? (
        <AudioBody embedded />
      ) : (
        <TestBody embedded />
      )}
    </>
  );
}
