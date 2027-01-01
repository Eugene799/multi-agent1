import { createHash, randomBytes } from 'node:crypto';
import { all, isPostgres, transaction } from './db';
import { deployFingerprint } from './deploy-publish';
import { sanitizeStoredProject } from './stored-record-drift';
import type { BuildProject } from './types';

/** Review tokens are 32 random bytes written as 64 lowercase hex characters. */
export const CLIENT_REVIEW_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
export const CLIENT_REVIEW_NAME_MAX = 80;
export const CLIENT_REVIEW_COMMENT_MAX = 2000;
export const CLIENT_REVIEW_NOTE_MAX = 1000;
export const CLIENT_REVIEW_COMMENT_LIMIT = 200;

export type ClientReviewErrorCode =
  | 'review_unavailable'
  | 'project_not_found'
  | 'link_not_found'
  | 'invalid_name'
  | 'invalid_comment'
  | 'invalid_note'
  | 'already_approved'
  | 'comment_limit';

export class ClientReviewError extends Error {
  constructor(
    message: string,
    readonly code: ClientReviewErrorCode,
    readonly status: number
  ) {
    super(message);
    this.name = 'ClientReviewError';
  }
}

export interface ClientReviewComment {
  id: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface ClientReviewLinkSummary {
  id: string;
  checkpointVersion: number;
  buildKey: string;
  createdAt: string;
  revokedAt: string | null;
  approvedAt: string | null;
  approvedByName: string | null;
  approvalNote: string | null;
  comments: ClientReviewComment[];
}

/** The review state the Deployment view reads for one saved build. */
export interface ClientReviewState {
  checkpointVersion: number;
  currentBuildKey: string;
  approved: boolean;
  link: ClientReviewLinkSummary | null;
  linkIsCurrent: boolean;
}

/** The safe part of a review link that the public page receives. */
export interface ClientReviewPublic {
  projectName: string;
  checkpointVersion: number;
  createdAt: string;
  approvedAt: string | null;
  approvedByName: string | null;
  approvalNote: string | null;
  comments: ClientReviewComment[];
}

export interface ClientReviewSnapshot {
  id: string;
  workspaceId: string;
  projectId: string;
  buildKey: string;
  project: BuildProject;
  review: ClientReviewPublic;
}

export interface ClientReviewApprovalResult {
  workspaceId: string;
  projectId: string;
  checkpointVersion: number;
  approvedAt: string;
  approvedByName: string;
  approvalNote: string | null;
  comments: ClientReviewComment[];
}

interface LinkRow {
  id: string;
  workspace_id: string;
  project_id: string;
  checkpoint_version: number | string;
  build_key: string;
  snapshot_data: string;
  created_at: string;
  revoked_at: string | null;
  approved_at: string | null;
  approved_by_name: string | null;
  approval_note: string | null;
}

type QueryAll = <T>(sql: string, params?: unknown[]) => Promise<T[]>;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function requireToken(raw: string): string {
  const token = String(raw ?? '').trim();
  if (!CLIENT_REVIEW_TOKEN_PATTERN.test(token)) {
    throw new ClientReviewError(
      'This review link is not valid or was revoked.',
      'review_unavailable',
      404
    );
  }
  return token;
}

function newLinkId(): string {
  return `crl_${randomBytes(9).toString('hex')}`;
}

function newCommentId(): string {
  return `crc_${randomBytes(9).toString('hex')}`;
}

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) {
    throw new ClientReviewError('Enter your name.', 'invalid_name', 400);
  }
  if (name.length > CLIENT_REVIEW_NAME_MAX) {
    throw new ClientReviewError(
      `Use ${CLIENT_REVIEW_NAME_MAX} characters or fewer for your name.`,
      'invalid_name',
      400
    );
  }
  return name;
}

function cleanComment(raw: unknown): string {
  const body = typeof raw === 'string' ? raw.trim() : '';
  if (!body) {
    throw new ClientReviewError('Write a comment before posting.', 'invalid_comment', 400);
  }
  if (body.length > CLIENT_REVIEW_COMMENT_MAX) {
    throw new ClientReviewError(
      `Keep each comment to ${CLIENT_REVIEW_COMMENT_MAX} characters or fewer.`,
      'invalid_comment',
      400
    );
  }
  return body;
}

function cleanNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new ClientReviewError('Approval note must be text.', 'invalid_note', 400);
  }
  const note = raw.trim();
  if (!note) return null;
  if (note.length > CLIENT_REVIEW_NOTE_MAX) {
    throw new ClientReviewError(
      `Keep the approval note to ${CLIENT_REVIEW_NOTE_MAX} characters or fewer.`,
      'invalid_note',
      400
    );
  }
  return note;
}

async function readComments(queryAll: QueryAll, linkId: string): Promise<ClientReviewComment[]> {
  const rows = await queryAll<{
    id: string;
    author_name: string;
    body: string;
    created_at: string;
  }>(
    `SELECT id, author_name, body, created_at
       FROM project_review_comments
      WHERE link_id = ?
      ORDER BY created_at ASC, id ASC`,
    [linkId]
  );
  return rows.map((row) => ({
    id: String(row.id),
    authorName: String(row.author_name),
    body: String(row.body),
    createdAt: String(row.created_at),
  }));
}

