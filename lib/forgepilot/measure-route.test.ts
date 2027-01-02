import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject } from './types';

let dbDir = '';
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.GITHUB_ACTIONS_TOKEN;

const { POST: measureProject } = await import('@/app/api/projects/[id]/measure/route');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { readPlatformState, writePlatformState } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { sandboxCheckRows, withSandboxVerification } = await import('./sandbox-verify');
const { all, run } = await import('./db');
const {
  consumeBuildCredit,
  readCreditBalance,
  recordBuildCreditCharge,
} = await import('./credits');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

let cookie = '';
let workspaceId = '';
let saved: ReturnType<typeof createInitialProjects> = [];

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function saveBuild(id: string) {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const project = {
    ...seed,
    id,
    name: `Measured ${id}`,
    status: 'running' as const,
    elapsedSeconds: null,
    elapsedSource: undefined,
    metFastBuildTarget: null,
  };
  saved = [...saved.filter((entry) => entry.id !== id), project];
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: saved,
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

async function setCredits(planCredits: number): Promise<void> {
  const now = new Date().toISOString();
  await run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, 0, ?, 0, NULL, ?)
     ON CONFLICT (workspace_id, stripe_livemode) DO UPDATE SET
       plan_credits = excluded.plan_credits,
       pack_credits = excluded.pack_credits,
       updated_at = excluded.updated_at`,
    [workspaceId, planCredits, now]
  );
}

function request(id: string, cookieHeader?: string): Request {
  return new Request(`http://localhost/api/projects/${id}/measure`, {
    method: 'POST',
    headers: cookieHeader ? { cookie: cookieHeader } : {},
  });
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-measure-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'measure-route@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Measure Route',
  });
  workspaceId = user.workspaceId;
  cookie = `${sessionCookieName()}=${await createSession(user.id)}`;
});

after(async () => {
  delete process.env.GITHUB_ACTIONS_TOKEN;
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('POST measure requires a signed-in session and an existing build', async () => {
  const unauthenticated = await measureProject(request('proj-measure'), params('proj-measure'));
  assert.equal(unauthenticated.status, 401);

  const missing = await measureProject(request('proj-nope', cookie), params('proj-nope'));
  assert.equal(missing.status, 404);
});

test('POST measure re-runs the timed in-process checks, keeps the build time unmeasured and records an audit row', async () => {
  await saveBuild('proj-measure');
  const response = await measureProject(request('proj-measure', cookie), params('proj-measure'));
  const body = (await response.json()) as {
    project?: {
      id: string;
      elapsedSeconds: number | null;
      elapsedSource?: string;
      status: string;
      logs: Array<{ id: string; message: string; durationMs: number }>;
    };
    notice?: string;
    checkDurationMs?: number;
    checksRan?: number;
    sandboxDispatch?: string;
  };

  assert.equal(response.status, 200);
  assert.equal(body.project?.id, 'proj-measure');
  assert.equal(body.sandboxDispatch, 'skipped');
  assert.ok((body.checkDurationMs ?? 0) >= 1);
  assert.equal(body.checksRan, 2, 'only the two in-process checks ran');
  assert.match(body.notice ?? '', /No sandbox run was requested/);
  assert.match(body.notice ?? '', /original build time is unchanged/);
  assert.equal(body.project?.elapsedSeconds, null, 'in-process checks never set the build time');
  assert.equal(body.project?.elapsedSource, undefined);
  assert.equal(body.project?.status, 'running');

  const stored = (await readPlatformState(workspaceId)).projects.find(
    (entry) => entry.id === 'proj-measure'
  );
  assert.equal(stored?.elapsedSeconds, null);
  const measureLog = stored?.logs.find((log) => log.id.startsWith('log-measure-'));
  assert.ok(measureLog);
  assert.equal(measureLog.durationMs, body.checkDurationMs);
  assert.match(measureLog.message, /original build time is not changed/);

  const audit = await all<{ action: string; detail: string }>(
    "SELECT action, detail FROM audit_log WHERE workspace_id = ? AND action = 'project.measure'",
    [workspaceId]
  );
  assert.equal(audit.length, 1);
  assert.match(audit[0].detail, /proj-measure/);
  assert.match(audit[0].detail, /sandbox skipped/);
});

test('POST measure counts only in-process checks and keeps fresh saved sandbox rows', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const base = {
    ...seed,
    id: 'proj-measure-sandbox',
    name: 'Measured with sandbox',
    status: 'running' as const,
    elapsedSeconds: null,
    elapsedSource: undefined,
    metFastBuildTarget: null,
  };
  const verified = withSandboxVerification(
    base,
    sandboxCheckRows({
      install: { ok: true, durationMs: 10, output: 'added 10 packages' },
      tsc: { ok: true, durationMs: 20, output: '' },
      build: { ok: true, durationMs: 30, output: 'Compiled successfully' },
      tests: { ok: true, durationMs: 40, output: 'tests 3 pass 3 fail 0' },
      fullStack: {
        migrations: { ok: true, durationMs: 25, output: '1 migration applied.' },
        api: { ok: true, durationMs: 50, output: 'GET /api/health 200' },
      },
    })
  );
  saved = [...saved.filter((entry) => entry.id !== verified.id), verified];
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: saved,
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const response = await measureProject(request(verified.id, cookie), params(verified.id));
  const body = (await response.json()) as {
    checksRan?: number;
    notice?: string;
    project?: { status: string; checks: Array<{ id: string; status: string; details: string }> };
  };
  assert.equal(response.status, 200);
  assert.equal(body.checksRan, 2, 'saved sandbox rows are kept, not counted as re-run');
  assert.match(body.notice ?? '', /Re-ran 2 in-process check\(s\)/);
  assert.equal(body.project?.status, 'completed');
  const buildRow = body.project?.checks.find((row) => row.id === 'production-build');
  assert.equal(buildRow?.status, 'passed');
  assert.match(buildRow?.details ?? '', /next build finished/);
  const audit = await all<{ detail: string }>(
    "SELECT detail FROM audit_log WHERE workspace_id = ? AND action = 'project.measure' ORDER BY id DESC LIMIT 1",
    [workspaceId]
  );
  assert.match(audit[0].detail, /2 in-process checks/);
});

test('POST measure asks for a sandbox run when a dispatch token is set and marks the build waiting', async () => {
  await saveBuild('proj-measure-dispatch');
  const realFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: unknown }> = [];
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_measure_route';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  let response: Response;
  try {
    response = await measureProject(
      request('proj-measure-dispatch', cookie),
      params('proj-measure-dispatch')
    );
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.GITHUB_ACTIONS_TOKEN;
  }
  const body = (await response.json()) as {
    notice?: string;
    sandboxDispatch?: string;
    project?: { sandboxRunRequestedAt?: string; elapsedSeconds: number | null };
  };

  assert.equal(response.status, 200);
  assert.equal(body.sandboxDispatch, 'sent');
  assert.match(body.notice ?? '', /asked the sandbox to run the real install, tsc, build, tests and full-stack checks/);
  assert.ok(body.project?.sandboxRunRequestedAt, 'the build remembers the sandbox request');
  assert.equal(body.project?.elapsedSeconds, null);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /actions\/workflows\/verify-builds\.yml\/dispatches$/);

  const stored = (await readPlatformState(workspaceId)).projects.find(
    (entry) => entry.id === 'proj-measure-dispatch'
  );
  assert.ok(stored?.sandboxRunRequestedAt);
  assert.equal(stored?.elapsedSeconds, null);
});

