import { all, run } from './db';
import { readPlatformState } from './store';
import type { BuildProject, DeploymentRecord } from './types';

/**
 * The verdict one outside check gave, kept in its own append-only row. The note
 * on a build can be rewritten by a later save, so the check keeps a copy of the
 * exact note and time it stored; a damaged note is rebuilt from that copy.
 */
export interface PreviewCheck {
  workspaceId: string;
  projectId: string;
  deploymentId: string;
  checkedAt: string;
  verified: boolean;
  note: string;
}

interface PreviewCheckRow {
  workspace_id: string;
  project_id: string;
  deployment_id: string;
  checked_at: string;
  verified: number;
  note: string;
}

const COLUMNS = 'workspace_id, project_id, deployment_id, checked_at, verified, note';

const INSERT = `INSERT INTO preview_checks (${COLUMNS}, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

const SELECT_LATEST = `SELECT ${COLUMNS}
  FROM preview_checks
  WHERE workspace_id = ? AND project_id = ? AND deployment_id = ?
  ORDER BY id DESC LIMIT 1`;

/** Up to this many publishes are compared on one scan. */
const SCAN_LIMIT = 200;

const SELECT_NEWEST = `SELECT ${COLUMNS}
  FROM preview_checks
  WHERE id IN (
    SELECT MAX(id) FROM preview_checks GROUP BY workspace_id, project_id, deployment_id
  )
  ORDER BY id DESC
  LIMIT ?`;

function toCheck(row: PreviewCheckRow): PreviewCheck {
  return {
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    deploymentId: row.deployment_id,
    checkedAt: row.checked_at,
    verified: Number(row.verified) === 1,
    note: row.note,
  };
}

/** Appends one check. A save never rewrites an earlier row. */
export async function savePreviewCheck(
  check: PreviewCheck,
  now: string = new Date().toISOString()
): Promise<void> {
  await run(INSERT, [
    check.workspaceId,
    check.projectId,
    check.deploymentId,
    check.checkedAt,
    check.verified ? 1 : 0,
    check.note,
    now,
  ]);
}

/** The newest check for one publish, or null when none was kept. */
export async function latestPreviewCheck(
  workspaceId: string,
  projectId: string,
  deploymentId: string
): Promise<PreviewCheck | null> {
  const rows = await all<PreviewCheckRow>(SELECT_LATEST, [workspaceId, projectId, deploymentId]);
  return rows[0] ? toCheck(rows[0]) : null;
}

/** Reads one workspace's builds. A test can pass a map instead. */
export type WorkspaceReader = (workspaceId: string) => Promise<BuildProject[]>;

/** The platform store, one workspace at a time. */
const readWorkspaceProjects: WorkspaceReader = async (workspaceId) =>
  (await readPlatformState(workspaceId)).projects;

/** One publish whose stored note or verify time no longer matches its check. */
export interface DamagedCheck {
  workspaceId: string;
  projectId: string;
  deploymentId: string;
}

/**
 * Compares the newest kept check of every publish with the publish it belongs
 * to. Each workspace is read once, so a scan costs one read per workspace and
 * not one per publish.
 */
export async function findDamagedChecks(
  readWorkspace: WorkspaceReader = readWorkspaceProjects
): Promise<DamagedCheck[]> {
  const kept = (await all<PreviewCheckRow>(SELECT_NEWEST, [SCAN_LIMIT])).map(toCheck);
  const workspaces = new Map<string, BuildProject[]>();
  const damaged: DamagedCheck[] = [];

  for (const check of kept) {
    let projects = workspaces.get(check.workspaceId);
    if (!projects) {
      projects = await readWorkspace(check.workspaceId);
      workspaces.set(check.workspaceId, projects);
    }
    const record = projects
      .find((project) => project.id === check.projectId)
      ?.deployments?.find((entry) => entry.id === check.deploymentId);
    if (!record || !checkMismatch(record, check)) continue;
    damaged.push({
      workspaceId: check.workspaceId,
      projectId: check.projectId,
      deploymentId: check.deploymentId,
    });
  }

  return damaged;
}

/**
 * True when a publish no longer matches its kept check. Only the two values a
 * rebuild restores are compared: the note and the verify time.
 */
export function checkMismatch(record: DeploymentRecord, check: PreviewCheck): boolean {
  if ((record.notes ?? '') !== check.note) return true;
  const keptTime = check.verified ? check.checkedAt : undefined;
  return (record.verifiedAt ?? undefined) !== keptTime;
}

/**
 * Puts a kept check back on its publish: the verdict, the stored verify time
 * and the stored note. Returns null when the build no longer holds that
 * publish, and never invents a value the check did not record.
 */
export function restorePreviewCheck(project: BuildProject, check: PreviewCheck): BuildProject | null {
  const record = (project.deployments ?? []).find((entry) => entry.id === check.deploymentId);
  if (!record) return null;

  const restored: DeploymentRecord = {
    ...record,
    status: check.verified ? 'deployed' : 'failed',
    verifiedAt: check.verified ? check.checkedAt : undefined,
    notes: check.note,
  };

  return {
    ...project,
    deployments: (project.deployments ?? []).map((entry) =>
      entry.id === check.deploymentId ? restored : entry
    ),
  };
}
