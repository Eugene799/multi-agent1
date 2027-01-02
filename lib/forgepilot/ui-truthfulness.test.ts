import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TestResultsView } from '../../components/forgepilot/FilesAndTestsView';
import {
  BuildHistoryView,
  DeploymentSettingsView,
} from '../../components/forgepilot/HistoryDeployAccountView';
import {
  BUILD_REQUIRED_CHECK_IDS,
  FULL_STACK_CHECK_IDS,
} from './build-gates';
import { buildFixtureProject } from './fixture-project';
import type { BuildProject, VerificationCheckResult } from './types';

const noop = () => {};

function fixtureProject(id: string, name = `Build ${id}`): BuildProject {
  return buildFixtureProject({
    id,
    name,
    prompt: 'Test UI truthfulness.',
    packageName: 'ui-truthfulness',
    tableName: 'ui_truthfulness',
    pageTsx: 'export default function Page() { return <main>Test</main>; }',
  });
}

function check(
  id: VerificationCheckResult['id'],
  status: VerificationCheckResult['status']
): VerificationCheckResult {
  return {
    id,
    name: id,
    category: 'Build',
    agentId: 'review-repair-agent',
    status,
    durationMs: status === 'not-run' ? 0 : 5,
    details: `${id} is ${status}.`,
  };
}

function renderTestResults(checks: VerificationCheckResult[]): string {
  return renderToStaticMarkup(
    React.createElement(TestResultsView, {
      project: { ...fixtureProject('proj-ui-tests'), checks },
      onInjectControlledError: noop,
      onRunAutoRepair: noop,
      onReRunChecks: noop,
    })
  );
}

function buttonMarkup(markup: string, label: string): string {
  for (const match of markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)) {
    if (match[0].includes(label)) return match[0];
  }
  return '';
}

test('Test results shows Not Verified when no checks ran', () => {
  const noRows = renderTestResults([]);
  assert.match(noRows, /Not Verified: No Pipeline Checks Have Run/);
  assert.doesNotMatch(noRows, /Build Verified/);
  assert.match(noRows, /No verification checks have run yet\./);

  const allNotRun = renderTestResults(
    [...BUILD_REQUIRED_CHECK_IDS, ...FULL_STACK_CHECK_IDS].map((id) =>
      check(id, 'not-run')
    )
  );
  assert.match(allNotRun, /Not Verified: No Pipeline Checks Have Run/);
  assert.doesNotMatch(allNotRun, /Build Verified/);
});

test('Test results shows Not Verified until every required build check passes', () => {
  const partial = renderTestResults([
    check('dependency-install', 'passed'),
    ...BUILD_REQUIRED_CHECK_IDS.slice(1).map((id) => check(id, 'not-run')),
  ]);
  assert.match(partial, /Not Verified: 1 \/ 1 Pipeline Checks Passed/);
  assert.doesNotMatch(partial, /Build Verified/);
  assert.match(partial, /Some required build checks have not passed\./);

  const verified = renderTestResults([
    ...BUILD_REQUIRED_CHECK_IDS.map((id) => check(id, 'passed')),
    ...FULL_STACK_CHECK_IDS.map((id) => check(id, 'not-run')),
  ]);
  assert.match(
    verified,
    /Build Verified: 4 \/ 4 Pipeline Checks Passed · 2 did not run in this environment/
  );
  assert.doesNotMatch(verified, /Not Verified/);
  assert.match(
    verified,
    /All required build checks passed\. 2 check\(s\) did not run in this environment\./
  );
});

test('Build history disables retention and checkpoint controls for viewers', () => {
  const first = { ...fixtureProject('proj-ui-one'), name: 'First Build' };
  const second = { ...fixtureProject('proj-ui-two'), name: 'Second Build' };
  const props = {
    projects: [first, second],
    activeProject: first,
    retentionDays: 90,
    onRestoreCheckpoint: async () => ({ ok: true }),
    onSelectProject: noop,
    onUpdateRetention: noop,
    onDeleteProject: noop,
    onCreateCheckpoint: noop,
  };

  const viewer = renderToStaticMarkup(
    React.createElement(BuildHistoryView, { ...props, role: 'viewer' })
  );
  const viewerSelect =
    viewer.match(/<select[^>]*id="retention-select"[^>]*>/)?.[0] ?? '';
  assert.match(viewerSelect, /\bdisabled=""/);
  assert.match(viewer, /Read-only access cannot change retention\./);
  assert.match(
    buttonMarkup(viewer, 'Save Checkpoint (+1)'),
    /\bdisabled=""/
  );
  assert.match(buttonMarkup(viewer, 'Delete'), /\bdisabled=""/);
  assert.doesNotMatch(buttonMarkup(viewer, 'Checkpoints'), /\bdisabled=""/);
  assert.match(viewer, /Not verified/);
  assert.doesNotMatch(viewer, /0\/0 passed/);

  const owner = renderToStaticMarkup(
    React.createElement(BuildHistoryView, { ...props, role: 'owner' })
  );
  const ownerSelect =
    owner.match(/<select[^>]*id="retention-select"[^>]*>/)?.[0] ?? '';
  assert.doesNotMatch(ownerSelect, /\bdisabled=""/);
  assert.doesNotMatch(
    buttonMarkup(owner, 'Save Checkpoint (+1)'),
    /\bdisabled=""/
  );
  assert.doesNotMatch(buttonMarkup(owner, 'Delete'), /\bdisabled=""/);
  assert.doesNotMatch(owner, /Read-only access cannot change retention\./);
});

