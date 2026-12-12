import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  outsideCheckWarning,
  readOutsideCheck,
  resetOutsideCheckCache,
  type OutsideCheckStatus,
} from './verify-run-status';

// The outside check writes the kept-check rows. When its last run failed, the
// health output must say so instead of leaving a reader to open GitHub.

function stubFetch(body: unknown, status = 200): { seen: string[]; restore: () => void } {
  const seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return {
    seen,
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

function withToken<T>(run: () => Promise<T>): Promise<T> {
  const saved = process.env.GITHUB_ACTIONS_TOKEN;
  process.env.GITHUB_ACTIONS_TOKEN = 'ghp_outside_check_test';
  resetOutsideCheckCache();
  return run().finally(() => {
    if (saved === undefined) delete process.env.GITHUB_ACTIONS_TOKEN;
    else process.env.GITHUB_ACTIONS_TOKEN = saved;
    resetOutsideCheckCache();
  });
}

test('no dispatch token means no answer and no request', async () => {
  const saved = process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  resetOutsideCheckCache();
  const stub = stubFetch({ workflow_runs: [] });
  try {
    const read = await readOutsideCheck();
    assert.equal(read.status, null);
    assert.match(read.reason ?? '', /No GITHUB_ACTIONS_TOKEN is set/);
    assert.deepEqual(stub.seen, [], 'GitHub is not asked without a token');
  } finally {
    stub.restore();
    if (saved !== undefined) process.env.GITHUB_ACTIONS_TOKEN = saved;
    resetOutsideCheckCache();
  }
});

test('the newest run is read, and its answer is kept for a minute', async () => {
  const stub = stubFetch({
    workflow_runs: [
      {
        status: 'completed',
        conclusion: 'failure',
        created_at: '2026-12-12T04:31:00Z',
        html_url: 'https://github.com/o/r/actions/runs/9',
      },
    ],
  });
  try {
    await withToken(async () => {
      const first = await readOutsideCheck({ now: 1_000 });
      assert.equal(first.status?.conclusion, 'failure');
      assert.equal(first.status?.status, 'completed');
      assert.equal(first.status?.createdAt, '2026-12-12T04:31:00Z');
      assert.equal(first.status?.url, 'https://github.com/o/r/actions/runs/9');
      assert.equal(first.status?.workflow, 'verify-builds.yml');
      assert.equal(first.reason, null, 'an answer needs no reason');
      assert.equal(first.streak, 1, 'one failed run is not two');
      assert.equal(stub.seen.length, 1);
      assert.match(
        stub.seen[0],
        /\/actions\/workflows\/verify-builds\.yml\/runs\?per_page=2&status=completed$/,
        'two finished runs are enough to see two failures in a row'
      );

      await readOutsideCheck({ now: 31_000 });
      assert.equal(stub.seen.length, 1, 'a second read within the minute keeps the answer');

      await readOutsideCheck({ now: 62_000 });
      assert.equal(stub.seen.length, 2, 'an answer older than a minute is read again');
    });
  } finally {
    stub.restore();
  }
});

test('the failure count follows the finished runs in a row', async () => {
  const failed = {
    status: 'completed',
    conclusion: 'failure',
    created_at: '2026-12-12T05:00:39Z',
    html_url: 'https://github.com/o/r/actions/runs/9',
  };
  const passed = {
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-12T04:45:39Z',
    html_url: 'https://github.com/o/r/actions/runs/8',
  };

  const cases: Array<{ runs: unknown[]; streak: number }> = [
    { runs: [failed, failed], streak: 2 },
    { runs: [passed, failed], streak: 0 },
    { runs: [failed, passed], streak: 1 },
  ];
  for (const { runs, streak } of cases) {
    const stub = stubFetch({ workflow_runs: runs });
    try {
      await withToken(async () => {
        const read = await readOutsideCheck();
        assert.equal(read.streak, streak, `${runs.length} runs give a count of ${streak}`);
        assert.equal(read.status?.conclusion, (runs[0] as { conclusion: string }).conclusion);
      });
    } finally {
      stub.restore();
    }
  }
});

test('a refused answer is null, not a crash', async () => {
  const stub = stubFetch({ message: 'Not Found' }, 404);
  try {
    await withToken(async () => {
      const read = await readOutsideCheck();
      assert.equal(read.status, null);
      assert.match(read.reason ?? '', /GitHub answered 404/);
    });
  } finally {
    stub.restore();
  }
});

test('a failed run raises one warning line, and a passed one none', () => {
  const base: OutsideCheckStatus = {
    workflow: 'verify-builds.yml',
    status: 'completed',
    createdAt: '2026-12-12T04:31:00Z',
    url: 'https://github.com/o/r/actions/runs/9',
    conclusion: 'failure',
  };

  assert.match(outsideCheckWarning(base) ?? '', /The last outside check ended in failure/);
  assert.match(outsideCheckWarning(base) ?? '', /2026-12-12T04:31:00Z/);
  assert.equal(outsideCheckWarning({ ...base, conclusion: 'success' }), null);
  assert.equal(
    outsideCheckWarning({ ...base, conclusion: null }),
    null,
    'a run that has not finished says nothing'
  );
});
