import { expect, type APIRequestContext, type Page } from "@playwright/test";

const owner = { email: "owner@example.test", password: "local-test-only" };
export async function ensureOwner(request: APIRequestContext) {
  const status = await request.get("/v1/auth/status");
  expect(status.status()).toBe(401);
  if ((await status.json()).needs_owner) {
    const signup = await request.post("/v1/auth/signup", {
      headers: { Authorization: "Bearer e2e-admin-key" },
      data: owner,
    });
    expect(signup.ok()).toBe(true);
  }
}

export async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(owner.email);
  await page.locator("#password").fill(owner.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/?$/);
}
