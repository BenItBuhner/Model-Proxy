import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import type { Hub } from "../src/connect/hub.ts";

const root = resolve(import.meta.dir, "../../..");
type Status = ReturnType<Hub["status"]>;
const key = () => randomBytes(32).toString("hex");
function port() {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const value = s.port!;
  s.stop(true);
  return value;
}
async function until(condition: () => Promise<boolean>, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition().catch(() => false)) return;
    await Bun.sleep(150);
  }
  throw Error("Timed out waiting for peer state");
}

test("headless CLI pairs an outbound-only box, withdraws on sleep and restores on wake", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mp-headless-"));
  const invite = join(dir, "invite");
  const children: Bun.Subprocess[] = [];
  const logs: Promise<string>[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const request = (await req.json()) as { stream: boolean };
      if (request.stream)
        return new Response(
          'data: {"id":"test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"served"}}]}\n\ndata: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      return Response.json({
        id: "test",
        object: "chat.completion",
        created: 1,
        model: "mock",
        choices: [
          { index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" },
        ],
      });
    },
  });
  function node(name: string) {
    const home = join(dir, name),
      admin = key(),
      listen = port();
    mkdirSync(home);
    writeFileSync(join(home, "connect-admin.key"), admin, { mode: 0o600 });
    const url = "http://127.0.0.1:" + listen;
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      MODEL_PROXY_DATA_DIR: home,
      MP_CONNECT_INVITE_FILE: invite,
      MODEL_PROXY_LEGACY_PROVIDERS: "off",
    };
    function spawn(args: string[], extra: Record<string, string> = {}) {
      const child = Bun.spawn(
        [
          process.execPath,
          join(root, "apps/cli/src/main.ts"),
          "connect",
          ...args,
          "--port",
          String(listen),
        ],
        { cwd: home, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" },
      );
      children.push(child);
      const stdout = new Response(child.stdout).text();
      logs.push(stdout, new Response(child.stderr).text());
      return { child, stdout };
    }
    async function cli(args: string[], extra?: Record<string, string>) {
      const { child, stdout } = spawn(args, extra);
      if ((await child.exited) !== 0) throw Error("CLI command failed: " + args[0]);
      return await stdout;
    }
    const call = (path: string, body?: unknown) =>
      fetch(url + path, {
        headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      });
    const status = async () => (await (await call("/v1/admin/connect")).json()) as Status;
    return { home, admin, url, listen, cli, spawn, call, status };
  }
  const local = node("local"),
    box = node("box");
  let sleeping: Bun.Subprocess | undefined;
  try {
    for (const sub of ["models", "providers"])
      mkdirSync(join(box.home, "config", sub), { recursive: true });
    writeFileSync(
      join(box.home, "config/providers/mock.json"),
      JSON.stringify({
        name: "mock",
        display_name: "Mock",
        enabled: true,
        api_keys: { env_var_patterns: ["MOCK_API_KEY"] },
        endpoints: {
          base_url: upstream.url.origin,
          completions: "/v1/chat/completions",
          streaming: "/v1/chat/completions",
          compatible_format: "openai",
        },
        authentication: {
          type: "bearer",
          header_name: "Authorization",
          header_format: "Bearer {api_key}",
        },
      }),
    );
    writeFileSync(
      join(box.home, "config/models/box-only.json"),
      JSON.stringify({
        logical_name: "box-only",
        model_routings: [{ provider: "mock", model: "mock", auth_mode: "public" }],
      }),
    );
    local.spawn(["listen"]);
    const peer = box.spawn(["peer"]).child;
    await until(async () => !!(await local.status()).peers && !!(await box.status()).routes);
    expect((await box.call("/mp-connect")).status).toBe(404);
    let gateway = local.listen;
    const caddy = process.env.MP_TEST_CADDY;
    if (caddy) {
      gateway = port();
      const upstreamConfig = readFileSync(
        join(root, "deploy/caddy/upstreams/active.caddy.example"),
        "utf8",
      ).replace("proxy-blue:9876", "127.0.0.1:" + local.listen);
      const config = readFileSync(join(root, "deploy/caddy/Caddyfile"), "utf8")
        .replace("admin 127.0.0.1:2019", "admin off")
        .replace(":9876 {", ":" + gateway + " {\n bind 127.0.0.1")
        .replace("import /etc/caddy/upstreams/active.caddy", upstreamConfig);
      writeFileSync(join(dir, "Caddyfile"), config);
      children.push(
        Bun.spawn([caddy, "run", "--config", join(dir, "Caddyfile")], {
          cwd: dir,
          env: { HOME: dir },
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      await until(async () => (await fetch("http://127.0.0.1:" + gateway + "/health")).ok);
    }
    await local.cli(["invite"], { MP_CONNECT_URL: "ws://127.0.0.1:" + gateway });
    expect(statSync(invite).mode & 0o777).toBe(0o600);
    await box.cli(["join"]);
    await until(async () => !!(await local.status()).peers[0]?.online);
    const a = (await local.status()).peers[0]!,
      b = (await box.status()).peers[0]!;
    expect(a.id).toBe(b.localId);
    const route = (await box.status()).routes.find((r) => r.logical === "box-only")!;
    await box.cli(["share", b.id], { MP_CONNECT_SHARE: route.id });
    await until(async () => !!(await local.status()).peers[0]?.offers.length);
    await local.cli(["accept", a.id, route.id]);
    await box.cli(["limits", b.id, "3", "60", "true"]);
    expect((JSON.parse(await box.cli(["status"])) as Status).peers[0]?.limit).toBe(3);
    const listed = async () => (await (await local.call("/v1/models")).text()).includes("box-only");
    await until(listed);
    const body = { model: "box-only", messages: [{ role: "user", content: "hi" }] };
    const response = await local.call("/v1/chat/completions", body);
    expect(response.status).toBe(200);
    expect((await response.text()).includes("served")).toBeTrue();
    for (const stream of [false, true]) {
      for (const [path, payload, terminal] of [
        ["/v1/messages", { ...body, max_tokens: 32, stream }, "message_stop"],
        [
          "/v1/responses",
          { model: body.model, input: "hi", store: false, stream },
          "response.completed",
        ],
        ["/v1/chat/completions", { ...body, stream }, "[DONE]"],
      ] as const) {
        const result = await local.call(path, payload);
        expect(result.status).toBe(200);
        const text = await result.text();
        expect(text.includes("served")).toBeTrue();
        if (stream) {
          const marker = terminal === "[DONE]" ? "data: [DONE]" : "event: " + terminal;
          expect(text.split(marker)).toHaveLength(2);
        }
      }
    }
    if (process.platform !== "win32") {
      sleeping = peer;
      process.kill(peer.pid, "SIGSTOP");
      await until(async () => !(await listed()), 19000);
      process.kill(peer.pid, "SIGCONT");
      sleeping = undefined;
      await until(listed, 18000);
    }
    await local.cli(["remove", a.id]);
    expect(await listed()).toBeFalse();
    const code = readFileSync(invite, "utf8").trim();

    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    const output = (await Promise.all(logs)).join("");
    expect(
      [code, local.admin, box.admin, "owner-setup?code="].some((secret) => output.includes(secret)),
    ).toBeFalse();
  } finally {
    if (sleeping && sleeping.exitCode === null) process.kill(sleeping.pid, "SIGCONT");
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.all(children.map((c) => c.exited));
    upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 65000);
