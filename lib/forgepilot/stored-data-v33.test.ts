import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all, databaseKind, resetStoreForTests, run, transaction } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createBuildProject } = await import('./engine');
const { repairStoredRecordV33 } = await import('./stored-data-v33');
const { runStoredDataMigrations } = await import('./stored-data-migrations');
const { buildStoredDataDryRunReport, runStoredDataDryRunReport } = await import(
  './stored-data-report'
);
const { writePlatformState } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { filesFingerprint } = await import('./sandbox-verify');

let dbDir = '';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-v33-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function snapshotFiles(dir: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) {
      snapshot[name] = createHash('sha256')
        .update(fs.readFileSync(full))
        .digest('hex');
    }
  }
  return snapshot;
}

function baseProject(id: string, name = 'V33 fixture build') {
  return createBuildProject({
    id,
    name,
    prompt: 'Build a fixture app for stored-data migration v33 tests.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    agentsCatalog: INITIAL_AGENTS,
  });
}

function legacyProjectRecord(
  id: string,
  name = 'V33 legacy build',
  prompt = 'Build a fixture app for stored-data migration v33 tests.'
): Record<string, unknown> {
  const base = baseProject(id, name);
  const record = base as unknown as Record<string, unknown>;
  record.prompt = prompt;
  record.status = 'completed';
  record.elapsedSeconds = 100;
  delete record.elapsedSource;
  record.metFastBuildTarget = true;
  record.targetMissReason = 'Old preset';
  const tasks = base.tasks as unknown as Array<Record<string, unknown>>;
  const firstTask = tasks[0];
  if (firstTask) {
    firstTask.status = 'completed';
    delete firstTask.startedAt;
    delete firstTask.completedAt;
    firstTask.durationMs = 1234;
    firstTask.outputSummary = 'Canned summary';
    firstTask.acceptancePassed = true;
  }
  record.tasks = firstTask ? [firstTask] : [];
  const checks = base.checks.map((check) => {
    if (check.id === 'dependency-install') {
      return {
        ...check,
        status: 'passed',
        durationMs: 500,
        details: 'Verified ready',
      };
    }
    return { ...check, status: 'not-run', durationMs: 0, details: '' };
  });
  record.checks = checks;
  record.deployments = [
    {
      id: `dep-internal-${id}`,
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'ready-for-preview',
      timestamp: new Date(0).toISOString(),
      userAuthorized: false,
      credentialsConfigured: true,
      notes: 'Old internal preview',
      url: `https://preview.forgepilot.internal/${id}`,
    },
    {
      id: `dep-real-${id}`,
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'deployed',
      timestamp: new Date(0).toISOString(),
      userAuthorized: true,
      credentialsConfigured: true,
      notes: 'Real preview',
      url: `https://${id}.example.workers.dev`,
    },
  ];
  record.timings = {
    startedAt: new Date(0).toISOString(),
    endedAt: new Date(0).toISOString(),
    durationMs: -1,
    steps: [],
  };
  return record;
}

