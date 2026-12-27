import { randomBytes, randomUUID } from 'node:crypto';
import { all, isPostgres, run, transaction } from './db';
import { hasApprovedClientReview } from './client-review';
import { evaluateVerificationGate } from './engine';
import {
  APP_SETTINGS_KEY_ENV,
  AppSettingsError,
  publishedAppEnvToken,
  resolveAppSettingsKeyAsync,
} from './app-settings';
import { reissuePublishedWorkerAppEnvToken } from './published-worker';
import {
  deleteProductionWorker,
  deployFingerprint,
  isProductionWorkerName,
  productionWorkerName,
  publishBuildRelease,
  uploadWorkerArtifact,
  verifyPublishedPreview,
  type PreviewVerification,
  type PublishPreviewOptions,
} from './deploy-publish';
import {
  detachCustomDomainsForProjects,
  moveProjectDomainsToWorker,
  releaseRemovedProjectDomains,
} from './custom-domain';
import { dropPublishedSchema } from './published-db';
import {
  claimProjectDeploy,
  getProjectById,
  recordDeployment,
  releaseProjectDeployLease,
} from './store';
import type { BuildProject, DeploymentRecord } from './types';

/** Superseded releases kept for one-click rollback. */
export const RELEASE_HISTORY_LIMIT = 10;

export type ProductionReleaseErrorCode =
  | 'project_not_found'
  | 'authorization_required'
  | 'verification_blocked'
  | 'client_approval_required'
  | 'client_approval_unavailable'
  | 'release_already_active'
  | 'release_in_progress'
  | 'release_not_found'
  | 'release_failed'
  | 'rollback_failed';

export class ProductionReleaseError extends Error {
  readonly code: ProductionReleaseErrorCode;
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    code: ProductionReleaseErrorCode,
    status: number,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'ProductionReleaseError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ProductionReleaseSummary {
  id: string;
  workspaceId: string;
  projectId: string;
  checkpointVersion: number;
  buildKey: string;
  workerName: string;
  workerUrl: string;
  status: 'active' | 'superseded';
  isActive: boolean;
  createdBy: string;
  createdAt: string;
  activatedAt: string;
  supersededAt: string | null;
  notes: string;
}

interface ReleaseSummaryRow {
  id: string;
  workspace_id: string;
  project_id: string;
  checkpoint_version: number | string;
  build_key: string;
  worker_name: string;
  worker_url: string;
  status: string;
  is_active: number | boolean | string;
  created_by: string;
  created_at: string;
  activated_at: string;
  superseded_at: string | null;
  notes: string;
}

interface ReleaseContentRow extends ReleaseSummaryRow {
  worker_module: string;
  worker_metadata: string;
}

const SUMMARY_COLUMNS =
  'id, workspace_id, project_id, checkpoint_version, build_key, worker_name, worker_url, status, is_active, created_by, created_at, activated_at, superseded_at, notes';

function toSummary(row: ReleaseSummaryRow): ProductionReleaseSummary {
  const isActive = Number(row.is_active) === 1;
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    checkpointVersion: Number(row.checkpoint_version),
    buildKey: String(row.build_key),
    workerName: String(row.worker_name),
    workerUrl: String(row.worker_url),
    status: isActive ? 'active' : 'superseded',
    isActive,
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
    activatedAt: String(row.activated_at),
    supersededAt: row.superseded_at ? String(row.superseded_at) : null,
    notes: String(row.notes ?? ''),
  };
}

type DbTx = Parameters<Parameters<typeof transaction>[0]>[0];

async function pruneReleases(
  tx: DbTx,
  workspaceId: string,
  projectId: string
): Promise<void> {
  const rows = await tx.all<{ id: string }>(
    `SELECT id FROM project_releases
      WHERE workspace_id = ? AND project_id = ?
      ORDER BY is_active DESC, created_at DESC, id DESC`,
    [workspaceId, projectId]
  );
  for (const row of rows.slice(RELEASE_HISTORY_LIMIT)) {
    await tx.run(
      `DELETE FROM project_releases
        WHERE workspace_id = ? AND project_id = ? AND id = ? AND is_active = 0`,
      [workspaceId, projectId, row.id]
    );
  }
}

/** Newest active release first, then earlier releases newest first. */
export async function listProductionReleases(
  workspaceId: string,
  projectId: string
): Promise<ProductionReleaseSummary[]> {
  const rows = await all<ReleaseSummaryRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM project_releases
      WHERE workspace_id = ? AND project_id = ?
      ORDER BY is_active DESC, created_at DESC, id DESC`,
    [workspaceId, projectId]
  );
  return rows.map(toSummary);
}

/** True when the project has a production release marked active. */
export async function hasActiveProductionRelease(
  workspaceId: string,
  projectId: string
): Promise<boolean> {
  const rows = await all<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM project_releases
      WHERE workspace_id = ? AND project_id = ? AND is_active = 1`,
    [workspaceId, projectId]
  );
  return Number(rows[0]?.count ?? 0) > 0;
}

