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
  CLOUDFLARE_API_TOKEN= CF_API_TOKEN= npx next start -p 3311

FORGEPILOT_DB_PATH=/tmp/full-stack-e2e.db E2E_BASE=http://127.0.0.1:3311 \
  npx --yes bun@1.4.4 run scripts/full-stack-e2e.ts
```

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
- Saved passing checks plus a body that claims failures → `200`
  `blocked-missing-credentials` (the saved state wins).
- Missing id → `400`, unknown id → `404`, unconfirmed authorization →
  `awaiting-authorization`.

The companion unit tests live in `lib/forgepilot/deploy-route.test.ts` and cover
the same two gate directions against the route handler directly.
