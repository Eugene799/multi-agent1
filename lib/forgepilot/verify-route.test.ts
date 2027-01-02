import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject } from './types';

let dbDir = '';
const TOKEN = 'verify-route-test-token';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { GET: queue } = await import('@/app/api/verify/route');
const { GET: readBuild, POST: saveResult } = await import('@/app/api/verify/[id]/route');
const { POST: saveState } = await import('@/app/api/projects/route');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { LEGACY_WORKSPACE_ID, readPlatformState, restoreProjectCheckpoint, writePlatformState } =
  await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { sandboxCheckRows, sandboxPendingLabel, sandboxRowsNote, withSandboxVerification } =
  await import('./sandbox-verify');
const { SANDBOX_DEPENDENCY_VERSIONS } = await import('./sandbox-manifest');
const {
  consumeBuildCredit,
  readCreditBalance,
  recordBuildCreditCharge,
  refundBuildCreditForFailedProject,
} = await import('./credits');
const { all, run } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

function request(url: string, init: RequestInit = {}, token = TOKEN): Request {
  return new Request(url, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

let saved: BuildProject[] = [];
let cookie = '';

/** A saved build that never got any files, like the older empty rows. */
async function saveEmptyProject(id: string): Promise<void> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  saved = [...saved.filter((entry) => entry.id !== id), { ...seed, id, name: `Empty ${id}`, files: [] }];
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: saved,
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
}

async function saveProject(
  id: string,
  updatedAt = '2026-01-01T00:00:00.000Z',
  overrides: Partial<BuildProject> = {}
): Promise<void> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project = { ...seed, id, name: `Verified ${id}`, updatedAt, ...overrides };
  // Every save writes the whole workspace, so keep the list here.
  saved = [...saved.filter((entry) => entry.id !== id), project];
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: saved,
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-verify-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  process.env.FORGEPILOT_VERIFY_TOKEN = TOKEN;
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'verify-route@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Verify Route',
  });
  assert.equal(
    user.workspaceId,
    LEGACY_WORKSPACE_ID,
    'the first account adopts the workspace these tests write into'
  );
  cookie = `${sessionCookieName()}=${await createSession(user.id)}`;
});

after(async () => {
  delete process.env.FORGEPILOT_VERIFY_TOKEN;
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('the queue needs the runner token', async () => {
  const response = await queue(request('http://localhost/api/verify', {}, 'wrong-token'));

  assert.equal(response.status, 401);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'unauthorized');
});

test('a missing server token says so instead of reading the queue', async () => {
  const saved = process.env.FORGEPILOT_VERIFY_TOKEN;
  delete process.env.FORGEPILOT_VERIFY_TOKEN;
  try {
    const response = await queue(request('http://localhost/api/verify'));
    assert.equal(response.status, 503);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, 'verify_token_missing');
  } finally {
    process.env.FORGEPILOT_VERIFY_TOKEN = saved;
  }
});

test('the queue lists a build that has no sandbox result yet', async () => {
  await saveProject('proj-verify-a');

  const response = await queue(request('http://localhost/api/verify?limit=10'));
  const body = (await response.json()) as { pending?: Array<{ id: string }> };

  assert.equal(response.status, 200);
  assert.ok(
    body.pending?.some((entry) => entry.id === 'proj-verify-a'),
    'the new build is in the queue'
  );
});

test('a build with no files is not in the queue', async () => {
  await saveEmptyProject('proj-verify-empty');

  const response = await queue(request('http://localhost/api/verify?limit=10'));
  const body = (await response.json()) as {
    pending?: Array<{ id: string }>;
    empty?: number;
  };

  assert.equal(
    body.pending?.some((entry) => entry.id === 'proj-verify-empty'),
    false,
    'nothing to run, so nothing to wait for'
  );
  assert.ok((body.empty ?? 0) >= 1, 'the count says how many builds have no files');
});

