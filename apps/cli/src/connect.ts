import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "@model-proxy/server/src/config/data-dir.ts";
import { bootstrapConfig } from "@model-proxy/server/src/config/bootstrap.ts";
import type { Hub } from "@model-proxy/server/src/connect/hub.ts";

type Status = ReturnType<Hub["status"]>;
const env = process.env;
const read = (file: string) => readFileSync(file, "utf8").trim();
const print = (result: unknown) => console.log(JSON.stringify(result, null, 2));

export async function connectCommand([command, id, ...values]: string[], port: number) {
  try {
    const key =
      env.CLIENT_API_KEY?.trim() ||
      read(env.MP_CONNECT_ADMIN_FILE ?? join(getDataDir(), "connect-admin.key"));
    if (!key || port < 1 || port > 65535) throw Error();
    if (command === "peer" || command === "listen") {
      if (key.length < 32) throw Error();
      env.CLIENT_API_KEY = key;
      env.MODEL_PROXY_AUTH = "on";
      bootstrapConfig();
      if (command === "listen") {
        const { serve } = await import("@model-proxy/server/src/cli/serve.ts");
        serve(["--host", "127.0.0.1", "--port", String(port)], { headless: true });
        return;
      }
      // Only local Connect administration, never an inbound peer socket.
      const { createApp } = await import("@model-proxy/server/src/server/app.ts");
      const { startConnect } = await import("@model-proxy/server/src/connect/runtime.ts");
      const app = createApp();
      Bun.serve({
        hostname: "127.0.0.1",
        port,
        development: false,
        fetch(req) {
          if (new URL(req.url).pathname !== "/v1/admin/connect")
            return new Response(null, { status: 404 });
          return app.fetch(req);
        },
      });
      startConnect();
      console.log("MP Connect outbound peer ready on loopback");
      return;
    }
    async function api<T>(body?: unknown): Promise<T> {
      const res = await fetch("http://127.0.0.1:" + port + "/v1/admin/connect", {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) {
        console.error("Admin API returned HTTP " + res.status);
        throw Error();
      }
      return (await res.json()) as T;
    }
    const file = env.MP_CONNECT_INVITE_FILE ?? join(getDataDir(), "connect.invite");
    if (command === "invite") {
      const url = env.MP_CONNECT_URL;
      if (!url) throw Error();
      const result = await api<{ code: string }>({ action: "invite", url });
      writeFileSync(file, result.code + "\n", { mode: 0o600, flag: "wx" });
      console.log("Private invite written. Expires in ten minutes.");
      return;
    }
    if (command === "join") {
      const code = env.MP_CONNECT_INVITE?.trim() || read(file);
      const result = await api<{ id: string }>({ action: "accept", code });
      print({ id: result.id });
      return;
    }
    const status = await api<Status>();
    if (command === "status") return print(status);
    if (command === "fingerprint")
      return print(status.peers.map(({ id, localId }) => ({ id, localId })));
    const peer = status.peers.find((p) => p.id === id);
    if (!peer) throw Error();
    if (command === "remove") return print(await api({ action: "remove", id }));
    const { share, accept, limit, rpm, preferLocal } = peer;
    const settings = { share, accept, limit, rpm, preferLocal };
    if (command === "share" || command === "accept") {
      const configured = command === "share" ? env.MP_CONNECT_SHARE : env.MP_CONNECT_ACCEPT;
      const ids = values.length ? values : configured?.split(",").filter(Boolean);
      if (!ids) throw Error();
      settings[command] = ids.length === 1 && ids[0] === "-" ? [] : ids;
    } else if (command === "limits") {
      settings.limit = Number(values[0] ?? env.MP_CONNECT_LIMIT ?? limit);
      settings.rpm = Number(values[1] ?? env.MP_CONNECT_RPM ?? rpm ?? 0);
      const preference = values[2] ?? env.MP_CONNECT_PREFER_LOCAL ?? String(preferLocal);
      if (!["true", "false"].includes(preference)) throw Error();
      settings.preferLocal = preference === "true";
    } else throw Error();
    print(await api({ action: "configure", id, ...settings }));
  } catch {
    console.error(
      "MP Connect failed. Check port, admin key file, invite file and arguments. See docs/MP_CONNECT.md.",
    );
    process.exitCode = 1;
  }
}
