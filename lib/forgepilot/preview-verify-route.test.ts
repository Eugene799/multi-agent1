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

async function saveProject(record: DeploymentRecord): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project = {
    ...seed,
    id: 'proj-preview-check',
    name: 'Pending publish',
    deployments: [record],
  } as BuildProject;
  await writePlatformState(LEGACY_WORKSPACE_ID, {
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
    },
  ]);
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