test('v33 repair clears legacy claims and durations, then stays idempotent', () => {
  const base = baseProject(
    'proj-v33-unit-legacy',
    'V33 unit legacy build'
  );
  const record = base as unknown as Record<string, unknown>;
  record.status = 'completed';
  record.elapsedSeconds = 114;
  delete record.elapsedSource;
  record.metFastBuildTarget = true;
  record.targetMissReason = 'preset';
  const tasks = base.tasks as unknown as Array<Record<string, unknown>>;
  const legacyTask: Record<string, unknown> = {
    ...(tasks[0] ?? {}),
    status: 'completed',
    durationMs: 2400,
    outputSummary: 'Done',
    acceptancePassed: true,
  };
  delete legacyTask.startedAt;
  delete legacyTask.completedAt;
  const realTask: Record<string, unknown> = {
    ...(tasks[1] ?? tasks[0] ?? {}),
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
  };
  record.tasks = [legacyTask, realTask];
  const passedIds = new Set([
    'dependency-install',
    'typescript-validation',
    'production-build',
    'unit-tests',
    'secret-scanning',
  ]);
  record.checks = base.checks.map((check) => {
    if (passedIds.has(check.id)) {
      return {
        ...check,
        status: check.id === 'secret-scanning' ? 'repaired' : 'passed',
        durationMs: 100,
        details: 'canned',
        diagnostics: 'diag',
        skipped: false,
      };
    }
    if (check.id === 'linting') {
      return { ...check, status: 'not-run', durationMs: 12, details: '' };
    }
    return { ...check, status: 'not-run', durationMs: 0, details: '' };
  });
  record.repairs = [{ id: 'repair-1', durationMs: -5 }];
  record.logs = [{ id: 'log-1', message: 'x', durationMs: 'bad' }];
  record.timings = {
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:00.000Z',
    durationMs: -10,
    steps: [{ id: 'step-1', durationMs: -2 }, 'bad-step'],
  };
  record.deployments = [
    {
      id: 'dep-internal',
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'ready-for-preview',
      timestamp: new Date(0).toISOString(),
      userAuthorized: false,
      credentialsConfigured: true,
      notes: 'Old internal preview',
      url: 'https://preview.forgepilot.internal/unit',
    },
    {
      id: 'dep-old-provider',
      environment: 'preview',
      provider: 'ForgePilot Preview Sandbox',
      status: 'ready-for-preview',
      timestamp: new Date(0).toISOString(),
      userAuthorized: false,
      credentialsConfigured: true,
      notes: 'Old provider',
    },
  ];

  const first = repairStoredRecordV33(record);
  assert.equal(first.changed, true);
  assert.equal(first.counts.resetTasks, 1);
  assert.equal(first.counts.clearedTaskDurations, 1);
  assert.equal(first.counts.removedAcceptanceFlags, 1);
  assert.equal(first.counts.resetChecks, 5);
  assert.equal(first.counts.clearedCheckDurations, 1);
  assert.equal(first.counts.statusChanges, 1);
  assert.equal(first.counts.clearedElapsed, 1);
  assert.equal(first.counts.clearedElapsedSources, 0);
  assert.equal(first.counts.recomputedTargets, 1);
  assert.equal(first.counts.removedPreviewDeployments, 1);
  assert.deepEqual(first.counts.legacyPreviewDeploymentIds, ['dep-internal']);

  const out = first.project;
  assert.equal(out.status, 'running');
  assert.equal(out.elapsedSeconds, null);
  assert.equal(out.metFastBuildTarget, null);
  assert.equal('elapsedSource' in out, false);
  assert.equal('targetMissReason' in out, false);
  assert.deepEqual(out.deployments, []);
  const outTasks = out.tasks as unknown as Array<Record<string, unknown>>;
  assert.equal(outTasks[0]?.status, 'planned');
  assert.equal(outTasks[0]?.durationMs, 0);
  assert.equal('outputSummary' in (outTasks[0] ?? {}), false);
  assert.equal('acceptancePassed' in (outTasks[0] ?? {}), false);
  assert.equal(outTasks[1]?.status, 'completed');
  assert.equal(outTasks[1]?.durationMs, 1000);
  const outChecks = out.checks as unknown as Array<Record<string, unknown>>;
  for (const id of passedIds) {
    const check = outChecks.find((entry) => entry.id === id);
    assert.equal(check?.status, 'not-run', `${id} resets without a real sandbox run`);
    assert.equal(check?.durationMs, 0);
    assert.equal(check?.details, 'no real run recorded');
    assert.equal('diagnostics' in (check ?? {}), false);
    assert.equal('skipped' in (check ?? {}), false);
  }
  const linting = outChecks.find((entry) => entry.id === 'linting');
  assert.equal(linting?.status, 'not-run');
  assert.equal(linting?.durationMs, 0);
  const repairs = out.repairs as unknown as Array<Record<string, unknown>>;
  assert.equal(repairs[0]?.durationMs, 0);
  const logs = out.logs as unknown as Array<Record<string, unknown>>;
  assert.equal('durationMs' in (logs[0] ?? {}), false);
  const timings = out.timings as Record<string, unknown>;
  assert.equal(timings.durationMs, 0);
  const steps = timings.steps as Array<Record<string, unknown>>;
  assert.equal(steps.length, 1);
  assert.equal(steps[0]?.durationMs, 0);
  const warnings = ((out.storedDataWarnings as string[] | undefined) ?? []).join(' ');
  assert.match(warnings, /Stored-data migration v33 repaired this record/);
  assert.match(warnings, /ForgePilot Preview Sandbox/);
  assert.ok(warnings.includes('preview.forgepilot.internal'));

  const second = repairStoredRecordV33(out);
  assert.equal(second.changed, false);
  assert.equal(second.counts.resetTasks, 0);
  assert.equal(second.counts.resetChecks, 0);
  assert.equal(second.counts.statusChanges, 0);
  assert.equal(second.counts.clearedElapsed, 0);
  assert.equal(second.counts.removedPreviewDeployments, 0);
  assert.deepEqual(second.project.storedDataWarnings, out.storedDataWarnings);
});

