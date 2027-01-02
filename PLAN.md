# ForgePilot — Professional Dashboard & Production Hardening

## Goal and users

ForgePilot is an AI software factory: a 50-agent roster turns a prompt into a planned,
generated and verified codebase. The people using it are solo founders and small
engineering leads running several builds at once.

This work makes the command center the operational heart of the product: one screen that
tells you whether the factory is healthy, which build needs attention, and what to do next.
"Working" means a real database holds the platform state, the API validates it, the UI reads
and writes through that API, and every failure is visible and recoverable.

**Design brief.** For the build operator watching a fleet of agent runs. The dashboard's one
job: *show fleet health and the next action*. Mood: precise, industrial, calm. Direction:
industrial editorial — warm paper canvas, ink sidebar, a single molten accent, mono numerals,
hairline rules. Memorable moment: the SLA meters and the "live forge rail" accent line that
ties the sidebar, KPI band and active build together.

## Scope

In scope (Phase 1, this run):
- Design tokens, self-hosted Inter + JetBrains Mono, and a new application shell with grouped
  navigation, a real mobile drawer, breadcrumb, and live save status.
- Rebuilt command center: KPI band with SLA meters, build-activity chart, active-build panel
  with real progress, recent builds table, fleet readiness, efficiency table.
- Durable state in SQLite (`node:sqlite`) with schema migrations, transactional writes,
  first-run workspace/agent seeding, and payload validation on the server.
- Honest loading skeleton, load-failure screen with retry, and save-failure feedback.

Out of scope for now: redesigning the other ten screens beyond shared tokens, accounts/auth,
hosted Postgres, billing, and CI deployment. Demo projects are not seeded into real workspaces; `createInitialProjects` now lives only in the test-only `lib/forgepilot/demo-fixtures.ts` module, outside runtime code.

## Architecture

- **Next.js 15 App Router + React 19 + TypeScript** — existing stack; client shell, server API.
- **Tailwind CSS v4** — tokens defined once in `app/globals.css` via `@theme`; no one-off hex.
- **`next/font/local`** — Inter (text) and JetBrains Mono (data) served from the app, no
  third-party font CDN.
- **SQLite through `node:sqlite`** — real relational store with no native dependency.
  Tables: `projects(id, name, status, profile, updated_at, data)`, `agents(id, data)`,
  `settings(key, value)`, `meta(key, value)` with `PRAGMA user_version` migrations.
  Path: `FORGEPILOT_DB_PATH` or `data/forgepilot.db` (falls back to the OS temp dir when the
  project directory is read-only, as on serverless hosts).
- **API** — `GET /api/projects` returns the state; `POST /api/projects` validates and replaces
  it in one transaction. Invalid payloads return `400` with issue details; storage failures
  return `503`. No state file on disk any more.
- **Rules ownership** — name/prompt/form validation stays in the client form; shape,
  uniqueness, enum and size rules are enforced again server-side (never trusted from the UI).
- **Routes** — single-page shell with a tab route state; API route handlers as above.
- **Secrets** — `OLLAMA_API_KEY`, `CLOUDFLARE_API_TOKEN` stay server-side, read from env.

## Risks and assumptions

- SQLite on a serverless host is ephemeral; Phase 4 moves to hosted Postgres using
  `DATABASE_URL`. The store interface is already isolated behind `lib/forgepilot/store.ts`.
- Sample data (`createInitialProjects` in `lib/forgepilot/demo-fixtures.ts`) is test-only content,
  not live customer data. It is not imported by runtime code or inserted into real workspaces;
  only workspace defaults and agents are seeded.
- No authentication exists yet; every visitor sees the same workspace. Phase 3 adds accounts.
- Assumed: the product stays light-theme only until it has a theme toggle; tokens are ready
  for a dark set.

## Phase 1: Production-grade command center

Goal: a credible, fast, accessible dashboard backed by a validated SQLite API.

- [x] Design tokens, self-hosted fonts, root layout metadata.
- [x] Application shell with grouped navigation, mobile drawer and save status.
- [x] Rebuilt command center with KPI band, activity chart, active build and recent builds.
- [x] SQLite store with migrations, transactions and default workspace/agent seeding.
- [x] Server-side payload validation and hardened `/api/projects`.
- [x] Loading skeleton, load-error retry, save-failure feedback, empty workspace state.
- [x] Verified with engine tests, production build, API round-trip and browser checks.

Verified 2026-11-30: `POST /api/projects` persisted a rename, survived a server restart, and the
original state was restored. With an unopenable database the API returns `503` and the UI shows
"Try again" plus "Nothing was lost. Your last saved state is still in the database."

Acceptance: opening the app shows a coherent, responsive command center; creating or changing a
build persists to SQLite (survives a server restart); stopping the API surfaces a retryable error
instead of silent data loss.

