import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
  sessionCookieOptions,
} from '@/lib/forgepilot/auth';
import {
  COMPOSIO_CONNECT_STATE_COOKIE,
  equalComposioConnectState,
  getComposioEnvironment,
  resolveComposioApiKey,
  verifyComposioConnectState,
} from '@/lib/forgepilot/composio';
import { retireReplacedCloudflareConnections } from '@/lib/forgepilot/composio-cloudflare';
import {
  CLOUDFLARE_CLEANUP_RESULT_PARAM,
  CLOUDFLARE_CONNECT_RESULT_PARAM,
} from '@/lib/forgepilot/cloudflare-connection';
import { logWarn } from '@/lib/forgepilot/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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

/**
 * Composio sends the browser here after a member finishes connecting an
 * account. A Cloudflare flow returns to the Deployment page with a result
 * note; on a successful reconnect, the member's older Cloudflare connections
 * are removed first so the new connection is the only one the page can use.
 * Other toolkits keep returning to the Integrations tab.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const cookieHeader = request.headers.get('cookie');
  const stateToken = readCookie(cookieHeader, COMPOSIO_CONNECT_STATE_COOKIE);
  const callbackState = (url.searchParams.get('state') ?? '').trim();
  const callbackToolkit = (url.searchParams.get('toolkit') ?? '').trim().toLowerCase();
  // Only the callback URL decides the flow. The signed state exists only for
  // Cloudflare, so a callback that carries the Cloudflare marker or state is a
  // Cloudflare flow even when the state is missing or invalid. A pending state
  // cookie alone must not turn another toolkit's callback into a failed
  // Cloudflare reconnect; every callback still clears that stale cookie.
  const isCloudflareFlow =
    callbackToolkit === 'cloudflare' || Boolean(callbackState);
  const target = new URL('/', url.origin);
  for (const [key, value] of url.searchParams) {
    if (
      key === 'state' ||
      key === 'toolkit' ||
      key === CLOUDFLARE_CONNECT_RESULT_PARAM ||
      key === CLOUDFLARE_CLEANUP_RESULT_PARAM
    ) {
      continue;
    }
    target.searchParams.append(key, value);
  }
  if (isCloudflareFlow) {
    target.searchParams.set('tab', 'deployment');
    target.searchParams.set(CLOUDFLARE_CONNECT_RESULT_PARAM, 'failed');
  } else {
    target.searchParams.set('tab', 'integrations');
    target.searchParams.set('composio', 'connected');
  }

  const finish = () => {
    const response = NextResponse.redirect(target, 302);
    // The state is single-use, so clear it on every callback outcome.
    response.cookies.set(COMPOSIO_CONNECT_STATE_COOKIE, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: sessionCookieOptions(request).secure,
      path: '/api/composio',
      maxAge: 0,
    });
    return response;
  };

  const connectedAccountId = (
    url.searchParams.get('connected_account_id') ??
    url.searchParams.get('connectedAccountId') ??
    ''
  ).trim();
  const status = (url.searchParams.get('status') ?? '').trim().toLowerCase();
  const failed = url.searchParams.has('error') || (status !== '' && status !== 'success');
  if (
    !stateToken ||
    !callbackState ||
    !equalComposioConnectState(stateToken, callbackState) ||
    failed
  ) {
    return finish();
  }
  if (!connectedAccountId && status !== 'success') return finish();

  try {
    const user = await resolveSession(readSessionCookie(cookieHeader));
    if (!user || !canWrite(user.role)) return finish();
    const env = await getComposioEnvironment();
    const apiKey = resolveComposioApiKey(env);
    if (!apiKey) return finish();
    const verified = verifyComposioConnectState({
      state: stateToken,
      secret: apiKey,
      userId: user.id,
      workspaceId: user.workspaceId,
      toolkit: 'cloudflare',
    });
    if (!verified) return finish();
    const cleanup = await retireReplacedCloudflareConnections({
      workspaceId: user.workspaceId,
      userId: user.id,
      replacementId: connectedAccountId,
      keepNewestActive: status === 'success',
      env,
    });
    if (!cleanup.ok) {
      // Only a failed delete of an older connection gets the cleanup note.
      // Other cleanup stops keep the generic reconnect failure note.
      if (cleanup.failedIds.length > 0) {
        target.searchParams.set(CLOUDFLARE_CLEANUP_RESULT_PARAM, 'failed');
      }
      logWarn('composio.cloudflare_reconnect_cleanup_incomplete', {
        workspaceId: user.workspaceId,
        userId: user.id,
        replacement: connectedAccountId || 'newest-active',
        removed: cleanup.removedIds.length,
        failed: cleanup.failedIds.length,
        reason: cleanup.detail,
      });
      return finish();
    }
    target.searchParams.set(CLOUDFLARE_CONNECT_RESULT_PARAM, 'reconnected');
  } catch (error) {
    logWarn('composio.cloudflare_reconnect_cleanup_failed', {
      message: error instanceof Error ? error.message : 'unknown error',
    });
  }
  return finish();
}
