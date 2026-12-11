import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject, DeploymentRecord } from './types';

let dbDir = '';
const TOKEN = 'preview-verify-route-token';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { GET: pendingQueue, POST: saveCheck } = await import('@/app/api/deploy/verify/route');
const { LEGACY_WORKSPACE_ID, readPlatformState, writePlatformState } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./engine');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount } = await import('./auth');
const { run } = await import('./db');
const { errorSummary } = await import('./logger');

/** The second workspace, so a sweep is tested beyond the seeded one. */
let otherWorkspace = '';

function pendingRecord(overrides: Partial<DeploymentRecord> = {}): DeploymentRecord {
  return {
    id: 'dep-pending',
    environment: 'preview',
    provider: 'Cloudflare Workers',
    status: 'pending',
    url: 'https://preview.example.workers.dev',
    timestamp: '2026-12-11T10:00:00.000Z',
    userAuthorized: true,
    credentialsConfigured: true,
    notes: 'The build is on the Worker, so this publish is pending.',
    ...overrides,
  };
}

async function saveProject(
  record: DeploymentRecord,
  workspaceId: string = LEGACY_WORKSPACE_ID,
  projectId: string = 'proj-preview-check'
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project = {
    ...seed,
    id: projectId,
    name: 'Pending publish',
    deployments: [record],
  } as BuildProject;
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

function evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    httpStatus: 200,
    contentType: 'text/html; charset=utf-8',
    hasMountPoint: true,
    appScriptStatus: 200,
    appScriptBoots: true,
    stylesheetStatus: 200,
    stylesheetHasRules: true,
    ...overrides,
  };
}

function getRequest(token = TOKEN): Request {
  return new Request('http://localhost/api/deploy/verify', {
    headers: { authorization: `Bearer ${token}` },
  });
}

function postRequest(body: unknown, token = TOKEN): Request {
  return new Request('http://localhost/api/deploy/verify', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-preview-verify-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  process.env.FORGEPILOT_VERIFY_TOKEN = TOKEN;
  await cleanUpTestRun();
  // The first account adopts the seeded workspace; the second gets its own, so
  // a sweep can be shown to read more than one.
  await createAccount({
    email: 'preview-verify@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Preview Verify',
  });
  const second = await createAccount({
    email: 'preview-verify-2@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Preview Verify Two',
  });
  otherWorkspace = second.workspaceId;
  assert.notEqual(otherWorkspace, LEGACY_WORKSPACE_ID, 'the second account has its own workspace');
});

after(async () => {
  delete process.env.FORGEPILOT_VERIFY_TOKEN;
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('the pending queue needs the runner token', async () => {
  const denied = await pendingQueue(getRequest('wrong-token'));
  assert.equal(denied.status, 401);
  const body = (await denied.json()) as { code?: string };
  assert.equal(body.code, 'unauthorized');
});

test('the queue names the publishes that wait for a check', async () => {
  await saveProject(pendingRecord());

  const response = await pendingQueue(getRequest());
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pending?: Array<{ projectId: string; deploymentId: string; url: string }>;
  };
  assert.deepEqual(body.pending, [
    {
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      url: 'https://preview.example.workers.dev',
      queuedAt: '2026-12-11T10:00:00.000Z',
      workspaceId: LEGACY_WORKSPACE_ID,
    },
  ]);
});

test('a sweep with no workspace named reads every workspace', async () => {
  await saveProject(pendingRecord());
  // A build id belongs to one workspace, so the second workspace needs its own.
  await saveProject(pendingRecord({ id: 'dep-other' }), otherWorkspace, 'proj-preview-other');

  const response = await pendingQueue(getRequest());
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pending?: Array<{ deploymentId: string; workspaceId: string }>;
  };
  const byWorkspace = new Map((body.pending ?? []).map((entry) => [entry.workspaceId, entry]));
  assert.equal(
    byWorkspace.get(LEGACY_WORKSPACE_ID)?.deploymentId,
    'dep-pending',
    'the seeded workspace is still read'
  );
  assert.equal(
    byWorkspace.get(otherWorkspace)?.deploymentId,
    'dep-other',
    'a publish outside the seeded workspace is swept too'
  );
});

test('a sweep finds a pending record however the stored JSON is written', async () => {
  const project = await saveProject(pendingRecord({ id: 'dep-spaced' }));
  // The same data, written with tabs, so a colon is followed by a tab and not
  // by the key of the next value. A text match for "status":"pending" or
  // "status": "pending" would find nothing and report no error.
  const reworded = JSON.stringify(project, null, 2)
    .split('"status": "pending"')
    .join('"status":\n\t"pending"');
  assert.ok(reworded.includes('"status":\n\t"pending"'), 'the tab is in place');
  assert.equal(reworded.includes('"status":"pending"'), false, 'no compact match is left');
  assert.equal(reworded.includes('"status": "pending"'), false, 'no spaced match is left');
  await run('UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?', [
    reworded,
    LEGACY_WORKSPACE_ID,
    'proj-preview-check',
  ]);

  const response = await pendingQueue(getRequest());
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pending?: Array<{ projectId: string; deploymentId: string }>;
  };
  const found = (body.pending ?? []).find((entry) => entry.deploymentId === 'dep-spaced');
  assert.equal(found?.projectId, 'proj-preview-check', 'the reworded JSON is still found');
});

