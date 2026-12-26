/**
 * Entry point for the headless Prism agent.
 *
 *   bun run src/main.ts            # normal headless worker
 *   bun run src/main.ts --self-test  # protocol smoke test (no browser/session)
 *   bun run src/main.ts --login      # headful, for one-time profile bootstrap
 *
 * Requires PRISM_WORKER_TOKEN (or an owner key) and, for real turns, a
 * seeded signed-in profile. See HEADLESS_BOOTSTRAP.md.
 */

import { describeConfig, loadConfig } from "./config.ts";
import { FakeExecutor } from "./fake-executor.ts";
import { log } from "./log.ts";
import { PrismBrowserExecutor } from "./prism-browser.ts";
import type { TurnExecutor } from "./types.ts";
import { AGENT_VERSION } from "./version.ts";
import { WorkerLoop } from "./worker-loop.ts";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const selfTest = argv.includes("--self-test");
  const login = argv.includes("--login");

  const cfg = loadConfig();
  if (login) cfg.headless = false;

  log.info("prism-agent starting", {
    version: AGENT_VERSION,
    mode: selfTest ? "self-test" : login ? "login" : "worker",
    ...describeConfig(cfg),
  });

  if (cfg.workerToken.length === 0 && !login) {
    log.error("PRISM_WORKER_TOKEN (or CLIENT_API_KEY) is required; refusing to start");
    process.exit(2);
  }

  if (login) {
    // One-time interactive bootstrap: open Prism headful and wait for the
    // operator to sign in, then persist the profile.
    const executor = new PrismBrowserExecutor(cfg);
    await executor.start();
    log.info(
      "LOGIN MODE: a browser window is open. Sign in to prism.openai.com, then Ctrl+C once the project loads. The profile is persisted at profileDir.",
    );
    // Keep the process alive so the operator can complete login.
    await new Promise(() => {});
    return;
  }

  const executor: TurnExecutor = selfTest ? new FakeExecutor() : new PrismBrowserExecutor(cfg);
  const loop = new WorkerLoop(cfg, executor);

  const shutdown = (signal: string): void => {
    log.info("shutting down", { signal });
    void loop.shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await loop.run();
}

main().catch((err) => {
  log.error("fatal", { message: (err as Error).message, stack: (err as Error).stack });
  process.exit(1);
});