async function readActiveReleaseContent(
  workspaceId: string,
  projectId: string
): Promise<ReleaseContentRow | null> {
  const rows = await all<ReleaseContentRow>(
    `SELECT ${SUMMARY_COLUMNS}, worker_module, worker_metadata FROM project_releases
      WHERE workspace_id = ? AND project_id = ? AND is_active = 1
      ORDER BY created_at DESC LIMIT 1`,
    [workspaceId, projectId]
  );
  return rows[0] ?? null;
}

async function readReleaseContent(
  workspaceId: string,
  projectId: string,
  releaseId: string
): Promise<ReleaseContentRow | null> {
  const rows = await all<ReleaseContentRow>(
    `SELECT ${SUMMARY_COLUMNS}, worker_module, worker_metadata FROM project_releases
      WHERE workspace_id = ? AND project_id = ? AND id = ?`,
    [workspaceId, projectId, releaseId]
  );
  return rows[0] ?? null;
}

export interface ProductionReleaseCredentials {
  token: string;
  accountId: string;
}

export interface ProductionReleaseGateView {
  open: boolean;
  reason: string;
  blockingChecks: Array<{ id: string; name: string; status: string }>;
}

export interface ProductionReleaseState {
  releases: ProductionReleaseSummary[];
  activeRelease: ProductionReleaseSummary | null;
  productionWorkerName: string;
  currentBuild: {
    checkpointVersion: number;
    buildKey: string;
    isActive: boolean;
  };
  gates: {
    verification: ProductionReleaseGateView;
    clientApproved: boolean;
  };
}

function releaseGateFor(project: BuildProject): ProductionReleaseGateView {
  const gate = evaluateVerificationGate(
    Array.isArray(project.checks) ? project.checks : [],
    { files: project.files, sandbox: project.sandboxVerification }
  );
  return {
    open: gate.open,
    reason: gate.reason,
    blockingChecks: gate.blockingChecks.map((check) => ({
      id: String(check.id),
      name: String(check.name),
      status: String(check.status),
    })),
  };
}

/** Everything the release panel needs for one saved project in the workspace. */
export async function getProductionReleaseState(
  workspaceId: string,
  projectId: string
): Promise<ProductionReleaseState | null> {
  const project = await getProjectById(projectId, workspaceId);
  if (!project) return null;
  const releases = await listProductionReleases(workspaceId, projectId);
  const activeRelease = releases.find((release) => release.isActive) ?? null;
  const buildKey = deployFingerprint(project);
  const clientApproved = await hasApprovedClientReview(
    workspaceId,
    projectId,
    buildKey
  );
  return {
    releases,
    activeRelease,
    productionWorkerName: productionWorkerName(projectId),
    currentBuild: {
      checkpointVersion: project.checkpointVersion,
      buildKey,
      isActive:
        Boolean(activeRelease) &&
        activeRelease!.buildKey === buildKey &&
        activeRelease!.workerName === productionWorkerName(projectId),
    },
    gates: {
      verification: releaseGateFor(project),
      clientApproved: Boolean(clientApproved),
    },
  };
}

async function withReleaseLease<T>(
  workspaceId: string,
  projectId: string,
  leaseKey: string,
  work: () => Promise<T>
): Promise<T> {
  const owner = randomUUID();
  const claim = await claimProjectDeploy(
    workspaceId,
    projectId,
    `release:${leaseKey}`,
    owner
  );
  if (claim.kind === 'busy') {
    throw new ProductionReleaseError(
      `Another publish or release for this app is running. Retry in ${claim.retryAfterSeconds}s.`,
      'release_in_progress',
      409,
      claim.retryAfterSeconds
    );
  }
  if (claim.kind === 'replay') {
    throw new ProductionReleaseError(
      'Another release for this app finished moments ago. Refresh the releases and try again.',
      'release_in_progress',
      409
    );
  }
  try {
    return await work();
  } finally {
    await releaseProjectDeployLease(workspaceId, projectId, owner).catch(
      () => undefined
    );
  }
}