test('the runner can read one build and save its real results', async () => {
  const read = await readBuild(
    request('http://localhost/api/verify/proj-verify-a'),
    params('proj-verify-a')
  );
  assert.equal(read.status, 200);
  const build = (await read.json()) as { project?: { files?: unknown[] } };
  assert.ok((build.project?.files?.length ?? 0) > 0);

  const save = await saveResult(
    request('http://localhost/api/verify/proj-verify-a', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        install: { ok: true, durationMs: 800, output: 'Dependencies installed.' },
        tsc: {
          ok: false,
          durationMs: 1200,
          output: "src/app/page.tsx(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        },
        build: { ok: false, durationMs: 4000, output: "Module not found: Can't resolve 'pg'" },
        tests: { ok: true, durationMs: 450, output: 'All tests passed.' },
        fullStack: {
          migrations: { ok: false, durationMs: 12, output: 'PostgreSQL migration check failed: syntax error' },
          api: { ok: false, durationMs: 0, output: 'The app was not started because migrations failed.' },
        },
      }),
    }),
    params('proj-verify-a')
  );

  assert.equal(save.status, 200);
  const saved = (await save.json()) as { saved?: boolean; fingerprint?: string };
  assert.equal(saved.saved, true);
  assert.match(saved.fingerprint ?? '', /^[0-9a-f]{16}$/);

  const project = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === 'proj-verify-a'
  );
  const tsc = project?.checks.find((check) => check.id === 'typescript-validation');
  const buildRow = project?.checks.find((check) => check.id === 'production-build');
  const apiRow = project?.checks.find((check) => check.id === 'api-endpoint-checks');
  const databaseRow = project?.checks.find((check) => check.id === 'database-schema-checks');
  assert.equal(tsc?.status, 'failed');
  assert.match(tsc?.diagnostics ?? '', /TS2322/);
  assert.equal(buildRow?.status, 'failed');
  assert.equal(apiRow?.status, 'failed');
  assert.equal(databaseRow?.status, 'failed');
  assert.match(databaseRow?.diagnostics ?? '', /syntax error/);

  const again = await queue(request('http://localhost/api/verify'));
  const body = (await again.json()) as { pending?: Array<{ id: string }> };
  assert.equal(
    body.pending?.some((entry) => entry.id === 'proj-verify-a'),
    false,
    'a saved result clears the build from the queue'
  );
});

test('a saved result without the full-stack rows stays in the queue until they arrive', async () => {
  await saveProject('proj-verify-legacy');
  const project = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === 'proj-verify-legacy'
  );
  assert.ok(project);
  const legacy = withSandboxVerification(
    project,
    sandboxCheckRows({
      tsc: { ok: true, durationMs: 100, output: '' },
      build: { ok: true, durationMs: 100, output: '' },
    })
  );
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [...saved.filter((entry) => entry.id !== legacy.id), legacy],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const response = await queue(request('http://localhost/api/verify?limit=10'));
  const body = (await response.json()) as { pending?: Array<{ id: string }> };
  assert.ok(
    body.pending?.some((entry) => entry.id === 'proj-verify-legacy'),
    'an old tsc/build result does not skip the full-stack check'
  );

  const full = await saveResult(
    request('http://localhost/api/verify/proj-verify-legacy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tsc: { ok: true, durationMs: 100, output: '' },
        build: { ok: true, durationMs: 200, output: 'Compiled successfully' },
        fullStack: {
          migrations: { ok: true, durationMs: 20, output: '1 SQL migration file(s) applied; 1 table(s) present.' },
          api: { ok: true, durationMs: 400, output: 'Called GET /api/items against Postgres: HTTP 200.' },
        },
      }),
    }),
    params('proj-verify-legacy')
  );
  assert.equal(full.status, 200);
  const stored = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === 'proj-verify-legacy'
  );
  assert.equal(
    stored?.checks.find((check) => check.id === 'api-endpoint-checks')?.status,
    'passed'
  );
  assert.equal(
    stored?.checks.find((check) => check.id === 'database-schema-checks')?.status,
    'passed'
  );
});

