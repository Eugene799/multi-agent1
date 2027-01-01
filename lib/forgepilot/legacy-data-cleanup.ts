import type { Db } from './db';

/** Default workspace that holds the old seeded demo projects. */
export const LEGACY_WORKSPACE_ID = 'ws-default';

/** Project ids inserted by the old demo seed into the legacy workspace. */
export const LEGACY_SEEDED_DEMO_PROJECT_IDS = [
  'proj-sla-portal',
  'proj-contract-ai',
  'proj-apex-robotics',
  'proj-global-erp',
] as const;

export const LEGACY_PREVIEW_HOST = 'preview.forgepilot.internal';
export const LEGACY_DEMO_CLEANUP_META_KEY = 'legacyDemoCleanup';

/** Exact names of the four old seeded demo projects. */
export const LEGACY_SEEDED_DEMO_NAMES = [
  'Sentinel SLA & Incident Portal',
  'ClauseGuard AI Risk Analyzer',
  'Apex Robotics Industrial Launch',
  'OmniSupply Global Procurement Suite',
] as const;

/** Exact prompts of the four old seeded demo projects. */
export const LEGACY_SEEDED_DEMO_PROMPTS = [
  'Build a customer onboarding & SLA tracking portal with team workspaces, role-based access, PostgreSQL schema migrations, and webhook alerts.',
  'Build a contract clause risk analyzer that extracts obligations into structured tables using server-side Ollama Cloud routing and redline export.',
  'Create a B2B industrial robotics product launch website with interactive spec comparison, ROI calculator, and structured JSON-LD schema.',
  'Build a multi-region supply chain procurement & vendor reconciliation system with full 16-agent security audit, database migrations, and CI/CD packaging.',
] as const;

export function isLegacySeededDemoProjectId(id: unknown): boolean {
  return (
    typeof id === 'string' &&
    (LEGACY_SEEDED_DEMO_PROJECT_IDS as readonly string[]).includes(id)
  );
}

export function matchesLegacyDemoIdentity(project: {
  id?: unknown;
  name?: unknown;
  prompt?: unknown;
}): boolean {
  return (
    isLegacySeededDemoProjectId(project.id) ||
    (typeof project.name === 'string' &&
      (LEGACY_SEEDED_DEMO_NAMES as readonly string[]).includes(project.name)) ||
    (typeof project.prompt === 'string' &&
      (LEGACY_SEEDED_DEMO_PROMPTS as readonly string[]).includes(project.prompt))
  );
}

export function containsLegacyPreviewHost(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.toLowerCase().includes(LEGACY_PREVIEW_HOST)
  );
}

const PROJECT_CONTENT_TABLES = [
  'preview_checks',
  'checkpoint_snapshots',
  'github_repo_links',
  'project_review_links',
  'project_domains',
  'project_releases',
  'project_app_settings',
] as const;

export interface LegacyStoredDataCleanupResult {
  deletedProjects: number;
  cleanedProjects: number;
  removedDeployments: number;
  cleanedSnapshots: number;
}

export function isLegacyPreviewDeployment(deployment: unknown): boolean {
  if (!deployment || typeof deployment !== 'object') return false;
  return containsLegacyPreviewHost((deployment as { url?: unknown }).url);
}

/** Deletes the listed legacy demo projects and all rows that belong to them. */
export async function deleteLegacyDemoProjects(
  tx: Db,
  legacyWorkspaceId: string,
  demoProjectIds: readonly string[]
): Promise<void> {
  if (demoProjectIds.length === 0) return;
  const ids = [...demoProjectIds];
  const placeholders = ids.map(() => '?').join(', ');
  await tx.run(
    `DELETE FROM project_review_comments
      WHERE link_id IN (
        SELECT id FROM project_review_links
         WHERE project_id IN (${placeholders})
      )`,
    ids
  );
  for (const table of PROJECT_CONTENT_TABLES) {
    await tx.run(
      `DELETE FROM ${table} WHERE project_id IN (${placeholders})`,
      ids
    );
  }
  await tx.run(
    `UPDATE founding_claims SET project_id = NULL
      WHERE project_id IN (${placeholders})`,
    ids
  );
  await tx.run(
    `DELETE FROM projects
      WHERE workspace_id = ? AND id IN (${placeholders})`,
    [legacyWorkspaceId, ...ids]
  );
}

function countLegacyPreviewDeployments(project: unknown): number {
  if (!project || typeof project !== 'object') return 0;
  const deployments = (project as { deployments?: unknown }).deployments;
  return Array.isArray(deployments)
    ? deployments.filter(isLegacyPreviewDeployment).length
    : 0;
}