async function loadReadyProject(input: {
  workspaceId: string;
  projectId: string;
  userAuthorized: boolean;
}): Promise<{ project: BuildProject; buildKey: string }> {
  const project = await getProjectById(input.projectId, input.workspaceId);
  if (!project) {
    throw new ProductionReleaseError(
      `No saved project matches id "${input.projectId}" in this workspace.`,
      'project_not_found',
      404
    );
  }
  if (!input.userAuthorized) {
    throw new ProductionReleaseError(
      'Confirm that you are authorized to release this app to production.',
      'authorization_required',
      409
    );
  }
  const gate = releaseGateFor(project);
  if (!gate.open) {
    throw new ProductionReleaseError(gate.reason, 'verification_blocked', 409);
  }
  const buildKey = deployFingerprint(project);
  let clientApproved: boolean;
  try {
    clientApproved = await hasApprovedClientReview(
      input.workspaceId,
      input.projectId,
      buildKey
    );
  } catch {
    throw new ProductionReleaseError(
      'Could not check client approval for this build, so nothing was released. Retry once the database is reachable.',
      'client_approval_unavailable',
      503
    );
  }
  if (!clientApproved) {
    throw new ProductionReleaseError(
      'Client approval is required before releasing this build. Create a client review link in section 3 and wait for the client to approve this exact build.',
      'client_approval_required',
      409
    );
  }
  return { project, buildKey };
}

export interface CreateProductionReleaseInput {
  workspaceId: string;
  projectId: string;
  userId: string;
  userAuthorized: boolean;
  credentials: ProductionReleaseCredentials;
  fetchImpl?: typeof fetch;
  now?: number;
  options?: PublishPreviewOptions;
}

export interface CreateProductionReleaseResult {
  release: ProductionReleaseSummary;
  message: string;
  warning?: string;
}

/**
 * Publishes the approved build to the stable production Worker, saves the exact
 * uploaded code as a release, and switches the project's custom addresses to
 * that Worker. The production verification gate and active client approval
 * are both required.
 */
