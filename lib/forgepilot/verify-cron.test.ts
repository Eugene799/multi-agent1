import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CRON_SKIPPED_REASON,
  runScheduledVerifyDispatch,
  warnOverduePreviews,
  VERIFY_CRON_WORKSPACE,
} from './verify-cron';
import type { BuildProject } from './types';
import type { VerifyCronStatus } from './verify-cron-status';
import { LEGACY_WORKSPACE_ID } from './db';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.FORGEPILOT_GITHUB_REPO;
});

/** Keeps what the cron would have saved, so the tests never touch a database. */
function recorder() {
  const seen: VerifyCronStatus[] = [];
  return {
    seen,
    record: async (status: VerifyCronStatus) => {
      seen.push(status);
    },
  };
}

function latePublish(queuedAt: string): Array<{ workspaceId: string; project: BuildProject }> {
  return [
    {
      workspaceId: 'ws_other',
      project: {
        id: 'proj-late',
        name: 'Late publish',
        deployments: [
          {
            id: 'dep-late',
            environment: 'preview',
            provider: 'Cloudflare Workers',
            status: 'pending',
            url: 'https://late.example.workers.dev',
            timestamp: queuedAt,
            userAuthorized: true,
            credentialsConfigured: true,
            notes: 'Waiting for an outside check.',
          },
        ],
      } as BuildProject,
    },
  ];
}

/** Keeps the warning lines the cron printed. */
async function warningsWhile(body: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    await body();
  } finally {
    console.warn = original;
  }
  return lines;
}

test('the cron warns about a publish no runner answered', async () => {
  const lines = await warningsWhile(() =>
    warnOverduePreviews(async () => latePublish('2026-12-11T08:00:00.000Z'), Date.now())
  );

  const line = lines.find((entry) => entry.includes('preview_check.overdue'));
  assert.ok(line, 'the cron raises the warning');
  assert.match(line ?? '', /"deploymentId":"dep-late"/);
  assert.match(line ?? '', /"workspaceId":"ws_other"/);
  assert.match(line ?? '', /"source":"cron"/);
});

test('the cron says nothing about a publish inside the window', async () => {
  const lines = await warningsWhile(() =>
    warnOverduePreviews(async () => latePublish(new Date().toISOString()), Date.now())
  );
  assert.equal(lines.filter((entry) => entry.includes('preview_check.overdue')).length, 0);
});

test('a late publish reaches the mail notifier with its details', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const sent: Array<Array<{ deploymentId: string; waitedMinutes: number }>> = [];
  await warningsWhile(() =>
    runScheduledVerifyDispatch(
      { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
      '*/15 * * * *',
      recorder().record,
      async () => latePublish('2026-12-11T08:00:00.000Z'),
      async (notices) => {
        sent.push(notices.map(({ deploymentId, waitedMinutes }) => ({ deploymentId, waitedMinutes })));
      }
    )
  );

  assert.equal(sent.length, 1, 'one mail for the whole run');
  assert.equal(sent[0]?.[0]?.deploymentId, 'dep-late');
  assert.ok((sent[0]?.[0]?.waitedMinutes ?? 0) > 30, 'the mail says how long it waited');
});

test('a run with nothing late sends no mail', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const sent: unknown[] = [];
  await warningsWhile(() =>
    runScheduledVerifyDispatch(
      { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
      '*/15 * * * *',
      recorder().record,
      async () => latePublish(new Date().toISOString()),
      async (notices) => {
        sent.push(notices);
      }
    )
  );

  assert.deepEqual(sent, [], 'a healthy run stays quiet');
});

test('the cron saves how many publishes waited too long', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const log = recorder();
  await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    log.record,
    async () => latePublish('2026-12-11T08:00:00.000Z')
  );

  assert.equal(log.seen[0]?.outcome, 'sent');
  assert.equal(
    log.seen[0]?.overduePreviews,
    1,
    'the health output reads this count, so a broken sweep cannot look healthy'
  );
});

test('a failed reading of late publishes does not change the dispatch result', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const result = await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    async () => undefined,
    async () => {
      throw new Error('the store is down');
    }
  );

  assert.equal(result.outcome, 'sent');
});

test('the cron reads the same workspace a save fallback reads', () => {
  assert.equal(VERIFY_CRON_WORKSPACE, LEGACY_WORKSPACE_ID);
});

