# Headless MP Connect for bennett and the Grok Bot box

Use the same branch or release on both machines. These Bash commands run from the repository root with Bun, jq, curl and OpenSSL available. They use **new data directories and ports** so they can run alongside an existing deployment. The example listener has its own model catalog. For existing local clients to see the new capacity on their normal port, deploy the feature build to their existing listener through the normal release process. Never run two servers against one data directory.

## 1. Prepare both machines

Run once on each machine in a private shell with tracing disabled. Each machine needs its own admin credential. Leave these shells open for the later steps.

```bash
set +x
umask 077
bun install --frozen-lockfile
unset CLIENT_API_KEY
export MODEL_PROXY_DATA_DIR="$HOME/.mp-connect-demo"
export MP_CONNECT_ADMIN_FILE="$MODEL_PROXY_DATA_DIR/connect-admin.key"
export MP_CONNECT_INVITE_FILE="$MODEL_PROXY_DATA_DIR/connect.invite"
export MODEL_PROXY_LEGACY_PROVIDERS=off
mkdir -p "$MODEL_PROXY_DATA_DIR/config/models" "$MODEL_PROXY_DATA_DIR/config/providers"
test -e "$MP_CONNECT_ADMIN_FILE" || (set -C; openssl rand -hex 32 > "$MP_CONNECT_ADMIN_FILE")
mpconnect() { bun run apps/cli/src/main.ts connect "$@" --port "$MP_PORT"; }
```

For a server already running this build, skip generating a key and starting another listener. Set `MP_PORT` to its local API port and provide its existing administrative bearer credential through `CLIENT_API_KEY` or a private file at `MP_CONNECT_ADMIN_FILE`. Creating a file alone cannot add a credential to a running server. CLI requests use loopback HTTP, disable redirects and never require a browser session.

## 2. Prepare the box first

Supply actual upstream model IDs available to your accounts. The prompts read keys without echo. A service manager can inject the provider variables on subsequent launches. Keep the keys on the box.

```bash
MP_PORT=19877
read -rp 'NVIDIA NIM upstream model ID: ' NIM_MODEL
read -rp 'OpenRouter upstream model ID: ' OR_MODEL
read -rsp 'NVIDIA API key: ' NVIDIA_API_KEY; echo
read -rsp 'OpenRouter API key: ' OPENROUTER_API_KEY; echo
export NVIDIA_API_KEY OPENROUTER_API_KEY
cp -n config/providers/{nvidia,openrouter}.json "$MODEL_PROXY_DATA_DIR/config/providers/"
write_box_route() {
  (set -C; jq -n --arg name "$1" --arg provider "$2" --arg model "$3" \
    '{logical_name:$name,model_routings:[{provider:$provider,model:$model}]}' \
    > "$MODEL_PROXY_DATA_DIR/config/models/$1.json")
}
write_box_route box-nim nvidia "$NIM_MODEL"
write_box_route box-openrouter openrouter "$OR_MODEL"
mpconnect peer >"$MODEL_PROXY_DATA_DIR/peer.log" 2>&1 &
```

After startup, run `mpconnect status` and check both local routes are visible. The peer accepts administration only at `127.0.0.1:19877/v1/admin/connect`. It has no inbound peer endpoint. Run the same peer command in the foreground under your supervisor for persistent service. Restore the same directory and provider environment after a reboot. Sleep and wake require no operator action.

## 3. Start the listener and create an invite on bennett

```bash
MP_PORT=19876
mpconnect listen >"$MODEL_PROXY_DATA_DIR/listener.log" 2>&1 &
```

After startup, run `mpconnect status`. Configure a reachable WSS origin as described below. Then run the following on bennett.

```bash
read -rp 'Public WSS origin, e.g. wss://peer.example.org: ' MP_CONNECT_URL
export MP_CONNECT_URL
mpconnect invite
```

The command creates a mode-0600 file at `$MP_CONNECT_INVITE_FILE` and refuses to overwrite an existing file. Transfer **only this file** privately to the same relative location on the box within ten minutes. For example, if the box has a trusted outbound SSH path to bennett, run the following from the box, substituting the SSH destination when prompted. Otherwise use your existing private file-transfer channel. SSH access is independent of the WSS connection.

```bash
read -rp 'SSH destination for bennett: ' BENNETT_SSH
scp "$BENNETT_SSH:.mp-connect-demo/connect.invite" "$MP_CONNECT_INVITE_FILE"
chmod 600 "$MP_CONNECT_INVITE_FILE"
mpconnect join
mpconnect fingerprint
```

Run `mpconnect fingerprint` and `mpconnect status` on both machines. Verify each `id` equals the other machine's `localId` using a separate trusted channel. Wait for `online: true`. Remove the consumed invite files from both machines. The join command queues the connection, so its success alone does not prove authentication.

## 4. Share on the box and accept on bennett

These examples require exactly one online peer and precisely the two named deployments. On a multi-peer installation use the verified remote fingerprint and explicit route IDs from `mpconnect status`. Each command replaces the specified list.

Run on **both machines** to define the helpers.

