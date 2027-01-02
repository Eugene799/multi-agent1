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
- Pull request branches run Cloudflare Worker Previews (`npx wrangler preview`). The empty
  `previews` block in `wrangler.jsonc` lets that command pass; without it every PR branch build
  fails. Previews get no production vars, secrets, cron triggers or service bindings; assets and
  compatibility settings stay at the top level. No preview host is enabled, so the build
  succeeds without a public Preview URL.
- Local Workers runtime: `npx opennextjs-cloudflare preview --port 8787`, secrets read from
  `.dev.vars` (`DATABASE_URL`, `OLLAMA_API_KEY`, `CLOUDFLARE_API_TOKEN`). Run it against a local
  Postgres (`sslmode=disable`): workerd does not accept the sandbox proxy CA, so the hosted
  Supabase pooler fails locally with "invalid peer certificate: UnknownIssuer" even though Node
  reaches it fine.
- Production secrets on the Worker: `wrangler secret put DATABASE_URL`, `OLLAMA_API_KEY`,
  `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `RESEND_WEBHOOK_SECRET`.
- `GITHUB_ACTIONS_TOKEN` (cron workflow dispatch and `/api/health` outside-check read) is a
  fine-grained GitHub token owned by `Eugene799` with access to `Eugene799/multi-agent1` only
  and repository permission **Actions: Read and write**; pick a long expiration. To rotate it,
  replace it in Freebuff under **Settings → Project settings → Secrets** and set the same value
  on the Worker with `npx wrangler secret put GITHUB_ACTIONS_TOKEN --name multi-agent1`. Then
  check that `/api/health` shows `outsideCheckReason: null` and `verifyCron.outcome: "sent"`
  after the next 15-minute cron. An expired or revoked token sets `verifyCron.reason` to
  `GitHub answered 401 — Bad credentials` and `outsideCheckReason` to
  `GitHub answered 401, so the last outside check was not read.`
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

- `lib/forgepilot/plans.ts` is the plan and credit catalog: Basic ($5 / month, 5 build
  credits each month, 3 live previews), Plus ($15 / month, 15 and 6), Starter ($29 / month, 29
  and 10) and Pro ($99 / month, 99 and 20). One-time credit packs add 10 credits for $5, 50
  credits for $20 or 150 credits for $45. There is no free plan: a workspace with no active
  paid plan (`free` internally) gets 0 credits and 0 live previews. Each model-backed app
  build costs one credit.
- `lib/forgepilot/credits.ts` owns `workspace_credits` (one row per workspace and Stripe mode:
  `plan_credits`, `pack_credits`, `period_end`) and `credit_purchases` (one row per credited
  Checkout Session, with its PaymentIntent id and cumulative `revoked_credits`). `/api/build` requires an active paid plan, then spends one credit in a
  transaction with a row lock (`FOR UPDATE` on Postgres), monthly credits first and pack
  credits second. No credits returns 402 `credits_exhausted`. Subscription webhooks and
  `invoice.paid` set the monthly allowance on a new subscription, plan change, new billing
  period or legacy row (handling both old and new `invoice.paid` shapes), keep spent credits on same-period updates, clear plan credits when
  the plan ends and never touch pack credits. `POST /api/deploy` caps preview Workers at the plan `livePreviews` and refuses
  publishing when the plan allows none (`FORGEPILOT_PREVIEW_LIMIT` still overrides it for a
  paid plan, but cannot bypass the test-mode block or the no-plan rule).
- Credit packs use one-time Stripe Checkout (`mode=payment`) at
  `POST /api/billing/credits/checkout`, which needs an active paid plan in the current Stripe
  mode. The return URL uses `billing=credits_success` and `POST /api/billing/sync` confirms it
  if the webhook is late. The webhook and sync credit a paid session once per Checkout
  Session; an unpaid `checkout.session.completed` waits for
  `checkout.session.async_payment_succeeded`, duplicates add nothing, and a session from the
  other Stripe mode is ignored. `charge.refunded` and the dispute events
  (`charge.dispute.created`, `updated`, `closed`, `funds_withdrawn`, `funds_reinstated`)
  find the purchase by PaymentIntent (or a Stripe Checkout Session lookup for older rows and
  events that arrive before fulfillment) and adjust the revoked pack credits proportionally to
  the refunded or disputed amount. Inquiry warnings keep credits; open and lost disputes keep
  them revoked; won or reinstated disputes restore what was actually removed, while refunds
  stay revoked. Dispute rows keep the newest event time and terminal state so stale deliveries
  cannot change them, and a late fulfillment adds nothing.
- `lib/forgepilot/billing.ts` holds the Stripe REST integration (no SDK: fetch plus HMAC
  webhook verification), the `workspace_billing` entitlement row per workspace and the
  `billing_events` idempotency table. Entitlement uses the stored plan only while the Stripe
  status is `active`, `trialing` or `past_due` and the stored `stripe_livemode` matches the
  current key mode (live subscriptions with a live key, test subscriptions only with a test
  key); older rows with no mode and every other status fall back to no plan. An active live
  row is never overwritten by a test-mode event (reason `other_mode`), and Checkout under a
  test key refuses a workspace with a live row (`live_subscription_exists`).
- A Stripe test key is blocked outside local development (localhost or a non-production bind
  address): the live site refuses
  Checkout (plans and credit packs), plan changes, checkout sync, the billing portal and
  webhook processing with code `test_mode_blocked`, and `getEffectivePlan` returns no plan when the route passes
  `testModeBlocked`. A test-card plan therefore never grants paid limits on the live site or
  after switching to a live key.
- Webhook changes apply in one transaction with the row locked and are monotonic: an event
  created before `workspace_billing.last_event_created` is ignored, and events for a different
  subscription never replace the stored one unless a no-plan workspace gets a new paid
  subscription. Checkout first reads the Stripe Price and refuses a price that is not an active
  monthly USD price for the amount shown ($5 Basic, $15 Plus, $29 Starter, $99 Pro).
- Routes: `GET /api/billing/status` (signed in; includes plan credits, pack credits and pack
  prices), `POST /api/billing/checkout`, `POST /api/billing/credits/checkout`,
  `POST /api/billing/change-plan` and `POST /api/billing/portal` (owner only),
  `POST /api/billing/sync` (owner only; confirms a returned Checkout Session directly with
  Stripe if the webhook is late) and `POST /api/billing/webhook` (Stripe signature checked
  with `STRIPE_WEBHOOK_SECRET`).
- `POST /api/billing/change-plan` switches an active paid workspace to another paid plan on
  its current Stripe subscription. Upgrades change the item price with
  `proration_behavior=always_invoice` and `payment_behavior=error_if_incomplete`, so the plan
  changes only after the prorated charge succeeds. Downgrades use `create_prorations`, which
  credits the unused time on the next invoice. Both prices are checked against the plan amount
  first, as at checkout. A switch also clears a cancellation scheduled for period end; the
  Account page shows the charge or credit terms and asks for confirmation before the request
  is sent.
- Worker secrets: `STRIPE_SECRET_KEY`, `STRIPE_PRICE_BASIC`, `STRIPE_PRICE_PLUS`,
  `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_CREDITS_10`,
  `STRIPE_PRICE_CREDITS_50`, `STRIPE_PRICE_CREDITS_150`, `STRIPE_WEBHOOK_SECRET`. Missing
  settings leave the related purchase off (missing pack prices do not turn off paid plan
  checkout); the Account page shows which settings are missing and never shows secret values.
- Stripe setup: `bun run billing:setup` (`scripts/setup-stripe-billing.ts` with
  `lib/forgepilot/stripe-setup.ts`) reads `STRIPE_SECRET_KEY`, then finds or creates the
  ForgePilot Basic ($5), Plus ($15), Starter ($29) and Pro ($99) products with recurring
  monthly USD prices and the 10-credit ($5), 50-credit ($20) and 150-credit ($45) products
  with one-time USD prices, creates a fresh webhook endpoint at
  `https://network-x-ai.win/api/billing/webhook` with the twelve events (Checkout completion
  and async payment success, subscription create/update/delete, `invoice.paid`,
  `charge.refunded`, and the five dispute events created/updated/closed/funds_withdrawn/
  funds_reinstated) to get its signing secret, and creates or updates
  the default Customer Portal configuration (card update,
  invoice history, cancel, and plan switching; credit packs stay outside the portal). It
  uploads those nine values as Worker secrets through the Cloudflare API using
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and only after that removes the previous
  endpoints for the same URL, so a failed upload leaves the old endpoint working. A live key
  needs `allowLive` (`--live` in the script); `--skip-worker-secrets` skips the upload;
  `--webhook-url` and `--worker` override the defaults. It never prints a key or signing
  secret. The Account page's **Billing & plans** section hosts upgrade, plan switching, credit
  packs and Manage billing.
