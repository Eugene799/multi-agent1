import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDeploymentGate } from './deployment-policy';

 test('blocks deployment when checks are missing or incomplete', () => {
  assert.deepEqual(evaluateDeploymentGate([], true), {
    status: 'failed',
    httpStatus: 409,
    notes: 'Production staging blocked: 0/0 saved verification checks passed. Resolve all checks and save the project before retrying.',
  });
  assert.equal(evaluateDeploymentGate([{ status: 'passed' }, { status: 'failed' }], true)?.status, 'failed');
});

test('requires explicit authorization after all checks pass', () => {
  const decision = evaluateDeploymentGate([{ status: 'passed' }, { status: 'repaired' }], false);
  assert.equal(decision?.status, 'awaiting-authorization');
  assert.equal(decision?.httpStatus, 200);
});

test('allows deployment checks to continue only when all checks pass and user authorized', () => {
  assert.equal(evaluateDeploymentGate([{ status: 'passed' }, { status: 'repaired' }], true), null);
});