function summaryFromRow(
  row: LinkRow,
  comments: ClientReviewComment[]
): ClientReviewLinkSummary {
  return {
    id: String(row.id),
    checkpointVersion: Number(row.checkpoint_version),
    buildKey: String(row.build_key),
    createdAt: String(row.created_at),
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    approvedByName: row.approved_by_name ? String(row.approved_by_name) : null,
    approvalNote: row.approval_note ? String(row.approval_note) : null,
    comments,
  };
}

/**
 * Creates a fresh review link for the current saved checkpoint. The snapshot
 * is frozen in the link so later edits do not change what the client sees.
 * Creating a new link revokes older active links for the build, so an approval
 * always belongs to the link that was shared most recently.
 */
export async function createClientReviewLink(input: {
  workspaceId: string;
  projectId: string;
  project: BuildProject;
  createdBy: string;
  now?: number;
}): Promise<{ link: ClientReviewLinkSummary; token: string }> {
  const nowMs = input.now ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const id = newLinkId();
  const token = randomBytes(32).toString('hex');
  const buildKey = deployFingerprint(input.project);
  const checkpointVersion = input.project.checkpointVersion;
  const snapshot = JSON.stringify(sanitizeStoredProject(input.project));

  await transaction(async (tx) => {
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const projectRows = await tx.all<{ id: string }>(
      `SELECT id FROM projects
        WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL${lock}`,
      [input.workspaceId, input.projectId]
    );
    if (!projectRows[0]) {
      throw new ClientReviewError(
        'No saved build matches this id in this workspace.',
        'project_not_found',
        404
      );
    }

    await tx.run(
      `UPDATE project_review_links
          SET revoked_at = ?
        WHERE workspace_id = ? AND project_id = ? AND revoked_at IS NULL`,
      [createdAt, input.workspaceId, input.projectId]
    );
    await tx.run(
      `INSERT INTO project_review_links
         (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
          snapshot_data, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.workspaceId,
        input.projectId,
        hashToken(token),
        checkpointVersion,
        buildKey,
        snapshot,
        input.createdBy,
        createdAt,
      ]
    );
  });

  return {
    token,
    link: {
      id,
      checkpointVersion,
      buildKey,
      createdAt,
      revokedAt: null,
      approvedAt: null,
      approvedByName: null,
      approvalNote: null,
      comments: [],
    },
  };
}

/** Reads the active review link and whether it approves this exact build. */
export async function readClientReviewState(
  workspaceId: string,
  projectId: string,
  project: BuildProject
): Promise<ClientReviewState> {
  const currentBuildKey = deployFingerprint(project);
  const rows = await all<LinkRow>(
    `SELECT id, workspace_id, project_id, checkpoint_version, build_key, snapshot_data,
            created_at, revoked_at, approved_at, approved_by_name, approval_note
       FROM project_review_links
      WHERE workspace_id = ? AND project_id = ? AND revoked_at IS NULL
      ORDER BY created_at DESC, id DESC`,
    [workspaceId, projectId]
  );
  const linkRow = rows[0];
  if (!linkRow) {
    return {
      checkpointVersion: project.checkpointVersion,
      currentBuildKey,
      approved: false,
      link: null,
      linkIsCurrent: false,
    };
  }

  const comments = await readComments(all, String(linkRow.id));
  const link = summaryFromRow(linkRow, comments);
  const approved = rows.some(
    (row) =>
      String(row.build_key) === currentBuildKey &&
      row.approved_at !== null &&
      row.approved_at !== undefined
  );
  return {
    checkpointVersion: project.checkpointVersion,
    currentBuildKey,
    approved,
    link,
    linkIsCurrent: link.buildKey === currentBuildKey,
  };
}

/** Finds the frozen build behind an active review token. */
export async function getClientReviewByToken(token: string): Promise<ClientReviewSnapshot> {
  const checked = requireToken(token);
  const rows = await all<LinkRow>(
    `SELECT id, workspace_id, project_id, checkpoint_version, build_key, snapshot_data,
            created_at, revoked_at, approved_at, approved_by_name, approval_note
       FROM project_review_links
      WHERE token_hash = ? AND revoked_at IS NULL
      LIMIT 1`,
    [hashToken(checked)]
  );
  const row = rows[0];
  if (!row) {
    throw new ClientReviewError(
      'This review link is not valid or was revoked.',
      'review_unavailable',
      404
    );
  }

  let project: BuildProject;
  try {
    project = sanitizeStoredProject(
      JSON.parse(String(row.snapshot_data)) as BuildProject
    );
  } catch {
    throw new ClientReviewError(
      'The shared build could not be read.',
      'review_unavailable',
      404
    );
  }
  const comments = await readComments(all, String(row.id));
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: String(row.project_id),
    buildKey: String(row.build_key),
    project,
    review: {
      projectName: String(project.name ?? 'Shared build'),
      checkpointVersion: Number(row.checkpoint_version),
      createdAt: String(row.created_at),
      approvedAt: row.approved_at ? String(row.approved_at) : null,
      approvedByName: row.approved_by_name ? String(row.approved_by_name) : null,
      approvalNote: row.approval_note ? String(row.approval_note) : null,
      comments,
    },
  };
}

/** Adds one client comment to an active review link. */
export async function addClientReviewComment(
  token: string,
  input: { authorName: unknown; body: unknown }
): Promise<ClientReviewComment> {
  const checked = requireToken(token);
  const authorName = cleanName(input.authorName);
  const body = cleanComment(input.body);
  const tokenHash = hashToken(checked);
  const id = newCommentId();
  const createdAt = new Date().toISOString();

  return transaction(async (tx) => {
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const rows = await tx.all<{ id: string }>(
      `SELECT id FROM project_review_links
        WHERE token_hash = ? AND revoked_at IS NULL${lock}`,
      [tokenHash]
    );
    const link = rows[0];
    if (!link) {
      throw new ClientReviewError(
        'This review link is not valid or was revoked.',
        'review_unavailable',
        404
      );
    }

    const countRows = await tx.all<{ count: string | number }>(
      'SELECT COUNT(*) AS count FROM project_review_comments WHERE link_id = ?',
      [String(link.id)]
    );
    if (Number(countRows[0]?.count ?? 0) >= CLIENT_REVIEW_COMMENT_LIMIT) {
      throw new ClientReviewError(
        'This review link reached its comment limit.',
        'comment_limit',
        429
      );
    }

    await tx.run(
      `INSERT INTO project_review_comments (id, link_id, author_name, body, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, String(link.id), authorName, body, createdAt]
    );
    return { id, authorName, body, createdAt };
  });
}