```bash
only_peer() {
  mpconnect status | jq -er '[.peers[] | select(.online)] | if length==1 then .[0].id else error("choose one peer") end'
}
box_routes() {
  jq -er '[.[] | select((.logical=="box-nim" and .provider=="nvidia") or
                        (.logical=="box-openrouter" and .provider=="openrouter"))]
    | if length==2 and (map(.logical)|unique|length)==2 then map(.id)|join(",")
      else error("expected both box routes") end'
}
```

On the **box** run the following. The example allows four simultaneous requests and sixty inbound requests per minute.

```bash
LISTENER_ID=$(only_peer) &&
MP_CONNECT_SHARE=$(mpconnect status | jq '.routes' | box_routes) &&
export MP_CONNECT_SHARE &&
mpconnect limits "$LISTENER_ID" 4 60 true &&
mpconnect share "$LISTENER_ID"
```

On **bennett** wait until the two offers appear in status, review them and accept.

```bash
mpconnect status
BOX_ID=$(only_peer) &&
MP_CONNECT_ACCEPT=$(mpconnect status | jq --arg id "$BOX_ID" '.peers[] | select(.id==$id) | .offers' | box_routes) &&
export MP_CONNECT_ACCEPT &&
mpconnect accept "$BOX_ID"
```

## 5. Verify through bennett

These smoke tests use the isolated listener's admin credential locally. Use normal restricted client keys in applications. The chat request uses the box's upstream quota.

```bash
local_proxy() {
  printf 'Authorization: Bearer %s\n' "$(<"$MP_CONNECT_ADMIN_FILE")" |
    curl -fsS --header @- "http://127.0.0.1:$MP_PORT$1" "${@:2}"
}
local_proxy /v1/models | jq -r '.data[].id' | grep '^box-'
local_proxy /v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"box-nim","messages":[{"role":"user","content":"Reply with OK"}],"max_tokens":32}' |
  jq '.choices[0].message'
```

Use `mpconnect accept "$BOX_ID" -` to clear accepted routes or `mpconnect remove "$BOX_ID"` to unpair. On the serving side, use `mpconnect share "$LISTENER_ID" -` to stop sharing. Changes persist in the server's data directory. CLI policy operations read the current policy before writing, so serialize edits with other administrators.

## Network path

The box dials `wss://<public-host>/mp-connect`. The invite carries the origin and pins the listener's public key. No inbound port is needed on the box. Keep the listener's admin and inference endpoints private.

- The repository's [Caddyfile](../deploy/caddy/Caddyfile) imports an [active upstream](../deploy/caddy/upstreams/active.caddy.example). The [deployment script](../scripts/deploy-model-proxy.sh) generates the same catch-all reverse proxy. It already forwards WebSocket upgrades to the active backend. No extra Caddy matcher is required when that backend runs this build. The checked-in front door uses HTTP on port 9876 with automatic HTTPS disabled.
- Terminate TLS at a trusted HTTPS gateway or tunnel and forward the exact path, query-free, to the existing HTTP front door or, for this isolated example, `http://127.0.0.1:19876/mp-connect`. Preserve HTTP/1.1 Upgrade and Connection semantics and the 101 response. Do not inject a browser Origin header, redirect to login, or require a browser challenge. A new gateway should publish only this path. If the tunnel runs in a separate container, loopback refers to that container. Use an origin reachable from that gateway.
- Plain `ws://` is accepted only for localhost, 127.0.0.1 and ::1. LAN addresses require WSS. The internal HTTP hop after TLS termination does not change the dialer's URL. NaCl authentication and encryption remain mandatory on every link, including loopback. A brief disconnect on proxy reload or an upstream timeout triggers automatic reconnect.
- To repeat the isolated Caddy integration test with an existing Caddy 2 executable, run `cd packages/server && MP_TEST_CADDY="$(command -v caddy)" bun test --preload ./tests/no-external-network.ts tests/mp-connect-cli.test.ts`. It uses temporary ports and a temporary config with Caddy administration disabled. Without that variable the test uses a direct socket.

## Configuration reference

The source launcher also accepts `--data-dir` and `--port` (default 9876). The compiled equivalent is `dist/model-proxy connect <action>`. Connect server modes require an admin credential of at least 32 characters. Use independent high-entropy credentials.

| Input                                                           | Used by                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `MODEL_PROXY_DATA_DIR`                                          | Persistent per-machine config, pairings and default file locations                         |
| `CLIENT_API_KEY` or `MP_CONNECT_ADMIN_FILE`                     | Local admin credential, environment takes precedence, file defaults to `connect-admin.key` |
| `MP_CONNECT_URL`                                                | Listener's public WSS origin when creating the invite                                      |
| `MP_CONNECT_INVITE_FILE`                                        | Exclusive invite output or join input, defaults to `connect.invite`                        |
| `MP_CONNECT_INVITE`                                             | Optional join input from a secret manager, takes precedence over file                      |
| `MP_CONNECT_SHARE`, `MP_CONNECT_ACCEPT`                         | Comma-separated route IDs read by the matching command when positional IDs are absent      |
| `MP_CONNECT_LIMIT`, `MP_CONNECT_RPM`, `MP_CONNECT_PREFER_LOCAL` | Defaults for `limits PEER [concurrency] [rpm] [true or false]`                             |

The environment inputs apply when the corresponding command runs. Startup reuses the saved policy. It never automatically grants access to new deployments.
