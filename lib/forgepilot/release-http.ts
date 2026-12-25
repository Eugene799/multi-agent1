import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  type SessionUser,
} from './auth';
import { resolveCloudflareCredentials } from './deploy-credentials';

export const RELEASE_RESPONSE_HEADERS = { 'Cache-Control': 'no-store' };

export type ReleaseAuthorized =
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      user: SessionUser;
      credentials: { token: string; accountId: string };
    };

export function releaseFailure(
  status: number,
  error: string,
  code?: string,
  options: { retryAfterSeconds?: number } = {}
): NextResponse {
  const headers: Record<string, string> = { ...RELEASE_RESPONSE_HEADERS };
  if (options.retryAfterSeconds) {
    headers['retry-after'] = String(options.retryAfterSeconds);
  }
  return NextResponse.json(
    {
      error,
      ...(code ? { code } : {}),
      ...(options.retryAfterSeconds
        ? { retryAfterSeconds: options.retryAfterSeconds }
        : {}),
    },
    { status, headers }
  );
}

/**
 * Reading releases only needs a signed-in member of the workspace. Creating or
 * rolling back a release reaches Cloudflare with the server token, so those
 * requests also need write access and configured Cloudflare credentials.
 */
export async function authorizeReleaseRequest(
  request: Request,
  options: { write: boolean }
): Promise<ReleaseAuthorized> {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return {
      ok: false,
      response: releaseFailure(
        401,
        options.write
          ? 'Sign in to release or roll back a build.'
          : 'Sign in to view production releases.',
        'unauthenticated'
      ),
    };
  }
  if (options.write && !canWrite(user.role)) {
    return {
      ok: false,
      response: releaseFailure(
        403,
        'This account has read-only access to the workspace.',
        'forbidden'
      ),
    };
  }
  if (!options.write) {
    return {
      ok: true,
      user,
      credentials: { token: '', accountId: '' },
    };
  }
  const resolved = resolveCloudflareCredentials();
  if (!resolved.configured || !resolved.accountId) {
    return {
      ok: false,
      response: releaseFailure(
        503,
        resolved.configured
          ? 'CLOUDFLARE_ACCOUNT_ID is not configured in the project settings.'
          : 'CLOUDFLARE_API_TOKEN is not configured in the project settings.',
        'missing_credentials'
      ),
    };
  }
  return {
    ok: true,
    user,
    credentials: { token: resolved.token, accountId: resolved.accountId },
  };
}