export async function createProductionRelease(
  input: CreateProductionReleaseInput
): Promise<CreateProductionReleaseResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const initial = await loadReadyProject(input);

  return withReleaseLease(
    input.workspaceId,
    input.projectId,
    `create:${initial.buildKey}`,
    async () => {
      // Re-read under the lease: the build or its approval can change while
      // another request holds the project's publish lock.
      const { project, buildKey } = await loadReadyProject(input);
      const existingActive = await readActiveReleaseContent(
        input.workspaceId,
        input.projectId
      );
      if (existingActive && String(existingActive.build_key) === buildKey) {
        throw new ProductionReleaseError(
          'This build is already the active production release.',
          'release_already_active',
          409
        );
      }

      const credentials = {
        token: input.credentials.token,
        accountId: input.credentials.accountId,
      };
      const published = await publishBuildRelease(
        project,
        credentials,
        fetchImpl,
        input.options
      );
      if (!published.published || !published.artifact) {
        throw new ProductionReleaseError(
          published.detail,
          'release_failed',
          502
        );
      }
      const artifact = published.artifact;
      const workerName = productionWorkerName(project.id);
      if (artifact.workerName !== workerName) {
        throw new ProductionReleaseError(
          'The release upload did not target this project\'s production Worker.',
          'release_failed',
          502
        );
      }

      const nowMs = input.now ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const releaseId = `rel_${randomBytes(9).toString('hex')}`;
      const previous = existingActive;

      try {
        await transaction(async (tx) => {
          if (await isPostgres()) {
            await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
              `release:${input.workspaceId}:${input.projectId}`,
            ]);
          }
          await tx.run(
            `UPDATE project_releases
                SET is_active = 0, status = 'superseded', superseded_at = ?
              WHERE workspace_id = ? AND project_id = ? AND is_active = 1`,
            [nowIso, input.workspaceId, input.projectId]
          );
          await tx.run(
            `INSERT INTO project_releases (
               id, workspace_id, project_id, checkpoint_version, build_key,
               worker_name, worker_url, worker_module, worker_metadata,
               status, is_active, created_by, created_at, activated_at,
               superseded_at, notes
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, NULL, ?)`,
            [
              releaseId,
              input.workspaceId,
              input.projectId,
              project.checkpointVersion,
              buildKey,
              artifact.workerName,
              artifact.url,
              artifact.module,
              artifact.metadata,
              input.userId,
              nowIso,
              nowIso,
              `Released checkpoint v${project.checkpointVersion} to production.`,
            ]
          );
          await pruneReleases(tx, input.workspaceId, input.projectId);
        });
      } catch {
        // The upload already replaced the production script. Put the previous
        // release back when one exists so production matches the saved state.
        let restoreAttempted = false;
        let restored = false;
        if (
          previous &&
          String(previous.worker_name) === artifact.workerName &&
          isProductionWorkerName(String(previous.worker_name))
        ) {
          restoreAttempted = true;
          const restore = await uploadWorkerArtifact(
            artifact.workerName,
            credentials,
            {
              module: String(previous.worker_module),
              metadata: String(previous.worker_metadata),
            },
            fetchImpl
          ).catch(() => null);
          restored = Boolean(restore?.ok);
        }
        throw new ProductionReleaseError(
          restored
            ? 'The release was uploaded but its saved release record failed, so the previous release was restored. Retry once the database is reachable.'
            : restoreAttempted
              ? 'The release was uploaded but its saved release record failed, and restoring the previous release also failed. Production may be serving the new code without an active release. Retry once the database is reachable.'
              : 'The release was uploaded but its saved release record failed. Retry once the database is reachable.',
          'release_failed',
          503
        );
      }

      let move = { moved: 0, failed: 0, note: '' };
      try {
        move = await moveProjectDomainsToWorker({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          workerName: artifact.workerName,
          credentials,
          fetchImpl,
          now: nowMs,
        });
      } catch {
        move = {
          moved: 0,
          failed: 1,
          note: 'Custom web addresses could not be switched to the production release. Retry the release, or disconnect and connect them again in section 5.',
        };
      }

      const verificationDetail = published.verification?.detail ?? '';
      const notes = [
        `Production release ${releaseId} of ${project.name} checkpoint v${project.checkpointVersion} is live on Worker "${artifact.workerName}".`,
        move.note,
        verificationDetail,
        published.databaseChanges?.detail ?? '',
      ]
        .filter((part) => part.trim().length > 0)
        .join(' ');
      const record: DeploymentRecord = {
        id: `dep-${Date.now()}-${randomBytes(3).toString('hex')}`,
        environment: 'production',
        provider: 'Cloudflare Workers',
        status: 'deployed',
        url: artifact.url,
        verifiedAt: published.verification?.verified
          ? published.verification.verifiedAt ?? nowIso
          : undefined,
        timestamp: nowIso,
        userAuthorized: true,
        credentialsConfigured: true,
        ...(published.postPublishCheck
          ? { postPublishCheck: published.postPublishCheck }
          : {}),
        ...(published.databaseChanges
          ? { databaseChanges: published.databaseChanges }
          : {}),
        notes,
      };

      const warnings: string[] = [];
      if (move.failed > 0) warnings.push(move.note);
      try {
        const saved = await recordDeployment(
          input.workspaceId,
          input.projectId,
          record
        );
        if (!saved) {
          warnings.push(
            'The release is live, but its deployment record could not be saved.'
          );
        }
      } catch {
        warnings.push(
          'The release is live, but its deployment record could not be saved.'
        );
      }

      const savedRow = await readReleaseContent(
        input.workspaceId,
        input.projectId,
        releaseId
      );
      const release = savedRow
        ? toSummary(savedRow)
        : {
            id: releaseId,
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            checkpointVersion: project.checkpointVersion,
            buildKey,
            workerName: artifact.workerName,
            workerUrl: artifact.url,
            status: 'active' as const,
            isActive: true,
            createdBy: input.userId,
            createdAt: nowIso,
            activatedAt: nowIso,
            supersededAt: null,
            notes: `Released checkpoint v${project.checkpointVersion} to production.`,
          };

      const message = `Checkpoint v${project.checkpointVersion} is now the active production release on "${artifact.workerName}".${
        move.moved > 0 ? ` ${move.note}` : ''
      }`;
      return {
        release,
        message,
        ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      };
    }
  );
}

export interface RollbackProductionReleaseInput {
  workspaceId: string;
  projectId: string;
  releaseId: string;
  userId?: string;
  credentials: ProductionReleaseCredentials;
  fetchImpl?: typeof fetch;
  now?: number;
}

export interface RollbackProductionReleaseResult {
  release: ProductionReleaseSummary;
  previousReleaseId: string | null;
  message: string;
  warning?: string;
}

/**
 * Re-uploads an earlier release's stored Worker module to the same production
 * Worker and makes it active. Custom addresses need no route change. Database
 * migrations are never reversed by a rollback.
 */