test('a run takes the newest builds and leaves the rest for later', async () => {
  await saveProject('proj-verify-old', '2025-02-01T00:00:00.000Z');
  await saveProject('proj-verify-newest', '2030-11-01T00:00:00.000Z');

  const one = await queue(request('http://localhost/api/verify?limit=1'));
  const oneBody = (await one.json()) as {
    pending?: Array<{ id: string }>;
    limit?: number;
    remaining?: number;
  };

  assert.equal(oneBody.limit, 1);
  assert.deepEqual(
    oneBody.pending?.map((entry) => entry.id),
    ['proj-verify-newest'],
    'the newest build goes first'
  );
  assert.ok((oneBody.remaining ?? 0) > 0, 'the older builds wait for the next run');

  const many = await queue(request('http://localhost/api/verify?limit=99'));
  const manyBody = (await many.json()) as { limit?: number };
  assert.equal(manyBody.limit, 10, 'the limit has a ceiling');
});

test('a saved build with no result is marked while a run is requested', async () => {
  const realFetch = globalThis.fetch;
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_verify_route';
  let dispatched = 0;
  globalThis.fetch = (async () => {
    dispatched += 1;
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const pendingBuild = { ...seed, id: 'proj-verify-requested', updatedAt: '2031-01-01T00:00:00.000Z' };
  const response = await saveState(
    new Request('http://localhost/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        agents: INITIAL_AGENTS,
        projects: [...saved, pendingBuild],
        concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
        retentionDays: 90,
      }),
    })
  );
  const body = (await response.json()) as { verifyRequested?: boolean };
  globalThis.fetch = realFetch;
  delete process.env.GITHUB_ACTIONS_TOKEN;

  assert.equal(response.status, 200);
  assert.equal(body.verifyRequested, true, 'the save asked GitHub for a run');
  assert.equal(dispatched, 1);

  const stored = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === 'proj-verify-requested'
  );
  assert.ok(stored?.sandboxRunRequestedAt, 'the build remembers the request');
  assert.ok(sandboxPendingLabel(stored), 'the rows have a note to show');

  const cleared = withSandboxVerification(
    stored,
    sandboxCheckRows({
      tsc: { ok: true, durationMs: 100, output: '' },
      build: { ok: true, durationMs: 100, output: '' },
    })
  );
  assert.equal(sandboxPendingLabel(cleared), null, 'the note goes away with the result');
});

test('a refused dispatch leaves GitHub\'s reason on the build for the rows', async () => {
  const realFetch = globalThis.fetch;
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_verify_route';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), {
      status: 403,
    })) as unknown as typeof fetch;

  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const refusedBuild = {
    ...seed,
    id: 'proj-verify-refused',
    updatedAt: '2031-02-01T00:00:00.000Z',
  };
  const response = await saveState(
    new Request('http://localhost/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        agents: INITIAL_AGENTS,
        projects: [...saved, refusedBuild],
        concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
        retentionDays: 90,
      }),
    })
  );
  const body = (await response.json()) as { verifyRequested?: boolean };
  globalThis.fetch = realFetch;
  delete process.env.GITHUB_ACTIONS_TOKEN;

  assert.equal(response.status, 200);
  assert.equal(body.verifyRequested, false, 'no run started');

  const stored = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === 'proj-verify-refused'
  );
  assert.ok(stored, 'the build is saved');
  assert.match(stored.sandboxDispatchError ?? '', /403/);
  assert.match(stored.sandboxDispatchError ?? '', /Resource not accessible/);
  assert.equal(stored.sandboxRunRequestedAt, undefined, 'no run is pending');

  const note = sandboxRowsNote({ runnerToken: true, dispatchToken: true }, stored);
  assert.equal(note?.tone, 'blocked');
  assert.match(note?.text ?? '', /no run started/);
  assert.match(note?.text ?? '', /Resource not accessible by personal access token/);
});

test('a save stores the versions the sandbox installs, not the ones a plan named', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const unpinned = {
    ...seed,
    id: 'proj-verify-pinned',
    updatedAt: '2032-01-01T00:00:00.000Z',
    files: [
      ...seed.files.filter((file) => file.path !== 'package.json'),
      {
        path: 'package.json',
        content: JSON.stringify({ name: 'app', devDependencies: { typescript: '5.7.0' } }),
      },
    ],
  };

  const response = await saveState(
    new Request('http://localhost/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        agents: INITIAL_AGENTS,
        projects: [...saved, unpinned],
        concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
        retentionDays: 90,
      }),
    })
  );

  assert.equal(response.status, 200);

  const stored = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === 'proj-verify-pinned'
  );
  const manifest = JSON.parse(
    stored?.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  assert.equal(
    manifest.devDependencies?.typescript,
    SANDBOX_DEPENDENCY_VERSIONS.devDependencies.typescript,
    'a stored build never keeps a version npm cannot resolve'
  );
  assert.equal(
    manifest.dependencies?.next,
    SANDBOX_DEPENDENCY_VERSIONS.dependencies.next,
    'the packages the build needs are stored with it'
  );
});

