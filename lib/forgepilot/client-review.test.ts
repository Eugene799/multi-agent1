import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject } from './types';

// Project settings inject DATABASE_URL into every command; this file keeps its
// own SQLite database unless the run explicitly opts into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { GET: getReviewLinks, POST: createReviewLink, DELETE: deleteReviewLink } =
  await import('@/app/api/projects/[id]/review-links/route');
const { GET: getPublicReview } = await import('@/app/api/review/[token]/route');
const { POST: postComment } = await import('@/app/api/review/[token]/comments/route');
const { POST: approveReview } = await import('@/app/api/review/[token]/approve/route');
const { LEGACY_WORKSPACE_ID, writePlatformState, listAudit } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { all, run } = await import('./db');
const { hasApprovedClientReview } = await import('./client-review');
const { deployFingerprint } = await import('./deploy-publish');

let dbDir = '';
let cookie = '';
let ownerId = '';

function jsonRequest(
  url: string,
  body: unknown,
  options: { cookie?: string; method?: string } = {}
): Request {
  return new Request(url, {
    method: options.method ?? 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function getRequest(url: string, sessionCookie?: string): Request {
  return new Request(url, {
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

function context<T extends Record<string, string>>(params: T) {
  return { params: Promise.resolve(params) };
}

async function saveProject(
  projectId: string,
  patch: Partial<BuildProject> = {}
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project: BuildProject = {
    ...seed,
    id: projectId,
    name: `Review ${projectId}`,
    ...patch,
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

async function createLinkFor(
  project: BuildProject
): Promise<{ token: string; id: string; reviewUrl: string }> {
  const response = await createReviewLink(
    jsonRequest(
      `http://localhost/api/projects/${project.id}/review-links`,
      {},
      { cookie }
    ),
    context({ id: project.id })
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as {
    link?: { id?: string };
    reviewUrl?: string;
  };
  assert.ok(body.reviewUrl, 'the new link URL is returned once');
  const url = new URL(body.reviewUrl);
  const token = url.pathname.split('/').filter(Boolean).pop() ?? '';
  assert.ok(body.link?.id, 'the link summary carries its id');
  return { token, id: body.link.id, reviewUrl: body.reviewUrl };
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-client-review-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const owner = await createAccount({
    email: 'client-review-owner@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Review Owner',
  });
  assert.equal(
    owner.workspaceId,
    LEGACY_WORKSPACE_ID,
    'the first account adopts the seeded workspace these tests write into'
  );
  ownerId = owner.id;
  cookie = `${sessionCookieName()}=${await createSession(owner.id)}`;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('review links require a signed-in member and reject a read-only viewer', async () => {
  const project = await saveProject('review-permissions');

  const anonymousGet = await getReviewLinks(
    getRequest(`http://localhost/api/projects/${project.id}/review-links`),
    context({ id: project.id })
  );
  assert.equal(anonymousGet.status, 401);
  assert.equal(((await anonymousGet.json()) as { code?: string }).code, 'unauthenticated');

  const anonymousPost = await createReviewLink(
    jsonRequest(`http://localhost/api/projects/${project.id}/review-links`, {}),
    context({ id: project.id })
  );
  assert.equal(anonymousPost.status, 401);

  const viewer = await createAccount({
    email: 'client-review-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Review Viewer',
  });
  await run(
    'INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)',
    [LEGACY_WORKSPACE_ID, viewer.id, 'viewer']
  );
  await run('UPDATE users SET active_workspace_id = ? WHERE id = ?', [
    LEGACY_WORKSPACE_ID,
    viewer.id,
  ]);
  const viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;
  const viewerCreate = await createReviewLink(
    jsonRequest(
      `http://localhost/api/projects/${project.id}/review-links`,
      {},
      { cookie: viewerCookie }
    ),
    context({ id: project.id })
  );
  assert.equal(viewerCreate.status, 403);
  assert.equal(((await viewerCreate.json()) as { code?: string }).code, 'forbidden');

  const viewerRead = await getReviewLinks(
    getRequest(
      `http://localhost/api/projects/${project.id}/review-links`,
      viewerCookie
    ),
    context({ id: project.id })
  );
  assert.equal(viewerRead.status, 200, 'a viewer can read review status and comments');
});

test('the owner creates a review link and only its token hash is stored', async () => {
  const project = await saveProject('review-create');
  const created = await createLinkFor(project);

  assert.match(created.token, /^[a-f0-9]{64}$/);
  assert.match(created.reviewUrl, /\/review\/[a-f0-9]{64}$/);

  const rows = await all<{ token_hash: string; snapshot_data: string }>(
    'SELECT token_hash, snapshot_data FROM project_review_links WHERE id = ?',
    [created.id]
  );
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0]?.token_hash, created.token, 'the raw token is never stored');
  assert.equal(
    rows[0]?.token_hash,
    createHash('sha256').update(created.token).digest('hex')
  );
  assert.equal(
    (JSON.parse(String(rows[0]?.snapshot_data)) as BuildProject).id,
    project.id
  );

  const stateResponse = await getReviewLinks(
    getRequest(`http://localhost/api/projects/${project.id}/review-links`, cookie),
    context({ id: project.id })
  );
  assert.equal(stateResponse.status, 200);
  const state = (await stateResponse.json()) as {
    approved?: boolean;
    linkIsCurrent?: boolean;
    link?: { id?: string; checkpointVersion?: number; comments?: unknown[] };
  };
  assert.equal(state.approved, false);
  assert.equal(state.linkIsCurrent, true);
  assert.equal(state.link?.id, created.id);
  assert.equal(state.link?.checkpointVersion, project.checkpointVersion);
  assert.deepEqual(state.link?.comments, []);

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 20);
  assert.ok(
    audit.some((row) => row.action === 'client_review.link_created'),
    'creating a link is audited'
  );
});

test('the public review shows a frozen snapshot without a session after the build changes', async () => {
  const project = await saveProject('review-frozen');
  const { token } = await createLinkFor(project);

  const firstResponse = await getPublicReview(
    getRequest(`http://localhost/api/review/${token}`),
    context({ token })
  );
  assert.equal(firstResponse.status, 200);
  assert.match(firstResponse.headers.get('cache-control') ?? '', /no-store/);
  assert.match(firstResponse.headers.get('x-robots-tag') ?? '', /noindex/);
  const first = (await firstResponse.json()) as {
    projectName?: string;
    checkpointVersion?: number;
    approvedAt?: string | null;
    comments?: unknown[];
    preview?: { document?: string; styleNote?: string };
  };
  assert.equal(first.projectName, project.name);
  assert.equal(first.checkpointVersion, project.checkpointVersion);
  assert.equal(first.approvedAt, null);
  assert.deepEqual(first.comments, []);
  assert.match(first.preview?.document ?? '', /<style>/);
  assert.match(first.preview?.document ?? '', /<script>/);
  assert.match(first.preview?.document ?? '', /id="root"/);
  assert.deepEqual(
    Object.keys(first).sort(),
    [
      'approvalNote',
      'approvedAt',
      'approvedByName',
      'checkpointVersion',
      'comments',
      'createdAt',
      'preview',
      'projectName',
    ],
    'the public reply carries no project, workspace or token identifiers'
  );

  const changed: BuildProject = {
    ...project,
    name: 'Renamed after sharing',
    prompt: 'This prompt changed after the link was shared.',
    checkpointVersion: project.checkpointVersion + 1,
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [changed],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const frozenResponse = await getPublicReview(
    getRequest(`http://localhost/api/review/${token}`),
    context({ token })
  );
  assert.equal(frozenResponse.status, 200);
  const frozen = (await frozenResponse.json()) as {
    projectName?: string;
    checkpointVersion?: number;
  };
  assert.equal(frozen.projectName, project.name, 'the client still sees the shared build');
  assert.equal(frozen.checkpointVersion, project.checkpointVersion);

  const stateResponse = await getReviewLinks(
    getRequest(`http://localhost/api/projects/${project.id}/review-links`, cookie),
    context({ id: project.id })
  );
  const state = (await stateResponse.json()) as {
    approved?: boolean;
    linkIsCurrent?: boolean;
    checkpointVersion?: number;
  };
  assert.equal(state.approved, false);
  assert.equal(state.linkIsCurrent, false);
  assert.equal(state.checkpointVersion, changed.checkpointVersion);
});

test('a client can comment and approve once, and approval opens only for that build', async () => {
  const project = await saveProject('review-approve');
  const { token } = await createLinkFor(project);

  const commentResponse = await postComment(
    jsonRequest(`http://localhost/api/review/${token}/comments`, {
      authorName: 'Alex Client',
      body: 'Please make the header blue.',
    }),
    context({ token })
  );
  assert.equal(commentResponse.status, 201);
  const commented = (await commentResponse.json()) as {
    comment?: { authorName?: string; body?: string };
  };
  assert.equal(commented.comment?.authorName, 'Alex Client');
  assert.equal(commented.comment?.body, 'Please make the header blue.');

  const emptyComment = await postComment(
    jsonRequest(`http://localhost/api/review/${token}/comments`, {
      authorName: 'Alex Client',
      body: '   ',
    }),
    context({ token })
  );
  assert.equal(emptyComment.status, 400);
  assert.equal(((await emptyComment.json()) as { code?: string }).code, 'invalid_comment');

  const longComment = await postComment(
    jsonRequest(`http://localhost/api/review/${token}/comments`, {
      authorName: 'Alex Client',
      body: 'x'.repeat(2001),
    }),
    context({ token })
  );
  assert.equal(longComment.status, 400);
  assert.equal(((await longComment.json()) as { code?: string }).code, 'invalid_comment');

  const namelessComment = await postComment(
    jsonRequest(`http://localhost/api/review/${token}/comments`, {
      authorName: '',
      body: 'A note without a name.',
    }),
    context({ token })
  );
  assert.equal(namelessComment.status, 400);
  assert.equal(((await namelessComment.json()) as { code?: string }).code, 'invalid_name');

  const approveResponse = await approveReview(
    jsonRequest(`http://localhost/api/review/${token}/approve`, {
      reviewerName: 'Alex Client',
      note: 'Ship it.',
    }),
    context({ token })
  );
  assert.equal(approveResponse.status, 200);
  const approval = (await approveResponse.json()) as {
    approvedAt?: string;
    approvedByName?: string;
    approvalNote?: string;
    comments?: Array<{ authorName?: string }>;
  };
  assert.match(approval.approvedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(approval.approvedByName, 'Alex Client');
  assert.equal(approval.approvalNote, 'Ship it.');
  assert.equal(approval.comments?.length, 1, 'approval returns the stored comments too');
  assert.equal(approval.comments?.[0]?.authorName, 'Alex Client');

  const secondApprove = await approveReview(
    jsonRequest(`http://localhost/api/review/${token}/approve`, {
      reviewerName: 'Second Client',
    }),
    context({ token })
  );
  assert.equal(secondApprove.status, 409);
  assert.equal(((await secondApprove.json()) as { code?: string }).code, 'already_approved');

  const publicResponse = await getPublicReview(
    getRequest(`http://localhost/api/review/${token}`),
    context({ token })
  );
  const publicBody = (await publicResponse.json()) as {
    approvedAt?: string;
    approvedByName?: string;
    comments?: Array<{ body?: string }>;
  };
  assert.equal(publicBody.approvedAt, approval.approvedAt);
  assert.equal(publicBody.approvedByName, 'Alex Client');
  assert.equal(publicBody.comments?.[0]?.body, 'Please make the header blue.');

  const ownerResponse = await getReviewLinks(
    getRequest(`http://localhost/api/projects/${project.id}/review-links`, cookie),
    context({ id: project.id })
  );
  const ownerState = (await ownerResponse.json()) as {
    approved?: boolean;
    link?: { approvedBy?: string; approvalNote?: string; comments?: unknown[] };
  };
  assert.equal(ownerState.approved, true);
  assert.equal(ownerState.link?.comments?.length, 1);

  assert.equal(
    await hasApprovedClientReview(
      LEGACY_WORKSPACE_ID,
      project.id,
      deployFingerprint(project)
    ),
    true,
    'the approval matches this exact build'
  );
  assert.equal(
    await hasApprovedClientReview(
      LEGACY_WORKSPACE_ID,
      project.id,
      `${deployFingerprint(project)}-other`
    ),
    false,
    'a different build key is not approved'
  );

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 30);
  assert.ok(
    audit.some((row) => row.action === 'client_review.approved'),
    'the client approval is audited'
  );
});

test('a new link revokes the old one, and revoking closes the publish approval', async () => {
  const project = await saveProject('review-revoke');
  const first = await createLinkFor(project);

  const approved = await approveReview(
    jsonRequest(`http://localhost/api/review/${first.token}/approve`, {
      reviewerName: 'Alex Client',
    }),
    context({ token: first.token })
  );
  assert.equal(approved.status, 200);
  assert.equal(
    await hasApprovedClientReview(
      LEGACY_WORKSPACE_ID,
      project.id,
      deployFingerprint(project)
    ),
    true
  );

  const second = await createLinkFor(project);
  const oldResponse = await getPublicReview(
    getRequest(`http://localhost/api/review/${first.token}`),
    context({ token: first.token })
  );
  assert.equal(oldResponse.status, 404, 'creating a new link revokes the old link');
  assert.equal(
    await hasApprovedClientReview(
      LEGACY_WORKSPACE_ID,
      project.id,
      deployFingerprint(project)
    ),
    false,
    'the old approval no longer opens the publish gate'
  );

  const newResponse = await getPublicReview(
    getRequest(`http://localhost/api/review/${second.token}`),
    context({ token: second.token })
  );
  assert.equal(newResponse.status, 200);

  const revokedResponse = await deleteReviewLink(
    jsonRequest(
      `http://localhost/api/projects/${project.id}/review-links`,
      { linkId: second.id },
      { cookie, method: 'DELETE' }
    ),
    context({ id: project.id })
  );
  assert.equal(revokedResponse.status, 200);
  const revoked = (await revokedResponse.json()) as { ok?: boolean; revokedAt?: string };
  assert.equal(revoked.ok, true);
  assert.match(revoked.revokedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

  const revokedPublic = await getPublicReview(
    getRequest(`http://localhost/api/review/${second.token}`),
    context({ token: second.token })
  );
  assert.equal(revokedPublic.status, 404);

  const ownerResponse = await getReviewLinks(
    getRequest(`http://localhost/api/projects/${project.id}/review-links`, cookie),
    context({ id: project.id })
  );
  const ownerState = (await ownerResponse.json()) as {
    approved?: boolean;
    link?: unknown;
  };
  assert.equal(ownerState.approved, false);
  assert.equal(ownerState.link, null);

  const secondRevoke = await deleteReviewLink(
    jsonRequest(
      `http://localhost/api/projects/${project.id}/review-links`,
      { linkId: second.id },
      { cookie, method: 'DELETE' }
    ),
    context({ id: project.id })
  );
  assert.equal(secondRevoke.status, 404);
  assert.equal(((await secondRevoke.json()) as { code?: string }).code, 'link_not_found');
});

test('deleting a build removes its review links, comments and ability to approve', async () => {
  const project = await saveProject('review-delete');
  const { token, id } = await createLinkFor(project);

  const comment = await postComment(
    jsonRequest(`http://localhost/api/review/${token}/comments`, {
      authorName: 'Alex Client',
      body: 'Keep this note until the build is deleted.',
    }),
    context({ token })
  );
  assert.equal(comment.status, 201);
  const approved = await approveReview(
    jsonRequest(`http://localhost/api/review/${token}/approve`, {
      reviewerName: 'Alex Client',
    }),
    context({ token })
  );
  assert.equal(approved.status, 200);

  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [],
    removedProjectIds: [project.id],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const read = await getPublicReview(
    getRequest(`http://localhost/api/review/${token}`),
    context({ token })
  );
  assert.equal(read.status, 404, 'a deleted build is no longer readable through its link');
  const lateComment = await postComment(
    jsonRequest(`http://localhost/api/review/${token}/comments`, {
      authorName: 'Alex Client',
      body: 'Too late.',
    }),
    context({ token })
  );
  assert.equal(lateComment.status, 404);
  const lateApprove = await approveReview(
    jsonRequest(`http://localhost/api/review/${token}/approve`, {
      reviewerName: 'Alex Client',
    }),
    context({ token })
  );
  assert.equal(lateApprove.status, 404);
  assert.equal(
    await hasApprovedClientReview(
      LEGACY_WORKSPACE_ID,
      project.id,
      deployFingerprint(project)
    ),
    false
  );

  const links = await all<{ id: string }>(
    'SELECT id FROM project_review_links WHERE id = ?',
    [id]
  );
  const comments = await all<{ id: string }>(
    'SELECT id FROM project_review_comments WHERE link_id = ?',
    [id]
  );
  assert.equal(links.length, 0, 'the deleted build no longer keeps a frozen snapshot');
  assert.equal(comments.length, 0, 'comments on the deleted build are removed too');
});

test('invalid tokens cannot read, comment or approve', async () => {
  const badToken = 'not-a-review-token';

  const read = await getPublicReview(
    getRequest(`http://localhost/api/review/${badToken}`),
    context({ token: badToken })
  );
  assert.equal(read.status, 404);
  assert.equal(((await read.json()) as { code?: string }).code, 'review_unavailable');

  const comment = await postComment(
    jsonRequest(`http://localhost/api/review/${badToken}/comments`, {
      authorName: 'Alex',
      body: 'Hello',
    }),
    context({ token: badToken })
  );
  assert.equal(comment.status, 404);

  const approve = await approveReview(
    jsonRequest(`http://localhost/api/review/${badToken}/approve`, {
      reviewerName: 'Alex',
    }),
    context({ token: badToken })
  );
  assert.equal(approve.status, 404);
});
