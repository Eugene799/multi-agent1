import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeploymentRecord } from './types';
import {
  latestTokenDeployment,
  resolveGateStatus,
  resolveTokenBadge,
} from './deploy-badge';

function record(overrides: Partial<DeploymentRecord>): DeploymentRecord {
  return {
    id: `dep-${Math.random().toString(36).slice(2)}`,
    environment: 'preview',
    provider: 'Cloudflare Workers',
    status: 'deployed',
    timestamp: '2026-12-01T00:00:00.000Z',
    userAuthorized: true,
    credentialsConfigured: true,
    notes: 'Cloudflare API token verified (status: active).',
    ...overrides,
  };
}

test('a successful preview publish marks the token badge verified', () => {
  // POST /api/deploy records a preview environment; the badge used to read
  // production records only and kept saying the token was unverified.
  const deployments = [
    record({
      environment: 'preview',
      status: 'deployed',
      timestamp: '2026-12-02T12:00:00.000Z',
      notes: 'Checkpoint v1 is live on the Worker "fp-preview-demo".',
    }),
  ];

  assert.equal(latestTokenDeployment(deployments)?.environment, 'preview');
  const badge = resolveTokenBadge(deployments, true);
  assert.equal(badge.label, 'Token Verified');
  assert.equal(badge.tone, 'verified');
  assert.match(badge.detail, /fp-preview-demo/);
});

test('a successful preview publish proves the token when the config probe fails', () => {
  const deployments = [record({ environment: 'preview', status: 'deployed' })];

  const badge = resolveTokenBadge(deployments, false);
  assert.equal(badge.label, 'Token Verified');
  assert.equal(badge.tone, 'verified');
});

test('a rejected preview publish marks the token rejected', () => {
  const deployments = [
    record({
      environment: 'preview',
      status: 'failed',
      notes: 'Cloudflare API rejected the token: Invalid API Token.',
    }),
  ];

  const badge = resolveTokenBadge(deployments, true);
  assert.equal(badge.label, 'Token Rejected');
  assert.equal(badge.tone, 'rejected');
  assert.match(badge.detail, /rejected the token/);
});

test('the newest token attempt wins, preview or production', () => {
  const deployments = [
    record({
      environment: 'production',
      status: 'failed',
      timestamp: '2026-11-01T00:00:00.000Z',
    }),
    record({
      environment: 'preview',
      status: 'deployed',
      timestamp: '2026-12-02T00:00:00.000Z',
    }),
  ];

  assert.equal(resolveTokenBadge(deployments, true).label, 'Token Verified');
});

test('the in-app preview sandbox and blocked gates prove nothing about the token', () => {
  const deployments = [
    record({
      environment: 'preview',
      provider: 'ForgePilot Preview Sandbox',
      status: 'ready-for-preview',
      notes: 'Isolated sandbox preview verified and active.',
    }),
    record({
      environment: 'production',
      status: 'awaiting-authorization',
      userAuthorized: false,
      credentialsConfigured: false,
    }),
    record({
      environment: 'preview',
      status: 'blocked-missing-credentials',
      credentialsConfigured: false,
    }),
  ];

  assert.equal(latestTokenDeployment(deployments), undefined);

  const pending = resolveTokenBadge(deployments, false);
  assert.equal(pending.label, 'Token Pending');
  assert.equal(pending.tone, 'pending');

  const unverified = resolveTokenBadge(deployments, true);
  assert.equal(unverified.label, 'Token Unverified');
  assert.equal(unverified.tone, 'pending');
});

test('a production promotion still counts as a token attempt', () => {
  const deployments = [
    record({ environment: 'production', status: 'ready-for-preview' }),
  ];

  const badge = resolveTokenBadge(deployments, true);
  assert.equal(badge.label, 'Token Verified');
  assert.equal(badge.tone, 'verified');
});

