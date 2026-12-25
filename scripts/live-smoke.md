# Live model smoke test

`scripts/live-smoke.ts` generates a small reading-list app with the configured
Ollama Cloud model, publishes it to its own Cloudflare Worker, and checks the
live published page in Cloudflare's browser. It is repeatable: each run uses a
new project id and removes its temporary Worker and published database schema
afterwards unless `--keep` is passed.

## Run it

```bash
bun run smoke:live
# or choose a model / keep the preview for inspection:
bun scripts/live-smoke.ts --model glm-5.3-flash
bun scripts/live-smoke.ts --keep
```

The script needs these environment values (Bun loads `.env.local`
automatically):

- `OLLAMA_API_KEY` for model generation. The run fails if the model is
  unavailable and the build falls back to the deterministic template.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the preview Worker and
  Cloudflare Browser Run.
- `DATABASE_URL` for the temporary published schema. It must point at the same
  Postgres database as the deployed platform Worker. If the Worker uses
  `FORGEPILOT_PUBLISH_DB_SECRET`, set the same value here. The platform Worker
  must be deployed so the published Worker's `PLATFORM` service binding answers
  its database requests.

## What it verifies

1. The model-generated page loads on Cloudflare and calls its own
   `/api/items` API.
2. The first API response contains at least two seeded rows from the build's
   SQL migration, and the page renders one of them.
3. The generated form writes one row through `POST /api/items`.
4. After a reload, a new `GET /api/items` request reads that row back and the
   page shows it.
5. The page has no browser errors.

The test prints one `PASS` or `FAIL` line per check and exits non-zero if any
check fails or cleanup fails. No secret values are printed.
