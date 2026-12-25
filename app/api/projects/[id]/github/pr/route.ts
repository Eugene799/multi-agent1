import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  type SessionUser,
} from '@/lib/forgepilot/auth';
import {
  deleteGithubBranch,
  deleteGithubPullRequestBranch,
  fetchGithubPullRequestDetails,
  isGithubProjectBranch,
  mergeGithubPullRequest,
  rerunGithubFailedChecks,
  setGithubPullRequestState,
  updateGithubPullRequestBranch,
} from '@/lib/forgepilot/github-api';
import {
  getGithubConnectionForUser,
  githubFailureResponse,
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import {
  getGithubRepoLink,
  type GithubConnection,
  type GithubRepoLink,
} from '@/lib/forgepilot/github-store';
import { getProjectById, recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

const PULL_ACTIONS = [
  'merge',
  'close',
  'reopen',
  'update_branch',
  'rerun_checks',
  'delete_branch',
] as const;
type PullAction = (typeof PULL_ACTIONS)[number];

type PullContext = {
  link: GithubRepoLink;
  connection: GithubConnection;
  prNumber: number;
};

function parsePullAction(value: unknown): PullAction | null {
  return typeof value === 'string' && (PULL_ACTIONS as readonly string[]).includes(value)
    ? (value as PullAction)
    : null;
}

async function loadPullRequestContext(
  user: SessionUser,
  projectId: string,
  options: { requirePullRequest?: boolean } = {}
): Promise<{ error: NextResponse } | PullContext> {
  const project = await getProjectById(projectId, user.workspaceId);
  if (!project) {
    return {
      error: NextResponse.json(
        { error: 'That build was not found in this workspace.', code: 'project_not_found' },
        { status: 404 }
      ),
    };
  }
  const link = await getGithubRepoLink(user.workspaceId, projectId);
  if (!link) {
    return {
      error: NextResponse.json(
        {
          error: 'Link a GitHub repository before checking a pull request.',
          code: 'github_repo_not_linked',
        },
        { status: 409 }
      ),
    };
  }
  if (options.requirePullRequest !== false && !link.lastPrNumber) {
    return {
      error: NextResponse.json(
        { error: 'No pull request is linked to this repository yet.', code: 'github_pull_not_linked' },
        { status: 409 }
      ),
    };
  }
  const { config } = await loadGithubServerContext();
  if (!config) {
    return {
      error: NextResponse.json(
        {
          error:
            'GitHub OAuth is not configured on the server. Set the GitHub OAuth client id and secret as Worker secrets.',
          code: 'github_not_configured',
        },
        { status: 503 }
      ),
    };
  }
  const connection = await getGithubConnectionForUser(
    user.workspaceId,
    user.id,
    config
  );
  if (!connection) {
    return {
      error: NextResponse.json(
        { error: 'Connect GitHub before checking a pull request.', code: 'github_not_connected' },
        { status: 409 }
      ),
    };
  }
  return { link, connection, prNumber: link.lastPrNumber ?? 0 };
}

export async function GET(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to check the pull request status.', code: 'unauthenticated' },
      { status: 401 }
    );
  }

  try {
    const { id } = await context.params;
    const loaded = await loadPullRequestContext(user, id);
    if ('error' in loaded) return loaded.error;
    const details = await fetchGithubPullRequestDetails(
      loaded.connection.accessToken,
      loaded.link.owner,
      loaded.link.name,
      loaded.prNumber
    );
    return noStoreJson(details);
  } catch (error) {
    return githubFailureResponse(error);
  }
}

export async function POST(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to change the pull request.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot change pull requests.', code: 'forbidden' },
      { status: 403 }
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400 }
    );
  }
  const record =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const action = parsePullAction(record?.action);
  if (!action) {
    return NextResponse.json(
      {
        error:
          'Choose a pull request action: merge, close, reopen, update the branch, rerun failed checks, or delete the branch.',
        code: 'github_invalid_action',
      },
      { status: 400 }
    );
  }
  if (record?.confirm !== true) {
    return NextResponse.json(
      { error: 'Confirm this pull request action before it runs.', code: 'github_confirmation_required' },
      { status: 400 }
    );
  }

  try {
    const { id } = await context.params;
    const requestedBranch = typeof record?.branch === 'string' ? record.branch.trim() : '';
    const loaded = await loadPullRequestContext(user, id, {
      requirePullRequest: !(action === 'delete_branch' && requestedBranch),
    });
    if ('error' in loaded) return loaded.error;
    if (
      action === 'delete_branch' &&
      requestedBranch &&
      !isGithubProjectBranch(id, requestedBranch)
    ) {
      return NextResponse.json(
        {
          error: 'Only ForgePilot branches for this project can be deleted from this panel.',
          code: 'github_branch_not_owned',
        },
        { status: 400 }
      );
    }
    const { link, connection, prNumber } = loaded;
    const token = connection.accessToken;

    if (action === 'merge') {
      const state = await mergeGithubPullRequest(token, link.owner, link.name, prNumber);
      await recordAudit(
        user.workspaceId,
        user.id,
        'github.pr.merged',
        `Merged pull request #${prNumber} in ${link.owner}/${link.name}`
      );
      return noStoreJson({ state });
    }

    if (action === 'update_branch') {
      const result = await updateGithubPullRequestBranch(
        token,
        link.owner,
        link.name,
        prNumber
      );
      if (result.updated) {
        await recordAudit(
          user.workspaceId,
          user.id,
          'github.pr.updated',
          `Updated branch for pull request #${prNumber} in ${link.owner}/${link.name}`
        );
      }
      return noStoreJson({ state: result.state, updated: result.updated });
    }

    if (action === 'rerun_checks') {
      const result = await rerunGithubFailedChecks(token, link.owner, link.name, prNumber);
      await recordAudit(
        user.workspaceId,
        user.id,
        'github.checks.rerun',
        `Reran failed checks for pull request #${prNumber} in ${link.owner}/${link.name}`
      );
      return noStoreJson({
        state: result.state,
        reruns: result.reruns,
        skipped: result.skipped,
        ...(result.refusal ? { refusal: result.refusal } : {}),
      });
    }

    if (action === 'close' || action === 'reopen') {
      const nextState = action === 'close' ? 'closed' : 'open';
      const state = await setGithubPullRequestState(
        token,
        link.owner,
        link.name,
        prNumber,
        nextState
      );
      await recordAudit(
        user.workspaceId,
        user.id,
        action === 'close' ? 'github.pr.closed' : 'github.pr.reopened',
        `${action === 'close' ? 'Closed' : 'Reopened'} pull request #${prNumber} in ${link.owner}/${link.name}`
      );
      return noStoreJson({ state });
    }

    const result =
      action === 'delete_branch' && requestedBranch
        ? await deleteGithubBranch(
            token,
            link.owner,
            link.name,
            requestedBranch,
            { defaultBranch: link.defaultBranch }
          )
        : await deleteGithubPullRequestBranch(
            token,
            link.owner,
            link.name,
            prNumber,
            { defaultBranch: link.defaultBranch }
          );
    await recordAudit(
      user.workspaceId,
      user.id,
      'github.branch.deleted',
      requestedBranch
        ? `Deleted branch ${result.branch} in ${link.owner}/${link.name}`
        : `Deleted branch ${result.branch} for pull request #${prNumber} in ${link.owner}/${link.name}`
    );
    return noStoreJson(
      'state' in result
        ? { state: result.state, branch: result.branch }
        : { branch: result.branch }
    );
  } catch (error) {
    return githubFailureResponse(error);
  }
}
