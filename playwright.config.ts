import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Playwright evaluates config in the runner and again in worker/teardown
// processes. Both the port and fixture root must be identical in every process.
const port = Number(process.env.PLAYWRIGHT_API_FIRST_PORT ?? 19_876);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("PLAYWRIGHT_API_FIRST_PORT must be a valid TCP port");
}
const root = join(tmpdir(), `model-proxy-api-first-e2e-${port}`);
const baseURL = `http://127.0.0.1:${port}`;
const path = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
const bun = process.env.BUN_BIN ?? "bun";
// PLAYWRIGHT_RECORD_VIDEO=1 records every test at a watchable pace for demos.
const recordVideo = process.env.PLAYWRIGHT_RECORD_VIDEO === "1";
const viewport = { width: 1440, height: 900 };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export default defineConfig({
  testDir: "./tests/e2e",
  outputDir: "./test-results/playwright",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL,
    browserName: "chromium",
    headless: true,
    viewport,
    launchOptions: {
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH !== undefined
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
      ...(recordVideo ? { slowMo: 400 } : {}),
    },
    video: recordVideo ? { mode: "on", size: viewport } : "off",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: [
      // Only the one-shot server command clears stale state from an interrupted
      // prior run. Clearing during config evaluation would delete live fixtures.
      `${shellQuote(bun)} -e ${shellQuote(`require("node:fs").rmSync(${JSON.stringify(root)}, { recursive: true, force: true });`)}`,
      "&&",
      "env -i",
      `PATH=${shellQuote(path)}`,
      `HOME=${shellQuote(root)}`,
      "NODE_ENV=test",
      "CLIENT_API_KEY=e2e-admin-key",
      "E2E_UPSTREAM_API_KEY=e2e-provider-key",
      `MODEL_PROXY_DATA_DIR=${shellQuote(join(root, "data"))}`,
      `MODEL_PROXY_STORAGE_DIR=${shellQuote(join(root, "storage"))}`,
      `MODEL_PROXY_ENV_FILE=${shellQuote(join(root, "absent.env"))}`,
      `MODEL_PROXY_WEB_ROOT=${shellQuote(join(process.cwd(), "apps/web/out"))}`,
      // The demo is an official-API-only deployment.
      "MODEL_PROXY_LEGACY_PROVIDERS=off",
      "UPSTREAM_MODELS_FETCH_TIMEOUT_MS=100",
      "LOG_LEVEL=warn",
      shellQuote(bun),
      "run packages/server/src/cli/main.ts",
      `--host 127.0.0.1 --port ${port}`,
    ].join(" "),
    url: `${baseURL}/health/ready`,
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: "pipe",
    stderr: "pipe",
  },
  globalTeardown: "./tests/e2e/teardown.ts",
});

process.env.MODEL_PROXY_E2E_ROOT = root;