async function saveFailedSandboxBuild(
  id: string,
  generationSource: BuildProject['generationSource']
) {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed);
  const base = {
    ...seed,
    id,
    name: `Measured ${id}`,
    status: 'running' as const,
    elapsedSeconds: null,
    elapsedSource: undefined,
    metFastBuildTarget: null,
    generationSource,
  };
  const failedSandbox = withSandboxVerification(
    base,
    sandboxCheckRows({
      install: { ok: true, durationMs: 10, output: 'added 10 packages' },
      tsc: {
        ok: false,
        durationMs: 20,
        output: 'src/app/page.tsx(1,1): error TS2322: Bad type.',
      },
      build: { ok: false, durationMs: 30, output: 'Build failed.' },
    })
  );
  const project = { ...failedSandbox, status: 'running' as const };
  saved = [...saved.filter((entry) => entry.id !== id), project];
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: saved,
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
}

test('POST measure refunds a failed model build credit once and never refunds a fallback build', async () => {
  const projectId = 'proj-measure-refund-model';
  await saveFailedSandboxBuild(projectId, 'model');
  await setCredits(2);
  const spent = await consumeBuildCredit(workspaceId, false);
  assert.equal(spent.allowed, true);
  await recordBuildCreditCharge(workspaceId, projectId, false, 'plan');
  assert.equal((await readCreditBalance(workspaceId, false)).planCredits, 1);

  const response = await measureProject(request(projectId, cookie), params(projectId));
  const body = (await response.json()) as { project?: { status: string } };
  assert.equal(response.status, 200);
  assert.equal(body.project?.status, 'failed');
  assert.equal(
    (await readCreditBalance(workspaceId, false)).planCredits,
    2,
    'measuring a failed model build refunds its credit'
  );
  const charges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [workspaceId, projectId]
  );
  assert.ok(charges[0]?.refunded_at, 'the charge row is marked refunded');

  const repeat = await measureProject(request(projectId, cookie), params(projectId));
  assert.equal(repeat.status, 200);
  assert.equal(
    (await readCreditBalance(workspaceId, false)).planCredits,
    2,
    'a repeated measure does not refund the same build again'
  );

  const fallbackId = 'proj-measure-refund-fallback';
  await saveFailedSandboxBuild(fallbackId, 'deterministic-fallback');
  await setCredits(1);
  const fallbackSpent = await consumeBuildCredit(workspaceId, false);
  assert.equal(fallbackSpent.allowed, true);
  await recordBuildCreditCharge(workspaceId, fallbackId, false, 'plan');
  const fallbackResponse = await measureProject(request(fallbackId, cookie), params(fallbackId));
  const fallbackBody = (await fallbackResponse.json()) as { project?: { status: string } };
  assert.equal(fallbackResponse.status, 200);
  assert.equal(fallbackBody.project?.status, 'failed');
  assert.equal(
    (await readCreditBalance(workspaceId, false)).planCredits,
    0,
    'measuring a failed fallback build does not refund a model charge'
  );
  const fallbackCharges = await all<{ refunded_at: string | null }>(
    'SELECT refunded_at FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [workspaceId, fallbackId]
  );
  assert.equal(fallbackCharges[0]?.refunded_at, null);
});
