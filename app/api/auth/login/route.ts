import { NextResponse } from 'next/server';
import { authenticate, createSession, sessionCookieName, sessionCookieOptions } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  let body: { email?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  try {
    const user = await authenticate(String(body.email ?? ''), String(body.password ?? ''));
    if (!user) {
      return NextResponse.json(
        { error: 'Email or password is incorrect.', code: 'invalid_credentials' },
        { status: 401 }
      );
    }

    const token = await createSession(user.id);
    const response = NextResponse.json({ user });
    response.cookies.set(sessionCookieName(), token, sessionCookieOptions(request));
    return response;
  } catch (error) {
    logError('auth.login_failed', error);
    return NextResponse.json({ error: 'Could not sign in. Please retry.' }, { status: 503 });
  }
}
