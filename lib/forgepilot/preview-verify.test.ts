import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BuildProject, DeploymentRecord } from './types';
import {
  describePostPublishCheck,
  describePreviewCheck,
  fetchPostPublishApiEvidence,
  overduePreviews,
  pendingPreviews,
  withPreviewCheck,
  type PostPublishApiEvidence,
  type PreviewEvidence,
} from './preview-verify';

const GOOD: PreviewEvidence = {
  httpStatus: 200,
  contentType: 'text/html; charset=utf-8',
  hasMountPoint: true,
  appScriptStatus: 200,
  appScriptBoots: true,
  stylesheetStatus: 200,
  stylesheetHasRules: true,
};

function record(overrides: Partial<DeploymentRecord> = {}): DeploymentRecord {
  return {
    id: 'dep-1',
    environment: 'preview',
    provider: 'Cloudflare Workers',
    status: 'pending',
    url: 'https://preview.example.workers.dev',
    timestamp: '2026-12-11T10:00:00.000Z',
    userAuthorized: true,
    credentialsConfigured: true,
    notes: 'The build is on the Worker. 2 class name(s) could not be compiled.',
    ...overrides,
  };
}

function project(deployments: DeploymentRecord[]): BuildProject {
  return {
    id: 'proj-1',
    name: 'Paint Watch',
    deployments,
  } as BuildProject;
}

test('only a pending latest publish waits for a check', () => {
  assert.deepEqual(pendingPreviews([project([record()])]), [
    {
      projectId: 'proj-1',
      deploymentId: 'dep-1',
      url: 'https://preview.example.workers.dev',
      queuedAt: '2026-12-11T10:00:00.000Z',
    },
  ]);

  assert.deepEqual(
    pendingPreviews([project([record({ status: 'deployed' })])]),
    [],
    'a settled publish is not checked again'
  );
  assert.deepEqual(
    pendingPreviews([
      project([
        record(),
        record({ id: 'dep-2', status: 'deployed', timestamp: '2026-12-11T11:00:00.000Z' }),
      ]),
    ]),
    [],
    'an older pending record under a newer publish is not checked'
  );
  assert.deepEqual(
    pendingPreviews([project([record({ url: undefined })])]),
    [],
    'a record without a URL has nothing to fetch'
  );
});

test('a publish that waits past two check windows is reported', () => {
  const entries = pendingPreviews([project([record()])]);

  assert.deepEqual(
    overduePreviews(entries, Date.parse('2026-12-11T12:00:00.000Z')).map((entry) => entry.deploymentId),
    ['dep-1'],
    'two hours late is overdue'
  );
  assert.deepEqual(
    overduePreviews(entries, Date.parse('2026-12-11T10:20:00.000Z')),
    [],
    'twenty minutes is inside the window'
  );
  assert.deepEqual(
    overduePreviews([{ projectId: 'p', deploymentId: 'd', url: 'u' }], Date.parse('2026-12-11T12:00:00.000Z')),
    [],
    'a publish with no recorded time is not called late'
  );
});

test('a page with its shell, script and rules is verified', () => {
  const check = describePreviewCheck(GOOD, '2026-12-11T12:00:00.000Z');
  assert.equal(check.verified, true);
  assert.match(check.reason, /stylesheet with rules answered at 2026-12-11T12:00:00.000Z/);
});