export async function rollbackProductionRelease(
  input: RollbackProductionReleaseInput
): Promise<RollbackProductionReleaseResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const initialProject = await getProjectById(input.projectId, input.workspaceId);
  if (!initialProject) {
    throw new ProductionReleaseError(
      `No saved project matches id "${input.projectId}" in this workspace.`,
      'project_not_found',
      404
    );
  }
  const initialTarget = await readReleaseContent(
    input.workspaceId,
    input.projectId,
    input.releaseId
  );
  if (!initialTarget) {
    throw new ProductionReleaseError(
      'That production release was not found for this app.',
      'release_not_found',
      404
    );
  }
  if (Number(initialTarget.is_active) === 1) {
    throw new ProductionReleaseError(
      'This release is already the active production release.',
      'release_already_active',
      409
    );
  }

  return withReleaseLease(
    input.workspaceId,
    input.projectId,
    `rollback:${input.releaseId}`,
    async () => {
      const project = await getProjectById(input.projectId, input.workspaceId);
      if (!project) {
        throw new ProductionReleaseError(
          'This app was not found in the workspace.',
          'project_not_found',
          404
        );
      }
      const target = await readReleaseContent(
        input.workspaceId,
        input.projectId,
        input.releaseId
      );
      if (!target) {
        throw new ProductionReleaseError(
          'That production release was not found for this app.',
          'release_not_found',
          404
        );
      }
      if (Number(target.is_active) === 1) {
        throw new ProductionReleaseError(
          'This release is already the active production release.',
          'release_already_active',
          409
        );
      }
      const workerName = productionWorkerName(input.projectId);
      if (
        String(target.worker_name) !== workerName ||
        !isProductionWorkerName(String(target.worker_name))
      ) {
        throw new ProductionReleaseError(
          'This release does not belong to the app\'s production Worker, so it was not restored.',
          'rollback_failed',
          409
        );
      }
      if (!String(target.worker_module) || !String(target.worker_metadata)) {
        throw new ProductionReleaseError(
          'This release has no saved Worker code, so it cannot be restored.',
          'rollback_failed',
          409
        );
      }

      const credentials = {
        token: input.credentials.token,
        accountId: input.credentials.accountId,
      };
      const previous = await readActiveReleaseContent(
        input.workspaceId,
        input.projectId
      );
      const upload = await uploadWorkerArtifact(
        workerName,
        credentials,
        {
          module: String(target.worker_module),
          metadata: String(target.worker_metadata),
        },
        fetchImpl
      );
      if (!upload.ok) {
        throw new ProductionReleaseError(
          `The rollback upload failed, so the active release did not change: ${upload.detail}`,
          'rollback_failed',
          502
        );
      }

      const nowMs = input.now ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      try {
        await transaction(async (tx) => {
          if (await isPostgres()) {
            await tx.run('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [
              `release:${input.workspaceId}:${input.projectId}`,
            ]);
          }
          await tx.run(
            `UPDATE project_releases
                SET is_active = 0, status = 'superseded', superseded_at = ?
              WHERE workspace_id = ? AND project_id = ? AND is_active = 1 AND id <> ?`,
            [nowIso, input.workspaceId, input.projectId, input.releaseId]
          );
          await tx.run(
            `UPDATE project_releases
                SET is_active = 1, status = 'active', activated_at = ?, superseded_at = NULL
              WHERE workspace_id = ? AND project_id = ? AND id = ?`,
            [nowIso, input.workspaceId, input.projectId, input.releaseId]
          );
          await pruneReleases(tx, input.workspaceId, input.projectId);
        });
      } catch {
        let restoreAttempted = false;
        let restored = false;
        if (
          previous &&
          String(previous.worker_name) === workerName &&
          isProductionWorkerName(String(previous.worker_name))
        ) {
          restoreAttempted = true;
          const restore = await uploadWorkerArtifact(
            workerName,
            credentials,
            {
              module: String(previous.worker_module),
              metadata: String(previous.worker_metadata),
            },
            fetchImpl
          ).catch(() => null);
          restored = Boolean(restore?.ok);
        }
        throw new ProductionReleaseError(
          restored
            ? 'The rollback upload succeeded but its saved state failed, so the previous release was restored. Retry once the database is reachable.'
            : restoreAttempted
              ? 'The rollback upload succeeded but its saved state failed, and restoring the previous release also failed. Production may be serving the rolled-back code without an active release. Retry once the database is reachable.'
              : 'The rollback upload succeeded but its saved state failed. Retry once the database is reachable.',
          'rollback_failed',
          503
        );
      }

      let move = { moved: 0, failed: 0, note: '' };
      try {
        move = await moveProjectDomainsToWorker({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          workerName,
          credentials,
          fetchImpl,
          now: nowMs,
        });
      } catch {
        move = {
          moved: 0,
          failed: 1,
          note: 'Some custom web addresses could not be moved to the production Worker. Retry the rollback, or disconnect and connect them again in section 5.',
        };
      }

      let verification: PreviewVerification | null = null;
      if (String(target.worker_url)) {
        try {
          verification = await verifyPublishedPreview(
            String(target.worker_url),
            fetchImpl,
            credentials
          );
        } catch {
          verification = null;
        }
      }
      const warnings: string[] = [];
      if (move.failed > 0) warnings.push(move.note);

      let warning = warnings.join(' ');
      const notes = [
        `Rolled back ${project.name} to production release ${input.releaseId} (checkpoint v${Number(target.checkpoint_version)}).`,
        move.note,
        verification?.detail ?? '',
        'Database changes are not reversed by a rollback.',
      ]
        .filter((part) => part.trim().length > 0)
        .join(' ');
      const record: DeploymentRecord = {
        id: `dep-${Date.now()}-${randomBytes(3).toString('hex')}`,
        environment: 'production',
        provider: 'Cloudflare Workers',
        status: 'deployed',
        url: String(target.worker_url) || undefined,
        verifiedAt: verification?.verified
          ? verification.verifiedAt ?? nowIso
          : undefined,
        timestamp: nowIso,
        userAuthorized: true,
        credentialsConfigured: true,
        notes,
      };
      try {
        const saved = await recordDeployment(
          input.workspaceId,
          input.projectId,
          record
        );
        if (!saved) {
          warning = [
            warning,
            'The rollback is live, but its deployment record could not be saved.',
          ]
            .filter(Boolean)
            .join(' ');
        }
      } catch {
        warning = [
          warning,
          'The rollback is live, but its deployment record could not be saved.',
        ]
          .filter(Boolean)
          .join(' ');
      }

      const updated = await readReleaseContent(
        input.workspaceId,
        input.projectId,
        input.releaseId
      );
      const release: ProductionReleaseSummary = updated
        ? toSummary(updated)
        : {
            id: input.releaseId,
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            checkpointVersion: Number(target.checkpoint_version),
            buildKey: String(target.build_key),
            workerName,
            workerUrl: String(target.worker_url),
            status: 'active',
            isActive: true,
            createdBy: String(target.created_by),
            createdAt: String(target.created_at),
            activatedAt: nowIso,
            supersededAt: null,
            notes: String(target.notes ?? ''),
          };

      return {
        release,
        previousReleaseId: previous ? String(previous.id) : null,
        message: `Rolled back "${project.name}" to checkpoint v${release.checkpointVersion}.${verification?.detail ? ` ${verification.detail}` : ''} Database changes are not reversed.`,
        ...(warning ? { warning } : {}),
      };
    }
  );
}

