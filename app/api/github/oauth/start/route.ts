import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import {
  GITHUB_OAUTH_STATE_TTL_MS,
  GITHUB_STATE_COOKIE,
  buildGithubAuthorizeUrl,
  createGithubOAuthState,
  resolveGithubAppOrigin,
  resolveGithubCallbackUrl,
  type GithubReturnTab,
} from '@/lib/forgepilot/github-oauth';
import { loadGithubServerContext } from '@/lib/forgepilot/github-server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function parseReturnTo(value: string | null): GithubReturnTab {
  return value === 'deployment' ? 'deployment' : 'integrations';
}

function redirectError(
  request: Request,
  env: Awaited<ReturnType<typeof loadGithubServerContext>>['env'],
  tab: GithubReturnTab,
  code: string
): NextResponse {
  const url = new URL('/', resolveGithubAppOrigin(env, request.url));
  url.searchParams.set('tab', tab);
  url.searchParams.set('github', 'error');
  url.searchParams.set('github_error', code);
  return NextResponse.redirect(url, 302);
}

export async function GET(request: Request) {
  const { env, config } = await loadGithubServerContext();
  const returnTo = parseReturnTo(new URL(request.url).searchParams.get('returnTo'));
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));

  if (!user) return redirectError(request, env, returnTo, 'sign_in');
  if (!canWrite(user.role)) return redirectError(request, env, returnTo, 'read_only');
  if (!config) return redirectError(request, env, returnTo, 'not_configured');

  const state = createGithubOAuthState(
    {
      userId: user.id,
      workspaceId: user.workspaceId,
      returnTo,
    },
    config.tokenSecret
  );
  const redirectUri = resolveGithubCallbackUrl(env, request.url);
  const authorizeUrl = buildGithubAuthorizeUrl(config, redirectUri, state);
  const response = NextResponse.redirect(authorizeUrl, 302);
  response.cookies.set(GITHUB_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: sessionCookieOptions(request).secure,
    path: '/api/github/oauth',
    maxAge: Math.floor(GITHUB_OAUTH_STATE_TTL_MS / 1000),
  });
  return response;
}