test('each missing part of a page fails the check with its own reason', () => {
  const cases: Array<[Partial<PreviewEvidence>, RegExp]> = [
    [{ httpStatus: 404 }, /answered 404/],
    [{ httpStatus: null }, /answered nothing/],
    [{ contentType: 'application/json' }, /not HTML/],
    [{ hasMountPoint: false }, /no #root mount point/],
    [{ appScriptStatus: 500 }, /app script did not boot React/],
    [{ appScriptBoots: false }, /app script did not boot React/],
    [{ stylesheetStatus: 404 }, /stylesheet was not served/],
    [{ stylesheetHasRules: false }, /served without a rule/],
  ];

  for (const [change, reason] of cases) {
    const check = describePreviewCheck({ ...GOOD, ...change }, '2026-12-11T12:00:00.000Z');
    assert.equal(check.verified, false, `expected ${JSON.stringify(change)} to fail`);
    assert.match(check.reason, reason);
  }
});

test('a check settles the publish and keeps the note it had', () => {
  const updated = withPreviewCheck(
    project([record()]),
    'dep-1',
    GOOD,
    '2026-12-11T12:00:00.000Z'
  );

  const saved = updated?.deployments?.[0];
  assert.equal(saved?.status, 'deployed');
  assert.equal(saved?.verifiedAt, '2026-12-11T12:00:00.000Z');
  assert.match(saved?.notes ?? '', /class name\(s\) could not be compiled/, 'the style note stays');
  assert.match(saved?.notes ?? '', /Outside check from GitHub Actions: the page, its app script/);
});

test('a failed check records why, and no verify time', () => {
  const updated = withPreviewCheck(
    project([record()]),
    'dep-1',
    { ...GOOD, httpStatus: 404 },
    '2026-12-11T12:00:00.000Z'
  );

  const saved = updated?.deployments?.[0];
  assert.equal(saved?.status, 'failed');
  assert.equal(saved?.verifiedAt, undefined);
  assert.match(saved?.notes ?? '', /answered 404/);
});

const GOOD_API: PostPublishApiEvidence = {
  route: '/api/items',
  usesDatabase: true,
  status: 200,
  contentType: 'application/json; charset=utf-8',
  jsonValid: true,
};

test('a post-publish API check records the database result on the deployment record', () => {
  const updated = withPreviewCheck(
    project([record()]),
    'dep-1',
    { ...GOOD, api: GOOD_API },
    '2026-12-11T12:00:00.000Z'
  );

  const saved = updated?.deployments?.[0];
  assert.equal(saved?.status, 'deployed');
  assert.deepEqual(saved?.postPublishCheck, {
    route: '/api/items',
    usesDatabase: true,
    ok: true,
    status: 200,
    checkedAt: '2026-12-11T12:00:00.000Z',
    detail: 'GET /api/items answered HTTP 200 with JSON and the database query succeeded at 2026-12-11T12:00:00.000Z',
  });
  assert.match(saved?.notes ?? '', /database query succeeded/);
});

test('each failed API answer records why and fails the publish', () => {
  const cases: Array<[Partial<PostPublishApiEvidence>, RegExp]> = [
    [{ status: 500 }, /answered 500/],
    [{ status: null }, /answered nothing/],
    [{ contentType: 'text/html' }, /not JSON/],
    [{ jsonValid: false }, /invalid JSON/],
  ];

  for (const [change, reason] of cases) {
    const updated = withPreviewCheck(
      project([record()]),
      'dep-1',
      { ...GOOD, api: { ...GOOD_API, ...change } },
      '2026-12-11T12:00:00.000Z'
    );
    const saved = updated?.deployments?.[0];
    assert.equal(saved?.status, 'failed', `expected ${JSON.stringify(change)} to fail`);
    assert.equal(saved?.verifiedAt, undefined);
    assert.equal(saved?.postPublishCheck?.ok, false);
    assert.match(saved?.postPublishCheck?.detail ?? '', reason);
    const check = describePostPublishCheck({ ...GOOD_API, ...change }, 'now');
    assert.equal(check.ok, false);
  }
});

test('the API probe reads the chosen route and reports what answered', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return new Response(JSON.stringify({ items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }) as typeof fetch;

  const evidence = await fetchPostPublishApiEvidence(
    'https://preview.example.workers.dev',
    { path: '/api/items', usesDatabase: true },
    fetchImpl
  );

  assert.equal(calls[0], 'https://preview.example.workers.dev/api/items');
  assert.deepEqual(evidence, GOOD_API);
});

test('a failed outside check keeps the remaining database changes note', () => {
  const changes = {
    schema: 'fp_app_demo',
    applied: ['drizzle/0000_init.sql'],
    alreadyApplied: [],
    retrySafe: true,
    detail: 'The publish failed after the database migrations ran. Retry is safe.',
  };
  const updated = withPreviewCheck(
    project([{ ...record(), databaseChanges: changes }]),
    'dep-1',
    { ...GOOD, httpStatus: 500, hasMountPoint: false },
    '2026-12-11T12:00:00.000Z'
  );

  const saved = updated?.deployments?.[0];
  assert.equal(saved?.status, 'failed');
  assert.deepEqual(saved?.databaseChanges, changes);
  assert.match(saved?.notes ?? '', /failed after the database migrations ran/);
});

test('a publish that is no longer pending is not rewritten', () => {
  assert.equal(
    withPreviewCheck(
      project([record({ status: 'deployed' })]),
      'dep-1',
      GOOD,
      '2026-12-11T12:00:00.000Z'
    ),
    null,
    'a repeated answer cannot rewrite a settled publish'
  );
  assert.equal(withPreviewCheck(project([record()]), 'dep-other', GOOD, 'now'), null);
});
