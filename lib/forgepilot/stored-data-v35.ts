import type { Db } from './db';
import { mergeStoredDataWarnings } from './stored-record-drift';
import { ELAPSED_SOURCES, parseStoredRecord } from './stored-data-v33';

export interface StoredDataV35RecordCounts {
  clearedElapsed: number;
  clearedElapsedSources: number;
  missingElapsedSource: number;
  invalidElapsedSource: number;
  recomputedTargets: number;
}

export interface OrphanSnapshotRef {
  workspaceId: string;
  projectId: string;
  checkpointVersion: number;
  reason: 'soft-deleted' | 'missing-project';
}

export interface StoredDataV35Result extends StoredDataV35RecordCounts {
  dryRun: boolean;
  repairedProjects: number;
  repairedSnapshots: number;
  orphanSnapshots: number;
  orphanSnapshotRefs: OrphanSnapshotRef[];
}

function emptyRecordCounts(): StoredDataV35RecordCounts {
  return {
    clearedElapsed: 0,
    clearedElapsedSources: 0,
    missingElapsedSource: 0,
    invalidElapsedSource: 0,
    recomputedTargets: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidElapsedSource(value: unknown): boolean {
  return typeof value === 'string' && ELAPSED_SOURCES.has(value);
}

/**
 * Repairs one stored project, checkpoint or review snapshot. A stored elapsed
 * time is kept only when its source is `measured-build` or
 * `sandbox-command-time`. Otherwise the elapsed time is cleared, the
 * fast-build target result is reset to null and an invalid source field is
 * removed. A record with no elapsed time keeps its other fields, but a stale
 * non-null fast-build target result is reset.
 */
export function repairStoredRecordV35<T>(
  input: T
): { project: T; changed: boolean; counts: StoredDataV35RecordCounts } {
  const counts = emptyRecordCounts();
  if (!isRecord(input)) {
    return { project: input, changed: false, counts };
  }
  const next: Record<string, unknown> = { ...input };
  const rawSource = next.elapsedSource;
  const hasValidSource = isValidElapsedSource(rawSource);
  const hasElapsed =
    next.elapsedSeconds !== null && next.elapsedSeconds !== undefined;
  let changed = false;
  let clearedTargetMissReason = false;

  if (rawSource !== undefined && !hasValidSource) {
    delete next.elapsedSource;
    counts.clearedElapsedSources += 1;
    changed = true;
  }

  if (hasElapsed && !hasValidSource) {
    next.elapsedSeconds = null;
    counts.clearedElapsed += 1;
    if (rawSource === undefined) {
      counts.missingElapsedSource += 1;
    } else {
      counts.invalidElapsedSource += 1;
    }
    changed = true;
  }

  if (next.elapsedSeconds === null || next.elapsedSeconds === undefined) {
    if (next.metFastBuildTarget !== null) {
      next.metFastBuildTarget = null;
      counts.recomputedTargets += 1;
      changed = true;
    }
    if ('targetMissReason' in next) {
      delete next.targetMissReason;
      clearedTargetMissReason = true;
      changed = true;
    }
  }

  const summaryParts: string[] = [];
  if (counts.clearedElapsed > 0) {
    summaryParts.push(
      counts.missingElapsedSource > 0
        ? 'cleared elapsed time with no recorded source'
        : 'cleared elapsed time with an invalid source'
    );
  }
  if (counts.clearedElapsedSources > 0 && counts.clearedElapsed === 0) {
    summaryParts.push('removed invalid elapsed source');
  }
  if (counts.recomputedTargets > 0) {
    summaryParts.push('reset fast-build target result');
  }
  if (clearedTargetMissReason) {
    summaryParts.push('removed target miss reason');
  }
  if (summaryParts.length > 0) {
    const existingWarnings = next.storedDataWarnings;
    const mergedWarnings = mergeStoredDataWarnings(existingWarnings, [
      `Stored-data migration v35 repaired this record: ${summaryParts.join('; ')}.`,
    ]);
    if (JSON.stringify(mergedWarnings) !== JSON.stringify(existingWarnings)) {
      next.storedDataWarnings = mergedWarnings;
      changed = true;
    }
  }

  return {
    project: (changed ? next : input) as T,
    changed,
    counts,
  };
}

function projectRowKey(workspaceId: unknown, projectId: unknown): string {
  return `${String(workspaceId)}\u0000${String(projectId)}`;
}

/**
 * Migration version 35: clears elapsed times that have no valid measured
 * source, resets their fast-build target result and removes invalid source
 * fields. It also reports checkpoint snapshots whose project is soft-deleted
 * or missing. It never deletes a project, snapshot or review link. With
 * `dryRun: true` it reads and reports the same counts without any write.
 */
export async function runStoredDataV35(
  tx: Db,
  options: { dryRun?: boolean } = {}
): Promise<StoredDataV35Result> {
  const dryRun = options.dryRun === true;
  const result: StoredDataV35Result = {
    dryRun,
    repairedProjects: 0,
    repairedSnapshots: 0,
    ...emptyRecordCounts(),
    orphanSnapshots: 0,
    orphanSnapshotRefs: [],
  };

  const accumulate = (counts: StoredDataV35RecordCounts) => {
    result.clearedElapsed += counts.clearedElapsed;
    result.clearedElapsedSources += counts.clearedElapsedSources;
    result.missingElapsedSource += counts.missingElapsedSource;
    result.invalidElapsedSource += counts.invalidElapsedSource;
    result.recomputedTargets += counts.recomputedTargets;
  };

  const projectRows = await tx.all<{
    id: string;
    workspace_id: string;
    deleted_at?: string | null;
    data: string;
  }>('SELECT id, workspace_id, deleted_at, data FROM projects');
  const projectStates = new Map<string, 'active' | 'soft-deleted'>();
  for (const row of projectRows) {
    const deleted = row.deleted_at !== null && row.deleted_at !== undefined;
    projectStates.set(
      projectRowKey(row.workspace_id, row.id),
      deleted ? 'soft-deleted' : 'active'
    );
  }

  const projectUpdates: Array<{
    workspaceId: string;
    id: string;
    data: string;
  }> = [];
  for (const row of projectRows) {
    const parsed = parseStoredRecord(String(row.data));
    if (!parsed) continue;
    const repaired = repairStoredRecordV35(parsed);
    accumulate(repaired.counts);
    if (!repaired.changed) continue;
    result.repairedProjects += 1;
    projectUpdates.push({
      workspaceId: String(row.workspace_id),
      id: String(row.id),
      data: JSON.stringify(repaired.project),
    });
  }

  const checkpointRows = await tx.all<{
    workspace_id: string;
    project_id: string;
    checkpoint_version: number | string;
    data: string;
  }>(
    `SELECT workspace_id, project_id, checkpoint_version, data
       FROM checkpoint_snapshots
      ORDER BY workspace_id, project_id, checkpoint_version`
  );
  const snapshotUpdates: Array<{
    workspaceId: string;
    projectId: string;
    checkpointVersion: number | string;
    data: string;
  }> = [];
  for (const row of checkpointRows) {
    const projectState = projectStates.get(
      projectRowKey(row.workspace_id, row.project_id)
    );
    if (projectState !== 'active') {
      result.orphanSnapshotRefs.push({
        workspaceId: String(row.workspace_id),
        projectId: String(row.project_id),
        checkpointVersion: Number(row.checkpoint_version),
        reason:
          projectState === 'soft-deleted' ? 'soft-deleted' : 'missing-project',
      });
    }
    const parsed = parseStoredRecord(String(row.data));
    if (!parsed) continue;
    const repaired = repairStoredRecordV35(parsed);
    accumulate(repaired.counts);
    if (!repaired.changed) continue;
    result.repairedSnapshots += 1;
    snapshotUpdates.push({
      workspaceId: String(row.workspace_id),
      projectId: String(row.project_id),
      checkpointVersion: row.checkpoint_version,
      data: JSON.stringify(repaired.project),
    });
  }
  result.orphanSnapshotRefs.sort(
    (a, b) =>
      a.workspaceId.localeCompare(b.workspaceId) ||
      a.projectId.localeCompare(b.projectId) ||
      a.checkpointVersion - b.checkpointVersion
  );
  result.orphanSnapshots = result.orphanSnapshotRefs.length;

  const reviewRows = await tx.all<{
    id: string;
    snapshot_data: string;
  }>('SELECT id, snapshot_data FROM project_review_links');
  const reviewUpdates: Array<{ id: string; data: string }> = [];
  for (const row of reviewRows) {
    const parsed = parseStoredRecord(String(row.snapshot_data));
    if (!parsed) continue;
    const repaired = repairStoredRecordV35(parsed);
    accumulate(repaired.counts);
    if (!repaired.changed) continue;
    result.repairedSnapshots += 1;
    reviewUpdates.push({
      id: String(row.id),
      data: JSON.stringify(repaired.project),
    });
  }

  if (!dryRun) {
    for (const update of projectUpdates) {
      await tx.run(
        'UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?',
        [update.data, update.workspaceId, update.id]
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
  }

  return result;
}
