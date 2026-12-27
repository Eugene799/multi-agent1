# Full-stack E2E run note

`scripts/full-stack-e2e.ts` drives the built app over HTTP and checks the whole
stack: health, auth, workspace state, audit, the deploy promotion gate, the
Ollama contract, and authenticated agent-swarm request validation.

## Run it

Build once, then start the app on a scratch SQLite database (never production
Postgres — leave `DATABASE_URL` empty and keep `FORGEPILOT_DB_PATH` under the OS
temp directory, which is what `/api/health` reports as `sqliteScratch: true`):

```bash
npx next build

FORGEPILOT_DB_PATH=/tmp/full-stack-e2e.db DATABASE_URL= \
  CLOUDFLARE_API_TOKEN= CF_API_TOKEN= \
  STRIPE_SECRET_KEY="$LOCAL_TEST_STRIPE_KEY" npx next start -p 3311

FORGEPILOT_DB_PATH=/tmp/full-stack-e2e.db E2E_BASE=http://127.0.0.1:3311 \
  npx --yes bun@1.4.4 run scripts/full-stack-e2e.ts
```

Put a local test-mode Stripe key in `LOCAL_TEST_STRIPE_KEY` for that shell only;
never commit it. It enables local test-mode billing so the script can seed an
active plan and credits in the scratch SQLite file after verifying the
free-workspace gates. When the server has no `OLLAMA_API_KEY`, `/api/e2e-build`
must fail with `503 model_unavailable` and refund the credit; with a real key it
must finish all five stages and keep the one-credit charge.

Stop the server afterwards (kill the process group if it was started with
`setsid`). The script creates its own project through the engine and saves it
into the signed-up workspace, so it does not depend on seeded project data.

Signup stays signed out until the email address is verified. Because email
delivery is external, the script marks the new account verified directly in the
scratch SQLite file named by `FORGEPILOT_DB_PATH`, then signs in over HTTP.

Before the signup write, the script stops unless `/api/health` reports
`database: "sqlite"`, `databaseUrlConfigured: false` and
`sqliteScratch: true`. A `data/forgepilot.db` path (inside the project), a
`DATABASE_URL` Postgres store, or any other database exits 1 with
"No writes were made."

## Gate coverage

- Saved failing checks plus a body that claims they passed → `409`
  `verification_checks_failed` with blocking checks.
- Saved passing checks on a verified, paid workspace plus a body that claims
  failures → `503 composio_not_configured` with a saved
  `blocked-missing-credentials` record (the saved state wins). On a free
  workspace the same request returns `402 plan_required`.
- Signed-out `/api/e2e-build` and `/api/labs` → `401`; free-workspace
  `/api/e2e-build` → `402 plan_required`; labs empty requests → `400
  invalid_request`; labs ingest of private/loopback URLs → `400 invalid_url`.
- Missing id → `400`, unknown id → `404`, unconfirmed authorization →
  `awaiting-authorization`.

The companion unit tests live in `lib/forgepilot/deploy-route.test.ts` and cover
the same two gate directions against the route handler directly.