test('v33 repair keeps timestamped tasks and fresh sandbox checks', () => {
  const base = baseProject('proj-v33-unit-real', 'V33 unit real build');
  const record = base as unknown as Record<string, unknown>;
  record.status = 'completed';
  record.elapsedSeconds = 42;
  record.elapsedSource = 'sandbox-command-time';
  record.metFastBuildTarget = true;
  const tasks = base.tasks as unknown as Array<Record<string, unknown>>;
  record.tasks = [
    {
      ...(tasks[0] ?? {}),
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
    },
  ];
  const required = new Set([
    'dependency-install',
    'typescript-validation',
    'production-build',
    'unit-tests',
  ]);
  record.checks = base.checks.map((check) =>
    required.has(check.id)
      ? { ...check, status: 'passed', durationMs: 100, details: 'Ran in sandbox' }
      : { ...check, status: 'not-run', durationMs: 0, details: '' }
  );
  record.sandboxVerification = {
    ranAt: '2026-01-01T00:00:01.000Z',
    fingerprint: filesFingerprint(base.files),
    rows: base.checks
      .filter((check) => required.has(check.id))
      .map((check) => ({
        ...check,
        status: 'passed',
        durationMs: 100,
        details: 'Ran in sandbox',
      })),
  };

  const result = repairStoredRecordV33(record);
  assert.equal(result.changed, false);
  assert.equal(result.project, record);
  assert.equal(result.counts.resetTasks, 0);
  assert.equal(result.counts.resetChecks, 0);
  assert.equal(result.counts.clearedElapsed, 0);
  assert.equal(result.counts.statusChanges, 0);
  assert.equal(result.counts.recomputedTargets, 0);
  assert.equal(result.project.status, 'completed');
  assert.equal(result.project.elapsedSeconds, 42);
  assert.equal(result.project.elapsedSource, 'sandbox-command-time');
  assert.equal(result.project.metFastBuildTarget, true);
});

test('v33 repair keeps a new demo warning when 50 warnings already exist', () => {
  const base = baseProject(
    'proj-v33-unit-warning-cap',
    'V33 warning cap build'
  );
  const record = base as unknown as Record<string, unknown>;
  record.storedDataWarnings = Array.from(
    { length: 50 },
    (_, index) => `Old warning ${index + 1}`
  );

  const first = repairStoredRecordV33(record, { demoIdentityFlag: true });
  assert.equal(first.changed, true);
  assert.equal(first.counts.flaggedDemo, true);
  const warnings = first.project.storedDataWarnings as string[];
  assert.equal(warnings.length, 50);
  assert.equal(
    warnings[warnings.length - 1],
    'Matches a legacy demo project identity; kept for review.'
  );
  assert.equal(warnings.includes('Old warning 1'), false);

  const second = repairStoredRecordV33(first.project, {
    demoIdentityFlag: true,
  });
  assert.equal(second.changed, false);
  assert.equal(second.counts.flaggedDemo, false);
  assert.deepEqual(second.project.storedDataWarnings, warnings);
});

test('v33 repair resets a stale sandbox row and an invalid elapsed source', () => {
  const base = baseProject('proj-v33-unit-stale', 'V33 unit stale build');
  const record = base as unknown as Record<string, unknown>;
  record.status = 'completed';
  record.elapsedSeconds = 90;
  record.elapsedSource = 'legacy-canned';
  record.metFastBuildTarget = true;
  record.targetMissReason = 'old';
  record.checks = base.checks.map((check) =>
    check.id === 'dependency-install'
      ? {
          ...check,
          status: 'passed',
          durationMs: 1200,
          details: 'Cached result',
        }
      : { ...check, status: 'not-run', durationMs: 0, details: '' }
  );
  record.sandboxVerification = {
    ranAt: '2026-01-01T00:00:00.000Z',
    fingerprint: 'stale-fingerprint',
    rows: [
      {
        ...base.checks[0],
        id: 'dependency-install',
        status: 'passed',
        durationMs: 500,
        details: 'Old sandbox row',
      },
    ],
  };

  const result = repairStoredRecordV33(record);
  assert.equal(result.changed, true);
  assert.equal(result.counts.resetChecks, 1);
  assert.equal(result.counts.clearedElapsed, 1);
  assert.equal(result.counts.clearedElapsedSources, 1);
  assert.equal(result.counts.recomputedTargets, 1);
  assert.equal(result.counts.statusChanges, 1);
  const out = result.project;
  assert.equal(out.status, 'running');
  assert.equal(out.elapsedSeconds, null);
  assert.equal('elapsedSource' in out, false);
  assert.equal(out.metFastBuildTarget, null);
  assert.equal('targetMissReason' in out, false);
  const dependency = (out.checks as unknown as Array<Record<string, unknown>>).find(
    (check) => check.id === 'dependency-install'
  );
  assert.equal(dependency?.status, 'not-run');
  assert.equal(dependency?.durationMs, 0);
  assert.equal(dependency?.details, 'no real run recorded');
  assert.equal(repairStoredRecordV33(out).changed, false);
});

