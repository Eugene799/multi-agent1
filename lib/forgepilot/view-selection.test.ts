import { test } from 'node:test';
import assert from 'node:assert/strict';
import { switchesBuildForms } from './view-selection';

test('Build studio and Workspace switches clear the shared build error', () => {
  assert.equal(switchesBuildForms('new-project', 'workspace'), true);
  assert.equal(switchesBuildForms('workspace', 'new-project'), true);
});

test('other tab moves and same-form clicks keep the shared build error', () => {
  assert.equal(switchesBuildForms('new-project', 'new-project'), false);
  assert.equal(switchesBuildForms('workspace', 'workspace'), false);
  assert.equal(switchesBuildForms('new-project', 'dashboard'), false);
  assert.equal(switchesBuildForms('workspace', 'dashboard'), false);
  assert.equal(switchesBuildForms('dashboard', 'new-project'), false);
  assert.equal(switchesBuildForms('dashboard', 'workspace'), false);
});
