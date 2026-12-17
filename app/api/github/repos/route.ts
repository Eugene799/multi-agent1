import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
} from '@/lib/forgepilot/auth';
import { listGithubRepos } from '@/lib/forgepilot/github-api';
import {
  getGithubConnectionForUser,
  githubFailureResponse,
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to list GitHub repositories.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot link repositories.', code: 'forbidden' },
      { status: 403 }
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

  try {
    const connection = await getGithubConnectionForUser(
      user.workspaceId,
      user.id,
      config
    );
    if (!connection) {
      return NextResponse.json(
        { error: 'Connect GitHub before choosing a repository.', code: 'github_not_connected' },
        { status: 409 }
      );
    }
    const parsedPage = Number(new URL(request.url).searchParams.get('page') ?? 1);
    const page = Number.isFinite(parsedPage) ? Math.max(1, Math.trunc(parsedPage)) : 1;
    const result = await listGithubRepos(connection.accessToken, { page, perPage: 50 });
    return noStoreJson(result);
  } catch (error) {
    return githubFailureResponse(error);
  }
}
