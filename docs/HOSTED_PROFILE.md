# Hosted profile: Clerk + Convex

The same server binary runs in two profiles:

|                   | Local (default)                                                    | Hosted                                                                                                                         |
| ----------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Sign-up / sign-in | Email + password, verified by an emailed link ([AUTH.md](AUTH.md)) | Clerk's components: email + password with verification codes, plus whatever else the Clerk app enables (social, passkeys, MFA) |
| Password reset    | Emailed single-use link                                            | Clerk                                                                                                                          |
| Mail              | SMTP, or console + admin outbox offline                            | Clerk sends it                                                                                                                 |
| API keys          | Generated locally (`mpu_…`), stored as SHA-256 hashes              | Same keys, also mirrored to Convex so every instance accepts them                                                              |
| Usage             | Local SQLite analytics                                             | Local analytics **and** Convex rollups across instances                                                                        |
| Network needed    | None                                                               | Clerk (sign-in only), Convex (async)                                                                                           |

The profile is chosen at runtime from the environment. The web UI asks
`/v1/auth/status`, which reports `auth_provider` and the Clerk publishable
key, so one static UI build serves both profiles.

Clerk and Convex are independent. You can run Clerk alone for a single
instance with managed sign-in. You can run Convex alone to share keys and
usage between instances that use local auth.

## What stays off the hot path

- **Clerk** is used once per browser sign-in. The UI trades the Clerk session
  token for this server's own session cookie (`POST /v1/auth/clerk/exchange`).
  After that, admin requests are a local cookie check. Inference requests use
  `mpu_` API keys, which never touch Clerk.
- **Convex** is never awaited by a request that already authenticates locally:
  - Usage is queued in memory and written in batches every 5 s. During an
    outage the queue holds up to 10 000 rows, then drops the oldest.
  - A key this instance has never seen is looked up in Convex once, then
    copied into the local database. From then on it is served locally.
  - Unknown keys are cached as misses for 60 s, so a bad key can't make
    every request call out.
  - Revocations made on other instances are pulled every 5 s. The first
    sync after a start reads the whole revocation feed, so keys revoked while
    an instance was down stop working there as soon as it comes back.
  - A key lookup that fails because Convex is unreachable is not retried for
    15 s; unknown keys are cached as misses for 60 s.
  - On shutdown, queued usage gets about 4 s to flush. A failed batch does not
    stop later batches; anything still undelivered is logged as dropped.

Only metadata crosses to Convex: token counts, cost, model, status, timing,
user and key ids, and SHA-256 key hashes. Prompts, completions, passwords and
raw keys never leave the instance.

## Setting up Clerk

1. Create a Clerk application. Under **User & authentication → Email**,
   enable **Email address** (required, verify at sign-up) and **Password**.
2. **Sessions → Customize session token**: add
   `{"email": "{{user.primary_email_address}}", "email_verified": "{{user.email_verified}}"}`.
   This is optional: without it, the server looks the email up through the
   Backend API (`CLERK_SECRET_KEY`) on each user's first sign-in. An `email`
   claim without `email_verified: true` is ignored, and an address Clerk has
   not verified never links to or creates an account (`403 email_unverified`).
3. **API keys**: copy the publishable key, the secret key and the **JWT public
   key (PEM)**.
4. **Restrictions** (optional): an allowlist or invitations for who may sign
   up at all.

Environment for the proxy:

| Variable                   | Purpose                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `CLERK_PUBLISHABLE_KEY`    | Turns the hosted sign-in on. The UI receives it at runtime.                                                       |
| `CLERK_SECRET_KEY`         | Backend API: email lookup and the JWKS fetch.                                                                     |
| `CLERK_JWT_KEY`            | PEM public key, for networkless token verification (recommended). `\n` escapes are accepted.                      |
| `CLERK_AUTHORIZED_PARTIES` | Comma-separated origins allowed to mint tokens (`azp`), e.g. `https://proxy.example.com`. Set this in production. |
| `MODEL_PROXY_OWNER_EMAILS` | Comma-separated emails that become owners on first sign-in. Required while no owner exists.                       |

