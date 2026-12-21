import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  type SessionUser,
} from './auth';
import { resolveCloudflareCredentials } from './deploy-credentials';

export const DOMAIN_RESPONSE_HEADERS = { 'Cache-Control': 'no-store' };

export type DomainAuthorized =
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      user: SessionUser;
      credentials: { token: string; accountId: string };
    };

export function domainFailure(
  status: number,
  error: string,
  code?: string
): NextResponse {
  return NextResponse.json(
    code ? { error, code } : { error },
    { status, headers: DOMAIN_RESPONSE_HEADERS }
  );
}

/**
 * Viewing custom addresses only needs a signed-in member; changing them reaches
 * Cloudflare with the server token, so those calls also need write access.
 */
export async function authorizeDomainRequest(
  request: Request,
  options: { write: boolean }
): Promise<DomainAuthorized> {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return {
      ok: false,
      response: domainFailure(
        401,
        options.write
          ? 'Sign in to manage custom web addresses.'
          : 'Sign in to view custom web addresses.',
        'unauthenticated'
      ),
    };
  }
  if (options.write && !canWrite(user.role)) {
    return {
      ok: false,
      response: domainFailure(
        403,
        'This account has read-only access to the workspace.',
        'forbidden'
      ),
    };
  }
  if (!options.write) {
    // Viewers never reach Cloudflare, so credentials are not needed for a read.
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
      response: domainFailure(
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
