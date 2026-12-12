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
    url: 'https://preview.example.workers.dev',
    checkedAt: '2026-12-11T22:30:47.812Z',
    verified: true,
    reason: 'the page answered 200 and the app script booted',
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
  const rebuilt = restorePreviewCheck(
    project([record({ status: 'failed', notes: 'probe: rewritten' })]),
    check({ verified: false, reason: 'the page answered 404' })
  );

  assert.equal(rebuilt?.deployments[0]?.status, 'failed');
  assert.equal(rebuilt?.deployments[0]?.verifiedAt, undefined, 'a failure has no verify time');
  assert.equal(rebuilt?.deployments[0]?.notes, check().note);
});

test('a build that lost the publish is left alone', () => {
  const damaged = project([record({ id: 'dep-other' })]);
  assert.equal(restorePreviewCheck(damaged, check()), null);
});

test('a publish that still matches its kept check raises nothing', () => {
  const whole = record({ status: 'deployed', notes: check().note, verifiedAt: check().checkedAt });
  assert.equal(checkMismatch(whole, check()), null);
});

test('a rewritten note is named', () => {
  const damaged = record({ status: 'deployed', notes: 'probe: rewritten', verifiedAt: check().checkedAt });
  const reason = checkMismatch(damaged, check());
  assert.match(reason ?? '', /note/);
  assert.equal(reason?.includes('verify time'), false, 'the time still matches, so it is not named');
});

test('a lost verify time is named', () => {
  const damaged = record({ status: 'deployed', notes: check().note, verifiedAt: undefined });
  const reason = checkMismatch(damaged, check());
  assert.match(reason ?? '', /verify time/);
  assert.equal(reason?.includes('note'), false, 'the note still matches, so it is not named');
});