test('the Worker cron asks GitHub to run the verify workflow', async () => {
  let seen: { url: string; init?: RequestInit } | null = null;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen = { url, init };
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const log = recorder();
  const result = await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    log.record
  );

  assert.equal(result.outcome, 'sent');
  assert.ok(seen);
  const request = seen as { url: string; init?: RequestInit };
  assert.equal(
    request.url,
    'https://api.github.com/repos/owner/repo/actions/workflows/verify-builds.yml/dispatches'
  );
  assert.equal(request.init?.method, 'POST');
  // No project ids: the workflow takes the newest builds from the queue.
  assert.deepEqual(JSON.parse(String(request.init?.body)), {
    ref: 'main',
    inputs: { workspace: VERIFY_CRON_WORKSPACE },
  });

  // The health output reads this row, so a sent run is saved with its cron.
  assert.equal(log.seen.length, 1);
  assert.equal(log.seen[0].outcome, 'sent');
  assert.equal(log.seen[0].cron, '*/15 * * * *');
  assert.match(log.seen[0].at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(log.seen[0].reason, undefined);
});

test('a cron without the dispatch token calls nothing and says why', async () => {
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const log = recorder();
  const result = await runScheduledVerifyDispatch({}, '*/15 * * * *', log.record);

  assert.equal(result.outcome, 'skipped');
  assert.equal(called, false);
  // A skipped run is saved too, so health shows why nothing was dispatched.
  assert.equal(log.seen.length, 1);
  assert.equal(log.seen[0].outcome, 'skipped');
  assert.equal(log.seen[0].reason, CRON_SKIPPED_REASON);
});

test("a refused cron dispatch keeps GitHub's reason on the result and the status", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
      status: 403,
    })) as unknown as typeof fetch;

  const log = recorder();
  const result = await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    log.record
  );

  assert.equal(result.outcome, 'failed');
  assert.match(result.reason ?? '', /403/);
  assert.match(result.reason ?? '', /Resource not accessible by integration/);
  assert.equal(log.seen[0].outcome, 'failed');
  assert.match(log.seen[0].reason ?? '', /403/);
});

test('a failed status write does not change the dispatch result', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const result = await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    async () => {
      throw new Error('the store is down');
    }
  );

  assert.equal(result.outcome, 'sent');
});

/** The read a cron sees when the check failed twice. */
const FAILED_READ = {
  status: {
    workflow: 'verify-builds.yml',
    status: 'completed',
    conclusion: 'failure',
    createdAt: '2026-12-12T05:00:39Z',
    url: 'https://github.com/o/r/actions/runs/9',
  },
  reason: null,
  streak: 2,
};

test('two failed outside checks in a row reach the mail notifier', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const sent: Array<{ failedRuns: number; conclusion: string | null }> = [];
  await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    recorder().record,
    undefined,
    undefined,
    async (read) => {
      sent.push({ failedRuns: read.streak, conclusion: read.status?.conclusion ?? null });
    },
    async () => FAILED_READ
  );

  assert.deepEqual(sent, [{ failedRuns: 2, conclusion: 'failure' }], 'one mail for two runs');
});

test('one failed outside check stays quiet', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const sent: number[] = [];
  await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    recorder().record,
    undefined,
    undefined,
    async (read) => {
      sent.push(read.streak);
    },
    async () => ({ ...FAILED_READ, streak: 1 })
  );

  assert.deepEqual(sent, [], 'a single failure is a flake and says nothing');
});

test('an unreadable outside check reaches the mail notifier', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const sent: Array<{ status: unknown; reason: string | null }> = [];
  await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    recorder().record,
    undefined,
    undefined,
    async (read) => {
      sent.push({ status: read.status, reason: read.reason });
    },
    async () => ({
      status: null,
      reason: 'No GITHUB_ACTIONS_TOKEN is set, so the last outside check was not read.',
      streak: 0,
    })
  );

  assert.equal(sent.length, 1, 'a read with no token, an error or a timeout reaches a person');
  assert.equal(sent[0]?.status, null);
  assert.match(sent[0]?.reason ?? '', /No GITHUB_ACTIONS_TOKEN/);
});

test('a read that throws still reaches the mail notifier and keeps the dispatch result', async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  const sent: Array<{ status: unknown; reason: string | null }> = [];
  const result = await runScheduledVerifyDispatch(
    { GITHUB_ACTIONS_TOKEN: 'ghp_cron_value', FORGEPILOT_GITHUB_REPO: 'owner/repo' },
    '*/15 * * * *',
    recorder().record,
    undefined,
    undefined,
    async (read) => {
      sent.push({ status: read.status, reason: read.reason });
    },
    async () => {
      throw new Error('GitHub is down');
    }
  );

  assert.equal(result.outcome, 'sent');
  assert.equal(sent.length, 1, 'a read that cannot finish is mailed, not swallowed');
  assert.equal(sent[0]?.status, null);
  assert.match(sent[0]?.reason ?? '', /GitHub is down/);
});
