/**
 * Live smoke test for a model-generated full-stack build.
 *
 * It asks the configured model for a small reading-list app with a seeded SQL
 * migration, a page that fetches /api/items, and a form that posts a row. It
 * then publishes that build to Cloudflare with a temporary published database
 * schema, runs the page in Cloudflare Browser Run, and verifies:
 *   1. the published page calls its API,
 *   2. it reads the seeded rows,
 *   3. it writes one row through its form,
 *   4. a fresh request after reload reads that row back.
 *
 * Usage:
 *   bun run smoke:live
 *   bun scripts/live-smoke.ts [--keep] [--model <name>]
 *
 * Required environment (Bun loads .env.local automatically):
 *   OLLAMA_API_KEY, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, DATABASE_URL
 *
 * DATABASE_URL must reach the same Postgres database as the deployed platform
 * Worker's DATABASE_URL, and FORGEPILOT_PUBLISH_DB_SECRET must match it if the
 * platform Worker sets that variable. The platform Worker must be deployed.
 */
import { INITIAL_AGENTS } from '../lib/forgepilot/config';
import {
  deleteBuildPreview,
  previewWorkerName,
  publishBuildPreview,
} from '../lib/forgepilot/deploy-publish';
import { resolveCloudflareCredentials } from '../lib/forgepilot/deploy-credentials';
import { collectSqlMigrations } from '../lib/forgepilot/full-stack-check';
import {
  liveSmokeChecks,
  liveSmokeProbeCode,
  type LiveSmokeCheck,
  type LiveSmokeEvidence,
} from '../lib/forgepilot/live-smoke';
import { createBuildProjectWithModel } from '../lib/forgepilot/model-build';
import { runBrowserScript } from '../lib/forgepilot/preview-render';
import { dropPublishedSchema } from '../lib/forgepilot/published-db';

const SMOKE_PROMPT = [
  'Build a small reading list app called "Reading List Live Smoke".',
  'Use a SQL migration file at schema.sql that creates a table reading_items with columns id serial primary key, title text not null, author text not null, and created_at timestamptz default now(), and seeds exactly two rows: The Pragmatic Programmer by Andrew Hunt, and Clean Code by Robert C. Martin.',
  'src/app/page.tsx must start with "use client", load the list by calling fetch("/api/items") in useEffect, show each title and author, and include a form with two text inputs whose placeholders are exactly "Title" and "Author" and a submit button labelled "Add". Submitting the form must POST /api/items with JSON { "title": "...", "author": "..." }, then reload the list from GET /api/items.',
  'src/app/api/items/route.ts must provide GET (return a JSON array of all rows with id, title, author, ordered newest first) and POST (validate non-empty title and author, insert with parameterized SQL, return the created row as JSON with HTTP 201). Use PostgreSQL through pg and process.env.DATABASE_URL. Never store rows in a module-level array.',
].join('\n');

interface Args {
  keep: boolean;
  model?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { keep: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--keep') args.keep = true;
    else if (value === '--model') {
      args.model = argv[index + 1]?.trim();
      index += 1;
    }
  }
  return args;
}

function printChecks(checks: LiveSmokeCheck[]): boolean {
  let failed = false;
  for (const check of checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name} — ${check.detail}`);
    if (!check.ok) failed = true;
  }
  return !failed;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cloudflare = resolveCloudflareCredentials();
  if (!cloudflare.configured || !cloudflare.accountId) {
    throw new Error(
      'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required to publish the smoke build.'
    );
  }
  if (!(process.env.DATABASE_URL ?? '').trim()) {
    throw new Error(
      'DATABASE_URL is required so the published schema can be migrated and cleaned up.'
    );
  }
  if (!(process.env.OLLAMA_API_KEY ?? '').trim()) {
    throw new Error('OLLAMA_API_KEY is required for a model-generated build.');
  }

  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const projectId = `proj-live-smoke-${runId}`;
  const title = `Live smoke ${runId}`;
  const project = await createBuildProjectWithModel(
    {
      id: projectId,
      name: 'Reading List Live Smoke',
      prompt: SMOKE_PROMPT,
      projectType: 'fullstack-web-app',
      profile: 'quick',
      concurrencyLimit: 6,
      agentsCatalog: INITIAL_AGENTS,
    },
    args.model ? { model: args.model } : undefined
  );

  if (project.generationSource !== 'model') {
    throw new Error(
      `The build fell back to the deterministic template instead of the model: ${
        project.generationNote ?? 'no model reply'
      }`
    );
  }
  console.log(
    `model build: ${project.id} — ${project.files.length} files via ${project.generationModel ?? 'model'}`
  );

  const migrations = collectSqlMigrations(project.files);
  const seedMigration = migrations.find((migration) => /\bINSERT\s+INTO\b/i.test(migration.sql));
  if (!seedMigration) {
    throw new Error(
      `The model build has no SQL migration with seeded INSERT rows (${migrations.map((entry) => entry.path).join(', ') || 'no .sql files'}).`
    );
  }
  if (!project.files.some((file) => file.path === 'src/app/api/items/route.ts')) {
    throw new Error('The model build has no src/app/api/items/route.ts API route.');
  }
  console.log(`seed migration: ${seedMigration.path}`);

  const credentials = { token: cloudflare.token, accountId: cloudflare.accountId };
  let published = false;
  let failed = false;
  try {
    const preview = await publishBuildPreview(project, credentials);
    if (!preview.published || !preview.url) {
      throw new Error(`The smoke build did not publish: ${preview.detail}`);
    }
    published = true;
    const previewUrl = preview.url;
    console.log(`published: ${previewUrl}`);
    if (preview.apiDetail) console.log(preview.apiDetail.trim());

    const run = await runBrowserScript(
      liveSmokeProbeCode(previewUrl, title),
      credentials
    );
    if (!run.ok) {
      throw new Error(`Cloudflare Browser Run did not complete: ${run.reason}`);
    }
    const evidence = run.result as LiveSmokeEvidence;
    failed = !printChecks(liveSmokeChecks(evidence, title));
  } finally {
    if (!args.keep) {
      const deleted = await deleteBuildPreview(previewWorkerName(project.id), credentials).catch(
        (error: unknown) => ({
          deleted: false,
          detail: error instanceof Error ? error.message : String(error),
        })
      );
      if (published && !deleted.deleted) {
        console.log(`cleanup: Worker cleanup failed: ${deleted.detail}.`);
        failed = true;
      }
      const dropped = await dropPublishedSchema(project.id).catch((error: unknown) => ({
        dropped: false,
        detail: error instanceof Error ? error.message : String(error),
      }));
      if (!dropped.dropped) {
        console.log(
          `cleanup: Database cleanup failed: ${
            'detail' in dropped ? dropped.detail : 'schema was not dropped'
          }.`
        );
        failed = true;
      }
    } else {
      console.log(`kept preview Worker and schema for ${project.id}`);
    }
  }

  if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
