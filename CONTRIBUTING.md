# Contributing

## Product boundary

Model Proxy routes to official provider HTTP APIs using operator-supplied API credentials. Consumer subscriptions, captured browser sessions, unofficial web automation, OAuth device flows, and client-emulation transports are out of scope. Keep OpenAI/Anthropic wire compatibility independent from any particular upstream account type.

## Development workflow

1. Use the Bun version in `.bun-version` and run `bun install --frozen-lockfile`.
2. Create a small, single-purpose branch and pull request.
3. Keep behavior changes, no-op refactors, deletions, and mechanical formatting in separate commits/PRs whenever practical.
4. Add regression tests for behavior changes. Do not rewrite a failing assertion merely to make a suite green without understanding the behavior.
5. Never commit credentials, local runtime configuration, captured sessions, deployment state, or backup files.
6. Update documentation and migration notes when changing configuration, routes, data storage, or deployment behavior.
7. Include screenshots and keyboard/mobile verification for UI changes.

## Checks

Before submitting a change, run:

```bash
bun run check
```

This enforces formatting, linting, typechecking, deterministic tests, and all primary builds. Ordinary tests must not require provider credentials, a real `.env`, local model configuration, or external network access. Live provider conformance is explicitly opt-in and is never part of the standard PR gate.

For the isolated browser demo, install Chromium once with `bunx playwright install chromium`, then run `bun run demo:api-first`. To use an existing system Chrome instead, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome`. `demo:api-first` builds the static UI first (plain `bun run test:e2e` serves whatever is already in `apps/web/out`). The Playwright harness starts the real server with a scrubbed environment and temporary data/storage directories, uses a loopback-only fake upstream, and deletes its fixture configuration at the end. It never reuses a running server or the default Model Proxy data directory.

## Refactors

Add or identify characterization coverage before extracting complex routing or streaming behavior. A refactoring PR should not intentionally change API responses, retry/fallback semantics, persistence, or quota accounting. Call out any unavoidable behavior change separately.

## Deployment

CI must build and smoke-test the deployment artifact. Production deployment and destructive migration steps are operator-approved actions, not side effects of tests, builds, formatting, or pull requests. Preserve the blue/green single-writer model and drain active streams before stopping an old backend.
