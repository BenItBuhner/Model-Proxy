import { expect, test } from "@playwright/test";

const ADMIN_KEY = "e2e-admin-key";

// Every admin page in the primary navigation. "Docs" is a user-audience item
// and is reached directly.
const PAGES = [
  { label: "Account", path: "/account" },
  { label: "Usage", path: "/usage" },
  { label: "Subscriptions", path: "/subscriptions" },
  { label: "Models", path: "/models" },
  { label: "Providers", path: "/providers" },
  { label: "Config", path: "/config" },
  { label: "Test environment", path: "/test-environment" },
  { label: "Proxies", path: "/proxies" },
  { label: "Users", path: "/users" },
  { label: "Invites", path: "/invites" },
] as const;

test("every admin page renders through the navigation without runtime errors", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/login");
  await page.getByLabel("API Key").fill(ADMIN_KEY);
  await page.getByRole("button", { name: "enter control surface" }).click();
  await expect(page).toHaveURL(/\/account\/?$/);

  const nav = page.getByRole("navigation").first();
  for (const { label, path } of PAGES) {
    await test.step(label, async () => {
      await nav.getByRole("link", { name: label, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${path}/?$`));
      await expect(page.locator("main")).toBeVisible();
      await page.waitForLoadState("networkidle");
    });
  }

  await test.step("Docs", async () => {
    await page.goto("/docs");
    await expect(page.locator("main")).toBeVisible();
  });

  await test.step("mobile navigation drawer", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/usage");
    await page.getByRole("button", { name: "Open navigation" }).click();
    const drawer = page.locator("#mobile-siderail");
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Open navigation" })).toBeFocused();
  });

  expect(pageErrors).toEqual([]);
});
