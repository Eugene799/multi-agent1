import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { fetchGithubPullRequest } from '@/lib/forgepilot/github-api';
import {
  getGithubConnectionForUser,
  githubFailureResponse,
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import { getGithubRepoLink } from '@/lib/forgepilot/github-store';
import { getProjectById } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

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
        { error: 'Link a GitHub repository before checking a pull request.', code: 'github_repo_not_linked' },
        { status: 409 }
      );
    }
    if (!link.lastPrNumber) {
      return NextResponse.json(
        { error: 'No pull request is linked to this repository yet.', code: 'github_pull_not_linked' },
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
        { error: 'Connect GitHub before checking a pull request.', code: 'github_not_connected' },
        { status: 409 }
      );
    }
    const state = await fetchGithubPullRequest(
      connection.accessToken,
      link.owner,
      link.name,
      link.lastPrNumber
    );
    return noStoreJson({ state });
  } catch (error) {
    return githubFailureResponse(error);
  }
}
