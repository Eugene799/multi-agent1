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

- Cloudflare Workers is the only deployment target. `lib/forgepilot/deploy-credentials.ts`
  resolves only `CLOUDFLARE_API_TOKEN` (fallback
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
- Hosted Worker Builds deploys `main` and is live: `https://network-x-ai.win`
  (first successful build 2026-12-03, commit `d37f31a`, version `7b111de3-e71b-40ef-aa15-c935fec03e18`).
  Until its secrets are set the site serves the shell but is degraded: `GET /api/health` is 503
  with `DATABASE_URL is not set` and signup/login return 503. Verify a release with
  `curl -s .../api/health` (expect `"status":"ok"`), not just `GET /` 200.
- `workers_dev` and preview URLs are off for this Worker: `wrangler.jsonc` declares a custom-domain
  route and does not set `workers_dev` or `preview_urls`, so Wrangler warns on deploy and the old
  `*.workers.dev` address returns 404. Preview URLs would be public and bypass the custom-domain
  route or any Cloudflare Access rule if enabled, so keep them off when a custom domain is the
  intended front door.
- Local Workers runtime: `npx opennextjs-cloudflare preview --port 8787`, secrets read from
  `.dev.vars` (`DATABASE_URL`, `OLLAMA_API_KEY`, `CLOUDFLARE_API_TOKEN`). Run it against a local
  Postgres (`sslmode=disable`): workerd does not accept the sandbox proxy CA, so the hosted
  Supabase pooler fails locally with "invalid peer certificate: UnknownIssuer" even though Node
  reaches it fine.
- Production secrets on the Worker: `wrangler secret put DATABASE_URL`, `OLLAMA_API_KEY`,
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `RESEND_WEBHOOK_SECRET`.
- Resend webhooks arrive at `POST /api/resend/webhook` and are checked against
  `RESEND_WEBHOOK_SECRET`. Delivery, bounce, and complaint events go to
  `email_delivery_events`; hard bounces and complaints also add the address to
  `email_suppressions`, which blocks later account email sends.
- DMARC reports: `worker.ts` also exports an `email` handler for
  `dmarc@network-x-ai.win`. It extracts XML reports from plain XML, gzip, or ZIP
  attachments (`.eml`, `.xml`, `.xml.gz`, `.zip`), stores deduplicated reports in
  `dmarc_reports`, and forwards the original message to the verified Gmail
  destination (`DMARC_FORWARD_TO`, default `mcmillianeugene30@gmail.com`). The
  route in Cloudflare Email Routing must use the `Send to a Worker` action for
  worker `multi-agent1` (`actions: [{ type: "worker", value: ["multi-agent1"] }]`).
  The signed-in review page is the **DMARC reports** tab in the app
  (`GET /api/dmarc/reports`); `POST /api/dmarc/import` accepts a manual report
  file upload, and `GET /api/dmarc/reports/{id}/xml` returns the original XML.
  Reports for other domains are ignored. The collector keeps the policy at
  `p=none`; use the sender summary to review sources before tightening it.
- Publishing is not done from the shell: `wrangler deploy` is refused by repository policy. A
  hosted release runs through the product's deploy approval or Cloudflare Worker Builds.
