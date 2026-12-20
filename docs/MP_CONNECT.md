# MP Connect

Two operators can share selected OpenAI chat deployments without a central account. Each node still authenticates its own clients. A peer receives inference bodies and produces completions using its own provider credentials. Only enable routes whose prompts, files, tool definitions and tool results you are willing to disclose to that operator and its upstreams. This applies to **all local clients authorized for the logical model**, including existing names that gain a peer route.

## Connect two machines

1. Run the same MP Connect build on both nodes with admin authentication enabled. Keep the data directory persistent. Use one process per data directory.
2. Choose a listener. For example, put the local server behind an HTTPS reverse proxy with a trusted certificate. Forward WebSocket upgrades at exactly `/mp-connect` to the Bun listener on `127.0.0.1:9876`. Allow long-lived connections. Keep the admin surface private. Restrict connection rates and message sizes at ingress.
3. If both nodes are behind NAT, an outbound reverse tunnel from the listener to a reachable HTTPS gateway can publish just that path. The other node needs only outbound WSS. No built-in rendezvous service, automatic hole punching or hosted relay is provided. The connection carries requests in both directions regardless of which side dials.
4. Open **MP Connect** in the listener's admin UI. Enter its reachable `wss://` origin and create an invite. Transfer it over a private verified channel. The invite expires after ten minutes or a listener restart. Plain WS is restricted to loopback for testing.
5. On the outbound node, paste the invite under **Join a peer**. Compare each remote fingerprint with the other side's local fingerprint using an independent trusted channel. An offline entry alone does not prove pairing succeeded. Remove an expired or invalid pending entry before retrying.
6. On the node with NIM or OpenRouter, select the desired deployments under **Share local deployments** and save. After reconnection, on the local server select **Accept remote deployments** and save. Neither direction is enabled by default. Repeat in the opposite direction if desired.
7. Check `GET /v1/models` with an authorized local client, then use the advertised logical ID with `POST /v1/chat/completions`. Equal logical names collapse into a single client model. For a separate alias, configure a distinct logical model on the serving node and explicitly share that route.

Saving a policy disconnects the link and interrupts in-flight calls. **Unpair** closes it, aborts outstanding calls and removes the local identity binding. Remove the stale entry on the other machine to stop outbound retries. A new pairing requires a fresh invite. Route identifiers include the logical name, provider, upstream model, route ID, index and route URL override. Reordering or replacing routes can require renewed approval. Recheck shares when changing provider settings or credentials.

## Admin API

The authenticated admin and same-origin mutation rules apply to `/v1/admin/connect`. GET returns local routes and peer status, including fingerprints, policy, offers, active outbound calls and heartbeat round-trip time. POST takes a JSON object with one of these actions.

| action    | Other fields                               | Result                                        |
| --------- | ------------------------------------------ | --------------------------------------------- |
| invite    | url                                        | One-time code. Do not log or publish it.      |
| accept    | code                                       | Peer id. Verification happens asynchronously. |
| configure | id, share, accept, limit, preferLocal, rpm | Replaces allowlists and reconnects.           |
| remove    | id                                         | Revokes local access.                         |

Use IDs from local routes for `share` and that peer's offers for `accept`. Each list supports up to 512 deployments. Concurrency defaults to 4 in each direction (1–128). Inbound `rpm` is a rolling one-minute limit from 1 to 60000 or 0 for unlimited. Rate history is process-local. Local preference defaults to true. Logs record link transitions, catalog changes and failed attempts. Payloads and provider credentials are excluded from Connect logs. Existing request logging and completion persistence settings still apply.

## Routing and failure behavior

- Every three seconds each side advertises eligible local deployments, declared context and capabilities and aggregate healthy-key load. Configure route `capabilities.multimodal`, `capabilities.tools` and `capabilities.streaming` where known. Streaming defaults to supported. Unknown tool or vision support is left unspecified or null. Provider-disabled routes, open circuits and exhausted standard key pools drop out of the catalog. A socket close withdraws all offers immediately. Silence is detected after roughly 12–15 seconds. Reconnect delay doubles up to 30 seconds, plus timer scheduling.
- The router scores the local pool and each accepted offer by active requests per capacity unit. In-flight peer requests, round-trip time and local preference influence the score. Uncapped healthy keys count as one unit for scoring. Public and explicit environment routes use an estimate of one. This is an estimate, not a reservation. The serving router rechecks permissions, eligibility and key limits, and uses the selected deployment alone. No imported routes, fallback models, image description helpers or fusion chains are re-exported.
- OpenAI chat and its streaming variant are supported. Other protocols, including native Responses, Anthropic, audio and live sessions, stay local. Existing local fusion configuration takes priority. The client sends no provider credentials or HTTP headers across the link. Application fields within the chat body still travel to the peer.
- Each peer call has a random correlation ID, cancellation and a five-minute deadline. Requests above 5.9 MB and individual response chunks above 5 MB are rejected. The router tries each candidate once per plan, with existing local provider retries inside each attempt. Requests may already have incurred upstream usage when a connection drops. There is no exactly-once billing guarantee.
- Before meaningful output, a failed attempt can retry the original body. After plain text starts, the next route receives the original messages plus partial assistant text and a continuation instruction. The proxy preserves the downstream SSE connection, keeps the response ID, suppresses exact suffix overlap up to 2048 characters and emits a single terminal marker. A finish reason counts as completion even if the socket drops before the marker. Continuation can change wording, miss or duplicate text, exceed the original token budget or fail for lack of context. Partial tools, reasoning, structured and multi-choice responses are unsafe to replay. When recovery fails the existing chat error path terminates the stream.

## Trust and storage

Pairings live in `connect.json` under the data directory, outside configuration bundles. This file contains private keys and pending invite secrets, is atomically replaced with mode 0600 and must be protected like provider secrets. It is not encrypted at rest. Back up securely. Never reuse a node's pairing file on another running machine.

Each pairing uses separate NaCl box keys. The invite pins the listener public key and contains a random one-use secret. Both sides prove possession using encrypted fresh challenges. Subsequent encrypted frames carry both challenges, direction and a monotonic sequence. WSS provides an additional transport layer. The application protocol has no independent forward secrecy and has not undergone an external security audit. Anonymity here means no central sign-in or permanent global identifier. Network endpoints, traffic patterns and inference content can identify users. Only pair trusted operators.
