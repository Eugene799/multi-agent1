import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject, VerificationCheckResult } from './types';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
// The gate must close before credentials are consulted, so no cloud call is
// expected. Blank the tokens anyway to keep a regression from reaching the
// network when the gate unexpectedly opens.
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CF_API_TOKEN;

const { POST } = await import('@/app/api/deploy/route');
const {
  LEGACY_WORKSPACE_ID,
  getProjectById,
  writePlatformState,
} = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./engine');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

function withCheckStatus(
  project: BuildProject,
  status: VerificationCheckResult['status']
): BuildProject {
  return {
    ...project,
    checks: project.checks.map((check) => ({ ...check, status })),
  };
}

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-deploy-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('POST /api/deploy refuses saved failing checks even when the body claims they passed', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  assert.ok(seed.checks.length > 0, 'seed project should carry verification checks');

  const savedFailing = withCheckStatus(seed, 'failed');
  const claimedPassing = withCheckStatus(savedFailing, 'passed');

  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [savedFailing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const response = await POST(
    new Request('http://localhost/api/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: claimedPassing,
        userAuthorized: true,
      }),
    })
  );

  assert.equal(response.status, 409, 'saved failing checks must close the gate');
  const body = (await response.json()) as {
    deployed?: boolean;
    error?: string;
    code?: string;
    blockingChecks?: Array<{ id?: string }>;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'verification_checks_failed');
  assert.equal(
    body.blockingChecks?.length,
    savedFailing.checks.length,
    'every saved failing check should be reported as blocking'
  );
  for (const check of savedFailing.checks) {
    assert.ok(
      body.blockingChecks?.some((blocking) => blocking.id === check.id),
      `expected saved check ${check.id} to block promotion`
    );
  }

  const stored = await getProjectById(savedFailing.id);
  assert.ok(stored, 'saved project should still exist');
  assert.ok(
    stored.checks.every((check) => check.status === 'failed'),
    'the posted passing checks must not overwrite the saved state'
  );
});

test('POST /api/deploy uses saved passing checks even when the body claims failures', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  assert.ok(seed.checks.length > 0, 'seed project should carry verification checks');

  const savedPassing = withCheckStatus(seed, 'passed');
  const claimedFailing = withCheckStatus(savedPassing, 'failed');

  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [savedPassing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const response = await POST(
    new Request('http://localhost/api/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: claimedFailing,
        userAuthorized: true,
      }),
    })
  );

  assert.equal(response.status, 200, 'saved passing checks must open the gate');
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string };
  };
  assert.equal(body.deployed, false);
  assert.equal(
    body.record?.status,
    'blocked-missing-credentials',
    'the request proceeds past the gate instead of trusting the posted failures'
  );

  const stored = await getProjectById(savedPassing.id);
  assert.ok(stored, 'saved project should still exist');
  assert.ok(
    stored.checks.every((check) => check.status === 'passed'),
    'the posted failing checks must not overwrite the saved state'
  );
});