## Phase 2: Consistency across the remaining screens

Goal: every operational screen matches the command center's quality.
- [x] Apply the shared card/table/button language to workspace, agents, models, files, tests,
      history, deployment, factory and labs screens.
- [x] Empty, loading and error states on each screen.
- Acceptance: no screen shows the old ad-hoc styling; all states checked in the browser.

Completed 2026-11-30: the six remaining screens and the DAG graph moved off raw Tailwind colours
onto the token set (`surface`, `border-line`, `border-line-strong`, `text-text`, `text-muted`,
`text-subtle`, `bg-surface-2`, `bg-ink`/`bg-ink-2`). Loading and load-error states stay global
(one state object); `InlineEmptyState` covers the workspace file list, the labs review file picker
and the repair-attempts list. Every tab was rendered at 390, 768 and 1440 with zero clipped text,
zero overlaps and no page or console errors.

## Phase 3: Accounts and workspace isolation

Goal: each team's builds, agents and settings are private.
- [x] Authentication and session, workspace membership, role-checked mutations.
- [x] Row-level scoping in the store and audit log of changes.
- Acceptance: a second account cannot read the first account's projects.

Completed 2026-12-01: email/password accounts (`scrypt`), HttpOnly cookie sessions (30 days),
one personal workspace per account with an `owner` role. The first account adopts the default
`ws-default` workspace; later accounts get a fresh workspace with agents. No demo projects are
seeded. Stored-data migration version 31 deletes the four old seeded demo projects from
`ws-default` and removes old `preview.forgepilot.internal` deployment records from every stored
project, checkpoint and review snapshot; other stored projects and deployments stay. Migration
version 32 repairs stored-record type drift, removes deployments with removed providers, and
records visible `storedDataWarnings` on the affected projects and snapshots. Migration
version 33 re-runs the demo cleanup for `ws-default`, flags matching demo records outside it,
clears legacy task/check/time claims, removes preview checks tied to old internal preview
deployments, flags release rows with that old preview host, and repairs invalid durations;
`bun run migration:report` prints a dry-run report without writing to the source database;
`FORGEPILOT_DB_PATH` selects SQLite over `DATABASE_URL`, and SQLite files and sidecars are
copied to a temp folder before reading.
Migration v2 adds `users`, `sessions`, `workspaces`, `memberships` and `audit_log`, and adds
`workspace_id` to projects, agents and settings. `/api/projects` returns 401 without a session
and 403 `forbidden` for viewers; reads and writes are scoped to the caller's workspace and every
save records a `state.saved` audit row. `GET /api/audit` serves the 25 most recent entries for the
signed-in workspace, and Settings > Account shows them with the account, workspace and role.
Verified with a second account: Alice's rename was invisible to Bob (`bun test`, 29 pass), and a
probe account's audit log held only its own `account.created` row. A fresh account reaches
Settings without needing a project. Browser pass at 390, 768 and 1440: sign in, Settings, audit
entry visible; zero clipped text, overlaps, low-contrast text or horizontal overflow.


## Phase 4: Hosted database and deployment

Goal: state survives deploys and scales beyond one instance.
- [x] Postgres adapter behind the same store interface, migrations, backups and env setup.
- [x] Health endpoint, structured logging and error monitoring.
- [x] Deployment wiring consolidated to Cloudflare Workers only. Vercel, Render, Server4Agent MCP,
  Cloud Run, Docker and Firebase tooling were removed 2026-12-02; `POST /api/deploy` verifies
  `CLOUDFLARE_API_TOKEN` against Cloudflare's token-verify endpoint and, once the verification
  gate is open, publishes the build's checkpoint file tree as its own Worker and returns the
  live `*.workers.dev` URL. It needs `CLOUDFLARE_ACCOUNT_ID`; without the credentials it records
  `blocked-missing-credentials` and publishes nothing.
  Re-verified in the Workers runtime (`wrangler dev`, workerd): health 200 against Postgres in
  59 ms, signup 201, session 200, workspace write 200, state re-read shows the saved build, audit
  row `state.saved`, unauthenticated reads 401.
- [x] Hosted release live on Cloudflare Workers. The Worker `multi-agent1` serves
  `https://network-x-ai.win` from `main`, and `bun run deploy` publishes a
  change; `GET /api/health` answers `ok` there against Supabase Postgres. Live version
  `27e8207d-93af-4eb0-8056-cb853cce96fc` on 2026-12-11 (same commit as `main`, `61990fb`). The older
  note about a Render deploy panel is out of date: the app, the store and the release approval all
  point at Cloudflare Workers.
- Acceptance: data written in production preview persists across a redeploy.

