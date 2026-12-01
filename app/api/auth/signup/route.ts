import { NextResponse } from 'next/server';
import { AuthError, createAccount, createSession, sessionCookieName, sessionCookieOptions } from '@/lib/forgepilot/auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  let body: { email?: string; password?: string; name?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  try {
    const user = createAccount({
      email: String(body.email ?? ''),
      password: String(body.password ?? ''),
      name: body.name ? String(body.name) : undefined,
    });
    const token = createSession(user.id);

    const response = NextResponse.json({ user }, { status: 201 });
    response.cookies.set(sessionCookieName(), token, sessionCookieOptions(request));
    return response;
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error('Failed to create account', error);
    return NextResponse.json({ error: 'Could not create the account. Please retry.' }, { status: 503 });
  }
}
