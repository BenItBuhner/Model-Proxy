import { mkdirSync, writeFileSync } from "node:fs";
import { setPrimaryConfigDirForTests } from "../src/config/paths.ts";
import { catalog, serveRoute } from "../src/connect/runtime.ts";
import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hub, type Offer } from "../src/connect/hub.ts";
import { connect, available } from "../src/connect/runtime.ts";
import { setDataDir } from "../src/config/data-dir.ts";
import { createApp } from "../src/server/app.ts";
import { proxyWebSocket, handleProxyFetch, type ServeWsData } from "../src/cli/serve.ts";
import { recover } from "../src/connect/recover.ts";

const event = (content: string) =>
  "data: " + JSON.stringify({ id: "chat", choices: [{ index: 0, delta: { content } }] }) + "\n\n";
const done = "data: [DONE]\n\n";
const body = { model: "unique-nim", messages: [{ role: "user", content: "hi" }] };
async function collect(stream: AsyncIterable<string>) {
  let result = "";
  for await (const chunk of stream) result += chunk;
  return result;
}
for (const partial of ["", "Hello world"]) {
  test("chat recovery " + (partial ? "after tokens" : "before tokens"), async () => {
    let next: unknown;
    const text = await collect(
      recover(body, [
        async function* () {
          if (partial) yield event(partial);
          throw Error("disconnected");
        },
        async function* (request) {
          next = request.messages;
          yield event("wor");
          yield event("ld!") + done;
        },
      ]),
    );
    expect(text).toEqual(
      partial ? event(partial) + event("!") + done : event("wor") + event("ld!") + done,
    );
    if (partial) expect(JSON.stringify(next)).toContain(partial);
    else expect(next).toEqual(body.messages);
  });
}
test("tool deltas cannot be safely replayed", async () => {
  let retried = false;
  await expect(
    collect(
      recover(body, [
        async function* () {
          yield 'data: {"choices":[{"delta":{"tool_calls":[{}]}}]}\n\n';
          throw Error("drop");
        },
        async function* () {
          retried = true;
          yield done;
        },
      ]),
    ),
  ).rejects.toThrow("drop");
  expect(retried).toBeFalse();
});
const offer: Offer = {
  id: "deployment",
  logical: body.model,
  provider: "nim",
  model: "remote",
  load: 0,
  capacity: 2,
  streaming: true,
  tools: null,
  context: 64000,
};
test("outbound-only node pairs, serves reverse chat, reconnects and loses access on revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mp-connect-"));
  setDataDir(dir);
  const auth = process.env.MODEL_PROXY_AUTH;
  process.env.MODEL_PROXY_AUTH = "off";
  const hub = connect(),
    app = createApp();
  const server = Bun.serve<ServeWsData>({
    hostname: "127.0.0.1",
    port: 0,
    websocket: proxyWebSocket,
    fetch: (req, s) => handleProxyFetch(req, s, app),
  });
  const file = join(dir, "dial.json");
  let drop: "before" | "after" | "tool" | "pause" | undefined;
  let aborted = 0;
  let release = () => {};
  let backup: Hub | undefined;
  let advertised = offer;
  const dial = () =>
    new Hub(
      file,
      () => [advertised],
      async function* (_, request, signal) {
        if (drop === "pause") {
          const resume = new Promise<void>((resolve) => {
            release = resolve;
            signal.addEventListener(
              "abort",
              () => {
                aborted++;
                resolve();
              },
              { once: true },
            );
          });
          yield event("Hello world");
          await resume;
          if (!signal.aborted) yield event(" unchanged") + done;
          return;
        }
        if (drop) {
          if (drop === "tool")
            yield (
              "data: " +
              JSON.stringify({
                id: "chat",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call",
                          type: "function",
                          function: { name: "lookup", arguments: "{" },
                        },
                      ],
                    },
                  },
                ],
              }) +
              "\n\n"
            );
          if (drop === "after") yield event("Hello world");
          await Bun.sleep(drop === "before" ? 1200 : 100);
          for (const link of box.links.values()) link.close();
          throw Error("disconnected");
        }
        if (request.stream) yield event("from peer") + done;
        else
          yield JSON.stringify({
            choices: [{ message: { role: "assistant", content: "from peer" } }],
          });
      },
    );
  let box = dial();
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 160; i++) {
      if (predicate()) return;
      if (i % 10 === 0) {
        hub.tick();
        box.tick();
        backup?.tick();
      }
      await Bun.sleep(20);
    }
    throw Error("Pairing condition timed out");
  };
  try {
    process.env.MODEL_PROXY_AUTH = "on";
    expect((await app.request("/v1/admin/connect")).status).toBe(401);
    process.env.MODEL_PROXY_AUTH = "off";
    expect(() => hub.invite("ws://peer.example.org")).toThrow();
    const code = hub.invite("ws://127.0.0.1:" + server.port);
    const id = box.accept(code);
    await until(() => hub.links.size === 1 && box.links.size === 1);
    const remote = hub.status().peers[0]!.id;
    expect(available()).toHaveLength(0);
    const settings = { share: [], accept: [], limit: 2, preferLocal: true };
    expect(() => hub.configure(remote, { ...settings, accept: [offer.id] })).toThrow();
    box.configure(id, { ...settings, share: [offer.id], rpm: 2 });
    await until(() => hub.status().peers[0]?.offers.length === 1);
    expect(available()).toHaveLength(0);
    hub.configure(remote, { ...settings, accept: [offer.id] });
    await until(() => available().length === 1);
    const list = async () => (await app.request("/v1/models")).text();
    expect(await list()).toContain(body.model);
    for (const stream of [false, true]) {
      const response = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, stream }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("from peer");
    }
    const candidate = available()[0]!;
    const denial = await collect(candidate.link.request(candidate.route, body)).catch(
      (error: Error) => error.message,
    );
    expect(denial).toBe("Peer route failed");
    advertised = { ...offer, logical: "substituted" };
    box.tick();
    await until(() => available().length === 0);
    expect(await list()).not.toContain("substituted");
    advertised = offer;
    box.tick();
    await until(() => available().length === 1);
    box.links.get(id)?.close();
    await until(() => !available().length);
    expect(await list()).not.toContain(body.model);
    box = dial();
    await until(() => available().length === 1);
    const backupOffer = { ...offer, load: 4 };
    let carried = false;
    backup = new Hub(
      join(dir, "backup.json"),
      () => [backupOffer],
      async function* (_, request) {
        carried = JSON.stringify(request.messages).includes("Hello world");
        yield event("world!") + done;
      },
    );
    const backupId = backup.accept(hub.invite("ws://127.0.0.1:" + server.port));
    await until(() => hub.links.size === 2);
    const backupRemote = hub.status().peers.find((p) => p.id !== remote)!.id;
    backup.configure(backupId, { ...settings, share: [offer.id] });
    await until(() => hub.links.get(backupRemote)?.offers.length === 1);
    hub.configure(backupRemote, { ...settings, accept: [offer.id] });
    box.configure(id, { ...settings, rpm: 0, share: [offer.id] });
    await until(() => available().length === 2);
    const start = async () =>
      app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, stream: true }),
      });
    const checkStream = (text: string) => {
      expect(text.split("[DONE]")).toHaveLength(2);
      expect(text.endsWith(done)).toBeTrue();
      for (const frame of text.split("\n\n")) {
        if (!frame || frame.startsWith(":") || frame === "data: [DONE]") continue;
        expect(frame.startsWith("data: ")).toBeTrue();
        JSON.parse(frame.slice(6));
      }
    };
    const originalLink = hub.links.get(remote);
    drop = "pause";
    const ongoing = await start();
    box.configure(id, { ...settings, limit: 5, share: [offer.id], rpm: 0 });
    hub.configure(remote, { ...settings, limit: 6, accept: [offer.id] });
    release();
    const uninterrupted = await ongoing.text();
    checkStream(uninterrupted);
    expect(uninterrupted).toContain(" unchanged");
    expect(hub.links.get(remote)).toBe(originalLink);
    expect(aborted).toBe(0);

    const cancelled = await start();
    await cancelled.body!.cancel();
    await until(() => aborted === 1);
    for (const direction of ["share", "accept"]) {
      const pending = await start();
      if (direction === "share") box.configure(id, { ...settings, rpm: 0 });
      else hub.configure(remote, settings);
      const recovered = await pending.text();
      checkStream(recovered);
      expect(recovered).toContain(event("Hello world") + event("!"));
      expect(hub.links.get(remote)).toBe(originalLink);
      await until(() => aborted === (direction === "share" ? 2 : 3));
      box.configure(id, { ...settings, share: [offer.id], rpm: 0 });
      await until(() => !!hub.links.get(remote)?.offers.length);
      hub.configure(remote, { ...settings, accept: [offer.id] });
      await until(() => available().length === 2);
    }

    for (const mode of ["before", "after", "tool"] as const) {
      await until(() => available().length === 2);
      expect((await list()).split(body.model).length).toBe(2);
      drop = mode;
      const text = await (await start()).text();
      checkStream(text);
      if (mode === "tool") {
        expect(text).toContain('"error"');
        expect(text).not.toContain("world!");
      } else {
        expect(text).toContain(
          mode === "after" ? event("Hello world") + event("!") : event("world!"),
        );
        expect(carried).toBe(mode === "after");
      }
    }
    hub.configure(backupRemote);
    drop = undefined;
    await until(() => available().length === 1);
    hub.configure(remote);
    expect(available()).toHaveLength(0);
    await until(() => !box.links.size);
    const impostor = new Hub(
      join(dir, "replay.json"),
      () => [],
      async function* () {},
    );
    impostor.accept(code);
    await Bun.sleep(150);
    expect(hub.status().peers).toHaveLength(0);
  } finally {
    server.stop(true);
    setDataDir(undefined);
    if (auth === undefined) delete process.env.MODEL_PROXY_AUTH;
    else process.env.MODEL_PROXY_AUTH = auth;
    rmSync(dir, { force: true, recursive: true });
  }
}, 30000);

