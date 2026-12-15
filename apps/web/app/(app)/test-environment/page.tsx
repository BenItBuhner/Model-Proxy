import { Suspense } from "react";
import { TestEnvironmentClient } from "./test-environment-client";

export default function TestEnvironmentPage(): React.ReactElement {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[40vh] items-center justify-center text-xs text-bone-300">
          Loading…
        </div>
      }
    >
      <TestEnvironmentClient />
    </Suspense>
  );
}
