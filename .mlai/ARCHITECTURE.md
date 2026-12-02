# Architecture

ForgePilot is a Next.js 15 app in `app/`, with domain code in `lib/forgepilot/` and screens in
`components/forgepilot/`.

## Persistence

- `lib/forgepilot/db.ts` is the only code that opens a connection. It uses Postgres when
  `DATABASE_URL` is set and SQLite (`data/forgepilot.db`, or `FORGEPILOT_DB_PATH`) otherwise.
  On Cloudflare Workers SQLite is unavailable, so `DATABASE_URL` is required there.
- Everything goes through the async `all` / `run` / `transaction` helpers; SQL is written in a
  portable subset (`?` placeholders are rewritten to `$n` for Postgres).
- Migrations: SQLite is versioned with `PRAGMA user_version`; Postgres applies an idempotent
  schema on first connect. Seeding is once-only, guarded by the `meta` table's `seeded` row.
- `lib/forgepilot/store.ts` holds platform state (agents, projects, settings, audit) per
  `workspace_id`; `lib/forgepilot/auth.ts` holds accounts, sessions and memberships.
  Both are async and must be awaited.

## Operations

- `GET /api/health` pings the database and reports `status`, `database` and latency.
- `lib/forgepilot/logger.ts` emits one JSON line per event; `instrumentation.ts` forwards
  request errors to `logError`.
- `npm run backup` writes `pg_dump | gzip` when `DATABASE_URL` is set, else a SQLite `.backup`,
  into `backups/` (gitignored).

## Deployment

- Target: Cloudflare Workers via OpenNext. `wrangler.jsonc` defines the Worker `forgepilot`
  (`nodejs_compat`, compatibility date 2026-12-01); `open-next.config.ts` holds the adapter
  settings. `next.config.ts` must not set `output: 'standalone'`.
- Build: `npx opennextjs-cloudflare build` (runs `next build`, then writes `.open-next/worker.js`).
  It needs a clean `.next`; a stale dev build fails with "no direct app page definition ...
  /api/audit".
- Local Workers runtime: `npx opennextjs-cloudflare preview --port 8787`, secrets read from
  `.dev.vars` (`DATABASE_URL`, `OLLAMA_API_KEY`). Run it against a local Postgres
  (`sslmode=disable`): workerd does not accept the sandbox proxy CA, so the hosted Supabase pooler
  fails locally with "invalid peer certificate: UnknownIssuer" even though Node reaches it fine.
  In production, set Worker secrets with `wrangler secret put DATABASE_URL` and
  `wrangler secret put OLLAMA_API_KEY`.
- Publishing is not done from the shell: `wrangler deploy` is refused by repository policy and the
  managed deploy target is Render (needs `RENDER_PREVIEW_HOOK` in the Vault). A hosted release runs
  through the product's deploy approval.
