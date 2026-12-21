import test from 'node:test';
import assert from 'node:assert/strict';

import {
  describeUnverifiedAccountCleanupStatus,
  UNVERIFIED_ACCOUNT_CLEANUP_STALE_MS,
  unverifiedAccountCleanupWarning,
} from './unverified-account-cleanup-health';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

test('a cleanup that never recorded a run is stale with a warning', () => {
  const health = describeUnverifiedAccountCleanupStatus(null, NOW);

  assert.deepEqual(health, {
    lastRunAt: null,
    ageSeconds: null,
    stale: true,
    examined: 0,
    deletedAccounts: 0,
    deletedWorkspaces: 0,
    failed: 0,
  });
  assert.equal(
    unverifiedAccountCleanupWarning(health),
    'The unverified-account cleanup has never recorded a run.'
  );
});

test('a recent successful cleanup is not stale and adds no warning', () => {
  const health = describeUnverifiedAccountCleanupStatus(
    {
      at: at(60_000),
      outcome: 'ok',
      examined: 4,
      deletedAccounts: 3,
      deletedWorkspaces: 2,
      failed: 0,
    },
    NOW
  );

  assert.equal(health.lastRunAt, at(60_000));
  assert.equal(health.outcome, 'ok');
  assert.equal(health.ageSeconds, 60);
  assert.equal(health.stale, false);
  assert.equal(health.examined, 4);
  assert.equal(health.deletedAccounts, 3);
  assert.equal(health.deletedWorkspaces, 2);
  assert.equal(health.failed, 0);
  assert.equal(unverifiedAccountCleanupWarning(health), null);
});

test('a failed cleanup is unhealthy even when the run is recent', () => {
  const health = describeUnverifiedAccountCleanupStatus(
    {
      at: at(60_000),
      outcome: 'failed',
      examined: 2,
      deletedAccounts: 1,
      deletedWorkspaces: 1,
      failed: 1,
      reason: '1 account could not be cleaned.',
    },
    NOW
  );

  assert.equal(health.outcome, 'failed');
  assert.equal(health.failed, 1);
  assert.equal(health.stale, false);
  assert.match(
    unverifiedAccountCleanupWarning(health) ?? '',
    /unverified-account cleanup failed: 1 account could not be cleaned\./
  );
});

test('a successful cleanup older than two cron runs is stale with a warning', () => {
  const health = describeUnverifiedAccountCleanupStatus(
    {
      at: at(UNVERIFIED_ACCOUNT_CLEANUP_STALE_MS + 61_000),
      outcome: 'ok',
      examined: 0,
      deletedAccounts: 0,
      deletedWorkspaces: 0,
      failed: 0,
    },
    NOW
  );

  assert.equal(health.stale, true);
  assert.match(
    unverifiedAccountCleanupWarning(health) ?? '',
    /unverified-account cleanup is stale.*31 min ago/
  );
});

test('an unreadable cleanup timestamp is stale instead of fresh', () => {
  const health = describeUnverifiedAccountCleanupStatus(
    {
      at: 'not a date',
      outcome: 'ok',
      examined: 0,
      deletedAccounts: 0,
      deletedWorkspaces: 0,
      failed: 0,
    },
    NOW
  );

  assert.equal(health.ageSeconds, null);
  assert.equal(health.stale, true);
  assert.match(unverifiedAccountCleanupWarning(health) ?? '', /unknown min ago/);
});
