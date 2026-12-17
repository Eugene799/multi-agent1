import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import {
  GITHUB_STATE_COOKIE,
  equalGithubState,
  exchangeGithubCode,
  fetchGithubUser,
  resolveGithubAppOrigin,
  resolveGithubCallbackUrl,
  verifyGithubOAuthState,
  type GithubReturnTab,
} from '@/lib/forgepilot/github-oauth';
import { loadGithubServerContext } from '@/lib/forgepilot/github-server';
import { saveGithubConnection } from '@/lib/forgepilot/github-store';
import { recordAudit } from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return rest.join('=');
      }
    }
  }
  return undefined;
}

export async function GET(request: Request) {
  const { env, config } = await loadGithubServerContext();
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');
  const cookieState = readCookie(request.headers.get('cookie'), GITHUB_STATE_COOKIE);
  const secure = sessionCookieOptions(request).secure;

  const redirectResult = (
    tab: GithubReturnTab,
    params: Record<string, string>
  ): NextResponse => {
    const target = new URL('/', resolveGithubAppOrigin(env, request.url));
    target.searchParams.set('tab', tab);
    for (const [key, value] of Object.entries(params)) {
      target.searchParams.set(key, value);
    }
    const response = NextResponse.redirect(target, 302);
    response.cookies.set(GITHUB_STATE_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/api/github/oauth',
      maxAge: 0,
    });
    return response;
  };

  if (!config) {
    return redirectResult('integrations', { github: 'error', github_error: 'not_configured' });
  }

  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  const verified =
    user && state && cookieState && equalGithubState(state, cookieState)
      ? verifyGithubOAuthState(state, config.tokenSecret, {
          userId: user.id,
          workspaceId: user.workspaceId,
        })
      : null;
  const tab: GithubReturnTab = verified?.returnTo ?? 'integrations';

  if (oauthError) {
    return redirectResult(tab, {
      github: 'error',
      github_error: oauthError === 'access_denied' ? 'denied' : 'oauth_failed',
    });
  }
  if (!user) {
    return redirectResult(tab, { github: 'error', github_error: 'sign_in' });
  }
  if (!canWrite(user.role)) {
    return redirectResult(tab, { github: 'error', github_error: 'read_only' });
  }
  if (!verified) {
    return redirectResult(tab, { github: 'error', github_error: 'invalid_state' });
  }
  if (!code) {
    return redirectResult(tab, { github: 'error', github_error: 'missing_code' });
  }

  try {
    const redirectUri = resolveGithubCallbackUrl(env, request.url);
    const token = await exchangeGithubCode({ config, code, redirectUri });
    const githubUser = await fetchGithubUser(token.accessToken);
    await saveGithubConnection({
      workspaceId: user.workspaceId,
      userId: user.id,
      githubUserId: githubUser.id,
      githubLogin: githubUser.login,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      tokenExpiresAt: token.expiresAt,
      scopes: token.scopes.length > 0 ? token.scopes : config.scope.split(/\s+/).filter(Boolean),
      encryptionSecret: config.tokenSecret,
    });
    await recordAudit(
      user.workspaceId,
      user.id,
      'github.connected',
      `Connected GitHub as @${githubUser.login}`
    );
    return redirectResult(tab, { github: 'connected' });
  } catch (error) {
    logError('github.oauth_callback_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return redirectResult(tab, { github: 'error', github_error: 'connect_failed' });
  }
}