export interface ReissueProductionReleaseAppEnvTokensInput {
  /** New primary key. Defaults to the key resolved from the environment. */
  encryptionKey?: string;
  /** When set, re-upload active production releases after storing new tokens. */
  uploadActive?: {
    credentials: ProductionReleaseCredentials;
    fetchImpl?: typeof fetch;
  } | null;
}

export interface ReissueReleaseFailure {
  releaseId: string;
  workspaceId: string;
  projectId: string;
  workerName: string;
  reason: string;
}

export interface ReissueProductionReleaseAppEnvTokensResult {
  scanned: number;
  reissued: number;
  alreadyCurrent: number;
  skipped: number;
  failed: ReissueReleaseFailure[];
  activeReleases: number;
  uploaded: number;
  uploadFailures: ReissueReleaseFailure[];
}

interface ReleaseTokenRow {
  id: string;
  workspace_id: string;
  project_id: string;
  worker_name: string;
  worker_module: string;
  worker_metadata: string;
  is_active: number | boolean | string;
}

/**
 * Reissues the signed app environment token inside every stored production
 * release artifact, including superseded releases kept for rollback. The
 * stored release module is updated, and active production Workers can be
 * re-uploaded with the rewritten module so they switch to the new token. The
 * previous key fallback keeps Workers that still carry the old token working
 * until they are updated or republished.
 */