test('migration v33 repairs rows, deletes demo and old preview checks, and is idempotent', async () => {
  const suffix = randomUUID().slice(0, 12);
  const workspaceId = `ws-v33-${suffix}`;
  const otherWorkspaceId = `ws-v33-other-${suffix}`;
  const projectId = `proj-v33-${suffix}`;
  const flaggedId = `proj-flagged-${suffix}`;
  const demoId = 'proj-sla-portal';
  const now = new Date().toISOString();
  const legacyRaw = JSON.stringify(legacyProjectRecord(projectId));
  const demoRaw = JSON.stringify(
    legacyProjectRecord(
      demoId,
      'Sentinel SLA & Incident Portal',
      'Build a customer onboarding & SLA tracking portal with team workspaces, role-based access, PostgreSQL schema migrations, and webhook alerts.'
    )
  );
  const flaggedRaw = JSON.stringify({
    ...baseProject(flaggedId, 'ClauseGuard AI Risk Analyzer'),
    prompt: 'A different prompt that must stay.',
  });
  const reviewLinkId = `link-v33-${suffix}`;
  const releaseLegacyId = `release-legacy-${suffix}`;
  const releaseRealId = `release-real-${suffix}`;
  const cleanupIds = [projectId, flaggedId, demoId];

  const insertPreviewCheck = async (
    workspace: string,
    project: string,
    deployment: string
  ) => {
    await run(
      `INSERT INTO preview_checks
         (workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
      [workspace, project, deployment, now, 'check', now]
    );
  };
  const insertRelease = async (
    id: string,
    workspace: string,
    project: string,
    workerUrl: string,
    notes: string
  ) => {
    await run(
      `INSERT INTO project_releases
         (id, workspace_id, project_id, checkpoint_version, build_key,
          worker_name, worker_url, worker_module, worker_metadata, status,
          is_active, created_by, created_at, activated_at, superseded_at, notes)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, '{}', 'active', 0, 'test-user', ?, ?, NULL, ?)`,
      [
        id,
        workspace,
        project,
        `build-${id}`,
        `worker-${id}`,
        workerUrl,
        `module-${id}`,
        now,
        now,
        notes,
      ]
    );
  };

  try {
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [demoId, 'Sentinel SLA & Incident Portal', 'completed', 'quick', now, demoRaw, 'ws-default']
    );
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [projectId, 'V33 legacy build', 'completed', 'quick', now, legacyRaw, workspaceId]
    );
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [flaggedId, 'ClauseGuard AI Risk Analyzer', 'running', 'quick', now, flaggedRaw, otherWorkspaceId]
    );
    await run(
      `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
       VALUES (?, ?, 1, ?, ?)`,
      [workspaceId, projectId, now, legacyRaw]
    );
    await run(
      `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
       VALUES (?, ?, 1, ?, ?)`,
      ['ws-default', demoId, now, demoRaw]
    );
    await run(
      `INSERT INTO project_review_links
         (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
          snapshot_data, created_by, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, 'test-user', ?)`,
      [reviewLinkId, workspaceId, projectId, `hash-${suffix}`, `key-${suffix}`, legacyRaw, now]
    );
    await insertPreviewCheck('ws-default', demoId, `dep-preview-${demoId}`);
    await insertPreviewCheck(workspaceId, projectId, `dep-internal-${projectId}`);
    await insertPreviewCheck(workspaceId, projectId, `dep-real-${projectId}`);
    await insertRelease(
      releaseLegacyId,
      workspaceId,
      projectId,
      'https://preview.forgepilot.internal/old-release',
      'First release'
    );
    await insertRelease(
      releaseRealId,
      workspaceId,
      projectId,
      'https://real.workers.dev/release',
      'Real release'
    );

    const applied = await transaction((tx) => runStoredDataMigrations(tx, 32));
    assert.deepEqual(
      applied.map((entry) => entry.version),
      [33, 34, 35]
    );
    const result = applied[0]?.result as Record<string, unknown>;
    assert.equal(result.dryRun, false);
    assert.equal(result.repairedProjects, 2);
    assert.equal(result.repairedSnapshots, 2);
    assert.equal(result.resetTasks, 3);
    assert.equal(result.clearedTaskDurations, 3);
    assert.equal(result.removedAcceptanceFlags, 3);
    assert.equal(result.resetChecks, 3);
    assert.equal(result.clearedCheckDurations, 0);
    assert.equal(result.statusChanges, 3);
    assert.equal(result.clearedElapsed, 3);
    assert.equal(result.clearedElapsedSources, 0);
    assert.equal(result.recomputedTargets, 3);
    assert.equal(result.demoDeleted, 1);
    assert.equal(result.flaggedDemoRows, 1);
    assert.equal(result.removedPreviewDeployments, 3);
    assert.equal(result.previewRowsRemoved, 2);
    assert.equal(result.flaggedReleaseRows, 1);

    const projects = await all<{
      id: string;
      status: string;
      workspace_id: string;
      data: string;
    }>('SELECT id, status, workspace_id, data FROM projects WHERE id IN (?, ?, ?)', cleanupIds);
    assert.equal(projects.some((row) => row.id === demoId), false, 'legacy demo row is removed');
    const storedProject = projects.find((row) => row.id === projectId);
    assert.ok(storedProject);
    assert.equal(storedProject.status, 'running');
    const parsedProject = JSON.parse(storedProject.data) as Record<string, unknown>;
    assert.equal(parsedProject.status, 'running');
    assert.equal(parsedProject.elapsedSeconds, null);
    assert.equal(parsedProject.metFastBuildTarget, null);
    assert.equal('elapsedSource' in parsedProject, false);
    assert.equal('targetMissReason' in parsedProject, false);
    const deployments = parsedProject.deployments as Array<{ id: string }>;
    assert.deepEqual(deployments.map((entry) => entry.id), [`dep-real-${projectId}`]);
    const tasks = parsedProject.tasks as Array<Record<string, unknown>>;
    assert.equal(tasks[0]?.status, 'planned');
    assert.equal(tasks[0]?.durationMs, 0);
    assert.equal('acceptancePassed' in (tasks[0] ?? {}), false);
    const checks = parsedProject.checks as Array<Record<string, unknown>>;
    const dependency = checks.find((entry) => entry.id === 'dependency-install');
    assert.equal(dependency?.status, 'not-run');
    assert.equal(dependency?.details, 'no real run recorded');
    assert.match((parsedProject.storedDataWarnings as string[]).join(' '), /Stored-data migration v33/);
    assert.ok((parsedProject.storedDataWarnings as string[]).join(' ').includes('preview.forgepilot.internal'));
    const storedFlagged = projects.find((row) => row.id === flaggedId);
    assert.ok(storedFlagged);
    assert.equal(storedFlagged.workspace_id, otherWorkspaceId, 'demo-like row outside ws-default stays');
    const parsedFlagged = JSON.parse(storedFlagged.data) as Record<string, unknown>;
    assert.ok((parsedFlagged.storedDataWarnings as string[]).join(' ').includes('Matches a legacy demo project identity; kept for review.'));

    const snapshots = await all<{ data: string }>(
      'SELECT data FROM checkpoint_snapshots WHERE project_id = ?',
      [projectId]
    );
    assert.equal(snapshots.length, 1);
    const parsedSnapshot = JSON.parse(String(snapshots[0]?.data)) as Record<string, unknown>;
    assert.equal(parsedSnapshot.status, 'running');
    assert.equal(parsedSnapshot.elapsedSeconds, null);
    assert.deepEqual(
      (parsedSnapshot.deployments as Array<{ id: string }>).map((entry) => entry.id),
      [`dep-real-${projectId}`]
    );
    const review = await all<{ snapshot_data: string }>(
      'SELECT snapshot_data FROM project_review_links WHERE id = ?',
      [reviewLinkId]
    );
    const parsedReview = JSON.parse(String(review[0]?.snapshot_data)) as Record<string, unknown>;
    assert.equal(parsedReview.status, 'running');
    assert.match((parsedReview.storedDataWarnings as string[]).join(' '), /Stored-data migration v33/);

    const checksLeft = await all<{ project_id: string; deployment_id: string }>(
      'SELECT project_id, deployment_id FROM preview_checks WHERE project_id IN (?, ?, ?)',
      cleanupIds
    );
    assert.deepEqual(
      checksLeft.map((row) => ({
        project_id: row.project_id,
        deployment_id: row.deployment_id,
      })),
      [{ project_id: projectId, deployment_id: `dep-real-${projectId}` }]
    );
    const demoRows = await all<{ id: string }>('SELECT id FROM projects WHERE id = ?', [demoId]);
    assert.equal(demoRows.length, 0);
    const demoSnapshots = await all<{ project_id: string }>(
      'SELECT project_id FROM checkpoint_snapshots WHERE project_id = ?',
      [demoId]
    );
    assert.equal(demoSnapshots.length, 0);

    const releases = await all<{ id: string; worker_url: string; worker_module: string; notes: string }>(
      'SELECT id, worker_url, worker_module, notes FROM project_releases WHERE id IN (?, ?) ORDER BY id',
      [releaseLegacyId, releaseRealId]
    );
    const legacyRelease = releases.find((row) => row.id === releaseLegacyId);
    const realRelease = releases.find((row) => row.id === releaseRealId);
    assert.ok(legacyRelease);
    assert.ok(realRelease);
    assert.ok(legacyRelease.notes.includes('First release | Uses legacy internal preview host preview.forgepilot.internal. Kept for rollback history.'));
    assert.equal(legacyRelease.worker_module, `module-${releaseLegacyId}`, 'release artifact stays');
    assert.equal(legacyRelease.worker_url, 'https://preview.forgepilot.internal/old-release');
    assert.equal(realRelease.notes, 'Real release');

    const second = await transaction((tx) => runStoredDataMigrations(tx, 32));
    const secondResult = second[0]?.result as Record<string, unknown>;
    assert.equal(secondResult.repairedProjects, 0);
    assert.equal(secondResult.repairedSnapshots, 0);
    assert.equal(secondResult.resetTasks, 0);
    assert.equal(secondResult.resetChecks, 0);
    assert.equal(secondResult.statusChanges, 0);
    assert.equal(secondResult.clearedElapsed, 0);
    assert.equal(secondResult.demoDeleted, 0);
    assert.equal(secondResult.flaggedDemoRows, 0);
    assert.equal(secondResult.removedPreviewDeployments, 0);
    assert.equal(secondResult.previewRowsRemoved, 0);
    assert.equal(secondResult.flaggedReleaseRows, 0);
    const projectAfter = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    assert.equal(projectAfter[0]?.data, storedProject.data, 'second run does not rewrite rows');
    const flaggedAfter = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [flaggedId]
    );
    assert.equal(flaggedAfter[0]?.data, storedFlagged.data);
    const releasesAfter = await all<{ id: string; notes: string }>(
      'SELECT id, notes FROM project_releases WHERE id IN (?, ?) ORDER BY id',
      [releaseLegacyId, releaseRealId]
    );
    assert.deepEqual(
      releasesAfter.map((row) => row.notes),
      releases.map((row) => row.notes)
    );
  } finally {
    await run(
      `DELETE FROM preview_checks WHERE project_id IN (?, ?, ?)`,
      cleanupIds
    );
    await run(
      `DELETE FROM project_review_links WHERE project_id IN (?, ?, ?)`,
      cleanupIds
    );
    await run(
      `DELETE FROM checkpoint_snapshots WHERE project_id IN (?, ?, ?)`,
      cleanupIds
    );
    await run(
      `DELETE FROM project_releases WHERE id IN (?, ?)`,
      [releaseLegacyId, releaseRealId]
    );
    await run(
      `DELETE FROM projects WHERE id IN (?, ?, ?)`,
      cleanupIds
    );
  }
});

test('store write guard blocks legacy demo ids in ws-default only', async () => {
  const suffix = randomUUID().slice(0, 12);
  const demoId = 'proj-apex-robotics';
  const otherWorkspace = `ws-guard-${suffix}`;
  const demoProject = {
    ...baseProject(demoId, 'Apex Robotics Industrial Launch'),
    prompt: 'A custom prompt for the write guard test.',
  };
  try {
    await writePlatformState('ws-default', {
      agents: INITIAL_AGENTS,
      projects: [demoProject],
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      retentionDays: 30,
    });
    const defaultRows = await all<{ id: string }>(
      'SELECT id FROM projects WHERE id = ?',
      [demoId]
    );
    assert.equal(defaultRows.length, 0, 'legacy demo id is not written to ws-default');

    const now = new Date().toISOString();
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id, deleted_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?)`,
      [demoId, 'Deleted demo', 'running', 'quick', now, 'ws-default', now]
    );
    await writePlatformState('ws-default', {
      agents: INITIAL_AGENTS,
      projects: [],
      restoredProjectIds: [demoId],
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      retentionDays: 30,
    });
    const tombstone = await all<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM projects WHERE id = ?',
      [demoId]
    );
    assert.ok(
      tombstone[0]?.deleted_at,
      'legacy demo id is not restored in ws-default'
    );
    await run('DELETE FROM projects WHERE id = ?', [demoId]);

    await writePlatformState(otherWorkspace, {
      agents: INITIAL_AGENTS,
      projects: [demoProject],
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      retentionDays: 30,
    });
    const otherRows = await all<{ id: string; workspace_id: string }>(
      'SELECT id, workspace_id FROM projects WHERE id = ?',
      [demoId]
    );
    assert.deepEqual(
      otherRows.map((row) => ({ id: row.id, workspace_id: row.workspace_id })),
      [{ id: demoId, workspace_id: otherWorkspace }]
    );
  } finally {
    await run('DELETE FROM checkpoint_snapshots WHERE project_id = ?', [demoId]);
    await run('DELETE FROM projects WHERE id = ?', [demoId]);
  }
});

