import { ensureOwner, signIn } from "./owner";
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ request }) => {
  await ensureOwner(request);
});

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

  await signIn(page);

  await page.getByRole("button", { name: "New key" }).click();
  await page.getByLabel("Key label").fill("Tour key");
  await page.getByRole("button", { name: "Generate key" }).click();
  await expect(page.getByRole("button", { name: "Copy new key" })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: "Copy new key" })).toHaveCount(0);
  await page.getByRole("button", { name: "Python" }).click();
  await expect(page.locator("pre")).toContainText("client.models.list()");
  await page.getByRole("button", { name: "Profile & limits" }).click();
  await expect(page.getByRole("heading", { name: "Limits", exact: true })).toBeVisible();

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
    const filters = page.getByRole("button", { name: "Filters" });
    await expect(filters).toHaveAttribute("aria-expanded", "false");
    await filters.click();
    await expect(page.locator("#analytics-provider")).toBeVisible();
    await filters.click();
    await expect(page.locator("#analytics-provider")).toBeHidden();
    await page.getByRole("button", { name: "Set counter" }).click();
    await expect(page.locator("#usage-counter-start")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await page.getByRole("button", { name: "Open navigation" }).click();
    const drawer = page.locator("#mobile-siderail");
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Open navigation" })).toBeFocused();
  });

  expect(pageErrors).toEqual([]);
});