/** Returns the project without old preview.forgepilot.internal records. */
export function sanitizeLegacyPreviewDeployments<T>(project: T): T {
  if (!project || typeof project !== 'object') return project;
  const deployments = (project as { deployments?: unknown }).deployments;
  if (!Array.isArray(deployments)) return project;
  const kept = deployments.filter(
    (deployment) => !isLegacyPreviewDeployment(deployment)
  );
  if (kept.length === deployments.length) return project;
  return { ...(project as object), deployments: kept } as T;
}

function parseProjectData(raw: string): { deployments?: unknown } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as { deployments?: unknown })
      : null;
  } catch {
    return null;
  }
}

/**
 * Deletes the old seeded demo projects from the legacy workspace and removes
 * old preview.forgepilot.internal deployment records from stored projects,
 * checkpoints and review snapshots. Runs inside the caller's transaction.
 */
export interface LegacyStoredDataCleanupOptions {
  /** Counts the rows the cleanup would change without writing them. */
  dryRun?: boolean;
}

export async function cleanupLegacyStoredData(
  tx: Db,
  legacyWorkspaceId: string,
  options: LegacyStoredDataCleanupOptions = {}
): Promise<LegacyStoredDataCleanupResult> {
  const dryRun = options.dryRun === true;
  const rows = await tx.all<{ id: string; workspace_id: string; data: string }>(
    'SELECT id, workspace_id, data FROM projects'
  );
  const demoProjectIds: string[] = [];
  let cleanedProjects = 0;
  let removedDeployments = 0;
  let cleanedSnapshots = 0;

  for (const row of rows) {
    const project = parseProjectData(String(row.data));
    if (
      row.workspace_id === legacyWorkspaceId &&
      isLegacySeededDemoProjectId(String(row.id))
    ) {
      demoProjectIds.push(String(row.id));
      removedDeployments += countLegacyPreviewDeployments(project);
      continue;
    }
    if (!project) continue;

    const deployments = Array.isArray(project.deployments)
      ? project.deployments
      : [];
    const legacyDeployments = deployments.filter(isLegacyPreviewDeployment);
    if (legacyDeployments.length === 0) continue;
    if (!dryRun) {
      await tx.run(
        'UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?',
        [
          JSON.stringify(sanitizeLegacyPreviewDeployments(project)),
          row.workspace_id,
          row.id,
        ]
      );
    }
    cleanedProjects += 1;
    removedDeployments += legacyDeployments.length;
    for (const deployment of legacyDeployments) {
      const deploymentId =
        deployment &&
        typeof deployment === 'object' &&
        typeof (deployment as { id?: unknown }).id === 'string'
          ? (deployment as { id: string }).id
          : '';
      if (!dryRun && deploymentId) {
        await tx.run(
          'DELETE FROM preview_checks WHERE project_id = ? AND deployment_id = ?',
          [row.id, deploymentId]
        );
      }
    }
  }

  const demoIds = new Set(demoProjectIds);
  const checkpoints = await tx.all<{
    workspace_id: string;
    project_id: string;
    checkpoint_version: number | string;
    data: string;
  }>(
    'SELECT workspace_id, project_id, checkpoint_version, data FROM checkpoint_snapshots'
  );
  for (const row of checkpoints) {
    if (demoIds.has(String(row.project_id))) continue;
    const snapshot = parseProjectData(String(row.data));
    const removed = countLegacyPreviewDeployments(snapshot);
    if (removed === 0 || !snapshot) continue;
    if (!dryRun) {
      await tx.run(
        `UPDATE checkpoint_snapshots SET data = ?
          WHERE workspace_id = ? AND project_id = ? AND checkpoint_version = ?`,
        [
          JSON.stringify(sanitizeLegacyPreviewDeployments(snapshot)),
          row.workspace_id,
          row.project_id,
          row.checkpoint_version,
        ]
      );
    }
    cleanedSnapshots += 1;
    removedDeployments += removed;
  }

  const reviewLinks = await tx.all<{
    id: string;
    project_id: string;
    snapshot_data: string;
  }>('SELECT id, project_id, snapshot_data FROM project_review_links');
  for (const row of reviewLinks) {
    if (demoIds.has(String(row.project_id))) continue;
    const snapshot = parseProjectData(String(row.snapshot_data));
    const removed = countLegacyPreviewDeployments(snapshot);
    if (removed === 0 || !snapshot) continue;
    if (!dryRun) {
      await tx.run(
        'UPDATE project_review_links SET snapshot_data = ? WHERE id = ?',
        [JSON.stringify(sanitizeLegacyPreviewDeployments(snapshot)), row.id]
      );
    }
    cleanedSnapshots += 1;
    removedDeployments += removed;
  }

  if (!dryRun && demoProjectIds.length > 0) {
    await deleteLegacyDemoProjects(tx, legacyWorkspaceId, demoProjectIds);
  }

  return {
    deletedProjects: demoProjectIds.length,
    cleanedProjects,
    removedDeployments,
    cleanedSnapshots,
  };
}