test('dry-run report matches a real v33 run and leaves the SQLite folder unchanged', async () => {
  if ((await databaseKind()) === 'postgres') return;
  const suffix = randomUUID().slice(0, 12);
  const workspaceId = `ws-report-${suffix}`;
  const projectId = `proj-report-${suffix}`;
  const demoId = 'proj-contract-ai';
  const releaseId = `release-report-${suffix}`;
  const now = new Date().toISOString();
  const legacyRaw = JSON.stringify(legacyProjectRecord(projectId));
  const demoRaw = JSON.stringify(
    legacyProjectRecord(
      demoId,
      'ClauseGuard AI Risk Analyzer',
      'Build a contract clause risk analyzer that extracts obligations into structured tables using server-side Ollama Cloud routing and redline export.'
    )
  );

  try {
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [projectId, 'V33 legacy build', 'completed', 'quick', now, legacyRaw, workspaceId]
    );
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [demoId, 'ClauseGuard AI Risk Analyzer', 'completed', 'quick', now, demoRaw, 'ws-default']
    );
    await run(
      `INSERT INTO preview_checks
         (workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
       VALUES (?, ?, ?, ?, 1, 'old', ?), (?, ?, ?, ?, 1, 'real', ?)`,
      [
        workspaceId,
        projectId,
        `dep-internal-${projectId}`,
        now,
        now,
        workspaceId,
        projectId,
        `dep-real-${projectId}`,
        now,
        now,
      ]
    );
    await run(
      `INSERT INTO preview_checks
         (workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
       VALUES (?, ?, ?, ?, 1, 'demo', ?)`,
      ['ws-default', demoId, `dep-preview-${demoId}`, now, now]
    );
    await run(
      `INSERT INTO project_releases
         (id, workspace_id, project_id, checkpoint_version, build_key,
          worker_name, worker_url, worker_module, worker_metadata, status,
          is_active, created_by, created_at, activated_at, superseded_at, notes)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, '{}', 'active', 0, 'test-user', ?, ?, NULL, '')`,
      [
        releaseId,
        workspaceId,
        projectId,
        `build-${releaseId}`,
        `worker-${releaseId}`,
        'https://preview.forgepilot.internal/release',
        `module-${releaseId}`,
        now,
        now,
      ]
    );
    await run('PRAGMA user_version = 32');

    const beforeReport = snapshotFiles(dbDir);
    const report = await runStoredDataDryRunReport({
      sqlitePath: process.env.FORGEPILOT_DB_PATH,
      databaseUrl: 'postgres://invalid.invalid/never-opened',
    });
    const afterReport = snapshotFiles(dbDir);
    assert.deepEqual(
      afterReport,
      beforeReport,
      'the report changes no file in the SQLite folder'
    );
    assert.equal(report.dryRun, true);
    assert.equal(report.database, 'sqlite');
    assert.equal(report.currentVersion, 32);
    assert.equal(report.targetVersion, 35);
    assert.deepEqual(report.pendingVersions, [33, 34, 35]);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.migrations.length, 3);
    assert.equal(report.migrations[0]?.version, 33);
    assert.equal(report.migrations[0]?.supported, true);
    assert.equal(report.migrations[2]?.version, 35);
    assert.equal(report.migrations[2]?.supported, true);
    const v35Report = report.migrations[2]?.result as Record<string, unknown>;
    assert.equal(v35Report.dryRun, true);
    const reportResult = report.migrations[0]?.result;
    assert.ok(reportResult);
    assert.equal(reportResult.dryRun, true);
    assert.equal(reportResult.repairedProjects, 1);
    assert.equal(reportResult.resetTasks, 1);
    assert.equal(reportResult.resetChecks, 1);
    assert.equal(reportResult.statusChanges, 1);
    assert.equal(reportResult.clearedElapsed, 1);
    assert.equal(reportResult.demoDeleted, 1);
    assert.equal(reportResult.removedPreviewDeployments, 1);
    assert.equal(reportResult.previewRowsRemoved, 2);
    assert.equal(reportResult.flaggedReleaseRows, 1);
    assert.equal(reportResult.flaggedDemoRows, 0);

    const versionRows = await all<{ user_version: number | string }>('PRAGMA user_version');
    assert.equal(Number(versionRows[0]?.user_version), 32, 'report leaves user_version unchanged');
    const projectRow = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    assert.equal(projectRow[0]?.data, legacyRaw, 'report leaves project rows unchanged');
    const demoRow = await all<{ id: string }>('SELECT id FROM projects WHERE id = ?', [demoId]);
    assert.equal(demoRow.length, 1, 'report leaves the demo row in place');
    const checksBefore = await all<{ deployment_id: string }>(
      'SELECT deployment_id FROM preview_checks WHERE project_id = ? ORDER BY deployment_id',
      [projectId]
    );
    assert.equal(checksBefore.length, 2);
    const releaseBefore = await all<{ notes: string }>(
      'SELECT notes FROM project_releases WHERE id = ?',
      [releaseId]
    );
    assert.equal(releaseBefore[0]?.notes, '');

    const applied = await transaction((tx) => runStoredDataMigrations(tx, 32));
    const realResult = applied[0]?.result as Record<string, unknown>;
    assert.deepEqual(
      { ...realResult, dryRun: true },
      reportResult,
      'the dry-run report counts match the real v33 migration'
    );
    const projectAfter = await all<{ data: string }>(
      'SELECT data FROM projects WHERE id = ?',
      [projectId]
    );
    assert.notEqual(projectAfter[0]?.data, legacyRaw);
    const demoAfter = await all<{ id: string }>('SELECT id FROM projects WHERE id = ?', [demoId]);
    assert.equal(demoAfter.length, 0);
    const checksAfter = await all<{ deployment_id: string }>(
      'SELECT deployment_id FROM preview_checks WHERE project_id = ?',
      [projectId]
    );
    assert.deepEqual(
      checksAfter.map((row) => row.deployment_id),
      [`dep-real-${projectId}`]
    );
    const releaseAfter = await all<{ notes: string }>(
      'SELECT notes FROM project_releases WHERE id = ?',
      [releaseId]
    );
    assert.ok(String(releaseAfter[0]?.notes).includes('preview.forgepilot.internal'));
  } finally {
    await run('PRAGMA user_version = 35').catch(() => undefined);
    await run('DELETE FROM preview_checks WHERE project_id IN (?, ?)', [projectId, demoId]);
    await run('DELETE FROM checkpoint_snapshots WHERE project_id IN (?, ?)', [projectId, demoId]);
    await run('DELETE FROM project_releases WHERE id = ?', [releaseId]);
    await run('DELETE FROM projects WHERE id IN (?, ?)', [projectId, demoId]);
  }
});

