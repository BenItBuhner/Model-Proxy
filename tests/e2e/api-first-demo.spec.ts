import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const ADMIN_KEY = "e2e-admin-key";
const PROVIDER_NAME = "e2e-upstream";
const MODEL_NAME = "e2e-model";

interface UpstreamRequest {
  path: string;
  authorization: string | undefined;
  body: unknown;
}

let upstream: Server;
let upstreamBaseUrl: string;
const upstreamRequests: UpstreamRequest[] = [];

async function readBody(request: import("node:http").IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

test.beforeAll(async () => {
  upstream = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      upstreamRequests.push({
        path: request.url ?? "",
        authorization: request.headers.authorization,
        body,
      });
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/models") {
        response.end(
          JSON.stringify({
            object: "list",
            data: [{ id: "upstream-chat", object: "model", context_window: 32_768 }],
          }),
        );
        return;
      }
      if (request.url === "/v1/chat/completions" && request.method === "POST") {
        response.end(
          JSON.stringify({
            id: "chatcmpl-e2e",
            object: "chat.completion",
            created: 1_700_000_000,
            model: "upstream-chat",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "local routed completion" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "not found" }));
    })().catch((error: unknown) => {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: String(error) }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", () => resolve());
  });
  const address = upstream.address() as AddressInfo;
  upstreamBaseUrl = `http://127.0.0.1:${address.port}/v1`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    upstream.close((error) => (error === undefined ? resolve() : reject(error)));
  });
});

test("anonymous callers cannot open the admin control surface", async ({ page }) => {
  const response = await page.request.get("/v1/admin/logs");
  expect(response.status()).toBe(401);
  await page.goto("/models");
  await expect(page).toHaveURL(/\/login\/?$/);
  await expect(page.getByRole("heading", { name: "Request session" })).toBeVisible();
});

test("API-first admin demo: CRUD, routing, bundle round-trip, and cleanup", async ({ page }) => {
  await test.step("log in with the local admin key", async () => {
    await page.goto("/login");
    await page.getByLabel("API Key").fill(ADMIN_KEY);
    await page.getByRole("button", { name: "enter control surface" }).click();
    await expect(page).toHaveURL(/\/account\/?$/);
    await expect(page.getByRole("heading", { name: /account/i }).first()).toBeVisible();
    await expect(page.getByText(/connect (chatgpt|supergrok)|consumer subscription/i)).toHaveCount(
      0,
    );
  });

  await test.step("create and edit an official OpenAI-compatible provider", async () => {
    await page.goto("/providers");
    await page.getByRole("button", { name: "new provider" }).click();
    await page.getByLabel("Name").fill(PROVIDER_NAME);
    await page.getByLabel("Base URL").fill(upstreamBaseUrl);
    await page.getByRole("button", { name: "create provider" }).click();
    await expect(page.getByLabel("Provider JSON")).toBeVisible();
    const editor = page.getByLabel("Provider JSON");
    const provider = JSON.parse(await editor.inputValue()) as Record<string, unknown>;
    provider["display_name"] = "Isolated E2E upstream";
    await editor.fill(JSON.stringify(provider, null, 2));
    await page.getByRole("button", { name: "save", exact: true }).click();
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
  });

  await test.step("create then immediately edit the same logical model", async () => {
    await page.goto("/models");
    await page.getByRole("button", { name: "+ new model" }).click();
    const editor = page.getByLabel("Model JSON");
    const model = {
      logical_name: MODEL_NAME,
      timeout_seconds: 30,
      default_cooldown_seconds: 0,
      context_window: 16_384,
      model_routings: [
        {
          provider: PROVIDER_NAME,
          model: "upstream-chat",
          wire_protocol: "openai",
          context_window: 16_384,
        },
      ],
      fallback_model_routings: [],
    };
    await editor.fill(JSON.stringify(model, null, 2));
    await page.getByRole("button", { name: "save", exact: true }).click();
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
    await expect(page.getByText(`editing · ${MODEL_NAME}`, { exact: true })).toBeVisible();

    model.timeout_seconds = 45;
    await editor.fill(JSON.stringify(model, null, 2));
    await page.getByRole("button", { name: "save", exact: true }).click();
    await expect(page.getByText("saved", { exact: true })).toBeVisible();
    const persisted = await page.request.get(`/v1/admin/config/models/${MODEL_NAME}`);
    expect(persisted.ok()).toBe(true);
    expect(
      ((await persisted.json()) as { model: { timeout_seconds: number } }).model.timeout_seconds,
    ).toBe(45);
  });

  await test.step("route a real OpenAI-compatible completion to the local fake", async () => {
    const response = await page.request.post("/v1/chat/completions", {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      data: {
        model: MODEL_NAME,
        messages: [{ role: "user", content: "Return the fixture response." }],
      },
    });
    expect(response.status()).toBe(200);
    const completion = (await response.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(completion.model).toBe(MODEL_NAME);
    expect(completion.choices[0]?.message.content).toBe("local routed completion");
    const routed = upstreamRequests.find((request) => request.path === "/v1/chat/completions");
    expect(routed?.authorization).toBe("Bearer e2e-provider-key");
  });

  await test.step("export and preview/apply the exact same bundle", async () => {
    await page.goto("/config");
    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("button", { name: "download", exact: true }).click();
    const download = await downloadEvent;
    const path = await download.path();
    expect(path).not.toBeNull();
    await page.getByLabel("Configuration bundle JSON file").setInputFiles({
      name: download.suggestedFilename(),
      mimeType: "application/json",
      buffer: await readFile(path!),
    });
    await expect(
      page.getByText(new RegExp(`preview · ${download.suggestedFilename()}`)),
    ).toBeVisible();
    const apply = page.getByRole("button", { name: "apply", exact: true });
    await expect(apply).toBeEnabled();
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toContain("Apply this bundle");
      void dialog.accept();
    });
    await apply.click();
    await expect(page.getByText("last import", { exact: true })).toBeVisible();
    await expect(page.getByText("applied", { exact: true }).last()).toBeVisible();
  });

  await test.step("legacy subscription account APIs are absent with MODEL_PROXY_LEGACY_PROVIDERS=off", async () => {
    for (const path of [
      "/v1/accounts",
      "/v1/accounts/codex/oauth/start",
      "/v1/prism-worker/health",
      "/v1/kimi-worker/health",
    ]) {
      const response = await page.request.get(path);
      expect(response.status(), path).toBe(404);
    }
  });

  await test.step("delete the model and provider through confirmed UI workflows", async () => {
    await page.goto("/models");
    await page.getByText(MODEL_NAME, { exact: true }).click();
    await expect(page.getByLabel("Model JSON")).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "delete", exact: true }).click();
    await expect(page.getByText(MODEL_NAME, { exact: true })).toHaveCount(0);

    await page.goto("/providers");
    await page.getByText(PROVIDER_NAME, { exact: true }).click();
    await expect(page.getByLabel("Provider JSON")).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "delete", exact: true }).click();
    await expect(page.getByText(PROVIDER_NAME, { exact: true })).toHaveCount(0);

    const models = await page.request.get("/v1/models");
    const payload = (await models.json()) as { data: Array<{ id: string }> };
    expect(payload.data.some((model) => model.id === MODEL_NAME)).toBe(false);
  });
});
