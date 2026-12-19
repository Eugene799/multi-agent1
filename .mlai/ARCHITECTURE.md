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

## Accounts and team

- Schema version 15 adds `users.active_workspace_id`, two-factor columns on `users`,
  `two_factor_recovery_codes`, `two_factor_challenges` and `team_invites`. A session resolves
  its workspace through the active membership (`users.active_workspace_id` when the account is
  a member there, otherwise the oldest membership), so one login can belong to several
  workspaces.
- Two-step sign-in (`lib/forgepilot/two-factor.ts`, `lib/forgepilot/account-security.ts`) uses
  TOTP (SHA-1, 6 digits, 30 s period, one step of clock drift) with an authenticator app. The
  shared secret is created pending and only becomes active after the first code works; the
  secret is never returned again after setup. Enabling returns 10 single-use recovery codes
  once; only their keyed SHA-256 hashes are stored. Login with the right password for an
  account with two-step on returns `twoFactorRequired` and a 10-minute challenge token instead
  of a session cookie; `POST /api/auth/login/2fa` accepts a code or a recovery code, stops after
  5 wrong tries, works once, and refuses an authenticator code at or before the last used
  30-second step. A password reset keeps two-step on. Turning two-step off needs the account
  password again. Routes: `GET /api/account/two-factor`, `POST /api/account/two-factor/setup`,
  `/enable`, `/disable` (signed in).
- Team invites (`lib/forgepilot/team.ts`, `lib/forgepilot/team-email.ts`) let a workspace owner
  or admin invite an email as `admin`, `member` or `viewer`. Only the token hash is stored;
  invites expire after 7 days, a new invite for the same address replaces the pending one, and
  an email that already belongs to a member is refused. The invite reply carries the link as
  well as mailing it, so it still works when Resend is not set up. The email must match the
  signed-in account to accept; accepting adds the membership, consumes the invite in the same
  transaction and makes that workspace active. Signup started from an invite keeps
  `invite_token` in the verification link so the user returns to the invite. Routes:
  `GET /api/team`, `POST /api/team/invites`, `POST /api/team/invites/revoke`,
  `GET /api/team/invites/lookup?token=...` (address, role and workspace only),
  `POST /api/team/invites/accept`, and `POST /api/team/workspace` to switch the active
  workspace. Account audit entries: `security.two_factor_enabled`,
  `security.two_factor_disabled`, `account.two_factor_verified`, `team.invite_created`,
  `team.invite_revoked`, `team.invite_accepted`.
- Account page sections: **Billing & plans**, **Two-step sign-in** and **Team** (members,
  pending invites, invite form and link, workspace switcher when the account belongs to more
  than one workspace).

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

## Billing

- `lib/forgepilot/plans.ts` is the plan catalog: Free ($0, 5 builds per hour, 3 live
  previews), Starter ($29 / month, 50 builds per hour, 10 live previews), Pro ($99 /
  month, 200 builds per hour, 20 live previews). The rolling build window is one hour.
- `/api/build` reserves quota with the workspace's plan `buildsPerHour`; `POST /api/deploy`
  caps preview Workers at the plan `livePreviews` (`FORGEPILOT_PREVIEW_LIMIT` still overrides
  it for operations and tests).
- `lib/forgepilot/billing.ts` holds the Stripe REST integration (no SDK: fetch plus HMAC
  webhook verification), the `workspace_billing` entitlement row per workspace and the
  `billing_events` idempotency table. Entitlement uses the stored plan only while the Stripe
  status is `active`, `trialing` or `past_due`; every other status falls back to Free.
- Webhook changes apply in one transaction with the row locked and are monotonic: an event
  created before `workspace_billing.last_event_created` is ignored, and events for a different
  subscription never replace the stored one unless a free workspace gets a new paid
  subscription. Checkout first reads the Stripe Price and refuses a price that is not an active
  monthly USD price for the amount shown ($29 Starter, $99 Pro).
- Routes: `GET /api/billing/status` (signed in), `POST /api/billing/checkout`,
  `POST /api/billing/change-plan` and `POST /api/billing/portal` (owner only),
  `POST /api/billing/sync` (owner only; confirms a returned Checkout Session directly with
  Stripe if the webhook is late) and `POST /api/billing/webhook` (Stripe signature checked
  with `STRIPE_WEBHOOK_SECRET`).
- `POST /api/billing/change-plan` switches an active Starter or Pro workspace on its current
  Stripe subscription. Upgrades change the item price with `proration_behavior=always_invoice`
  and `payment_behavior=error_if_incomplete`, so the plan changes only after the prorated
  charge succeeds. Downgrades use `create_prorations`, which credits the unused time on the
  next invoice. Both prices are checked against the plan amount first, as at checkout. A
  switch also clears a cancellation scheduled for period end; the Account page shows the
  charge or credit terms and asks for confirmation before the request is sent.
- Worker secrets: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_PRO`,
  `STRIPE_WEBHOOK_SECRET`. Missing settings leave paid plans off; the Account page shows which
  settings are missing and never shows secret values.
- Stripe setup: `bun run billing:setup` (`scripts/setup-stripe-billing.ts` with
  `lib/forgepilot/stripe-setup.ts`) reads `STRIPE_SECRET_KEY`, then finds or creates the
  ForgePilot Starter ($29) and Pro ($99) products and recurring monthly USD prices, creates a
  fresh webhook endpoint at `https://network-x-ai.win/api/billing/webhook` with the four
  events to get its signing secret, and creates or updates the default Customer Portal
  configuration (card update, invoice history, cancel, and Starter/Pro switching). It uploads
  those four values as Worker secrets through the Cloudflare API using
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and only after that removes the previous
  endpoints for the same URL, so a failed upload leaves the old endpoint working. A live key
  needs `allowLive` (`--live` in the script); `--skip-worker-secrets` skips the upload;
  `--webhook-url` and `--worker` override the defaults. It never prints a key or signing
  secret. The Account page's **Billing & plans** section hosts upgrade, plan switching and
  Manage billing.