test('dry-run report at version 30 previews all pending migrations without writing', async () => {
  const db: import('./db').Db = {
    all: async <T>(sql: string) => {
      if (sql === 'PRAGMA user_version') {
        return [{ user_version: 30 }] as unknown as T[];
      }
      return [] as unknown as T[];
    },
    run: async () => {
      throw new Error('dry-run report must not write');
    },
  };
  const report = await buildStoredDataDryRunReport(db, { database: 'sqlite' });
  assert.equal(report.currentVersion, 30);
  assert.deepEqual(report.pendingVersions, [31, 32, 33, 34, 35]);
  assert.deepEqual(
    report.migrations.map((migration) => [
      migration.version,
      migration.supported,
    ]),
    [
      [31, true],
      [32, true],
      [33, true],
      [34, true],
      [35, true],
    ]
  );
  assert.equal(
    report.warnings.some((warning) => warning.includes('No dry-run report exists')),
    false,
    'every pending migration has a preview'
  );
  assert.match(report.warnings.join(' '), /runs the migrations in order/);
  const legacy = report.migrations[0]?.result as Record<string, unknown>;
  assert.equal(legacy.dryRun, true);
  assert.equal(legacy.deletedProjects, 0);
  assert.equal(legacy.cleanedProjects, 0);
  assert.equal(legacy.removedDeployments, 0);
  assert.equal(legacy.cleanedSnapshots, 0);
  assert.equal(legacy.legacyMarkerRemoved, false);
  const drift = report.migrations[1]?.result as Record<string, unknown>;
  assert.equal(drift.dryRun, true);
  assert.equal(drift.repairedProjects, 0);
  assert.equal(drift.repairedSnapshots, 0);
  assert.equal(drift.warningCount, 0);
  const result = report.migrations[2]?.result as Record<string, unknown>;
  assert.equal(result.dryRun, true);
  assert.equal(result.repairedProjects, 0);
  const v35 = report.migrations[4]?.result as Record<string, unknown>;
  assert.equal(v35.dryRun, true);
  assert.equal(v35.repairedProjects, 0);
  assert.equal(v35.clearedElapsed, 0);
  assert.equal(v35.orphanSnapshots, 0);
});

