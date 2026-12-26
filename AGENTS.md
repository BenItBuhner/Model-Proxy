# AGENTS.md

## Cursor Cloud specific instructions

Runtime is **Bun** (installed at `~/.bun/bin/bun`, already on `PATH` via `~/.bashrc`). Node is present but the project runs on Bun; do not substitute `npm`/`node` for run/test/build. This is a Bun-workspaces monorepo (`packages/contracts`, `packages/server`, `apps/web`); a single `bun install` at the repo root installs every workspace.

There is a single service: a Bun/Hono API proxy that also serves the exported Next.js admin UI as static assets. Standard commands live in the root `package.json` (they delegate to the workspaces); see `README.md` for details. Notes below are only the non-obvious bits.

Running the API (`bun run dev`, hot reload):

- No `.env` needed: data lives in `~/.model-proxy` (or `MODEL_PROXY_DATA_DIR`/`--data-dir`). On first boot the console prints a one-time `/owner-setup?code=…` link; open it to create the owner account (email + password). No admin key is generated. Without `SMTP_URL`, verification and reset mail is printed to the console and kept in the admin outbox. `MODEL_PROXY_AUTH=off` disables auth for local hacking only.
- Listens on `http://127.0.0.1:9876`. Admin UI is served at `/` (legacy `/setup/` redirects). Sign in with the owner's email and password. A `CLIENT_API_KEY` env var still works as a break-glass bearer key for automation.
- Serves the admin UI from `apps/web/out` when `MODEL_PROXY_WEB_ROOT` is unset, so run `bun run build:web` once if the UI 404s.

Static checks / build:

- Lint == typecheck: `bun run typecheck` at the root checks all three workspaces. The web `lint` script (`next lint`) is NOT configured in this repo — it drops into an interactive ESLint setup prompt and is not usable non-interactively; rely on `typecheck` instead.
- Builds: `bun run build` (API bundle → `dist/server.js`) and `bun run build:web` (Next static export → `apps/web/out`).

Tests: `bun run test` at the root runs the server suite (`packages/server/tests/`) then the web suite (`apps/web/tests/`). All tests pass; treat any failure as a regression.