export async function reissueProductionReleaseAppEnvTokens(
  input: ReissueProductionReleaseAppEnvTokensInput = {}
): Promise<ReissueProductionReleaseAppEnvTokensResult> {
  let encryptionKey = input.encryptionKey;
  if (!encryptionKey) {
    const resolved = await resolveAppSettingsKeyAsync();
    if (resolved.error) {
      throw new AppSettingsError(
        resolved.error,
        'settings_not_configured',
        503
      );
    }
    encryptionKey = resolved.key;
  }
  if (!encryptionKey) {
    throw new AppSettingsError(
      `${APP_SETTINGS_KEY_ENV} is not configured. Set it as a Worker secret to reissue release tokens.`,
      'settings_not_configured',
      503
    );
  }
  const primaryKey = encryptionKey;
  const failed: ReissueReleaseFailure[] = [];
  let scanned = 0;
  let reissued = 0;
  let alreadyCurrent = 0;
  let skipped = 0;
  type UploadTarget = {
    releaseId: string;
    workspaceId: string;
    projectId: string;
    workerName: string;
    module: string;
    metadata: string;
  };
  let uploadTargets: UploadTarget[] = [];

  await transaction(async (tx) => {
    if (await isPostgres()) {
      await tx.run('LOCK TABLE project_releases IN SHARE ROW EXCLUSIVE MODE');
    }
    const rows = await tx.all<ReleaseTokenRow>(
      `SELECT id, workspace_id, project_id, worker_name, worker_module,
              worker_metadata, is_active
         FROM project_releases
        ORDER BY workspace_id ASC, project_id ASC, created_at ASC, id ASC`
    );
    scanned = rows.length;
    const targets: UploadTarget[] = [];
    for (const row of rows) {
      const releaseId = String(row.id);
      const projectId = String(row.project_id);
      const workerName = String(row.worker_name);
      const token = publishedAppEnvToken(projectId, primaryKey);
      let result;
      try {
        result = reissuePublishedWorkerAppEnvToken(
          String(row.worker_module ?? ''),
          projectId,
          token
        );
      } catch (error) {
        failed.push({
          releaseId,
          workspaceId: String(row.workspace_id),
          projectId,
          workerName,
          reason:
            error instanceof Error ? error.message : 'Unknown release token error.',
        });
        continue;
      }
      if (!result.hasAppEnvConfig) {
        skipped += 1;
        continue;
      }
      if (result.changed) {
        await tx.run(
          `UPDATE project_releases
              SET worker_module = ?
            WHERE workspace_id = ? AND project_id = ? AND id = ?`,
          [result.module, row.workspace_id, row.project_id, releaseId]
        );
        reissued += 1;
      } else {
        alreadyCurrent += 1;
      }
      if (Number(row.is_active) === 1) {
        targets.push({
          releaseId,
          workspaceId: String(row.workspace_id),
          projectId,
          workerName,
          module: result.module,
          metadata: String(row.worker_metadata ?? ''),
        });
      }
    }
    uploadTargets = targets;
  });

  let uploaded = 0;
  const uploadFailures: ReissueReleaseFailure[] = [];
  const uploadActive = input.uploadActive;
  if (uploadActive) {
    const fetchImpl = uploadActive.fetchImpl ?? fetch;
    for (const target of uploadTargets) {
      try {
        // Take the same per-app deploy lease as publish/release/rollback, then
        // re-read the active release. A release that finished after the
        // rotation transaction is current production code and must not be
        // replaced with the older snapshot.
        await withReleaseLease(
          target.workspaceId,
          target.projectId,
          `rotate-env:${target.releaseId}`,
          async () => {
            const activeRows = await all<ReleaseTokenRow>(
              `SELECT id, workspace_id, project_id, worker_name, worker_module,
                      worker_metadata, is_active
                 FROM project_releases
                WHERE workspace_id = ? AND project_id = ? AND is_active = 1
                ORDER BY created_at DESC, id DESC LIMIT 1`,
              [target.workspaceId, target.projectId]
            );
            const active = activeRows[0];
            if (!active) return;
            const releaseId = String(active.id);
            const workerName = String(active.worker_name);
            const expectedWorkerName = productionWorkerName(target.projectId);
            if (
              workerName !== expectedWorkerName ||
              !isProductionWorkerName(workerName)
            ) {
              uploadFailures.push({
                releaseId,
                workspaceId: target.workspaceId,
                projectId: target.projectId,
                workerName,
                reason: `The stored release Worker "${workerName}" is not this app's production Worker "${expectedWorkerName}", so nothing was uploaded.`,
              });
              return;
            }
            const token = publishedAppEnvToken(target.projectId, primaryKey);
            let workerModule = String(active.worker_module ?? '');
            let reissued;
            try {
              reissued = reissuePublishedWorkerAppEnvToken(
                workerModule,
                target.projectId,
                token
              );
            } catch (error) {
              uploadFailures.push({
                releaseId,
                workspaceId: target.workspaceId,
                projectId: target.projectId,
                workerName,
                reason:
                  error instanceof Error
                    ? error.message
                    : 'Unknown release token error.',
              });
              return;
            }
            if (!reissued.hasAppEnvConfig) return;
            if (reissued.changed) {
              workerModule = reissued.module;
              try {
                await run(
                  `UPDATE project_releases
                      SET worker_module = ?
                    WHERE workspace_id = ? AND project_id = ? AND id = ?`,
                  [
                    workerModule,
                    target.workspaceId,
                    target.projectId,
                    releaseId,
                  ]
                );
              } catch (error) {
                uploadFailures.push({
                  releaseId,
                  workspaceId: target.workspaceId,
                  projectId: target.projectId,
                  workerName,
                  reason: `Could not save the reissued token before upload: ${
                    error instanceof Error ? error.message : 'database error'
                  }`,
                });
                return;
              }
            }
            let upload: { ok: boolean; detail: string };
            try {
              upload = await uploadWorkerArtifact(
                workerName,
                uploadActive.credentials,
                {
                  module: workerModule,
                  metadata: String(active.worker_metadata ?? ''),
                },
                fetchImpl
              );
            } catch (error) {
              upload = {
                ok: false,
                detail:
                  error instanceof Error ? error.message : 'Upload failed.',
              };
            }
            if (upload.ok) {
              uploaded += 1;
            } else {
              uploadFailures.push({
                releaseId,
                workspaceId: target.workspaceId,
                projectId: target.projectId,
                workerName,
                reason: upload.detail,
              });
            }
          }
        );
      } catch (error) {
        uploadFailures.push({
          releaseId: target.releaseId,
          workspaceId: target.workspaceId,
          projectId: target.projectId,
          workerName: target.workerName,
          reason:
            error instanceof ProductionReleaseError
              ? error.message
              : error instanceof Error
                ? error.message
                : 'Could not take the app deploy lease for token upload.',
        });
      }
    }
  }

  return {
    scanned,
    reissued,
    alreadyCurrent,
    skipped,
    failed,
    activeReleases: uploadTargets.length,
    uploaded,
    uploadFailures,
  };
}