test('a stored project that cannot be read is logged, not skipped in silence', async () => {
  await saveProject(pendingRecord({ id: 'dep-broken' }));
  await run('UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?', [
    '{"id":"proj-preview-check","deployments":[{"status":"pending"}',
    LEGACY_WORKSPACE_ID,
    'proj-preview-check',
  ]);

  const before = errorSummary().byEvent['preview_sweep.project_unreadable'] ?? 0;
  const response = await pendingQueue(getRequest());

  assert.equal(response.status, 200, 'one unreadable row does not fail the sweep');
  const after = errorSummary().byEvent['preview_sweep.project_unreadable'] ?? 0;
  assert.ok(after > before, 'the unreadable row is reported');
  const sample = errorSummary().recent.at(-1);
  assert.equal(sample?.event, 'preview_sweep.project_unreadable');
  assert.equal(sample?.fields.projectId, 'proj-preview-check', 'the log names the project');
  assert.equal(sample?.fields.workspaceId, LEGACY_WORKSPACE_ID);
});

test('a publish that waited too long for its check raises a warning', async () => {
  await saveProject(pendingRecord({ id: 'dep-old', timestamp: '2026-12-11T08:00:00.000Z' }));

  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    const response = await pendingQueue(getRequest());
    assert.equal(response.status, 200);
  } finally {
    console.warn = original;
  }

  const overdue = warnings.find((line) => line.includes('preview_check.overdue'));
  assert.ok(overdue, 'the sweep warns about the long wait');
  assert.match(overdue ?? '', /"projectId":"proj-preview-check"/);
  assert.match(overdue ?? '', /"deploymentId":"dep-old"/);
  assert.match(overdue ?? '', /"waitedMinutes":\d+/);
});

test('a late publish mails once, because the queue and the cron share one limit', async () => {
  await saveProject(pendingRecord({ id: 'dep-mail', timestamp: '2026-12-11T08:00:00.000Z' }));

  const mails: string[] = [];
  const realFetch = globalThis.fetch;
  const savedKey = process.env.RESEND_API_KEY;
  const savedTo = process.env.ALERT_EMAIL_TO;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_TO = 'owner@example.test';
  globalThis.fetch = (async (url: string | URL | Request) => {
    mails.push(String(url));
    return new Response('{"id":"mail-1"}', { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const first = await pendingQueue(getRequest());
    assert.equal(first.status, 200);
    assert.equal(mails.length, 1, 'the first late sweep sends one mail');

    const second = await pendingQueue(getRequest());
    assert.equal(second.status, 200, 'the sweep still answers owners');
    assert.equal(mails.length, 1, 'the six-hour limit stops the second mail');
  } finally {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = savedTo;
    await run('DELETE FROM meta WHERE key = ?', ['alert.preview_overdue.at']);
  }
});

test('a check settles the record in the workspace the entry came from', async () => {
  await saveProject(pendingRecord());
  await saveProject(pendingRecord({ id: 'dep-other' }), otherWorkspace, 'proj-preview-other');

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-other',
      deploymentId: 'dep-other',
      workspaceId: otherWorkspace,
      evidence: evidence(),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { status?: string };
  assert.equal(body.status, 'deployed');

  const other = await readPlatformState(otherWorkspace);
  const otherRecord = other.projects
    .find((entry) => entry.id === 'proj-preview-other')
    ?.deployments?.find((entry) => entry.id === 'dep-other');
  assert.equal(otherRecord?.status, 'deployed');

  const seeded = await readPlatformState(LEGACY_WORKSPACE_ID);
  const seededRecord = seeded.projects
    .find((entry) => entry.id === 'proj-preview-check')
    ?.deployments?.find((entry) => entry.id === 'dep-pending');
  assert.equal(seededRecord?.status, 'pending', 'the other workspace is left alone');
});

test('a check from outside settles the publish in the ledger', async () => {
  await saveProject(pendingRecord());

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      evidence: evidence(),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { saved?: boolean; status?: string; verifiedAt?: string };
  assert.equal(body.saved, true);
  assert.equal(body.status, 'deployed');
  assert.match(body.verifiedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

  const state = await readPlatformState(LEGACY_WORKSPACE_ID);
  const stored = state.projects.find((entry) => entry.id === 'proj-preview-check');
  assert.equal(stored?.deployments?.[0]?.status, 'deployed');
  assert.match(stored?.deployments?.[0]?.notes ?? '', /Outside check from GitHub Actions/);
});

test('a check that found a dead page records a failure', async () => {
  await saveProject(pendingRecord());

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      evidence: evidence({ httpStatus: 404, hasMountPoint: false }),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { status?: string; verifiedAt?: string; notes?: string };
  assert.equal(body.status, 'failed');
  assert.equal(body.verifiedAt, undefined);
  assert.match(body.notes ?? '', /answered 404/);
});

test('a repeated check does not rewrite a settled publish', async () => {
  await saveProject(pendingRecord({ status: 'deployed' }));

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      evidence: evidence(),
    })
  );

  assert.equal(response.status, 409);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'not_pending');
});

test('a check without its evidence is refused', async () => {
  const response = await saveCheck(
    postRequest({ projectId: 'proj-preview-check', deploymentId: 'dep-pending' })
  );
  assert.equal(response.status, 400);
});
