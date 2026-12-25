import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  liveSmokeChecks,
  liveSmokeProbeCode,
  type LiveSmokeEvidence,
} from './live-smoke';

function passingEvidence(): LiveSmokeEvidence {
  return {
    seededGetStatus: 200,
    seededRowCount: 2,
    seededTitles: ['The Pragmatic Programmer', 'Clean Code'],
    pageShowsSeed: true,
    postStatus: 201,
    postHasTitle: true,
    createdRowId: 3,
    reloadGetStatus: 200,
    afterRowCount: 3,
    persistedAfterReload: true,
    pageShowsCreated: true,
    apiCalls: [
      { method: 'GET', path: '/api/items', status: 200 },
      { method: 'POST', path: '/api/items', status: 201 },
      { method: 'GET', path: '/api/items', status: 200 },
    ],
    pageErrors: [],
    error: null,
  };
}

test('the live probe loads the page, uses its form, reloads and checks a fresh GET', () => {
  const code = liveSmokeProbeCode(
    'https://preview.example.workers.dev',
    'Live smoke row'
  );

  assert.match(code, /^async \(\{ page \}\) =>/);
  assert.ok(code.includes('"https://preview.example.workers.dev"'));
  assert.ok(code.includes('"Live smoke row"'));
  assert.match(code, /page\.goto/);
  assert.match(code, /waitForResponse/);
  assert.match(code, /input\[placeholder="Title"\]/);
  assert.match(code, /input\[placeholder="Author"\]/);
  assert.match(code, /page\.reload/);
  assert.match(code, /fetch\('\/api\/items'/);
});

test('all passing live smoke evidence produces no failed check', () => {
  const checks = liveSmokeChecks(passingEvidence(), 'Live smoke row');
  assert.equal(checks.length, 5);
  assert.ok(checks.every((check) => check.ok), JSON.stringify(checks));
});

test('each missing live requirement names its failed check', () => {
  const cases: Array<[string, Partial<LiveSmokeEvidence>]> = [
    ['published page calls its API on Cloudflare', { apiCalls: [] }],
    ['page reads seeded rows from the database', { seededRowCount: 0 }],
    ['page writes one row through its form', { postStatus: 500 }],
    ['a new request reads the written row back', { persistedAfterReload: false }],
    ['published page has no browser errors', { pageErrors: ['boom'] }],
  ];

  for (const [name, patch] of cases) {
    const checks = liveSmokeChecks({ ...passingEvidence(), ...patch }, 'Live smoke row');
    const failed = checks.filter((check) => !check.ok).map((check) => check.name);
    assert.deepEqual(failed, [name]);
  }
});

test('a browser script error is reported as a failed check', () => {
  const checks = liveSmokeChecks(
    { ...passingEvidence(), error: 'Timed out waiting for /api/items' },
    'Live smoke row'
  );
  assert.ok(
    checks.some(
      (check) => !check.ok && check.name === 'browser smoke script completed'
    )
  );
});
