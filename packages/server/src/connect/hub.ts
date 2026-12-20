import nacl from "tweetnacl";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { createLogger } from "../observability/logger.ts";

const log = createLogger("connect");
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const decode = (s: string) => Buffer.from(s, "base64url");
const random = () => encode(randomBytes(32));
const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");
const key = z
  .string()
  .length(43)
  .refine((s) => encode(decode(s)) === s);
const name = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[ -~]+$/);
const offer = z.object({
  id: name,
  logical: name,
  provider: name,
  model: name,
  context: z.number().positive().optional(),
  vision: z.boolean().optional(),
  streaming: z.boolean(),
  tools: z.boolean().nullable(),
  load: z.number().nonnegative(),
  capacity: z.number().positive(),
});
export type Offer = z.infer<typeof offer>;
export const policy = z.object({
  share: z.array(name).max(512),
  accept: z.array(name).max(512),
  limit: z.number().int().min(1).max(128),
  preferLocal: z.boolean(),
  rpm: z.number().int().min(0).max(60000).optional(),
});
type Peer = z.infer<typeof policy> & {
  approved?: Record<string, string>;
  secret: string;
  remote: string;
  url?: string;
  invite?: string;
};
type Body = Record<string, unknown>;
type Socket = { send: (raw: string) => unknown; close: () => void };
type Handler = (route: Offer, body: Body, signal: AbortSignal) => AsyncIterable<string>;
const identity = (r: Offer) => JSON.stringify([r.logical, r.provider, r.model]);
const defaults = () => ({ share: [], accept: [], limit: 4, rpm: 0, preferLocal: true });
function pair() {
  const keys = nacl.box.keyPair();
  return { secret: encode(keys.secretKey), pub: encode(keys.publicKey) };
}
// NaCl box uses fresh 192-bit nonces. Cache only in memory for per-token frames.
const sharedKeys = new WeakMap<Peer, Uint8Array>();
function sharedKey(p: Peer) {
  let key = sharedKeys.get(p);
  if (!key) {
    key = nacl.box.before(decode(p.remote), decode(p.secret));
    sharedKeys.set(p, key);
  }
  return key;
}
function seal(data: unknown, p: Peer) {
  const nonce = nacl.randomBytes(24);
  return encode(
    Buffer.concat([nonce, nacl.box.after(Buffer.from(JSON.stringify(data)), nonce, sharedKey(p))]),
  );
}
function open(raw: string, p: Peer) {
  const bytes = decode(raw);
  const data = nacl.box.open.after(bytes.subarray(24), bytes.subarray(0, 24), sharedKey(p));
  if (!data) throw Error("Invalid frame");
  return JSON.parse(Buffer.from(data).toString());
}
export class Hub {
  private peers: Record<string, Peer> = {};
  links = new Map<string, Link>();
  private invites = new Map<string, { secret: string; expires: number }>();
  private calls = new Map<string, number[]>();
  admit(id: string) {
    const rpm = this.peers[id]?.rpm;
    if (!rpm) return true;
    const now = Date.now();
    const recent = (this.calls.get(id) ?? []).filter((t) => t > now - 60000);
    if (recent.length >= rpm) return false;
    recent.push(now);
    this.calls.set(id, recent);
    return true;
  }
  private dialing = new Set<string>();
  private retries = new Map<string, { after: number; delay: number }>();
  constructor(
    private file: string,
    readonly routes: () => Offer[],
    readonly serve: Handler,
  ) {
    if (existsSync(file)) this.peers = JSON.parse(readFileSync(file, "utf8"));
  }
  private save() {
    const tmp = this.file + "." + random();
    writeFileSync(tmp, JSON.stringify(this.peers), { mode: 0o600, flag: "wx" });
    renameSync(tmp, this.file);
  }
  invite(url: string) {
    const u = new URL(url);
    if (
      u.protocol !== "wss:" &&
      !(u.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    )
      throw Error();
    if (u.username || u.password || u.search || u.hash) throw Error();
    u.pathname = "/mp-connect";
    const { secret, pub } = pair(),
      token = random();
    this.invites.set(pub, { secret, expires: Date.now() + 600000 });
    this.tokens.set(pub, token);
    return encode(Buffer.from(JSON.stringify({ url: u.href, pub, token })));
  }
  private tokens = new Map<string, string>();
  accept(code: string) {
    const { url, pub, token } = z
      .object({ url: z.string().url(), pub: key, token: key })
      .parse(JSON.parse(decode(code).toString()));
    const u = new URL(url);
    if (
      u.pathname !== "/mp-connect" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      !(
        u.protocol === "wss:" ||
        (u.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
      )
    )
      throw Error();
    if (!nacl.scalarMult(nacl.randomBytes(32), decode(pub)).some(Boolean)) throw Error();
    const id = fingerprint(pub);
    if (this.peers[id]) throw Error();
    this.peers[id] = { ...defaults(), remote: pub, secret: pair().secret, url, invite: token };
    this.save();
    this.tick();
    return id;
  }
  configure(id: string, settings?: z.infer<typeof policy>) {
    if (!Object.hasOwn(this.peers, id)) throw Error();
    if (settings) {
      const p = this.peers[id]!;
      const approved = Object.fromEntries(
        settings.accept.map((route) => {
          const current = this.links.get(id)?.offers.find((r) => r.id === route);
          const binding = p.approved?.[route] ?? (current && identity(current));
          if (typeof binding !== "string") throw Error();
          return [route, binding];
        }),
      );
      Object.assign(p, policy.parse(settings), { approved });
    } else delete this.peers[id];
    if (settings) this.links.get(id)?.applyPolicy();
    else this.links.get(id)?.close();
    this.save();
  }
  status() {
    return {
      routes: this.routes(),
      peers: Object.entries(this.peers).map(([id, p]) => {
        const link = this.links.get(id);
        return {
          id,
          ...policy.parse(p),
          localId: fingerprint(encode(nacl.box.keyPair.fromSecretKey(decode(p.secret)).publicKey)),
          online: !!link,
          offers: link?.offers ?? [],
          latency: link?.latency,
          active: link?.pending.size ?? 0,
        };
      }),
    };
  }
  // The listener challenges first. Only a proof tied to this socket can consume
  // an invite. Both random challenges, direction and sequence bind later frames.
  incoming(socket: Socket) {
    const challenge = random();
    let link: Link | undefined;
    const timeout = setTimeout(() => socket.close(), 10000);
    socket.send(challenge);
    return {
      close: () => {
        clearTimeout(timeout);
        link?.close();
      },
      message: (raw: string) => {
        try {
          if (raw.length > (link ? 8_000_000 : 4096)) throw Error();
          if (link) return link.receive(raw);
          const [local, remote, proof] = z
            .tuple([key, key, z.string().max(2048)])
            .parse(JSON.parse(raw));
          const id = fingerprint(remote),
            invite = this.invites.get(local);
          const p =
            this.peers[id] ??
            (invite && invite.expires > Date.now()
              ? { ...defaults(), secret: invite.secret, remote }
              : undefined);
          if (
            !p ||
            p.url ||
            encode(nacl.box.keyPair.fromSecretKey(decode(p.secret)).publicKey) !== local
          )
            throw Error();
          if (!nacl.scalarMult(decode(p.secret), decode(remote)).some(Boolean)) throw Error();
          const hello = open(proof, p);
          if (hello.challenge !== challenge || hello.kind !== "dial") throw Error();
          const nonce = key.parse(hello.nonce);
          if (!this.peers[id]) {
            if (!invite || hello.token !== this.tokens.get(local)) throw Error();
            this.invites.delete(local);
            this.tokens.delete(local);
            this.peers[id] = p;
            this.save();
          }
          clearTimeout(timeout);
          socket.send(seal({ kind: "welcome", challenge, nonce }, p));
          link = new Link(this, id, socket, challenge + nonce, false, p);
        } catch {
          socket.close();
        }
      },
    };
  }
  tick() {
    for (const [id, v] of this.invites)
      if (v.expires < Date.now()) {
        this.invites.delete(id);
        this.tokens.delete(id);
      }
    for (const link of this.links.values()) link.pulse();
    for (const [id, p] of Object.entries(this.peers)) {
      if (
        !p.url ||
        this.links.has(id) ||
        this.dialing.has(id) ||
        (this.retries.get(id)?.after ?? 0) > Date.now()
      )
        continue;
      this.dialing.add(id);
      let ws: WebSocket;
      try {
        ws = new WebSocket(p.url);
      } catch {
        this.dialing.delete(id);
        continue;
      }
      let challenge = "",
        link: Link | undefined;
      const nonce = random(),
        timeout = setTimeout(() => ws.close(), 10000);
      ws.onmessage = (e) => {
        try {
          if (this.peers[id] !== p || typeof e.data !== "string" || e.data.length > 8_000_000)
            throw Error();
          if (link) return link.receive(e.data);
          if (!challenge) {
            challenge = key.parse(e.data);
            const pub = encode(nacl.box.keyPair.fromSecretKey(decode(p.secret)).publicKey);
            ws.send(
              JSON.stringify([
                p.remote,
                pub,
                seal({ kind: "dial", challenge, nonce, token: p.invite }, p),
              ]),
            );
            return;
          }
          const reply = open(e.data, p);
          if (reply.kind !== "welcome" || reply.nonce !== nonce || reply.challenge !== challenge)
            throw Error();
          clearTimeout(timeout);
          this.retries.delete(id);
          if (p.invite) {
            delete p.invite;
            this.save();
          }
          link = new Link(this, id, ws, challenge + nonce, true, p);
        } catch {
          ws.close();
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        clearTimeout(timeout);
        link?.close();
        this.dialing.delete(id);
        const delay = Math.min(30000, (this.retries.get(id)?.delay ?? 500) * 2);
        this.retries.set(id, { after: Date.now() + delay, delay });
      };
    }
  }
}
const message = z.discriminatedUnion("type", [
  z.object({ type: z.literal("catalog"), routes: z.array(offer).max(512), time: z.number() }),
  z.object({ type: z.literal("pong"), time: z.number() }),
  z.object({
    type: z.literal("call"),
    id: key,
    route: name,
    body: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal("chunk"), id: key, data: z.string() }),
  z.object({ type: z.enum(["end", "error", "cancel"]), id: key }),
]);
export class Link {
  offers: Offer[] = [];
  latency = 0;
  pending = new Map<
    string,
    { controller: ReadableStreamDefaultController<string>; route: string }
  >();
  private running = new Map<string, { controller: AbortController; route: string }>();
  private last = Date.now();
  private sent = 0;
  private received = 0;
  private closed = false;
  private peer: Peer;
  constructor(
    private hub: Hub,
    readonly id: string,
    private socket: Socket,
    private session: string,
    private dial: boolean,
    peer: Peer,
  ) {
    this.peer = peer;
    hub.links.get(id)?.close();
    hub.links.set(id, this);
    log.info("peer online", { id });
    this.pulse();
  }
  applyPolicy() {
    for (const [id, { controller, route }] of this.running) {
      if (this.peer.share.includes(route)) continue;
      controller.abort();
      this.send({ type: "error", id });
    }
    for (const [id, { controller, route }] of this.pending) {
      if (this.peer.accept.includes(route)) continue;
      this.pending.delete(id);
      controller.error(Error("Peer permission revoked"));
      this.send({ type: "cancel", id });
    }
    this.pulse();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.hub.links.delete(this.id);
    for (const c of this.pending.values()) c.controller.error(Error("Peer disconnected"));
    this.pending.clear();
    for (const c of this.running.values()) c.controller.abort();
    this.socket.close();
    log.info("peer offline", { id: this.id });
  }
  private send(msg: unknown) {
    if (this.closed) return;
    try {
      if (this.socket.send(seal([this.session, this.dial, ++this.sent, msg], this.peer)) === 0)
        this.close();
    } catch {
      this.close();
    }
  }
  pulse() {
    if (Date.now() - this.last > 12000) return this.close();
    this.send({
      type: "catalog",
      routes: this.hub
        .routes()
        .filter((r) => this.peer.share.includes(r.id))
        .slice(0, 512),
      time: Date.now(),
    });
  }
  receive(raw: string) {
    if (this.closed) return;
    const [session, direction, seq, data] = open(raw, this.peer);
    if (session !== this.session || direction !== !this.dial || seq !== ++this.received)
      throw Error();
    const m = message.parse(data);
    this.last = Date.now();
    if (m.type === "catalog") {
      if (this.offers.map((r) => r.id).join() !== m.routes.map((r) => r.id).join())
        log.info("peer catalog changed", { id: this.id, count: m.routes.length });
      this.offers = m.routes;
      this.send({ type: "pong", time: m.time });
      return;
    }
    if (m.type === "pong") {
      this.latency = Math.max(0, Date.now() - m.time);
      return;
    }
    if (m.type === "cancel") {
      this.running.get(m.id)?.controller.abort();
      return;
    }
    if (m.type === "call") {
      const route = this.hub
        .routes()
        .find((r) => r.id === m.route && this.peer.share.includes(r.id));
      if (
        !route ||
        this.running.size >= this.peer.limit ||
        this.running.has(m.id) ||
        !this.hub.admit(this.id)
      )
        return this.send({ type: "error", id: m.id });
      void this.run(m.id, route, m.body);
      return;
    }
    const c = this.pending.get(m.id)?.controller;
    if (!c) return;
    if (m.type === "chunk") {
      if ((c.desiredSize ?? 0) < 0) return this.close();
      c.enqueue(m.data);
      return;
    }
    this.pending.delete(m.id);
    if (m.type === "end") c.close();
    else c.error(Error("Peer route failed"));
  }
  private async run(id: string, route: Offer, body: Body) {
    const controller = new AbortController();
    this.running.set(id, { controller, route: route.id });
    try {
      for await (const data of this.hub.serve(
        route,
        body,
        AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]),
      )) {
        if (controller.signal.aborted || Buffer.byteLength(data) > 5000000) throw Error();
        this.send({ type: "chunk", id, data });
      }
      if (!controller.signal.aborted) this.send({ type: "end", id });
    } catch {
      if (!controller.signal.aborted) this.send({ type: "error", id });
    } finally {
      this.running.delete(id);
    }
  }
  accepted() {
    return this.offers.filter(
      (r) => this.peer.accept.includes(r.id) && this.peer.approved?.[r.id] === identity(r),
    );
  }
  get preferLocal() {
    return this.peer.preferLocal;
  }
  async *request(route: Offer, body: Body, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (Buffer.byteLength(JSON.stringify(body)) > 5900000) throw Error("Peer request too large");
    if (
      this.closed ||
      !this.accepted().some((r) => r.id === route.id && r.logical === route.logical) ||
      this.pending.size >= this.peer.limit
    )
      throw Error("Unavailable peer");
    const id = random(),
      stream = new ReadableStream<string>(
        {
          start: (c) => {
            this.pending.set(id, { controller: c, route: route.id });
          },
        },
        { highWaterMark: 4000000, size: (s) => s?.length ?? 0 },
      );
    const abort = () => {
      this.pending.get(id)?.controller.error(Error("Peer request cancelled"));
      if (this.pending.delete(id)) this.send({ type: "cancel", id });
    };
    const timeout = setTimeout(abort, 300000);
    signal?.addEventListener("abort", abort);
    try {
      signal?.throwIfAborted();
      this.send({ type: "call", id, route: route.id, body });
      const reader = stream.getReader();
      while (true) {
        const item = await reader.read();
        if (item.done) return;
        yield item.value;
      }
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      abort();
    }
  }
}
