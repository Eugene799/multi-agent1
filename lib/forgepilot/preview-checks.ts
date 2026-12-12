import { all, run } from './db';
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
  url: string;
  checkedAt: string;
  verified: boolean;
  reason: string;
  note: string;
}

interface PreviewCheckRow {
  workspace_id: string;
  project_id: string;
  deployment_id: string;
  url: string;
  checked_at: string;
  verified: number;
  reason: string;
  note: string;
}

const INSERT = `INSERT INTO preview_checks
  (workspace_id, project_id, deployment_id, url, checked_at, verified, reason, note, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SELECT_LATEST = `SELECT workspace_id, project_id, deployment_id, url, checked_at, verified, reason, note
  FROM preview_checks
  WHERE workspace_id = ? AND project_id = ? AND deployment_id = ?
  ORDER BY id DESC LIMIT 1`;

const SELECT_NEWEST = `SELECT kept.workspace_id, kept.project_id, kept.deployment_id, kept.url,
    kept.checked_at, kept.verified, kept.reason, kept.note
  FROM preview_checks AS kept
  JOIN (
    SELECT workspace_id, project_id, deployment_id, MAX(id) AS newest_id
    FROM preview_checks
    GROUP BY workspace_id, project_id, deployment_id
  ) AS latest
    ON kept.id = latest.newest_id
  ORDER BY kept.id DESC
  LIMIT ?`;

/** Appends one check. A save never rewrites an earlier row. */
export async function savePreviewCheck(
  check: PreviewCheck,
  now: string = new Date().toISOString()
): Promise<void> {
  await run(INSERT, [
    check.workspaceId,
    check.projectId,
    check.deploymentId,
    check.url,
    check.checkedAt,
    check.verified ? 1 : 0,
    check.reason,
    check.note,
    now,
  ]);
}

/** Up to this many kept checks are compared on one sweep. */
export const KEPT_CHECK_SCAN_LIMIT = 200;

/**
 * The newest kept check of every publish, newest first. A sweep compares these
 * with the builds they belong to, so a note that a later save damaged is named.
 */
export async function listKeptChecks(limit: number = KEPT_CHECK_SCAN_LIMIT): Promise<PreviewCheck[]> {
  const rows = await all<PreviewCheckRow>(SELECT_NEWEST, [limit]);
  return rows.map((row) => ({
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    deploymentId: row.deployment_id,
    url: row.url,
    checkedAt: row.checked_at,
    verified: Number(row.verified) === 1,
    reason: row.reason,
    note: row.note,
  }));
}

/** The newest check for one publish, or null when none was kept. */
export async function latestPreviewCheck(
  workspaceId: string,
  projectId: string,
  deploymentId: string
): Promise<PreviewCheck | null> {
  const rows = await all<PreviewCheckRow>(SELECT_LATEST, [workspaceId, projectId, deploymentId]);
  const row = rows[0];
  if (!row) return null;
  return {
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    deploymentId: row.deployment_id,
    url: row.url,
    checkedAt: row.checked_at,
    verified: Number(row.verified) === 1,
    reason: row.reason,
    note: row.note,
  };
}

/** One publish whose stored note or verify time no longer matches its check. */
export interface DamagedCheck {
  workspaceId: string;
  projectId: string;
  deploymentId: string;
  reason: string;
}

/** Reads one workspace's builds. The store supplies this, so a test can pass a map. */
export type WorkspaceReader = (workspaceId: string) => Promise<BuildProject[]>;

/**
 * Compares every kept check with the publish it belongs to. Each workspace is
 * read once, so a health check or a sweep costs one read per workspace and not
 * one per publish.
 */
export async function findDamagedChecks(
  readWorkspace: WorkspaceReader,
  limit: number = KEPT_CHECK_SCAN_LIMIT
): Promise<DamagedCheck[]> {
  const kept = await listKeptChecks(limit);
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
    if (!record) continue;
    const reason = checkMismatch(record, check);
    if (!reason) continue;
    damaged.push({
      workspaceId: check.workspaceId,
      projectId: check.projectId,
      deploymentId: check.deploymentId,
      reason,
    });
  }

  return damaged;
}

/**
 * Why a publish no longer matches its kept check, or null when it still does.
 * Only the two values a rebuild restores are compared: the note and the verify
 * time. A settled publish keeps both, so any difference is damage.
 */
export function checkMismatch(record: DeploymentRecord, check: PreviewCheck): string | null {
  const reasons: string[] = [];
  if ((record.notes ?? '') !== check.note) {
    reasons.push('the note no longer matches the kept check');
  }
  const keptTime = check.verified ? check.checkedAt : undefined;
  if ((record.verifiedAt ?? undefined) !== keptTime) {
    reasons.push('the verify time no longer matches the kept check');
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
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