export interface RetireDeletedProjectsInput {
  workspaceId: string;
  projectIds: string[];
  credentials: ProductionReleaseCredentials;
  fetchImpl?: typeof fetch;
}

export interface RetireDeletedProjectsResult {
  workersDeleted: number;
  failed: number;
  note: string;
}

/**
 * Removes production resources for deleted apps: detaches and removes every
 * saved custom address, deletes the stable production Worker, clears release
 * rows, and drops the shared published schema. A failed route detach leaves
 * the Worker in place so no public address points at a deleted Worker.
 */
export async function retireDeletedProjectProduction(
  input: RetireDeletedProjectsInput
): Promise<RetireDeletedProjectsResult> {
  const requestedIds = [...new Set(input.projectIds.filter(Boolean))];
  if (requestedIds.length === 0) {
    return { workersDeleted: 0, failed: 0, note: '' };
  }
  const placeholders = requestedIds.map(() => '?').join(', ');
  const releaseRows = await all<{ project_id: string }>(
    `SELECT DISTINCT project_id FROM project_releases
      WHERE workspace_id = ? AND project_id IN (${placeholders})`,
    [input.workspaceId, ...requestedIds]
  );
  const withReleases = new Set(
    releaseRows.map((row) => String(row.project_id))
  );
  const projectIds = requestedIds.filter((id) => withReleases.has(id));
  if (projectIds.length === 0) {
    // A project that was never released has no production Worker or release
    // rows to clean up; its preview resources are handled by the preview path.
    return { workersDeleted: 0, failed: 0, note: '' };
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const credentials = {
    token: input.credentials.token,
    accountId: input.credentials.accountId,
  };
  const detach = await detachCustomDomainsForProjects(
    input.workspaceId,
    projectIds,
    credentials,
    fetchImpl,
    { includeProduction: true, removedProject: true }
  );
  if (detach.failed > 0) {
    return {
      workersDeleted: 0,
      failed: detach.failed,
      note: `${detach.note} Production Workers for removed apps were kept so no custom address points at a deleted Worker.`,
    };
  }

  let workersDeleted = 0;
  let failed = 0;
  let schemasDropped = 0;
  const failedWorkers: string[] = [];
  for (const projectId of projectIds) {
    const deleted = await deleteProductionWorker(projectId, credentials, fetchImpl);
    if (!deleted.deleted) {
      failed += 1;
      failedWorkers.push(deleted.workerName);
      continue;
    }
    workersDeleted += 1;
    await run(
      'DELETE FROM project_releases WHERE workspace_id = ? AND project_id = ?',
      [input.workspaceId, projectId]
    );
    try {
      const dropped = await dropPublishedSchema(projectId);
      if (dropped.dropped) schemasDropped += 1;
    } catch {
      // Best effort. The operator can remove a leftover schema later.
    }
  }

  let domainNote = '';
  try {
    const released = await releaseRemovedProjectDomains(
      input.workspaceId,
      projectIds,
      credentials,
      fetchImpl,
      { includeProduction: true }
    );
    domainNote = released.note;
  } catch {
    domainNote =
      ' Saved custom web addresses could not be cleaned up after the removed app.';
  }

  const parts: string[] = [];
  if (workersDeleted > 0) {
    parts.push(`${workersDeleted} production Worker(s) were deleted with the removed app.`);
  }
  if (schemasDropped > 0) {
    parts.push(`${schemasDropped} published database schema(s) were removed.`);
  }
  if (failed > 0) {
    parts.push(
      `${failed} production Worker(s) could not be deleted (${failedWorkers.join(', ')}) and stay for the next cleanup.`
    );
  }
  if (domainNote) parts.push(domainNote);
  return { workersDeleted, failed, note: parts.join(' ') };
}