test('a rejected token probe marks the badge rejected without a publish attempt', () => {
  const badge = resolveTokenBadge([], true, {
    verified: false,
    detail: 'Cloudflare API rejected the token: Invalid API Token',
  });

  assert.equal(badge.label, 'Token Rejected');
  assert.equal(badge.tone, 'rejected');
  assert.match(badge.detail, /Invalid API Token/);
});

test('a verified token probe marks the badge verified without a publish attempt', () => {
  const badge = resolveTokenBadge([], true, {
    verified: true,
    detail: 'Cloudflare API token verified (status: active).',
  });

  assert.equal(badge.label, 'Token Verified');
  assert.equal(badge.tone, 'verified');
});

test('a recorded publish still beats a stale token probe', () => {
  const badge = resolveTokenBadge(
    [record({ environment: 'preview', status: 'deployed' })],
    true,
    { verified: false, detail: 'Cloudflare API rejected the token: revoked' }
  );

  assert.equal(badge.label, 'Token Verified');
});

test('no token probe keeps the configuration wording', () => {
  assert.equal(resolveTokenBadge([], true, null).label, 'Token Unverified');
  assert.equal(resolveTokenBadge([], false, null).label, 'Token Pending');
});

test('the settings gate row reads a successful preview publish', () => {
  // The row used to filter production records, so it said "No production
  // attempt yet" after a preview publish.
  const deployments = [record({ environment: 'preview', status: 'deployed' })];

  const gate = resolveGateStatus(deployments, true);
  assert.equal(gate.status, 'Token verified · preview published');
  assert.equal(gate.tone, 'ok');
});

test('the settings gate row keeps production wording for a production publish', () => {
  const deployments = [
    record({ environment: 'production', status: 'deployed' }),
  ];

  const gate = resolveGateStatus(deployments, true);
  assert.equal(gate.status, 'Deployed to Cloudflare Workers');
  assert.equal(gate.tone, 'ok');
});

test('the settings gate row reports a rejected preview publish', () => {
  const deployments = [record({ environment: 'preview', status: 'failed' })];

  const gate = resolveGateStatus(deployments, true);
  assert.equal(gate.status, 'Gate rejected the token');
  assert.equal(gate.tone, 'bad');
});

test('the settings gate row reports the blocked gate only without token evidence', () => {
  const blocked = [
    record({ environment: 'production', status: 'awaiting-authorization' }),
  ];

  assert.equal(
    resolveGateStatus(blocked, false).status,
    'Blocked: CLOUDFLARE_API_TOKEN not configured'
  );
  assert.equal(
    resolveGateStatus(blocked, true).status,
    'Awaiting production authorization'
  );
  assert.equal(
    resolveGateStatus(blocked, null).status,
    'Server deploy status unavailable'
  );
  assert.equal(resolveGateStatus([], true).status, 'No token attempt yet');
});

test('the settings gate row reports a rejected token probe', () => {
  const gate = resolveGateStatus([], true, {
    verified: false,
    detail: 'Cloudflare API rejected the token: Invalid API Token',
  });

  assert.equal(gate.status, 'Gate rejected the token');
  assert.equal(gate.tone, 'bad');
});

test('the settings gate row reports a verified token probe', () => {
  const gate = resolveGateStatus([], true, {
    verified: true,
    detail: 'Cloudflare API token verified (status: active).',
  });

  assert.equal(gate.status, 'Token verified · no publish attempt yet');
  assert.equal(gate.tone, 'ok');
});

test('a recorded publish still beats a stale gate probe', () => {
  const gate = resolveGateStatus(
    [record({ environment: 'preview', status: 'deployed' })],
    true,
    { verified: false, detail: 'Cloudflare API rejected the token: revoked' }
  );

  assert.equal(gate.status, 'Token verified · preview published');
  assert.equal(gate.tone, 'ok');
});

test('the settings gate row ignores the in-app preview sandbox', () => {
  const deployments = [
    record({
      environment: 'preview',
      provider: 'ForgePilot Preview Sandbox',
      status: 'ready-for-preview',
    }),
  ];

  assert.equal(resolveGateStatus(deployments, true).status, 'No token attempt yet');
});
