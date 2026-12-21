import { NextResponse } from 'next/server';
import { AccountDeletionError, deleteAccount } from '@/lib/forgepilot/account-deletion';
import {
  readSessionCookie,
  resolveSession,
  sessionCookieName,
} from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/**
 * Deletes the signed-in account after password confirmation. Owned active
 * Stripe subscriptions are canceled first; local data is removed in the same
 * request. The session cookie is cleared on success.
 */
export async function POST(request: Request) {
  try {
    const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
    if (!user) {
      return NextResponse.json(
        { error: 'Sign in to delete your account.', code: 'unauthenticated' },
        { status: 401, headers }
      );
    }

    let body: { password?: unknown; confirm?: unknown };
    try {
      body = (await request.json()) as { password?: unknown; confirm?: unknown };
    } catch {
      return NextResponse.json(
        { error: 'Request body must be valid JSON.', code: 'invalid_json' },
        { status: 400, headers }
      );
    }

    const summary = await deleteAccount({
      userId: user.id,
      password: typeof body.password === 'string' ? body.password : '',
      confirm: typeof body.confirm === 'string' ? body.confirm : '',
      request,
    });

    const response = NextResponse.json(
      { ok: true, message: 'Your account was deleted.', ...summary },
      { headers }
    );
    response.cookies.set(sessionCookieName(), '', { path: '/', maxAge: 0 });
    return response;
  } catch (error) {
    if (error instanceof AccountDeletionError) {
      const responseHeaders = error.retryAfterSeconds
        ? { ...headers, 'Retry-After': String(error.retryAfterSeconds) }
        : headers;
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status, headers: responseHeaders }
      );
    }
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('account.delete_failed', error, {});
    return NextResponse.json(
      { error: 'Could not delete your account. Please try again.' },
      { status: 503, headers }
    );
  }
}
