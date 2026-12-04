import { NextResponse } from 'next/server';
import { AuthError, createAccount, createSession, sessionCookieName, sessionCookieOptions } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { isCloudflareWorkers, isPostgres } from '@/lib/forgepilot/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  let body: { email?: string; password?: string; name?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  if (isCloudflareWorkers() && !(await isPostgres())) {
    return NextResponse.json(
      { error: 'Account services are not configured: add DATABASE_URL as a Cloudflare Worker secret, then retry.', code: 'database_not_configured' },
      { status: 503 }
    );
  }

  try {
    const user = await createAccount({
      email: String(body.email ?? ''),
      password: String(body.password ?? ''),
      name: body.name ? String(body.name) : undefined,
    }, { resumeIfExists: true });
    const token = await createSession(user.id);

    const response = NextResponse.json({ user }, { status: 201 });
    response.cookies.set(sessionCookieName(), token, sessionCookieOptions(request));
    return response;
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    logError('auth.signup_failed', error);
    if (error instanceof Error && error.message.includes('DATABASE_URL is not set')) {
      return NextResponse.json(
        { error: 'Account creation is unavailable until DATABASE_URL is configured for this Cloudflare Worker.', code: 'database_not_configured' },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: 'Could not create the account. Please retry.' }, { status: 503 });
  }
}
