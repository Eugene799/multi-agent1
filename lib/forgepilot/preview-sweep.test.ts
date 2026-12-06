import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewCeiling, selectPreviewSweep } from './preview-sweep';

const OWNED = 'multi-agent1-preview-proj-owned';
const DELETED = 'multi-agent1-preview-proj-deleted';
const OLD = 'multi-agent1-preview-proj-old';
const FRESH = 'multi-agent1-preview-proj-fresh';
const FOREIGN = 'multi-agent1-preview-proj-foreign';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const daysAgo = (days: number) =>
  new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

function sweep(scripts: Array<{ name: string; modifiedAt: string | null }>) {
  return selectPreviewSweep({
    owned: new Set([OWNED, DELETED, OLD, FRESH]),
    live: new Set([OWNED, OLD, FRESH]),
    scripts,
    maxAgeDays: 30,
    now: NOW,
  });
}

test('a deleted project and a stale publish are swept', () => {
  assert.deepEqual(
    sweep([
      { name: OWNED, modifiedAt: daysAgo(1) },
      { name: DELETED, modifiedAt: daysAgo(1) },
      { name: OLD, modifiedAt: daysAgo(31) },
      { name: FRESH, modifiedAt: daysAgo(29) },
    ]),
    [DELETED, OLD]
  );
});

test("another workspace's preview, and one with no publish time, is kept", () => {
  assert.deepEqual(
    sweep([
      { name: FOREIGN, modifiedAt: daysAgo(365) },
      { name: OLD, modifiedAt: null },
      { name: FRESH, modifiedAt: 'not-a-date' },
    ]),
    [],
    'age or ownership that cannot be proven is not deleted'
  );
});

test('the ceiling allows below the limit and names when a sweep frees a slot', () => {
  const owned = new Set([OWNED]);
  const ceiling = (limit: number, modifiedAt: string | null) =>
    previewCeiling({
      scripts: [{ name: OWNED, modifiedAt }, { name: FOREIGN, modifiedAt }],
      owned,
      limit,
      maxAgeDays: 30,
      now: NOW,
    });

  assert.deepEqual(
    ceiling(2, daysAgo(1)),
    { allowed: true, used: 1, limit: 2, retryAfterSeconds: 0 },
    "another workspace's preview does not count"
  );
  assert.equal(
    ceiling(1, daysAgo(29)).retryAfterSeconds,
    24 * 60 * 60,
    'a 29-day-old preview is freeable in a day'
  );
  assert.equal(
    ceiling(1, daysAgo(31)).retryAfterSeconds,
    60,
    'a preview already past the sweep age needs the sweep, not a wait'
  );
  assert.equal(
    ceiling(1, null).retryAfterSeconds,
    60 * 60,
    'an unknown publish time reports an hour out instead of a guess'
  );
});

test('one sweep deletes at most its limit', () => {
  assert.deepEqual(
    selectPreviewSweep({
      owned: new Set([DELETED, OLD]),
      live: new Set<string>(),
      scripts: [
        { name: DELETED, modifiedAt: null },
        { name: OLD, modifiedAt: null },
      ],
      maxAgeDays: 30,
      now: NOW,
      limit: 1,
    }),
    [DELETED]
  );
});

test('a preview published exactly at the limit is kept', () => {
  assert.deepEqual(sweep([{ name: OLD, modifiedAt: daysAgo(30) }]), []);
  assert.deepEqual(sweep([{ name: OLD, modifiedAt: daysAgo(30.1) }]), [OLD]);
});