/** Records the client's approval for an active review link. */
export async function approveClientReview(
  token: string,
  input: { reviewerName: unknown; note?: unknown }
): Promise<ClientReviewApprovalResult> {
  const checked = requireToken(token);
  const reviewerName = cleanName(input.reviewerName);
  const approvalNote = cleanNote(input.note);
  const tokenHash = hashToken(checked);
  const approvedAt = new Date().toISOString();

  return transaction(async (tx) => {
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const rows = await tx.all<LinkRow>(
      `SELECT id, workspace_id, project_id, checkpoint_version, build_key, snapshot_data,
              created_at, revoked_at, approved_at, approved_by_name, approval_note
         FROM project_review_links
        WHERE token_hash = ? AND revoked_at IS NULL${lock}`,
      [tokenHash]
    );
    const row = rows[0];
    if (!row) {
      throw new ClientReviewError(
        'This review link is not valid or was revoked.',
        'review_unavailable',
        404
      );
    }
    if (row.approved_at) {
      const by = row.approved_by_name ? ` by ${row.approved_by_name}` : '';
      throw new ClientReviewError(
        `This build was already approved${by}.`,
        'already_approved',
        409
      );
    }

    await tx.run(
      `UPDATE project_review_links
          SET approved_at = ?, approved_by_name = ?, approval_note = ?
        WHERE id = ?`,
      [approvedAt, reviewerName, approvalNote, String(row.id)]
    );
    const comments = await readComments(
      (sql, params) => tx.all(sql, params),
      String(row.id)
    );
    return {
      workspaceId: String(row.workspace_id),
      projectId: String(row.project_id),
      checkpointVersion: Number(row.checkpoint_version),
      approvedAt,
      approvedByName: reviewerName,
      approvalNote,
      comments,
    };
  });
}

/** Revokes one active link so its approval no longer opens the publish gate. */
export async function revokeClientReviewLink(
  workspaceId: string,
  projectId: string,
  linkId: string
): Promise<string> {
  const revokedAt = new Date().toISOString();
  await transaction(async (tx) => {
    const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
    const rows = await tx.all<{ id: string }>(
      `SELECT id FROM project_review_links
        WHERE workspace_id = ? AND project_id = ? AND id = ? AND revoked_at IS NULL${lock}`,
      [workspaceId, projectId, linkId]
    );
    if (!rows[0]) {
      throw new ClientReviewError(
        'No active review link matches this build.',
        'link_not_found',
        404
      );
    }
    await tx.run('UPDATE project_review_links SET revoked_at = ? WHERE id = ?', [
      revokedAt,
      linkId,
    ]);
  });
  return revokedAt;
}

/**
 * True only when an active, approved review link names this exact build. The
 * deploy route calls this before any upload so a changed build needs a fresh
 * client approval, and a revoked link closes the gate again.
 */
export async function hasApprovedClientReview(
  workspaceId: string,
  projectId: string,
  buildKey: string
): Promise<boolean> {
  const rows = await all<{ id: string }>(
    `SELECT id FROM project_review_links
      WHERE workspace_id = ?
        AND project_id = ?
        AND build_key = ?
        AND revoked_at IS NULL
        AND approved_at IS NOT NULL
      LIMIT 1`,
    [workspaceId, projectId, buildKey]
  );
  return rows.length > 0;
}
