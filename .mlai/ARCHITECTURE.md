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

- Cloudflare Workers is the only deployment target (since 2026-12-02). The Vercel, Render,
  Server4Agent MCP, Cloud Run and Docker paths were removed from the code, UI, env examples and
  docs. `lib/forgepilot/deploy-credentials.ts` resolves only `CLOUDFLARE_API_TOKEN` (fallback
  `CF_API_TOKEN`) plus `CLOUDFLARE_ACCOUNT_ID`.
- `POST /api/deploy` is a production gate, not a deployer: it requires the user-authorization
  flag, verifies the token against `GET https://api.cloudflare.com/client/v4/user/tokens/verify`
  and records a `ready-for-preview` handoff for the Worker. It never creates a deployment itself.
- Build: `npm run build` is `next build` followed by `postbuild` (`opennextjs-cloudflare build`),
  which writes `.open-next/worker.js`. The deploy host runs that same `build` script and then
  `npx wrangler deploy`, so the deploy never needs its own build step; `open-next.config.ts`
  sets `buildCommand: "next build"` because the adapter otherwise calls `bun run build` again.
  A plain `next build` leaves no `.open-next` and phrasing the deploy as
  "Could not find compiled Open Next config, did you run the build command?".
  The build needs a clean `.next`; a stale dev build fails with "no direct app page definition
  ... /api/audit".
- `wrangler.jsonc` defines the Worker `multi-agent1` (the self-referencing `WORKER_SELF_REFERENCE`
  service binding points at the same name, so rename `name` and `services[0].service` together
  and update `CLOUDFLARE_WORKER_NAME` in `lib/forgepilot/deploy-credentials.ts`), with
  `nodejs_compat`, OpenNext `assets` at `.open-next/assets` and observability on; the
  compatibility date is 2026-12-01 and `next.config.ts` must not set `output: 'standalone'`.
  Worker name is per-resource: secrets and Worker Builds tokens are not shared across names.
- Hosted Worker Builds deploys `main` and is live: `https://multi-agent1.eugenemcmillian26.workers.dev`
  (first successful build 2026-12-03, commit `d37f31a`, version `7b111de3-e71b-40ef-aa15-c935fec03e18`).
  Until its secrets are set the site serves the shell but is degraded: `GET /api/health` is 503
  with `DATABASE_URL is not set` and signup/login return 503. Verify a release with
  `curl -s .../api/health` (expect `"status":"ok"`), not just `GET /` 200.
- `workers_dev` and preview URLs are on by default (wrangler warns each deploy); preview URLs are
  public and bypass any route or Cloudflare Access rule, so set `"preview_urls": false` when Access
  or a custom domain is the intended front door.
- Local Workers runtime: `npx opennextjs-cloudflare preview --port 8787`, secrets read from
  `.dev.vars` (`DATABASE_URL`, `OLLAMA_API_KEY`, `CLOUDFLARE_API_TOKEN`). Run it against a local
  Postgres (`sslmode=disable`): workerd does not accept the sandbox proxy CA, so the hosted
  Supabase pooler fails locally with "invalid peer certificate: UnknownIssuer" even though Node
  reaches it fine.
- Production secrets on the Worker: `wrangler secret put DATABASE_URL`, `OLLAMA_API_KEY`,
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- Publishing is not done from the shell: `wrangler deploy` is refused by repository policy. A
  hosted release runs through the product's deploy approval or Cloudflare Worker Builds.
