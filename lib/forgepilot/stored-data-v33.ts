import type { Db } from './db';
import { deriveBuildStatusFromChecks } from './build-gates';
import {
  deleteLegacyDemoProjects,
  isLegacyPreviewDeployment,
  isLegacySeededDemoProjectId,
  LEGACY_PREVIEW_HOST,
  LEGACY_WORKSPACE_ID,
  matchesLegacyDemoIdentity,
} from './legacy-data-cleanup';
import { sandboxMatchesFiles } from './sandbox-verify';
import {
  mergeStoredDataWarnings,
  repairStoredProjectTypeDrift,
} from './stored-record-drift';
import type {
  GeneratedProjectFile,
  SandboxVerification,
  VerificationCheckResult,
} from './types';

export const ELAPSED_SOURCES = new Set(['measured-build', 'sandbox-command-time']);
const NON_SANDBOX_CHECK_IDS = new Set<VerificationCheckResult['id']>([
  'dependency-install',
  'production-build',
  'unit-tests',
  'route-page-checks',
  'api-endpoint-checks',
  'database-schema-checks',
  'secret-scanning',
  'security-review',
  'responsive-layout',
]);
const DEMO_IDENTITY_WARNING =
  'Matches a legacy demo project identity; kept for review.';
const RELEASE_PREVIEW_FLAG = `Uses legacy internal preview host ${LEGACY_PREVIEW_HOST}. Kept for rollback history.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStoredRecord(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasValidTaskTimestamps(task: Record<string, unknown>): boolean {
  if (
    typeof task.startedAt !== 'string' ||
    typeof task.completedAt !== 'string'
  ) {
    return false;
  }
  const started = Date.parse(task.startedAt);
  const completed = Date.parse(task.completedAt);
  return (
    Number.isFinite(started) &&
    Number.isFinite(completed) &&
    completed >= started
  );
}

function freshSandboxPassedCheckIds(
  project: Record<string, unknown>
): Set<string> {
  const sandbox = project.sandboxVerification;
  if (
    !isRecord(sandbox) ||
    !Array.isArray(sandbox.rows) ||
    !Array.isArray(project.files)
  ) {
    return new Set();
  }
  const files = project.files.filter(isRecord) as unknown as GeneratedProjectFile[];
  const typedSandbox = sandbox as unknown as SandboxVerification;
  if (!sandboxMatchesFiles(files, typedSandbox)) return new Set();
  const ids = new Set<string>();
  for (const row of sandbox.rows) {
    if (
      isRecord(row) &&
      typeof row.id === 'string' &&
      (row.status === 'passed' || row.status === 'repaired')
    ) {
      ids.add(row.id);
    }
  }
  return ids;
}

export interface StoredDataV33RecordCounts {
  resetTasks: number;
  clearedTaskDurations: number;
  removedAcceptanceFlags: number;
  resetChecks: number;
  clearedCheckDurations: number;
  statusChanges: number;
  clearedElapsed: number;
  clearedElapsedSources: number;
  recomputedTargets: number;
  removedPreviewDeployments: number;
  legacyPreviewDeploymentIds: string[];
  flaggedDemo: boolean;
}

export interface StoredDataV33RepairOptions {
  demoIdentityFlag?: boolean;
}

function emptyRecordCounts(): StoredDataV33RecordCounts {
  return {
    resetTasks: 0,
    clearedTaskDurations: 0,
    removedAcceptanceFlags: 0,
    resetChecks: 0,
    clearedCheckDurations: 0,
    statusChanges: 0,
    clearedElapsed: 0,
    clearedElapsedSources: 0,
    recomputedTargets: 0,
    removedPreviewDeployments: 0,
    legacyPreviewDeploymentIds: [],
    flaggedDemo: false,
  };
}

/**
 * Repairs one stored project, checkpoint or review snapshot. It first applies
 * the general type-drift repairs, then removes legacy claims, invalid
 * durations, fake passes, preset timings and old preview records. Passing
 * `demoIdentityFlag` adds a visible warning without deleting the record.
 */
export function repairStoredRecordV33<T>(
  input: T,
  options: StoredDataV33RepairOptions = {}
): { project: T; changed: boolean; counts: StoredDataV33RecordCounts } {
  const counts = emptyRecordCounts();
  if (!isRecord(input)) {
    return { project: input, changed: false, counts };
  }
  const original = input as Record<string, unknown>;
  const legacyPreviewDeployments = Array.isArray(original.deployments)
    ? original.deployments.filter(isLegacyPreviewDeployment)
    : [];
  counts.removedPreviewDeployments = legacyPreviewDeployments.length;
  counts.legacyPreviewDeploymentIds = legacyPreviewDeployments
    .map((deployment) =>
      isRecord(deployment) && typeof deployment.id === 'string'
        ? deployment.id
        : null
    )
    .filter((id): id is string => id !== null);

  const driftRepaired = repairStoredProjectTypeDrift(input);
  if (!isRecord(driftRepaired.project)) {
    return { project: driftRepaired.project, changed: driftRepaired.changed, counts };
  }
  const next: Record<string, unknown> = {
    ...(driftRepaired.project as unknown as Record<string, unknown>),
  };

  const inputTasks = Array.isArray(next.tasks)
    ? (next.tasks as unknown[]).filter(isRecord)
    : [];
  const legacyTaskMarker = inputTasks.some((task) => {
    if ('acceptancePassed' in task) return true;
    if (
      task.status === 'completed' ||
      task.status === 'repaired' ||
      task.status === 'running'
    ) {
      return !hasValidTaskTimestamps(task);
    }
    return false;
  });
  let tasksChanged = false;
  const nextTasks = inputTasks.map((task) => {
    let taskChanged = false;
    const updated: Record<string, unknown> = { ...task };
    if ('acceptancePassed' in updated) {
      delete updated.acceptancePassed;
      counts.removedAcceptanceFlags += 1;
      taskChanged = true;
    }
    const validTimestamps = hasValidTaskTimestamps(updated);
    if (
      !validTimestamps &&
      typeof updated.durationMs === 'number' &&
      updated.durationMs !== 0
    ) {
      updated.durationMs = 0;
      counts.clearedTaskDurations += 1;
      taskChanged = true;
    }
    if (
      (updated.status === 'completed' || updated.status === 'repaired') &&
      !validTimestamps
    ) {
      updated.status = 'planned';
      if ('outputSummary' in updated) delete updated.outputSummary;
      counts.resetTasks += 1;
      taskChanged = true;
    }
    if (taskChanged) {
      tasksChanged = true;
      return updated;
    }
    return task;
  });

  const inputChecks = Array.isArray(next.checks)
    ? (next.checks as unknown[]).filter(isRecord)
    : [];
  const freshSandboxPassed = freshSandboxPassedCheckIds(next);
  const legacyCheckMarker = inputChecks.some((check) => {
    if (check.status !== 'passed' && check.status !== 'repaired') return false;
    const id = typeof check.id === 'string' ? check.id : '';
    return (
      NON_SANDBOX_CHECK_IDS.has(id as VerificationCheckResult['id']) &&
      !freshSandboxPassed.has(id)
    );
  });
  const legacyRecord = legacyTaskMarker || legacyCheckMarker;
  let checksChanged = false;
  const nextChecks = inputChecks.map((check) => {
    let checkChanged = false;
    const updated: Record<string, unknown> = { ...check };
    const status = updated.status;
    if (status === 'not-run' || status === 'pending' || status === 'running') {
      if (typeof updated.durationMs === 'number' && updated.durationMs !== 0) {
        updated.durationMs = 0;
        counts.clearedCheckDurations += 1;
        checkChanged = true;
      }
    }
    if (status === 'passed' || status === 'repaired') {
      const id = typeof updated.id === 'string' ? updated.id : '';
      const fresh = freshSandboxPassed.has(id);
      const nonSandbox = NON_SANDBOX_CHECK_IDS.has(
        id as VerificationCheckResult['id']
      );
      if ((nonSandbox && !fresh) || (legacyRecord && !fresh)) {
        updated.status = 'not-run';
        updated.durationMs = 0;
        updated.details = 'no real run recorded';
        delete updated.diagnostics;
        delete updated.skipped;
        counts.resetChecks += 1;
        checkChanged = true;
      }
    }
    if (checkChanged) {
      checksChanged = true;
      return updated;
    }
    return check;
  });

  if (tasksChanged) next.tasks = nextTasks;
  if (checksChanged) next.checks = nextChecks;

  let elapsedChanged = false;
  const rawElapsedSource = next.elapsedSource;
  let invalidElapsedSource = false;
  if (
    rawElapsedSource !== undefined &&
    (typeof rawElapsedSource !== 'string' ||
      !ELAPSED_SOURCES.has(rawElapsedSource))
  ) {
    delete next.elapsedSource;
    counts.clearedElapsedSources += 1;
    elapsedChanged = true;
    invalidElapsedSource = true;
  }
  let elapsedSeconds: number | null =
    typeof next.elapsedSeconds === 'number' &&
    Number.isFinite(next.elapsedSeconds) &&
    next.elapsedSeconds >= 0
      ? next.elapsedSeconds
      : null;
  if (
    elapsedSeconds === null &&
    next.elapsedSeconds !== null &&
    next.elapsedSeconds !== undefined
  ) {
    next.elapsedSeconds = null;
    elapsedChanged = true;
  }
  const shouldClearLegacyElapsed =
    elapsedSeconds !== null &&
    (invalidElapsedSource ||
      (legacyRecord && next.elapsedSource === undefined));
  if (shouldClearLegacyElapsed) {
    next.elapsedSeconds = null;
    elapsedSeconds = null;
    counts.clearedElapsed += 1;
    elapsedChanged = true;
  }
  if (next.elapsedSeconds === undefined) {
    next.elapsedSeconds = null;
    elapsedChanged = true;
  } else if (next.elapsedSeconds !== elapsedSeconds) {
    next.elapsedSeconds = elapsedSeconds;
    elapsedChanged = true;
  }
  if ('targetMissReason' in next) {
    delete next.targetMissReason;
    elapsedChanged = true;
  }
  const targetSeconds =
    typeof next.targetSeconds === 'number' &&
    Number.isFinite(next.targetSeconds) &&
    next.targetSeconds > 0
      ? next.targetSeconds
      : 180;
  const metFastBuildTarget =
    elapsedSeconds === null ? null : elapsedSeconds <= targetSeconds;
  if (next.metFastBuildTarget !== metFastBuildTarget) {
    next.metFastBuildTarget = metFastBuildTarget;
    counts.recomputedTargets += 1;
    elapsedChanged = true;
  }

  let statusChanged = false;
  const derivedStatus = deriveBuildStatusFromChecks(
    nextChecks.map((check) => ({
      id: String(check.id) as VerificationCheckResult['id'],
      status: String(check.status) as VerificationCheckResult['status'],
    }))
  );
  if (next.status === 'completed' && derivedStatus !== 'completed') {
    next.status = derivedStatus;
    counts.statusChanges += 1;
    statusChanged = true;
  }

  const summaryParts: string[] = [];
  if (counts.resetTasks > 0) {
    summaryParts.push(`${counts.resetTasks} legacy task(s) reset to planned`);
  }
  if (counts.clearedTaskDurations > 0) {
    summaryParts.push(
      `${counts.clearedTaskDurations} preset task duration(s) cleared`
    );
  }
  if (counts.removedAcceptanceFlags > 0) {
    summaryParts.push(
      `${counts.removedAcceptanceFlags} legacy acceptance flag(s) removed`
    );
  }
  if (counts.resetChecks > 0) {
    summaryParts.push(`${counts.resetChecks} check(s) reset to not-run`);
  }
  if (counts.clearedCheckDurations > 0) {
    summaryParts.push(
      `${counts.clearedCheckDurations} check duration(s) cleared`
    );
  }
  if (counts.statusChanges > 0) {
    summaryParts.push(`status changed from completed to ${String(next.status)}`);
  }
  if (counts.clearedElapsed > 0) {
    summaryParts.push('legacy elapsed time cleared');
  }
  if (counts.clearedElapsedSources > 0) {
    summaryParts.push('invalid elapsed source cleared');
  }
  if (counts.recomputedTargets > 0) {
    summaryParts.push('SLA target result recomputed');
  }

  const existingWarnings = next.storedDataWarnings;
  const existingWarningList = Array.isArray(existingWarnings)
    ? existingWarnings.filter(
        (entry): entry is string => typeof entry === 'string'
      )
    : [];
  const additions: string[] = [];
  if (summaryParts.length > 0) {
    additions.push(
      `Stored-data migration v33 repaired this record: ${summaryParts.join('; ')}.`
    );
  }
  const demoFlagAdded =
    options.demoIdentityFlag === true &&
    !existingWarningList.includes(DEMO_IDENTITY_WARNING);
  if (options.demoIdentityFlag) additions.push(DEMO_IDENTITY_WARNING);
  if (demoFlagAdded) counts.flaggedDemo = true;
  const mergedWarnings = mergeStoredDataWarnings(existingWarnings, additions);
  let warningsChanged = false;
  if (
    additions.length > 0 &&
    JSON.stringify(mergedWarnings) !== JSON.stringify(existingWarnings)
  ) {
    next.storedDataWarnings = mergedWarnings;
    warningsChanged = true;
  }

  const changed =
    driftRepaired.changed ||
    tasksChanged ||
    checksChanged ||
    elapsedChanged ||
    statusChanged ||
    warningsChanged;
  return {
    project: (changed ? next : input) as T,
    changed,
    counts,
  };
}

export interface StoredDataV33Result {
  dryRun: boolean;
  repairedProjects: number;
  repairedSnapshots: number;
  resetTasks: number;
  clearedTaskDurations: number;
  removedAcceptanceFlags: number;
  resetChecks: number;
  clearedCheckDurations: number;
  statusChanges: number;
  clearedElapsed: number;
  clearedElapsedSources: number;
  recomputedTargets: number;
  demoDeleted: number;
  flaggedDemoRows: number;
  removedPreviewDeployments: number;
  previewRowsRemoved: number;
  flaggedReleaseRows: number;
}

function projectRowKey(workspaceId: unknown, projectId: unknown): string {
  return `${String(workspaceId)}\u0000${String(projectId)}`;
}

/**
 * Migration version 33: removes the old seeded demo rows again, flags demo
 * identities outside the legacy workspace, clears legacy task/check/time
 * claims, deletes preview checks tied to removed internal deployments and
 * flags release rows that point at the old internal preview host. With
 * `dryRun: true` it reads and reports the same counts without any write.
 */
export async function runStoredDataV33(
  tx: Db,
  options: { dryRun?: boolean } = {}
): Promise<StoredDataV33Result> {
  const dryRun = options.dryRun === true;
  const result: StoredDataV33Result = {
    dryRun,
    repairedProjects: 0,
    repairedSnapshots: 0,
    resetTasks: 0,
    clearedTaskDurations: 0,
    removedAcceptanceFlags: 0,
    resetChecks: 0,
    clearedCheckDurations: 0,
    statusChanges: 0,
    clearedElapsed: 0,
    clearedElapsedSources: 0,
    recomputedTargets: 0,
    demoDeleted: 0,
    flaggedDemoRows: 0,
    removedPreviewDeployments: 0,
    previewRowsRemoved: 0,
    flaggedReleaseRows: 0,
  };

  const projectRows = await tx.all<{
    id: string;
    workspace_id: string;
    deleted_at?: string | null;
    data: string;
  }>('SELECT id, workspace_id, deleted_at, data FROM projects');
  const demoProjectIds = new Set<string>();
  for (const row of projectRows) {
    if (
      row.workspace_id === LEGACY_WORKSPACE_ID &&
      isLegacySeededDemoProjectId(row.id)
    ) {
      demoProjectIds.add(String(row.id));
    }
  }
  result.demoDeleted = demoProjectIds.size;

  const previewCheckRows = await tx.all<{
    workspace_id: string;
    project_id: string;
    deployment_id: string;
  }>('SELECT workspace_id, project_id, deployment_id FROM preview_checks');
  const releaseRows = await tx.all<{
    id: string;
    project_id: string;
    worker_url: string;
    notes: string | null;
  }>('SELECT id, project_id, worker_url, notes FROM project_releases');

  const legacyDeploymentIdsByProject = new Map<string, Set<string>>();
  const collectLegacyDeploymentIds = (
    workspaceId: unknown,
    projectId: unknown,
    ids: string[]
  ) => {
    if (ids.length === 0) return;
    const key = projectRowKey(workspaceId, projectId);
    let set = legacyDeploymentIdsByProject.get(key);
    if (!set) {
      set = new Set<string>();
      legacyDeploymentIdsByProject.set(key, set);
    }
    for (const id of ids) set.add(id);
  };
  const accumulateCounts = (counts: StoredDataV33RecordCounts) => {
    result.resetTasks += counts.resetTasks;
    result.clearedTaskDurations += counts.clearedTaskDurations;
    result.removedAcceptanceFlags += counts.removedAcceptanceFlags;
    result.resetChecks += counts.resetChecks;
    result.clearedCheckDurations += counts.clearedCheckDurations;
    result.statusChanges += counts.statusChanges;
    result.clearedElapsed += counts.clearedElapsed;
    result.clearedElapsedSources += counts.clearedElapsedSources;
    result.recomputedTargets += counts.recomputedTargets;
    result.removedPreviewDeployments += counts.removedPreviewDeployments;
    if (counts.flaggedDemo) result.flaggedDemoRows += 1;
  };

  const projectUpdates: Array<{
    workspaceId: string;
    id: string;
    data: string;
    status: string;
  }> = [];
  for (const row of projectRows) {
    if (demoProjectIds.has(String(row.id))) continue;
    if (row.deleted_at !== null && row.deleted_at !== undefined) continue;
    const parsed = parseStoredRecord(String(row.data));
    if (!parsed) continue;
    const identity = {
      id: typeof parsed.id === 'string' ? parsed.id : row.id,
      name: parsed.name,
      prompt: parsed.prompt,
    };
    const repaired = repairStoredRecordV33(parsed, {
      demoIdentityFlag: matchesLegacyDemoIdentity(identity),
    });
    accumulateCounts(repaired.counts);
    collectLegacyDeploymentIds(
      row.workspace_id,
      row.id,
      repaired.counts.legacyPreviewDeploymentIds
    );
    if (!repaired.changed) continue;
    result.repairedProjects += 1;
    const updated = repaired.project as unknown as Record<string, unknown>;
    projectUpdates.push({
      workspaceId: String(row.workspace_id),
      id: String(row.id),
      data: JSON.stringify(updated),
      status: typeof updated.status === 'string' ? updated.status : 'running',
    });
  }

  const checkpointRows = await tx.all<{
    workspace_id: string;
    project_id: string;
    checkpoint_version: number | string;
    data: string;
  }>(
    'SELECT workspace_id, project_id, checkpoint_version, data FROM checkpoint_snapshots'
  );
  const snapshotUpdates: Array<{
    workspaceId: string;
    projectId: string;
    checkpointVersion: number | string;
    data: string;
  }> = [];
  for (const row of checkpointRows) {
    if (demoProjectIds.has(String(row.project_id))) continue;
    const parsed = parseStoredRecord(String(row.data));
    if (!parsed) continue;
    const repaired = repairStoredRecordV33(parsed, {
      demoIdentityFlag: matchesLegacyDemoIdentity(parsed),
    });
    accumulateCounts(repaired.counts);
    collectLegacyDeploymentIds(
      row.workspace_id,
      row.project_id,
      repaired.counts.legacyPreviewDeploymentIds
    );
    if (!repaired.changed) continue;
    result.repairedSnapshots += 1;
    snapshotUpdates.push({
      workspaceId: String(row.workspace_id),
      projectId: String(row.project_id),
      checkpointVersion: row.checkpoint_version,
      data: JSON.stringify(repaired.project),
    });
  }

  const reviewRows = await tx.all<{
    id: string;
    workspace_id: string;
    project_id: string;
    snapshot_data: string;
  }>(
    'SELECT id, workspace_id, project_id, snapshot_data FROM project_review_links'
  );
  const reviewUpdates: Array<{ id: string; data: string }> = [];
  for (const row of reviewRows) {
    if (demoProjectIds.has(String(row.project_id))) continue;
    const parsed = parseStoredRecord(String(row.snapshot_data));
    if (!parsed) continue;
    const repaired = repairStoredRecordV33(parsed, {
      demoIdentityFlag: matchesLegacyDemoIdentity(parsed),
    });
    accumulateCounts(repaired.counts);
    collectLegacyDeploymentIds(
      row.workspace_id,
      row.project_id,
      repaired.counts.legacyPreviewDeploymentIds
    );
    if (!repaired.changed) continue;
    result.repairedSnapshots += 1;
    reviewUpdates.push({
      id: String(row.id),
      data: JSON.stringify(repaired.project),
    });
  }

  const legacyPreviewCheckDeletes = previewCheckRows.filter((row) => {
    if (demoProjectIds.has(String(row.project_id))) return false;
    const key = projectRowKey(row.workspace_id, row.project_id);
    return (
      legacyDeploymentIdsByProject.get(key)?.has(String(row.deployment_id)) ??
      false
    );
  });
  result.previewRowsRemoved =
    legacyPreviewCheckDeletes.length +
    previewCheckRows.filter((row) =>
      demoProjectIds.has(String(row.project_id))
    ).length;

  const releaseUpdates: Array<{ id: string; notes: string }> = [];
  for (const row of releaseRows) {
    if (demoProjectIds.has(String(row.project_id))) continue;
    if (!String(row.worker_url ?? '').toLowerCase().includes(LEGACY_PREVIEW_HOST)) {
      continue;
    }
    const notes = String(row.notes ?? '');
    if (notes.includes(RELEASE_PREVIEW_FLAG)) continue;
    result.flaggedReleaseRows += 1;
    releaseUpdates.push({
      id: String(row.id),
      notes: notes ? `${notes} | ${RELEASE_PREVIEW_FLAG}` : RELEASE_PREVIEW_FLAG,
    });
  }

  if (!dryRun) {
    for (const update of projectUpdates) {
      await tx.run(
        'UPDATE projects SET data = ?, status = ? WHERE workspace_id = ? AND id = ?',
        [update.data, update.status, update.workspaceId, update.id]
      );
    }
    for (const update of snapshotUpdates) {
      await tx.run(
        `UPDATE checkpoint_snapshots SET data = ?
          WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = ?`,
        [
          update.data,
          update.workspaceId,
          update.projectId,
          update.checkpointVersion,
        ]
      );
    }
    for (const update of reviewUpdates) {
      await tx.run(
        'UPDATE project_review_links SET snapshot_data = ? WHERE id = ?',
        [update.data, update.id]
      );
    }
    for (const update of releaseUpdates) {
      await tx.run('UPDATE project_releases SET notes = ? WHERE id = ?', [
        update.notes,
        update.id,
      ]);
    }
    const deletedPreviewKeys = new Set<string>();
    for (const row of legacyPreviewCheckDeletes) {
      const key = `${row.workspace_id}\u0000${row.project_id}\u0000${row.deployment_id}`;
      if (deletedPreviewKeys.has(key)) continue;
      deletedPreviewKeys.add(key);
      await tx.run(
        'DELETE FROM preview_checks WHERE workspace_id = ? AND project_id = ? AND deployment_id = ?',
        [row.workspace_id, row.project_id, row.deployment_id]
      );
    }
    if (demoProjectIds.size > 0) {
      await deleteLegacyDemoProjects(tx, LEGACY_WORKSPACE_ID, [
        ...demoProjectIds,
      ]);
    }
  }

  return result;
}
