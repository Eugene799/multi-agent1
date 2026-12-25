import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
} from '@/lib/forgepilot/auth';
import {
  prepareGithubFiles,
  pushProjectToGithub,
} from '@/lib/forgepilot/github-api';
import {
  getGithubConnectionForUser,
  githubFailureResponse,
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import {
  claimGithubPush,
  getGithubRepoLink,
  recordGithubPush,
  releaseGithubPushLease,
} from '@/lib/forgepilot/github-store';
import { getProjectById, recordAudit } from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to push code to GitHub.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot push code.', code: 'forbidden' },
      { status: 403 }
    );
  }

  let payload: Record<string, unknown> = {};
  try {
    const raw = await request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json(
        { error: 'Request body must be a JSON object.', code: 'invalid_input' },
        { status: 400 }
      );
    }
    payload = raw as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400 }
    );
  }

  const commitMessage =
    typeof payload.commitMessage === 'string' ? payload.commitMessage.trim() : undefined;
  if (commitMessage && commitMessage.length > 200) {
    return NextResponse.json(
      { error: 'Keep the commit message to 200 characters or fewer.', code: 'invalid_input' },
      { status: 400 }
    );
  }
  const openPullRequest = payload.openPullRequest !== false;
  const freshBranch = payload.freshBranch === true;
  const allowOverwrite = payload.allowOverwrite === true;

  try {
    const { id } = await context.params;
    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return NextResponse.json(
        { error: 'That build was not found in this workspace.', code: 'project_not_found' },
        { status: 404 }
      );
    }
    const link = await getGithubRepoLink(user.workspaceId, id);
    if (!link) {
      return NextResponse.json(
        { error: 'Link a GitHub repository before pushing code.', code: 'github_repo_not_linked' },
        { status: 409 }
      );
    }
    const { config } = await loadGithubServerContext();
    if (!config) {
      return NextResponse.json(
        {
          error:
            'GitHub OAuth is not configured on the server. Set the GitHub OAuth client id and secret as Worker secrets.',
          code: 'github_not_configured',
        },
        { status: 503 }
      );
    }
    const connection = await getGithubConnectionForUser(
      user.workspaceId,
      user.id,
      config
    );
    if (!connection) {
      return NextResponse.json(
        { error: 'Connect GitHub before pushing code.', code: 'github_not_connected' },
        { status: 409 }
      );
    }

    const preparation = prepareGithubFiles(project);
    if (preparation.blocked.length > 0) {
      return NextResponse.json(
        {
          error: `Cannot push this build: ${preparation.blocked
            .map((item) => `${item.path} (${item.reason})`)
            .join('; ')}`,
          code: 'github_file_blocked',
          blockedFiles: preparation.blocked,
        },
        { status: 422 }
      );
    }

    const leaseOwner = randomUUID();
    let lease;
    try {
      lease = await claimGithubPush(user.workspaceId, id, leaseOwner);
    } catch (error) {
      logError('github.push_lease_failed', error, {
        workspaceId: user.workspaceId,
        projectId: id,
      });
      return NextResponse.json(
        {
          error: 'Could not lock this build for pushing. Retry once the database is reachable.',
          code: 'github_push_lock_unavailable',
        },
        { status: 503 }
      );
    }
    if (!lease.acquired) {
      return noStoreJson(
        {
          error: `A push of this build is already running. Retry in ${lease.retryAfterSeconds}s.`,
          code: 'github_push_in_progress',
          retryAfterSeconds: lease.retryAfterSeconds,
        },
        {
          status: 409,
          headers: { 'Retry-After': String(lease.retryAfterSeconds) },
        }
      );
    }

    try {
      const outcome = await pushProjectToGithub({
        token: connection.accessToken,
        link,
        project,
        files: preparation.files,
        openPullRequest,
        freshBranch,
        commitMessage,
        allowOverwrite,
        warnings: preparation.warnings,
      });

      let persistWarning: string | undefined;
      if (outcome.pushed && outcome.commitSha) {
        try {
          const recorded = await recordGithubPush({
            workspaceId: user.workspaceId,
            projectId: id,
            repoId: link.repoId,
            branchName: outcome.branch,
            commitSha: outcome.commitSha,
            commitUrl: outcome.commitUrl,
            prUrl: outcome.prUrl,
            prNumber: outcome.prNumber,
            pushedAt: new Date().toISOString(),
            pushedPaths: preparation.files.map((file) => file.path),
          });
          if (!recorded) {
            persistWarning =
              'The branch was pushed, but the repository link changed during the push. The new link was not changed.';
          }
          await recordAudit(
            user.workspaceId,
            user.id,
            'github.pushed',
            `${link.owner}/${link.name} ${outcome.branch} ${outcome.commitSha.slice(0, 12)}${
              outcome.prNumber ? ` PR #${outcome.prNumber}` : ''
            }`
          );
        } catch (error) {
          logError('github.push_record_failed', error, {
            workspaceId: user.workspaceId,
            projectId: id,
          });
          persistWarning =
            'The branch was pushed, but the link status could not be saved. Reload before relying on it.';
        }
      }

      return noStoreJson({
        ...outcome,
        warnings: persistWarning ? [...outcome.warnings, persistWarning] : outcome.warnings,
        skippedFiles: preparation.skipped,
      });
    } catch (error) {
      return githubFailureResponse(error);
    } finally {
      await releaseGithubPushLease(user.workspaceId, id, leaseOwner).catch(
        (error: unknown) =>
          logError('github.push_lease_release_failed', error, {
            workspaceId: user.workspaceId,
            projectId: id,
          })
      );
    }
  } catch (error) {
    return githubFailureResponse(error);
  }
}