test('a result without command fields is refused', async () => {
  const response = await saveResult(
    request('http://localhost/api/verify/proj-verify-a', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tsc: { ok: true } }),
    }),
    params('proj-verify-a')
  );

  assert.equal(response.status, 400);
});

async function setCredits(
  planCredits: number,
  packCredits: number,
  stripeLivemode = false
): Promise<void> {
  const now = new Date().toISOString();
  await run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT (workspace_id, stripe_livemode) DO UPDATE SET
       plan_credits = excluded.plan_credits,
       pack_credits = excluded.pack_credits,
       updated_at = excluded.updated_at`,
    [LEGACY_WORKSPACE_ID, stripeLivemode ? 1 : 0, planCredits, packCredits, now]
  );
}

function sandboxBody(ok: boolean): string {
  return JSON.stringify({
    install: { ok, durationMs: 100, output: ok ? 'Installed.' : 'Install failed.' },
    tsc: {
      ok,
      durationMs: 100,
      output: ok ? '' : 'src/app/page.tsx(1,1): error TS2322: Bad type.',
    },
    build: { ok, durationMs: 200, output: ok ? 'Compiled.' : 'Build failed.' },
    tests: { ok, durationMs: 50, output: ok ? 'Passed.' : 'Failed.' },
    fullStack: {
      migrations: { ok, durationMs: 10, output: ok ? 'Applied.' : 'Migration failed.' },
      api: { ok, durationMs: 20, output: ok ? 'HTTP 200.' : 'API failed.' },
    },
  });
}

async function saveSandboxResult(id: string, ok: boolean): Promise<Response> {
  return saveResult(
    request(`http://localhost/api/verify/${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: sandboxBody(ok),
    }),
    params(id)
  );
}

test('sandbox verification refunds a failed model build credit once', async () => {
  const projectId = 'proj-verify-refund-plan';
  await setCredits(2, 0, false);
  const spent = await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  assert.equal(spent.allowed, true);
  assert.equal(spent.spentFrom, 'plan');
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, false, 'plan');
  await saveProject(projectId, '2026-01-01T00:00:00.000Z', {
    status: 'running',
    generationSource: 'model',
  });
  assert.equal((await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits, 1);

  const passed = await saveSandboxResult(projectId, true);
  assert.equal(passed.status, 200);
  let stored = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === projectId
  );
  assert.notEqual(stored?.status, 'failed');
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    1,
    'a passing sandbox run does not refund the build credit'
  );
  let charges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [LEGACY_WORKSPACE_ID, projectId]
  );
  assert.equal(charges[0]?.refunded_at, null);

  const failed = await saveSandboxResult(projectId, false);
  assert.equal(failed.status, 200);
  const failedBody = (await failed.json()) as { status?: string };
  assert.equal(failedBody.status, 'failed');
  stored = (await readPlatformState(LEGACY_WORKSPACE_ID)).projects.find(
    (entry) => entry.id === projectId
  );
  assert.equal(stored?.status, 'failed');
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'the failed model build gets its plan credit back'
  );
  charges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [LEGACY_WORKSPACE_ID, projectId]
  );
  assert.ok(charges[0]?.refunded_at, 'the charge row is marked refunded');

  const failedAgain = await saveSandboxResult(projectId, false);
  assert.equal(failedAgain.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'a repeated failed result does not refund again'
  );

  await saveSandboxResult(projectId, true);
  const failedThird = await saveSandboxResult(projectId, false);
  assert.equal(failedThird.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'a later failed result for the same charge does not refund twice'
  );
});

