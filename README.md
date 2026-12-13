# Dulak CF

The Banjar word for *bored* — **a deliberately boring full-stack starter** that ships to Cloudflare Workers with one command.

[![CI](https://github.com/maulanashalihin/dulak-cf/actions/workflows/ci.yml/badge.svg)](https://github.com/maulanashalihin/dulak-cf/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/maulanashalihin/dulak-cf/graph/badge.svg)](https://codecov.io/gh/maulanashalihin/dulak-cf)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun_1.4-black?logo=bun&logoColor=white)](https://bun.sh)

A production-shaped, full-stack boilerplate: **Hono** (HTTP) + **Cloudflare Workers**
(D1/R2/Images) + **Inertia v3 / React 19** (server-driven UI with in-process SSR),
running locally on **Bun**, with a **beUI** motion UI ([beui.dev](https://beui.dev/),
the `@beui` shadcn registry, components in `src/client/components/motion/`).
Auth (register / login / logout / forgot-password /
Google OAuth), roles, rate limiting, tus uploads, migrations, tests and wrangler
deploys are wired end to end.

```mermaid
flowchart LR
  Browser -->|Inertia XHR / full HTML| Hono
  subgraph Cloudflare Workers
    Hono -->|session, flash| Auth
    Hono -->|page payloads| InertiaAdapter
    InertiaAdapter -->|renderToString| ReactSSR
    Hono -->|SQL| D1
    Hono -->|bytes| R2
    Hono -->|resize| Images
  end
  ReactSSR --> Browser
  Google -->|OAuth callback| Hono
  Mail -->|reset emails| Hono
  subgraph Assets
    Bun.build --> dist
  end
```

## Philosophy

**Dulak CF** is the Cloudflare Workers edition of Dulak — *dulak* is Banjar for *bored*, and the name is the philosophy. Every
choice favors the next maintainer — human or AI agent — over cleverness:

- **Minimal dependencies.** Tailwind CSS v4 (via `@tailwindcss/cli`, no
  PostCSS), a hand-rolled rate limiter and OAuth client instead of packages
  that pin the stack, raw D1 (zero-ORM `Db` interface) instead of an ORM. Dependencies are a
  liability; when a hand-rolled 60-line module does the job, it ships.
- **One obvious way to do things.** A single structural convention (codified
  in `AGENTS.md`): routes in `routes/<feature>.routes.ts` with handlers
  inline, shared logic as flat modules, all data access through the async
  `Db`/`ByteStorage` interfaces, schema in
  versioned migrations. No feature folders, no second way to do the same
  thing.
- **Discoverability as a contract.** Given any URL you can derive the file
  that owns it: `src/server/routes/` mirrors URL namespaces, every URL lives
  in exactly one file (GET renders + POST actions together), and new
  features get their own `<feature>.routes.ts`. Tests run deterministically
  (`bun test --isolate`). The repo is built to be extended safely by anyone.
- **Production-shaped, not production.** The guardrails a deployed app needs
  — migrations, CSRF, rate limiting, security headers, session rotation,
  graceful shutdown (local), CI, wrangler deploys — are wired from day one, so you start with a
  skeleton that is *shaped* like a production app. But it is not one: the
  only pre-built feature is auth, and anything deployment-specific
  (Redis-backed rate limiting for horizontal scaling, CDN, observability) is
  a deliberate swap point. The product is yours to add by following the
  conventions.
- **Boring versions, current versions.** Hono 5.x (stable, runtime-agnostic),
  Bun 1.4+. Upgrades are deliberate decisions, not defaults.
- **Correctness over cleverness.** Async, explicitly typed,
  parameterized queries, fail-fast config, documented decisions (see
  "Notes / decisions" below). If a piece can't be explained in one sentence,
  it doesn't belong in a starter.

## Quick start

**Live demo:** [dulak-cf.bisnis-maulanashalihin.workers.dev](https://dulak-cf.bisnis-maulanashalihin.workers.dev/login) —
self-register an account (any email/password works) to try the app; there is
no pre-seeded user. Uploads are disabled on the demo (no R2 bound), so avatar
changes will 503 until an owner enables `UPLOADS_ENABLED`.

```bash
# Clone-then-install (no create-dulak scaffolder in this repo yet)
git clone https://github.com/maulanashalihin/dulak-cf my-app
cd my-app
bun install
cp .env.example .env
bun run dev          # http://localhost:4000

# Want Svelte or Vue instead of React? Swap the client per
# `.agents/skills/swap-client-stack` (downloads the proven template
# branch from maulanashalihin/dulak — this repo ships React+Tailwind only).
```

### Frontend stacks

This repo ships **one** frontend stack: React 19 + Tailwind CSS v4
(beUI components, in-process SSR). Svelte and Vue frontends are not in
this repo — they live as template branches in the sibling repo
[maulanashalihin/dulak](https://github.com/maulanashalihin/dulak)
(`template/svelte-tailwind`, `template/vue-tailwind`, plus `*-vanilla`
variants). To switch stacks, download that branch's `src/client/` (plus
its `ssr` wiring and dependencies) per skill
`.agents/skills/swap-client-stack` — the server side is the same
framework-agnostic Inertia v3 adapter either way.

### Scripts

| Command             | What it does                                              |
| ------------------- | --------------------------------------------------------- |
| `bun run dev`       | Watch mode; rebuilds client assets on restart             |
| `bun run build`     | Prebuild client assets → `dist/` (+ `manifest.json`)      |
| `bun run start`     | Serve prebuilt assets (`NODE_ENV=production`)             |
| `bun run test`      | E2E suite (auth, roles, reset flow, Inertia, tus, avatar upload) |
| `bun run db:seed`   | Create a demo user (`[email] [password] [role]` args)     |
| `bun run typecheck` | `bun check` (fallback: `bun run typecheck:tsc`)          |

## Features

- **Auth**: register, login, logout — PBKDF2 passwords, DB-backed sessions
  (httpOnly `SameSite=Lax` cookies, 30-day expiry), CSRF (Origin check).
- **Forgot / reset password** with email delivery (see Mail below) and
  hashed reset tokens (60-minute expiry).
- **Google OAuth** register-or-login (zero-dep, plain fetch; button hidden
  when not configured). The profile picture is downloaded and stored locally
  (the CSP blocks external images), so avatars always load from our origin.
- **Roles**: `user` / `admin`, `requireRole('admin')` guard, `/admin` page
  with paginated user list.
- **Rate limiting**: global per-IP limit on all routes (DDoS baseline, excludes `/health` and `/assets/*`) plus a stricter layer on auth endpoints (brute-force protection). In-memory fixed window, configurable via env.
- **Inertia v3**: full SSR on first load, SPA navigation after, asset-version
  negotiation (409 + reload), partial reloads, flash messages, shared props.
- **Two upload protocols**:
  - **Regular upload** (multipart/form-data) for files ≤ 100 MB. Avatar
    uploads use this path: the image is validated (declared type + magic
    bytes, raster only) and resized to 256×256 WebP with Cloudflare Images
    (production), so avatars are always small, raster, and served from our
    own origin. **Disabled by default** (`UPLOADS_ENABLED=false`, no R2
    bound) — the Profile page hides its uploader and the endpoint answers
    503; enable via skill `.agents/skills/r2-uploads`.
  - **tus protocol v1** at `/uploads` (creation, creation-with-upload,
    termination, expiration, checksum) with D1 state and R2 storage — for
    resumable chunked uploads of files > 100 MB where a plain multipart
    request would be unreliable. Same kill-switch: 503 while disabled
    (see `tests/uploads-disabled.test.ts`).
- **Migrations**: versioned SQL files applied via `wrangler d1 migrations
  apply` (D1); the local Bun dev entry applies them at boot. Set
  `SSR=false` on Workers (per-request SSR easily exceeds edge CPU limits).
- **Ops**: JSON-line request logging with correlation id, edge compression
  (no in-worker gzip — Cloudflare owns content-encoding end-to-end),
  security headers (CSP, nosniff, frame denial), `/health`, graceful
  shutdown (local dev), wrangler deploys.
- **Testing**: `bun test` — boots the app against isolated in-memory Db + storage.

## Configuration (.env)

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `4000` | Local Bun dev only: auto-increments if busy (prod fails fast) |
| `APP_URL` | `http://localhost:4000` | Absolute base URL (email links, OAuth redirects); set to the live URL in `wrangler.jsonc` vars |
| `DATABASE_PATH` | `./data/app.sqlite` | Local Bun dev only (file persistence; production uses D1) |
| `SSR` | `true` | `false` ships an empty shell — set `false` in `wrangler.jsonc` for production Workers |
| `MAIL_DRIVER` | `log` | `log` \| `resend` \| `mailtrap` |
| `MAIL_FROM` | `no-reply@example.com` | |
| `RESEND_API_KEY` | — | required when `MAIL_DRIVER=resend` (production: `wrangler secret put`) |
| `MAILTRAP_API_TOKEN` | — | required when `MAIL_DRIVER=mailtrap` |
| `MAILTRAP_INBOX_ID` | — | use the sandbox endpoint when set |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | — | enable Google OAuth (both or none; production: secrets, never committed) |
| `RATE_LIMIT_GLOBAL_MAX` / `RATE_LIMIT_GLOBAL_WINDOW` | `200` / `60` | per-IP requests per window on all routes (excludes `/health`, `/assets/*`) |
| `RATE_LIMIT_AUTH_MAX` / `RATE_LIMIT_AUTH_WINDOW` | `30` / `60` | stricter per-IP limit on auth endpoints (brute-force protection) |
| `UPLOAD_DIR` | `./data/uploads` | Local Bun dev only (disk bytes; production uses R2) |
| `TUS_MAX_SIZE` | `0` | max upload size in bytes (`0` = unlimited) |
| `TUS_EXPIRATION_SECONDS` | `0` | unfinished upload TTL in seconds (`0` = no expiry) |
| `UPLOADS_ENABLED` | `false` | `true` enables /uploads* + avatar upload (needs R2 bound; skill: `.agents/skills/r2-uploads`) |
| `METRICS_TOKEN` | — | bearer token for `/metrics`; set it in production (public endpoint otherwise) |

Local `.env` covers Bun dev/tests. Production Workers read the same keys from
`wrangler.jsonc` `[vars]` + `wrangler secret` — see `prompts/deploy-worker.txt`.

Invalid/incomplete config fails fast at startup with a clear message
(`src/server/config.ts`).

### Google OAuth setup

1. [Google Cloud Console](https://console.cloud.google.com/apis/credentials) →
   create OAuth client (Web application).
2. Authorized redirect URI: `https://<your-domain>/auth/google/callback`
   (`http://localhost:4000/auth/google/callback` for local dev).
3. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`.

### Mail drivers

- **log** (default): prints a formatted message and records it in
  `sentMails` — usable in dev and asserted in tests.
- **resend**: set `RESEND_API_KEY` (`MAIL_DRIVER=resend`).
- **mailtrap**: set `MAILTRAP_API_TOKEN` (`MAIL_DRIVER=mailtrap`); add
  `MAILTRAP_INBOX_ID` to use the sandbox endpoint.

## Architecture

AI agents: follow [`AGENTS.md`](AGENTS.md) — it codifies the layout rules
below so new code stays structurally consistent.

```
src/
├── index.ts                # WORKER entry: export default app (wrangler + Hono CLI)
├── dev.ts                  # BUN-ONLY local entry: asset build, Bun.serve, static, shutdown
├── dev-db.ts               # BUN-ONLY bun:sqlite Db driver (local file persistence)
├── server/
│   ├── app.ts              # composition: logging, CSRF, secureHeaders, rate limit, onError, routes
│   ├── config.ts           # getConfig(c.env): per-request validated config
│   ├── db.ts               # async Db interface + memory driver + D1 driver
│   ├── storage.ts          # ByteStorage interface + memory driver + R2 driver
│   ├── crypto.ts           # Web-standard random/hash/base64 + PBKDF2 passwords
│   ├── manifest.gen.ts     # GENERATED by `bun run build`
│   ├── auth.ts             # sessions, flash, cookies, reset tokens, guards (async)
│   ├── inertia.ts          # Inertia v3 server adapter (SSR shell, XHR, 409)
│   ├── inertia-middleware.ts # per-request db/storage + session → c.var (AppEnv)
│   ├── validation.ts       # TypeBox JSON validation → ValidationFailed (422)
│   ├── mailer.ts           # mail drivers: log / resend / mailtrap
│   ├── rate-limit.ts       # fixed-window limiter (memory, or KV when bound)
│   ├── logger.ts           # JSON-line logging + x-request-id
│   ├── cache.ts            # CDN cache middleware: cacheablePublic + noStore
│   ├── security.ts         # CSRF origin check (headers via hono/secure-headers)
│   ├── url.ts              # defensive request-URL parsing
│   ├── tus-protocol.ts     # tus v1 protocol constants & helpers (no Buffer/node:crypto)
│   └── routes/
│       ├── auth.routes.ts         # /login /register /logout /forgot/reset (GET+POST)
│       ├── google-oauth.routes.ts # /auth/google, /auth/google/callback
│       ├── pages.routes.ts        # app-shell pages: /, /dashboard, /admin
│       ├── profile.routes.ts      # /profile page + /profile/avatar (Images or sniffed original)
│       └── uploads.routes.ts      # /uploads* (tus resumable upload, lazy expiry)
├── client/
│   ├── app.tsx             # Inertia client bootstrap (hydrate or render)
│   ├── ssr.tsx             # in-process SSR renderer (react-dom/server)
│   ├── pages.ts            # explicit page registry (shared by SSR + bundle)
│   ├── pages/              # Login, Register, Dashboard, ForgotPassword,
│   │                       # ResetPassword, Admin, NotFound
│   ├── components/         # Layout, AuthLayout, Brand, Field
│   ├── tailwind.css        # @import tailwindcss + beUI @theme inline bridge + utilities
│   ├── styles.css          # beUI theme CSS variables only (verbatim beui.dev/theme.css)
│   ├── components/motion/  # beUI components (registry copy-paste source)
│   └── lib/                # beUI helpers (ease, sound, utils, …)
├── shared/
│   ├── types.ts            # User, Role, FlashData, SharedPageProps, Paginated
│   └── inertia.d.ts        # InertiaConfig augmentation → typed props.auth
├── migrations/             # versioned SQL schema files (0001, 0002, …)
├── tests/                  # bun:test E2E suite (isolated in-memory Db + storage)
└── scripts/                # build-client.ts, seed.ts, dev.ts lifecycle
```

## How the pieces fit

- **Request lifecycle**: `requestLogger` (correlation id) → `checkOrigin`
  (CSRF) → `secureHeaders` → inertia session resolve → global rate limit →
  guards + handler → Inertia render (SSR HTML for browsers, JSON for
  `X-Inertia` XHR) → `onError` (422 validation with friendly field
  messages, 500) / `notFound` (404 Inertia page).
- **Auth**: PBKDF2-SHA256 via WebCrypto; 256-bit random session tokens,
  only SHA-256 hashes stored in D1. Legacy `$argon2…` hashes (pre-migration)
  still verify via `hash-wasm` and are re-hashed on login. Cookies
  httpOnly/`SameSite=Lax`/Secure-in-prod. Logout deletes the session row
  server-side. `passwordHash` never leaves the server.
- **Guards** are Hono middleware: `requireAuth`, `guestOnly`,
  `requireRole('admin')` (non-admins redirect to `/dashboard`). They return a
  Response to short-circuit the chain, or call `next()`.
- **Rate limiting** is a fixed-window limiter keyed by
  `X-Forwarded-For`, else `cf-connecting-ip`, else `"local"` (per-isolate
  memory; bind `RATE_LIMIT_KV` for fleet-wide enforcement). Two
  layers: a global limiter in `app.ts` (DDoS baseline, excludes `/health`
  and `/assets/*`) and a stricter one on auth routes (brute-force).
- **Inertia v3 protocol** (`inertia.ts`): full HTML with SSR markup +
  `data-page` JSON for browser visits; JSON page payloads for XHR;
  `409 + X-Inertia-Location` on asset-version mismatch; partial reloads via
  `X-Inertia-Partial-*`; one-shot flash and shared props merged per page.
- **SSR + hydration**: `renderPage()` renders with
  `createInertiaApp({ page, render: renderToString })`; the client hydrates
  when `data-server-rendered` is present. Same page registry on both sides.
- **Asset versioning**: `bun run build` (`Bun.build`) emits content-hashed
  files into `dist/`; the hash is the Inertia `version`. The platform serves
  `/assets/*` (Workers Static Assets in production, the Bun dev entry
  locally) — hits never reach the Worker. Stale clients get a 409 and reload.
- **Validation**: TypeBox schemas at the route level (see
  `src/server/validation.ts`); `onError` maps `ValidationFailed` to 422
  Inertia page payloads (`VALIDATION_MESSAGES` in
  `routes/auth.routes.ts`). The `email` format is registered explicitly —
  plain `@sinclair/typebox` does not pre-register string formats.

## Database migrations

Schema changes are plain SQL files in `migrations/`, applied in filename
order, each inside a transaction, recorded in `schema_migrations` (never
re-applied) — via `wrangler d1 migrations apply` (remote: append
`--remote`, local: `--local`; scripts: `bun run db:migrate:remote` /
`bun run db:migrate:local`). The local Bun dev entry applies pending
migrations at boot against its `bun:sqlite` file.

```bash
# add a column to an existing table
cat > migrations/0003_add_last_login.sql <<'SQL'
ALTER TABLE users ADD COLUMN last_login_at TEXT;
SQL
bun run dev   # migration runs on boot
```

Rules:

- **Never edit an applied migration** — add a new numbered file instead.
- SQLite `ALTER TABLE ADD COLUMN` with `NOT NULL` requires a `DEFAULT`.
- A failed migration rolls back and aborts startup.
- Edited an applied migration anyway (e.g. while prototyping)? Applied
  migrations are never re-run, so delete `data/app.sqlite*` and re-start to
  rebuild the dev database from scratch.

## Testing

```bash
bun test --isolate   # or: bun run test
```

96 tests (snapshot — the suite grows; AGENTS.md only requires it stays green). The suite boots the full app against isolated in-memory Db + byte storage
and drives it through `app.request()`: registration/login/logout, guards and
roles, password reset end to end (via the log mail driver), Inertia protocol
(409/404/SSR), CSRF, `/health`, `/metrics`, the tus
resumable-upload flow (creation, resume, checksum, termination, ownership),
and avatar upload via multipart (validated + stored, Images re-encode on Workers;
both disabled by default — 503 without `UPLOADS_ENABLED`, see
`tests/uploads-disabled.test.ts`).

`--isolate` gives each test file fresh globals. It is required: the files
are written as independent suites — each sets its env (`APP_URL`, rate-limit
overrides, …) in `beforeAll` before importing the app, and passes isolated
deps (`freshMemoryDb()` / `freshMemoryStorage()`) — so running them in one
shared process would let one file's env leak into the next.

## Deployment (Cloudflare Workers)

Deploying is just a prompt: paste `prompts/deploy-worker.txt` (first
deploy) or `prompts/update-worker.txt` (updates) to your agent. The manual
equivalent:

```bash
# 0. Log in (browser step — only you can do this)
bunx wrangler login

# 1. Install + verify green
bun install
bun run typecheck
bun run test

# 2. Provision D1 (once per project; reuse if it already exists)
bunx wrangler d1 create dulak-db        # or find it: bunx wrangler d1 list
#    → put the returned database_id into wrangler.jsonc
#      (d1_databases[0].database_id), set the top-level "name", and set
#      vars.APP_URL to your live URL. These are deploy-local values —
#      the repo ships placeholders; don't commit your real ones.

# 3. Migrate
bun run db:migrate:remote

# 4. Secrets (never in wrangler.jsonc or source)
bunx wrangler secret put METRICS_TOKEN        # gates /metrics
# bunx wrangler secret put RESEND_API_KEY     # if MAIL_DRIVER=resend
# bunx wrangler secret put GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET  # OAuth

# 5. Deploy
bun run deploy   # = bun run build && wrangler deploy

# 6. Verify with curl (a bare 200 is not enough — check the body matches
#    any content-encoding, then exercise register → /dashboard)
curl https://<your-worker>.<subdomain>.workers.dev/health
curl https://<your-worker>.<subdomain>.workers.dev/
```

Updates: `bun run typecheck && bun run test` (green first),
`bun run db:migrate:remote` only if `migrations/` changed, `bun run deploy`,
verify again — `bunx wrangler rollback` if verification fails.

- `wrangler.jsonc` declares the Worker (`src/index.ts`), Static Assets
  (`./dist`), and the D1 `DB` binding (+ `[vars]`). No R2/Images/Analytics
  bindings by default — uploads are disabled, so a fresh account deploys
  with zero product opt-ins. File uploads come later via skill
  `.agents/skills/r2-uploads`.
- Local production-like run (Bun, file persistence): `bun run start`
  (`NODE_ENV=production bun run src/dev.ts`). A `Dockerfile` is kept for
  that shape (builds assets, runs the Bun entry as non-root).

## Styling

**UI is beUI exclusively** — animated components from the `@beui` shadcn
registry live in `src/client/components/motion/` (skill:
`.agents/skills/beui`), styled with Tailwind CSS v4 utility classes directly
in React components. No boilerplate-era design tokens remain.

The beUI theme (`https://beui.dev/theme.css`) is the single source: CSS
variables in `src/client/styles.css`, bridged to Tailwind tokens via
`@theme inline` in `src/client/tailwind.css`, so utilities like
`bg-background`, `text-foreground`, `bg-card`, and `text-muted-foreground`
auto-switch on dark mode via `var()` resolution — no duplicated values.

Dark mode: an inline head script (`themeBoot` in `src/server/inertia.ts`,
no-FOUC) sets `[data-theme]` and the `.dark` class on `<html>`; the `dark:`
variant maps to both. Prefer token utilities over one-off `dark:` overrides.

`src/client/styles.css` holds **only** beUI theme variables — no component
CSS. Layout tweaks go through `className` on beUI components. The Tailwind
CLI (`@tailwindcss/cli`) runs as a build step in `scripts/build-client.ts`
(no PostCSS), outputting `src/client/.tailwind.css` which is imported before
`styles.css` in `app.tsx`.

## Notes / decisions
- **Bun 1.4+ required locally** — dev entry, asset build, and tests run on
  Bun. Production runs on Cloudflare Workers (D1/R2/Images); the `bun`
  engine constraint in `package.json` enforces the local floor.

- **Hono integration gotchas handled**: Hono converts HEAD requests to GET
  (body stripped, headers kept) while `c.req.method` still reports "HEAD" —
  the tus `dispatch` uses that to route HEAD correctly; `c.header()`-queued
  headers (cookies!) are dropped when a handler returns a custom `Response`,
  so cookie helpers append to `c.res.headers` directly; the `/*` wildcard
  produces no named param, so upload ids are derived from `c.req.path`.
  Client IP comes from `x-forwarded-for`, else `cf-connecting-ip`
  (Cloudflare), else `"local"` — never a Bun server handle.
- `import.meta.glob` was removed from Bun 1.3 — the page registry uses
  explicit imports.
- In dev, `bun --watch` rebuilds client assets on every change, so the
  Inertia version changes; an already-open tab does one 409 + full page
  reload after a rebuild (version negotiation), then settles back to SPA
  navigation. Refresh after a server restart if you see a one-off reload.
- CSP uses `script-src 'unsafe-inline'` because Inertia embeds the page
  payload as inline JSON; external script injection is still blocked.
- `X-Forwarded-For` is trusted for rate limiting — only run behind a proxy
  that sets it.
- Never compress in the Worker: Cloudflare edge owns content-encoding
  end-to-end — worker-side gzip plus edge caching/transcoding served
  double-encoded garbage bodies in production (fixed 2026-12-13 by
  deleting the middleware). `busy_timeout = 5000` is set so
  concurrent writes wait instead of failing with SQLITE_BUSY.
- Prefer Svelte or Vue? This repo is React+Tailwind only. Download the
  matching template branch from [maulanashalihin/dulak](https://github.com/maulanashalihin/dulak)
  and swap `src/client/` per skill `.agents/skills/swap-client-stack`.
