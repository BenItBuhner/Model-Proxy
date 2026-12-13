/**
 * One-time login capture for machines WITH a display (e.g. your laptop).
 *
 *   bun run src/capture-login.ts /path/to/prism-storage-state.json
 *
 * Opens prism.openai.com headful, waits for you to sign in, then writes a
 * Playwright storageState (cookies + localStorage) to the given path. Copy that
 * file to the Model-Proxy host and point PRISM_AGENT_STORAGE_STATE at it; the
 * agent imports it into its persistent profile on first run.
 *
 * The output file contains session cookies — treat it like a password, never
 * commit it, and delete it after the agent has imported it.
 */

import { chromium } from "playwright-core";

async function main(): Promise<void> {
  const out = process.argv[2];
  if (out === undefined || out.trim().length === 0) {
    process.stderr.write("usage: bun run src/capture-login.ts <output-storage-state.json>\n");
    process.exit(2);
  }
  const chromePath =
    process.env["PRISM_AGENT_CHROME_PATH"] ||
    process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"] ||
    undefined;
  const origin = (process.env["PRISM_ORIGIN"] || "https://prism.openai.com").replace(/\/+$/, "");

  const browser = await chromium.launch({
    headless: false,
    ...(chromePath !== undefined ? { executablePath: chromePath } : {}),
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });

  process.stdout.write(
    "\n== Sign in to Prism in the opened window. When your project loads, return here and press ENTER. ==\n",
  );
  await new Promise<void>((resolve) => {
    process.stdin.resume();
    process.stdin.once("data", () => resolve());
  });

  await context.storageState({ path: out });
  process.stdout.write(
    `\nSaved storage state to ${out}. Copy it to the host and set PRISM_AGENT_STORAGE_STATE.\n`,
  );
  await browser.close();
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`capture-login failed: ${(err as Error).message}\n`);
  process.exit(1);
});