test('dry-run report leaves a closed SQLite WAL database folder unchanged', async () => {
  if ((await databaseKind()) === 'postgres') return;
  const originalPath = process.env.FORGEPILOT_DB_PATH;
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'forgepilot-report-closed-')
  );
  const file = path.join(dir, 'report.db');
  const now = new Date().toISOString();
  const projectId = 'proj-report-closed';
  try {
    process.env.FORGEPILOT_DB_PATH = file;
    await resetStoreForTests();
    await all('SELECT 1');
    await run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        projectId,
        'V33 closed report build',
        'completed',
        'quick',
        now,
        JSON.stringify(legacyProjectRecord(projectId)),
        'ws-report-closed',
      ]
    );
    await run('PRAGMA user_version = 32');
    await resetStoreForTests();

    const before = snapshotFiles(dir);
    const report = await runStoredDataDryRunReport({ sqlitePath: file });
    const after = snapshotFiles(dir);
    assert.deepEqual(
      after,
      before,
      'closed SQLite folder stays byte-for-byte unchanged'
    );
    assert.equal(report.database, 'sqlite');
    assert.equal(report.currentVersion, 32);
    assert.equal(report.migrations.length, 3);
    const result = report.migrations[0]?.result as Record<string, unknown>;
    assert.equal(result.repairedProjects, 1);
    assert.equal(result.resetTasks, 1);
    assert.equal(result.resetChecks, 1);
    assert.equal(result.statusChanges, 1);
    assert.equal(result.clearedElapsed, 1);
  } finally {
    if (originalPath === undefined) delete process.env.FORGEPILOT_DB_PATH;
    else process.env.FORGEPILOT_DB_PATH = originalPath;
    await resetStoreForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