test('Build history shows Not verified until required checks have passed', () => {
  const partial = {
    ...fixtureProject('proj-ui-partial'),
    checks: [check('typescript-validation', 'passed')],
  };
  const historyProps = {
    activeProject: partial,
    retentionDays: 90,
    role: 'owner' as const,
    onRestoreCheckpoint: async () => ({ ok: true }),
    onSelectProject: noop,
    onUpdateRetention: noop,
    onDeleteProject: noop,
    onCreateCheckpoint: noop,
  };
  const partialMarkup = renderToStaticMarkup(
    React.createElement(BuildHistoryView, {
      ...historyProps,
      projects: [partial],
    })
  );
  assert.match(partialMarkup, /Not verified/);
  assert.doesNotMatch(partialMarkup, /text-emerald-700[^>]*>[^<]*passed/);
  assert.match(partialMarkup, />1\/1 passed</);

  const passedProject = {
    ...fixtureProject('proj-ui-verified'),
    checks: BUILD_REQUIRED_CHECK_IDS.map((id) => check(id, 'passed')),
  };
  const verifiedMarkup = renderToStaticMarkup(
    React.createElement(BuildHistoryView, {
      ...historyProps,
      projects: [passedProject],
      activeProject: passedProject,
    })
  );
  assert.doesNotMatch(verifiedMarkup, /Not verified/);
  assert.match(verifiedMarkup, /text-emerald-700[^>]*>4\/4 passed</);
});

test('Deployment blocks read-only viewers before any gate', () => {
  const checks = BUILD_REQUIRED_CHECK_IDS.map((id) => check(id, 'passed'));
  const markup = renderToStaticMarkup(
    React.createElement(DeploymentSettingsView, {
      project: { ...fixtureProject('proj-ui-viewer-deploy'), checks },
      role: 'viewer',
      isAdmin: false,
      onTriggerProductionDeploy: async () => ({
        deployed: false,
        message: '',
      }),
    })
  );
  const checkbox =
    markup.match(
      /<input[^>]*type="checkbox"[^>]*aria-describedby="deploy-authorization-gate"[^>]*>/
    )?.[0] ?? '';
  assert.match(checkbox, /\bdisabled=""/);
  assert.match(markup, /Read-only access cannot publish this build\./);
  assert.match(markup, /Read-only access cannot authorize a publish\./);
  assert.match(
    buttonMarkup(markup, 'Read-only access cannot deploy'),
    /\bdisabled=""/
  );
  assert.match(
    buttonMarkup(markup, 'Read-only access cannot deploy'),
    /aria-describedby="deploy-viewer-gate"/
  );
});

test('Deployment shows the authorization gate unchecked when the build loads', () => {
  const markup = renderToStaticMarkup(
    React.createElement(DeploymentSettingsView, {
      project: fixtureProject('proj-ui-deploy'),
      role: 'owner',
      isAdmin: true,
      onTriggerProductionDeploy: async () => ({
        deployed: false,
        message: '',
      }),
    })
  );
  const checkbox =
    markup.match(
      /<input[^>]*type="checkbox"[^>]*aria-describedby="deploy-authorization-gate"[^>]*>/
    )?.[0] ?? '';
  assert.ok(checkbox, 'the authorization checkbox is rendered');
  assert.doesNotMatch(checkbox, /\bchecked=""/);
  assert.match(
    markup,
    /Publishing stays blocked until you check the authorization box\./
  );
  assert.match(
    buttonMarkup(markup, 'Verification checks block deploy'),
    /\bdisabled=""/
  );
});