Set `CLERK_SECRET_KEY`, `CLERK_JWT_KEY`, or both. The server refuses to start
with a publishable key but neither of those. It also refuses to start in Clerk
mode when no owner exists and `MODEL_PROXY_OWNER_EMAILS` is empty, since
nobody could ever become owner.

### Who gets in

1. A sign-in whose verified email is listed in `MODEL_PROXY_OWNER_EMAILS`
   becomes an **owner**. Nobody else is ever promoted automatically: "first
   sign-in wins" would hand a public instance to whoever finds it first.
2. A local account with the same verified email is **linked**, not
   duplicated. It keeps its keys, limits and history. This is how a local
   install moves to Clerk.
3. Anyone else is admitted only when **open sign-up** is on (Users → Signup
   settings). Otherwise they get `403 signup_closed`. Clerk's own
   allowlist or invitations can gate earlier still.
4. New accounts get a generated API key, shown once after sign-in.

While Clerk is on, the local endpoints for signup, verification, password
reset and email login answer `409 managed_by_clerk`. The break-glass
`CLIENT_API_KEY` login still works for automation.

## Setting up Convex

The functions live in [`packages/control-plane/convex`](../packages/control-plane/convex):

| Function                            | Purpose                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `usage:ingest`                      | Batch insert, idempotent per request and instance, plus daily rollups per user and model. |
| `usage:daily`                       | Daily totals since a date, for one user or all users.                                     |
| `apiKeys:upsert` / `apiKeys:revoke` | Mirror key lifecycle from any instance.                                                   |
| `apiKeys:byHash`                    | Resolve a key hash on a local miss.                                                       |
| `apiKeys:revokedSince`              | Revocation feed.                                                                          |

Every function is public in Convex, so each one requires the shared
`MODEL_PROXY_CONTROL_SECRET`. Browsers never call them.

```bash
cd packages/control-plane
bunx convex deploy                    # or `bunx convex dev` against a dev deployment
bunx convex env set MODEL_PROXY_CONTROL_SECRET "$(openssl rand -base64 32)"
```

Environment for each proxy instance:

| Variable                     | Purpose                                                     |
| ---------------------------- | ----------------------------------------------------------- |
| `CONVEX_URL`                 | The deployment URL (`https://<name>.convex.cloud`).         |
| `MODEL_PROXY_CONTROL_SECRET` | The same secret, at least 24 characters.                    |
| `MODEL_PROXY_INSTANCE`       | A name for this instance in usage rows (default `default`). |

### Trying it without an account

Convex can run a local backend with no account:

```bash
cd packages/control-plane
CONVEX_AGENT_MODE=anonymous bunx convex dev       # serves http://127.0.0.1:3210
CONVEX_AGENT_MODE=anonymous bunx convex env set MODEL_PROXY_CONTROL_SECRET <secret>
```

Two proxy instances pointed at it, each with its own `MODEL_PROXY_DATA_DIR`,
behave as described above:

- a key minted on one authenticates on the other;
- a key revoked on one stops working on the other within one sync;
- `usage:daily` shows both instances' traffic.

## Verification

- `packages/server/tests/hosted-profile.test.ts` covers the Clerk side. It
  uses real RS256 session tokens checked by `@clerk/backend`'s networkless
  path:
  - owner bootstrap from `MODEL_PROXY_OWNER_EMAILS` and the one-time
    generated key, and no promotion without the list;
  - signup policy;
  - linking an existing account by verified email, and refusing unverified
    emails (token claim or Backend API) and Clerk outages;
  - rejection of expired, forged and wrong-`azp` tokens;
  - the closed local flows.
- The same file covers the control plane against an in-memory Convex
  stand-in:
  - key mirroring;
  - lookup on miss, then local serving;
  - negative caching, including failed lookups;
  - revocation sync, including catch-up of revocations made while an
    instance was down (paged);
  - usage batching across an outage, and the shutdown flush continuing past
    a failed batch.
- The Convex functions were also exercised against a real local Convex
  backend: cross-instance key resolution, revocation propagation, daily
  rollups, and rejection of a wrong secret.