test('sandbox verification refunds a pack credit from the bucket that paid', async () => {
  const projectId = 'proj-verify-refund-pack';
  await setCredits(0, 1, false);
  const spent = await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  assert.equal(spent.allowed, true);
  assert.equal(spent.spentFrom, 'pack');
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, false, 'pack');
  await saveProject(projectId, '2026-01-01T00:00:01.000Z', {
    status: 'running',
    generationSource: 'model',
  });

  const failed = await saveSandboxResult(projectId, false);
  assert.equal(failed.status, 200);
  assert.deepEqual(await readCreditBalance(LEGACY_WORKSPACE_ID, false), {
    planCredits: 0,
    packCredits: 1,
    totalCredits: 1,
  });
});

test('sandbox verification refunds only the Stripe mode the build charge used', async () => {
  const projectId = 'proj-verify-refund-live';
  await setCredits(0, 0, false);
  await setCredits(0, 1, true);
  const spent = await consumeBuildCredit(LEGACY_WORKSPACE_ID, true);
  assert.equal(spent.allowed, true);
  assert.equal(spent.spentFrom, 'pack');
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, true, 'pack');
  await saveProject(projectId, '2026-01-01T00:00:02.000Z', {
    status: 'running',
    generationSource: 'model',
  });

  const failed = await saveSandboxResult(projectId, false);
  assert.equal(failed.status, 200);
  assert.deepEqual(await readCreditBalance(LEGACY_WORKSPACE_ID, true), {
    planCredits: 0,
    packCredits: 1,
    totalCredits: 1,
  });
  assert.deepEqual(await readCreditBalance(LEGACY_WORKSPACE_ID, false), {
    planCredits: 0,
    packCredits: 0,
    totalCredits: 0,
  });
});

test('sandbox verification does not refund a fallback build and refunds an already failed model build once', async () => {
  const fallbackId = 'proj-verify-refund-fallback';
  await setCredits(2, 0, false);
  await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, fallbackId, false, 'plan');
  await saveProject(fallbackId, '2026-01-01T00:00:03.000Z', {
    status: 'running',
    generationSource: 'deterministic-fallback',
  });
  const fallbackFailed = await saveSandboxResult(fallbackId, false);
  assert.equal(fallbackFailed.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    1,
    'a deterministic fallback build does not get a model build refund'
  );
  const fallbackCharges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [LEGACY_WORKSPACE_ID, fallbackId]
  );
  assert.equal(fallbackCharges[0]?.refunded_at, null);

  const failedId = 'proj-verify-refund-already-failed';
  await saveProject(failedId, '2026-01-01T00:00:04.000Z', {
    status: 'failed',
    generationSource: 'model',
  });
  await setCredits(2, 0, false);
  await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, failedId, false, 'plan');
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    1,
    'the setup keeps the already failed model build charge unrefunded'
  );
  const alreadyFailed = await saveSandboxResult(failedId, false);
  assert.equal(alreadyFailed.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'sandbox verification refunds an already failed model build'
  );
  const failedCharges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [LEGACY_WORKSPACE_ID, failedId]
  );
  assert.ok(failedCharges[0]?.refunded_at, 'its charge row is marked refunded');
  const alreadyFailedAgain = await saveSandboxResult(failedId, false);
  assert.equal(alreadyFailedAgain.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'a repeated failed result for an already failed model build does not refund again'
  );
});

test('saving failed model builds through /api/projects refunds each credit once', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const projectId = 'proj-save-refund-failed-model';
  const secondId = 'proj-save-refund-failed-model-2';
  const makeFailedModel = (id: string, name: string) => ({
    ...seed,
    id,
    name,
    status: 'failed' as const,
    generationSource: 'model' as const,
  });
  const project = makeFailedModel(projectId, 'Saved Failed Model');
  const second = makeFailedModel(secondId, 'Saved Failed Model Two');
  await setCredits(2, 0, false);
  for (const id of [projectId, secondId]) {
    const spent = await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
    assert.equal(spent.allowed, true);
    await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, id, false, 'plan');
  }
  assert.equal((await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits, 0);

  const body = JSON.stringify({
    agents: INITIAL_AGENTS,
    projects: [second, project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  const response = await saveState(
    new Request('http://localhost/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body,
    })
  );
  assert.equal(response.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'saving failed model builds refunds each credit'
  );
  const charges = await all<{ project_id: string; refunded_at: string | null }>(
    `SELECT project_id, refunded_at FROM build_credit_charges
     WHERE workspace_id = ? AND project_id IN (?, ?) ORDER BY project_id`,
    [LEGACY_WORKSPACE_ID, projectId, secondId]
  );
  assert.equal(charges.length, 2);
  assert.ok(
    charges.every((charge) => charge.refunded_at !== null),
    'both saved build charges are marked refunded'
  );

  const repeat = await saveState(
    new Request('http://localhost/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body,
    })
  );
  assert.equal(repeat.status, 200);
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'a second save of the same failed builds does not refund again'
  );
});