Completed 2026-12-01: `lib/forgepilot/db.ts` selects Postgres when `DATABASE_URL` is set and SQLite
otherwise, with the same async `all`/`run`/`transaction` interface behind `lib/forgepilot/store.ts`
and `lib/forgepilot/auth.ts`. SQLite migrations are versioned through `PRAGMA user_version`;
Postgres gets an idempotent schema on first connect and records `schema_version` in `meta`. The
defaults seed once, guarded by a `seeded` meta row, and insert 50 agents without demo projects.
Opening the store runs the shared versioned stored-data migrations (SQLite `PRAGMA user_version`,
Postgres `meta.schema_version`), currently version 35: versions 31 and 32 remove the old seeded
demo projects and internal preview deployment records and repair type drift; version 33 clears
legacy claims and timings, flags demo-like records outside `ws-default`, removes preview checks
for old preview deployments, and keeps release rows with a visible note; version 34 adds the
`build_credit_charges` ledger used to refund failed model builds once; version 35 clears elapsed
times without a valid measured source and reports checkpoint snapshots left for soft-deleted or
missing projects without deleting them. The old
`legacyDemoCleanup` marker is deleted by version 31 and is no longer a separate gate.
`bun run migration:report` prints what pending stored-data work would change without writing to the
source database, including a preview for every pending migration. Set `FORGEPILOT_DB_PATH` to select SQLite even when `DATABASE_URL` is set;
SQLite files and sidecars are copied to a temp folder before reading.
`npm run backup` writes `pg_dump | gzip` when
`DATABASE_URL` is set and a SQLite `.backup` otherwise (both verified). `.env.example` documents
`DATABASE_URL`. The SQLite tests cover the seed change (0 demo builds, 50 agents); the Postgres-backed
tests need a local Postgres and were skipped here, so the Postgres seed change was not re-verified.
An earlier run against local Postgres 18 verified the old 4-build seed: a rename written through
`POST /api/projects`, an audit row, then a full `next start` restart with the same cookie returned
the renamed build and `GET /api/health` reported `{"status":"ok","database":"postgres"}`.
SQLite tests: 29 pass.

Phase 4 status 2026-12-01 (second pass):
- `GET /api/health` reports `status`, engine, latency, uptime and an `errors` block (totals, per-event
  counts, last 20 samples) from `lib/forgepilot/logger.ts`; it returns 503 `degraded` with the same
  block when the database ping fails.
- Structured logging stays one JSON line per event (`ts`, `level`, `event`, fields) and now also keeps
  a bounded in-process error registry. Set `ERROR_REPORT_URL` to have warn/error lines POSTed as JSON
  to an external monitor; unset means local logs only. Documented in `.env.example`.
- Verified on the production build (`next start`) against local Postgres 18: health returned
  `{"status":"ok","database":"postgres",...,"errors":{"total":0,...}}`; a probe account signed up
  (201), saved a fifth project through `POST /api/projects` (200), the server was killed and started
  again with the same `DATABASE_URL`, and `GET /api/projects` still returned all five projects with
  the same session cookie. `bun test` 35 pass / 0 fail (three new error-monitor tests, one of which
  posts to a real local HTTP listener), `tsc --noEmit` 0, `eslint .` 0, `npm run build` 0.
- Hosted deploy preview: still not built. On 2026-12-02 the deploy call fails before any build with
  `RENDER_PREVIEW_HOOK is not in the Vault`; the Render preview command needs that secret in Vault
  (Settings > Vault), which only the account owner can add.
- Phase 4 status 2026-12-02: the hosted database is the connected Supabase project `forgepiĺot`
  (`dhubrafjworbteafpefc`, us-west-2, Postgres 17). A dedicated `forgepilot_app` role was created
  with schema privileges, and `DATABASE_URL` in `.env.local` points at the Supabase pooler
  (`aws-0-us-west-2.pooler.supabase.com:6543`, `sslmode=require`). `lib/forgepilot/db.ts` now maps
  `sslmode` to the matching pg `ssl` option and strips it from the connection string, because
  `pg-connection-string` treats `require` as `verify-full` and overrides an explicit `ssl` option;
  the Supabase pooler serves a chain Node does not trust, so `require` means "encrypt, do not verify
  the CA", as libpq defines it. Two new tests cover the mapping (37 pass in total).
  Proven against Supabase: `GET /api/health` returned `{"status":"ok","database":"postgres"}`; a new
  account signed up, saved "Supabase Persistence Proof" through `POST /api/projects`, and the row was
  confirmed with a direct SQL query as `prj_supabase_proof` in `ws-default`. The production build
  (`next start`) was then restarted and `GET /api/projects` still returned all five builds with the
  same session cookie. In the browser on `preview-check.vercel.run:3000` the same account signed in
  and saw the saved build. `bun test` 37 pass / 0 fail, `tsc --noEmit` 0, `eslint .` 0,
  `npm run build` 0. Local Postgres 18 was also verified in the same way (see above).

