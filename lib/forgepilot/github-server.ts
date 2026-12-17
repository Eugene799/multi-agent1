import { NextResponse } from 'next/server';
import {
  getGithubEnvironment,
  refreshGithubAccessToken,
  resolveGithubOAuthConfig,
  type GithubEnv,
  type GithubOAuthConfig,
} from './github-oauth';
import {
  getGithubConnection,
  saveGithubConnection,
  type GithubConnection,
} from './github-store';
import {
  GithubApiError,
  GithubInputError,
  GithubOverwriteError,
  type GithubFetch,
} from './github-api';
import { logError } from './logger';

export interface GithubServerContext {
  env: GithubEnv;
  config: GithubOAuthConfig | null;
}

export async function loadGithubServerContext(): Promise<GithubServerContext> {
  const env = await getGithubEnvironment();
  return { env, config: resolveGithubOAuthConfig(env) };
}

export function noStoreJson(body: unknown, init?: ResponseInit): NextResponse {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'no-store');
  return NextResponse.json(body, { ...init, headers });
}

/**
 * Loads the signed-in user's GitHub connection and refreshes an expiring
 * user-to-server token when GitHub supplied a refresh token.
 */
export async function getGithubConnectionForUser(
  workspaceId: string,
  userId: string,
  config: GithubOAuthConfig,
  fetchImpl?: GithubFetch
): Promise<GithubConnection | null> {
  const connection = await getGithubConnection(
    workspaceId,
    userId,
    config.tokenSecret
  );
  if (!connection) return null;

  const expiresAt = connection.tokenExpiresAt
    ? Date.parse(connection.tokenExpiresAt)
    : Number.NaN;
  if (
    !Number.isFinite(expiresAt) ||
    expiresAt > Date.now() + 60_000 ||
    !connection.refreshToken
  ) {
    return connection;
  }

  try {
    const refreshed = await refreshGithubAccessToken({
      config,
      refreshToken: connection.refreshToken,
      fetchImpl,
    });
    const next: GithubConnection = {
      ...connection,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? connection.refreshToken,
      tokenExpiresAt: refreshed.expiresAt ?? connection.tokenExpiresAt,
      scopes: refreshed.scopes.length > 0 ? refreshed.scopes : connection.scopes,
    };
    await saveGithubConnection({
      workspaceId: connection.workspaceId,
      userId: connection.userId,
      githubUserId: connection.githubUserId,
      githubLogin: connection.githubLogin,
      accessToken: next.accessToken,
      refreshToken: next.refreshToken,
      tokenExpiresAt: next.tokenExpiresAt,
      scopes: next.scopes,
      encryptionSecret: config.tokenSecret,
    });
    return next;
  } catch {
    // Let the next GitHub call answer 401. The user then reconnects.
    return connection;
  }
}

export function githubFailureResponse(error: unknown): NextResponse {
  if (error instanceof GithubOverwriteError) {
    return noStoreJson(
      {
        error: error.message,
        code: 'github_overwrite_confirmation_required',
        collisions: error.collisions,
      },
      { status: 409 }
    );
  }
  if (error instanceof GithubInputError) {
    return noStoreJson({ error: error.message, code: 'github_invalid_input' }, { status: 400 });
  }
  if (error instanceof GithubApiError) {
    const headers =
      error.retryAfterSeconds !== undefined
        ? { 'Retry-After': String(Math.max(1, Math.ceil(error.retryAfterSeconds))) }
        : undefined;
    const status =
      error.status === 401
        ? 409
        : error.status >= 400 && error.status < 500
          ? error.status
          : 502;
    return noStoreJson(
      { error: error.message, code: error.code },
      { status, headers }
    );
  }
  logError('github.action_failed', error);
  return noStoreJson(
    { error: 'Could not complete the GitHub action. Try again.', code: 'github_action_failed' },
    { status: 502 }
  );
}
