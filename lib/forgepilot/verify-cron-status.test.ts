import test from 'node:test';
import assert from 'node:assert/strict';

import { describeCronStatus, VERIFY_CRON_STALE_MS } from './verify-cron-status';

const NOW = Date.parse('2026-12-10T06:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

test('a cron that never recorded a run is stale', () => {
  assert.deepEqual(describeCronStatus(null, NOW), {
    lastDispatchAt: null,
    ageSeconds: null,
    stale: true,
  });
});

test('a recent dispatch is not stale and carries its outcome', () => {
  const health = describeCronStatus(
    { at: at(60_000), outcome: 'sent', cron: '*/15 * * * *' },
    NOW
  );

  assert.equal(health.lastDispatchAt, at(60_000));
  assert.equal(health.outcome, 'sent');
  assert.equal(health.cron, '*/15 * * * *');
  assert.equal(health.ageSeconds, 60);
  assert.equal(health.stale, false);
});

test('a dispatch older than two runs is stale', () => {
  const health = describeCronStatus(
    {
      at: at(VERIFY_CRON_STALE_MS + 1),
      outcome: 'skipped',
      cron: '*/15 * * * *',
      reason: 'GITHUB_ACTIONS_TOKEN is not set, so the cron cannot start a run',
    },
    NOW
  );

  assert.equal(health.outcome, 'skipped');
  assert.match(health.reason ?? '', /GITHUB_ACTIONS_TOKEN/);
  assert.equal(health.stale, true);
});

test('an unreadable timestamp is stale instead of fresh', () => {
  const health = describeCronStatus({ at: 'not a date', outcome: 'sent' }, NOW);

  assert.equal(health.ageSeconds, null);
  assert.equal(health.stale, true);
});
