import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkCronHealth,
  cronCheckMessage,
  describeCronStatus,
  VERIFY_CRON_STALE_MS,
} from './verify-cron-status';

const NOW = Date.parse('2026-12-10T06:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

test('a cron that never recorded a run is stale', () => {
  assert.deepEqual(describeCronStatus(null, NOW), {
    lastDispatchAt: null,
    ageSeconds: null,
    stale: true,
    overduePreviews: 0,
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

test('a run that found late publishes carries their count', () => {
  const health = describeCronStatus(
    { at: at(60_000), outcome: 'sent', overduePreviews: 2 },
    NOW
  );

  assert.equal(health.overduePreviews, 2);
  assert.equal(health.stale, false);
});

test('a run with a late publish is unhealthy, and says how many', () => {
  const health = describeCronStatus(
    { at: at(60_000), outcome: 'sent', cron: '*/15 * * * *', overduePreviews: 2 },
    NOW
  );

  assert.deepEqual(checkCronHealth(health), { ok: false, reason: 'overdue' });
  assert.match(cronCheckMessage(health, checkCronHealth(health)), /2 publishes waited too long/);
});

// The watch fails on these, so a stopped or skipped cron is a notification
// and not something to discover by opening /api/health.

test('a fresh sent run passes the watch', () => {
  const health = describeCronStatus({ at: at(60_000), outcome: 'sent' }, NOW);

  assert.deepEqual(checkCronHealth(health), { ok: true });
  assert.match(cronCheckMessage(health, checkCronHealth(health)), /healthy/);
});

test('a skipped run fails the watch with its reason', () => {
  const health = describeCronStatus(
    {
      at: at(60_000),
      outcome: 'skipped',
      reason: 'GITHUB_ACTIONS_TOKEN is not set, so the cron cannot start a run',
    },
    NOW
  );

  assert.deepEqual(checkCronHealth(health), { ok: false, reason: 'skipped' });
  assert.match(cronCheckMessage(health, checkCronHealth(health)), /GITHUB_ACTIONS_TOKEN/);
});

test('a stale run fails the watch even when it was sent', () => {
  const health = describeCronStatus(
    { at: at(VERIFY_CRON_STALE_MS + 1000), outcome: 'sent' },
    NOW
  );

  assert.deepEqual(checkCronHealth(health), { ok: false, reason: 'stale' });
  assert.match(cronCheckMessage(health, checkCronHealth(health)), /stale/);
});

test('a run that never happened fails the watch', () => {
  const health = describeCronStatus(null, NOW);

  assert.deepEqual(checkCronHealth(health), { ok: false, reason: 'never' });
  assert.match(cronCheckMessage(health, checkCronHealth(health)), /never/);
});

test('a failed dispatch fails the watch with GitHub\'s reason', () => {
  const health = describeCronStatus(
    { at: at(60_000), outcome: 'failed', reason: 'GitHub answered 403 — forbidden' },
    NOW
  );

  assert.deepEqual(checkCronHealth(health), { ok: false, reason: 'failed' });
  assert.match(cronCheckMessage(health, checkCronHealth(health)), /403/);
});
