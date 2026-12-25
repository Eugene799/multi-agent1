import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyWorkspaceContent,
  navigationTabFromSearch,
  switchesBuildForms,
} from './view-selection';

test('Build studio and Workspace switches clear the shared build error', () => {
  assert.equal(switchesBuildForms('new-project', 'workspace'), true);
  assert.equal(switchesBuildForms('workspace', 'new-project'), true);
});

test('the Founding 100 catalog is reachable without a saved project', () => {
  assert.equal(emptyWorkspaceContent('founding-100'), 'founding-100');
});

test('a known tab is read from an OAuth redirect query string', () => {
  assert.equal(navigationTabFromSearch('?tab=integrations&github=connected'), 'integrations');
  assert.equal(navigationTabFromSearch('?tab=deployment'), 'deployment');
  assert.equal(navigationTabFromSearch('?tab=unknown'), null);
  assert.equal(navigationTabFromSearch(''), null);
});

test('other tab moves and same-form clicks keep the shared build error', () => {
  assert.equal(switchesBuildForms('new-project', 'new-project'), false);
  assert.equal(switchesBuildForms('workspace', 'workspace'), false);
  assert.equal(switchesBuildForms('new-project', 'dashboard'), false);
  assert.equal(switchesBuildForms('workspace', 'dashboard'), false);
  assert.equal(switchesBuildForms('dashboard', 'new-project'), false);
  assert.equal(switchesBuildForms('dashboard', 'workspace'), false);
});