test('restoring a failed model checkpoint refunds its unrefunded credit once', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const projectId = 'proj-checkpoint-refund-failed-model';
  await saveProject(projectId, '2026-01-01T00:00:05.000Z', {
    status: 'completed',
    generationSource: 'model',
    checkpointVersion: 2,
  });
  const failedCheckpoint = {
    ...seed,
    id: projectId,
    name: 'Failed Checkpoint Model',
    status: 'failed' as const,
    generationSource: 'model' as const,
    checkpointVersion: 1,
  };
  await run(
    `INSERT INTO checkpoint_snapshots
       (workspace_id, project_id, checkpoint_version, saved_at, data)
     VALUES (?, ?, ?, ?, ?)`,
    [
      LEGACY_WORKSPACE_ID,
      projectId,
      1,
      '2026-01-01T00:00:05.000Z',
      JSON.stringify(failedCheckpoint),
    ]
  );
  await setCredits(2, 0, false);
  const spent = await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  assert.equal(spent.allowed, true);
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, false, 'plan');
  assert.equal((await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits, 1);

  const restored = await restoreProjectCheckpoint(LEGACY_WORKSPACE_ID, projectId, 1);
  assert.equal(restored?.status, 'failed');
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'restoring a failed model checkpoint refunds its credit'
  );
  const charges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [LEGACY_WORKSPACE_ID, projectId]
  );
  assert.ok(charges[0]?.refunded_at, 'the checkpoint build charge is marked refunded');

  const again = await restoreProjectCheckpoint(LEGACY_WORKSPACE_ID, projectId, 1);
  assert.equal(again?.status, 'failed');
  assert.equal(
    (await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits,
    2,
    'restoring the same failed checkpoint again does not refund twice'
  );
});

test('a build credit charge refunds once across concurrent claims', async () => {
  const projectId = 'proj-verify-refund-race';
  await setCredits(1, 0, false);
  await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, false, 'plan');

  const results = await Promise.all([
    refundBuildCreditForFailedProject(LEGACY_WORKSPACE_ID, projectId),
    refundBuildCreditForFailedProject(LEGACY_WORKSPACE_ID, projectId),
  ]);
  assert.equal(
    results.filter((result) => result.refunded).length,
    1,
    'only one concurrent claim gives the credit back'
  );
  assert.equal((await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits, 1);
});

test('a newer model build charge supersedes older charges for the same project', async () => {
  const projectId = 'proj-verify-refund-superseded';
  await setCredits(3, 0, false);
  await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  await consumeBuildCredit(LEGACY_WORKSPACE_ID, false);
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, false, 'plan');
  await recordBuildCreditCharge(LEGACY_WORKSPACE_ID, projectId, false, 'plan');

  const first = await refundBuildCreditForFailedProject(LEGACY_WORKSPACE_ID, projectId);
  const second = await refundBuildCreditForFailedProject(LEGACY_WORKSPACE_ID, projectId);
  assert.equal(first.refunded, true);
  assert.equal(second.refunded, false, 'the older charge cannot be refunded later');
  assert.equal((await readCreditBalance(LEGACY_WORKSPACE_ID, false)).planCredits, 2);
  const rows = await all<{ refunded_at: string | null; superseded_at: string | null }>(
    `SELECT refunded_at, superseded_at FROM build_credit_charges
     WHERE workspace_id = ? AND project_id = ? ORDER BY created_at, id`,
    [LEGACY_WORKSPACE_ID, projectId]
  );
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((row) => row.refunded_at !== null).length, 1);
  assert.equal(
    rows.filter((row) => row.refunded_at === null && row.superseded_at !== null).length,
    1
  );
});
