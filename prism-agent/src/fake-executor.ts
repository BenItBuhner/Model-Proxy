/**
 * Deterministic in-memory executor used by `--self-test` to exercise the full
 * Model-Proxy worker protocol (next → runTurn → complete, heartbeat, sandbox)
 * without a Prism session or a browser. Proves the plumbing end-to-end in CI /
 * pre-deploy on an isolated throwaway Model-Proxy instance.
 */

import { log } from "./log.ts";
import type { PrismJob, SandboxPublish, TurnExecutor, WorkerResult } from "./types.ts";

const TOOLCALL_MARKER = "__SELFTEST_TOOLCALL__:";

function collectText(job: PrismJob): string {
  const parts: string[] = [];
  for (const item of job.request.input ?? []) {
    if (item !== null && typeof item === "object") {
      const content = (item as { content?: unknown }).content;
      if (typeof content === "string") parts.push(content);
      else if (Array.isArray(content)) {
        for (const c of content) {
          if (
            c !== null &&
            typeof c === "object" &&
            typeof (c as { text?: unknown }).text === "string"
          ) {
            parts.push((c as { text: string }).text);
          }
        }
      }
    }
  }
  return parts.join("\n");
}

export class FakeExecutor implements TurnExecutor {
  readonly label = "self-test";

  async start(): Promise<void> {
    log.info("self-test executor started (no browser, no Prism session)");
  }
  async stop(): Promise<void> {}
  async isSignedIn(): Promise<boolean> {
    return true;
  }
  async ensureSandbox(): Promise<SandboxPublish | undefined> {
    return { sandbox_url: "https://selftest.local/s/x/", sandbox_token: "selftest-token" };
  }

  async runTurn(job: PrismJob): Promise<WorkerResult> {
    const text = collectText(job);
    const markerIdx = text.indexOf(TOOLCALL_MARKER);
    if (markerIdx !== -1) {
      const rest = text.slice(markerIdx + TOOLCALL_MARKER.length);
      const name = (rest.split(/[\s"'`.,)\]]/)[0] ?? "").trim() || "selftest_tool";
      const carrier = {
        cmd: "__client_tool__",
        client_tool: { id: "call_selftest1", name, arguments: { ok: true } },
      };
      return {
        ok: true,
        envelope: {
          status: "completed",
          request_id: "selftest-req",
          response: {
            output: [
              {
                type: "function_call",
                call_id: "call_selftest1",
                name: "exec_command",
                arguments: JSON.stringify(carrier),
              },
            ],
          },
        },
      };
    }
    return {
      ok: true,
      envelope: {
        status: "completed",
        request_id: "selftest-req",
        response: {
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "SELFTEST_PONG" }],
            },
          ],
        },
      },
    };
  }
}
