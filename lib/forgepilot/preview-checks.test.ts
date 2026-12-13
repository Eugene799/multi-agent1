import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkMismatch, restorePreviewCheck, type PreviewCheck } from './preview-checks';
import type { BuildProject, DeploymentRecord } from './types';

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
    notes: 'The build is on the Worker, so this publish is pending.',
    ...overrides,
  };
}

function project(deployments: DeploymentRecord[]): BuildProject {
  return { id: 'proj-1', deployments } as unknown as BuildProject;
}

function check(overrides: Partial<PreviewCheck> = {}): PreviewCheck {
  return {
    workspaceId: 'ws-1',
    projectId: 'proj-1',
    deploymentId: 'dep-1',
    checkedAt: '2026-12-11T22:30:47.812Z',
    verified: true,
    note: 'The build is on the Worker. Outside check from GitHub Actions: the page answered 200.',
    ...overrides,
  };
}

test('a damaged note comes back from the kept check', () => {
  const damaged = project([
    record({ status: 'deployed', notes: 'probe: rewritten by a later save' }),
  ]);

  const rebuilt = restorePreviewCheck(damaged, check());
  assert.ok(rebuilt, 'the publish is still there');
  const row = rebuilt?.deployments[0];
  assert.equal(row?.notes, check().note, 'the stored note is back');
  assert.equal(row?.verifiedAt, check().checkedAt, 'the stored verify time is back');
  assert.equal(row?.status, 'deployed');
});

test('a failed check comes back with no verify time', () => {
  const failed = check({
    verified: false,
    note: 'The build is on the Worker. Outside check from GitHub Actions: the page answered 404.',
  });
  const rebuilt = restorePreviewCheck(
    project([record({ status: 'failed', notes: 'probe: rewritten' })]),
    failed
  );

  assert.equal(rebuilt?.deployments[0]?.status, 'failed');
  assert.equal(rebuilt?.deployments[0]?.verifiedAt, undefined, 'a failure has no verify time');
  assert.equal(rebuilt?.deployments[0]?.notes, failed.note);
});

test('a build that lost the publish is left alone', () => {
  const damaged = project([record({ id: 'dep-other' })]);
  assert.equal(restorePreviewCheck(damaged, check()), null);
});

test('a publish that still matches its kept check is not damaged', () => {
  const whole = record({ status: 'deployed', notes: check().note, verifiedAt: check().checkedAt });
  assert.equal(checkMismatch(whole, check()), false);
});

test('a rewritten note counts as damage', () => {
  const damaged = record({ status: 'deployed', notes: 'probe: rewritten', verifiedAt: check().checkedAt });
  assert.equal(checkMismatch(damaged, check()), true);
});

test('a lost verify time counts as damage', () => {
  const damaged = record({ status: 'deployed', notes: check().note, verifiedAt: undefined });
  assert.equal(checkMismatch(damaged, check()), true);
});

test('a failure keeps no verify time, so its publish has none', () => {
  const failed = check({ verified: false });
  const recordWithoutTime = record({ status: 'failed', notes: failed.note, verifiedAt: undefined });
  assert.equal(checkMismatch(recordWithoutTime, failed), false);
});