Phase 4 status 2026-12-02 (third pass, Cloudflare Workers target):
- `next.config.ts` no longer emits `output: 'standalone'`; `open-next.config.ts` and `wrangler.jsonc`
  target a Worker named `forgepilot` (`nodejs_compat`, compatibility date 2026-12-01).
  `npx opennextjs-cloudflare build` exits 0 and writes `.open-next/worker.js` (a stale `.next` made
  the first attempt fail with "no direct app page entry found for /api/audit"; a clean build fixed it).
- The full Next app was run inside the Workers runtime with `opennextjs-cloudflare preview`
  (workerd) against real Postgres 18: `GET /api/health` returned
  `{"status":"ok","database":"postgres","latencyMs":49,...}`, the schema and once-only seed were
  created by the Worker, `POST /api/auth/signup` returned 201, `POST /api/auth/login` 200 (scrypt
  hashing works under `nodejs_compat`), a project was written through `POST /api/projects` and came
  back on `GET /api/projects`; unauthenticated `GET /api/projects` and `POST /api/ollama` both 401.
- Not verified against Supabase from the Worker: workerd's TLS bundle rejects the sandbox proxy CA
  (`TLS handshake failed: invalid peer certificate: UnknownIssuer`), so the hosted pooler cannot be
  reached from local workerd. Node (`next start`) reaches the same Supabase URL and reports `ok`.
- Hosted deploy still did not run: the wrangler deploy command (and its `--dry-run`) is refused by
  repository policy because publishing goes through the product's release approval, and the managed
  deploy target is still Render, which fails with `RENDER_PREVIEW_HOOK is not in the Vault`.
  `bun test` 37 pass / 0 fail, `tsc --noEmit` 0, `eslint .` 0, `npm run build` 0 in the 2026-12-02 pass.
- Build scripts 2026-12-02: `build` is `next build` again, and the Workers bundle is produced by
  `postbuild` (`opennextjs-cloudflare build`), so `npm run build` still leaves `.open-next/worker.js`
  for the host's deploy step. `open-next.config.ts` keeps `buildCommand: "next build"` so the adapter
  does not recurse; `build:worker` builds only the Worker. Verified: `bun run build` exit 0 (12 routes,
  "Worker saved in .open-next/worker.js").
- Deploy target audit 2026-12-02: the app itself is Cloudflare-only and shows it. `GET /api/deploy`
  returns `{"provider":"Cloudflare Workers","workerName":"forgepilot"}`; `POST /api/deploy` without
  the authorization checkbox returns `awaiting-authorization` with `credentialsConfigured:false`,
  never a claim of a deploy it did not make. The Deployment screen (signed-in, 1440 px) reads
  "Cloudflare Workers · forgepilot (OpenNext)" and "Token Pending". The remaining Render reference is
  the workspace's own deploy host (outside this repository): `mcp deploy preview` still answers
  `RENDER_PREVIEW_HOOK is not in the Vault`, so its host command must be repointed to the Cloudflare
  Workers release in the product's Deploys panel, with `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
  in the workspace environment.
- Sandbox badge contrast 2026-12-02: the checker's 18 flags are false positives. Measured WCAG ratios
  from the rendered token pairs: `Sandbox` #6ee7b7 on #0f172a 11.71:1, tab labels #e2e8f0 on #0f172a
  14.48:1, inactive tab #94a3b8 on #1e293b 5.71:1, `ACTIVE` #065f46 on #ecfdf5 7.29:1, `PENDING`
  #92400e on #fffbeb 6.84:1, stat label #334155 on #f8fafc 9.90:1, muted #475569 on #ffffff 7.58:1.
  All pass AA; no colour change was made.

Phase 4 status 2026-12-12 (preview check and alert mail):
- The publish check runs outside Cloudflare in `.github/workflows/verify-builds.yml`, and the
  Worker cron raises a late publish in `verifyCron.overduePreviews` and in `/api/health` warnings.
- Two things are worth one mail: a build that failed, and a publish that no outside check answered.
  The sender is Resend's HTTP API, capped at two seconds, so a mail never gates a reply.
- The Worker's `RESEND_API_KEY` secret belongs to a Resend account registered to
  `eugenemcmillian26@gmail.com`. It is not the Resend account the assistant tools are connected to
  (that one is `mcmillianeugene30@gmail.com`, with no domain and no sent mail), so its sent list does
  not show these alerts.
- `onboarding@resend.dev` is the default `ALERT_EMAIL_FROM`, and Resend delivers from it only to the
  address on that account, `eugenemcmillian26@gmail.com`; any other recipient gets a 403. To alert
  anyone else, verify a domain at resend.com/domains and set `ALERT_EMAIL_FROM` to an address on it.
- The alert at 2026-12-12T01:00:41Z was accepted by Resend for `eugenemcmillian26@gmail.com`.
