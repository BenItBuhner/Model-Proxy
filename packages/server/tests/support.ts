import { rmSync } from "node:fs";
import { closeOperationalDbForTests } from "../src/storage/operational-db.ts";

function sleepSync(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // busy-wait: teardown hooks are synchronous
  }
}

/**
 * rmSync that tolerates transient Windows file locks (EBUSY/EPERM/ENOTEMPTY)
 * from antivirus/indexing on freshly written files, and releases the open
 * SQLite handle (the operational DB lives under the storage tree that tests
 * delete between cases; Windows cannot delete open files).
 */
export function rmWithRetry(
  path: string,
  options: { recursive?: boolean; force?: boolean } | number = {},
  attempts = 6,
): void {
  const maxAttempts = typeof options === "number" ? options : attempts;
  const rmOptions =
    typeof options === "number"
      ? { recursive: true, force: true }
      : { recursive: options.recursive ?? true, force: options.force ?? true };
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(path, rmOptions);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!retryable || attempt >= maxAttempts) throw err;
      closeOperationalDbForTests();
      sleepSync(40 * attempt);
    }
  }
}

/**
 * Sign up through the real email-verification flow: POST /v1/auth/signup,
 * capture the confirmation mail, then POST /v1/auth/verify with its token.
 * Returns the verify response (status 200, session cookie, `{ user, api_key }`).
 * If signup itself does not ask for verification, its response is returned.
 */
export async function signupAndVerify(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  init: RequestInit,
): Promise<Response> {
  const { setMailSenderForTests } = await import("../src/auth/mailer.ts");
  const mail: Array<{ text: string }> = [];
  setMailSenderForTests(async (message) => {
    mail.push(message);
  });
  try {
    const signup = await app.request("/v1/auth/signup", { method: "POST", ...init });
    if (signup.status !== 202) return signup;
    const link = /\/verify\?token=([^\s]+)/.exec(mail.at(-1)?.text ?? "");
    if (link === null) throw new Error("signup sent no verification link");
    return await app.request("/v1/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: decodeURIComponent(link[1]!) }),
    });
  } finally {
    setMailSenderForTests(undefined);
  }
}