test("serving pins the approved deployment even when another local route is first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mp-connect-provider-"));
  const seen: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const data = (await req.json()) as { model: string };
      seen.push(data.model);
      return Response.json({
        id: "mock",
        model: data.model,
        object: "chat.completion",
        created: 1,
        choices: [
          { index: 0, message: { role: "assistant", content: "served" }, finish_reason: "stop" },
        ],
      });
    },
  });
  try {
    setPrimaryConfigDirForTests(dir);
    mkdirSync(join(dir, "models"));
    mkdirSync(join(dir, "providers"));
    writeFileSync(
      join(dir, "providers", "mp-test.json"),
      JSON.stringify({
        name: "mp-test",
        display_name: "Mock",
        enabled: true,
        api_keys: { env_var_patterns: ["MP_TEST_API_KEY"] },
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
      join(dir, "models", "shared.json"),
      JSON.stringify({
        logical_name: "shared",
        model_routings: ["private", "permitted"].map((model) => ({
          provider: "mp-test",
          model,
          auth_mode: "public",
        })),
      }),
    );
    const approved = catalog().find((r) => r.model === "permitted")!;
    expect(approved).toBeDefined();
    const result = await collect(serveRoute(approved, body, new AbortController().signal));
    expect(result).toContain("served");
    expect(seen).toEqual(["permitted"]);
  } finally {
    upstream.stop(true);
    setPrimaryConfigDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
