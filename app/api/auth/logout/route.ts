import { NextResponse } from 'next/server';
import { destroySession, readSessionCookie, sessionCookieName } from '@/lib/forgepilot/auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  await destroySession(readSessionCookie(request.headers.get('cookie')));
  const response = NextResponse.json({ ok: true });
  response.cookies.set(sessionCookieName(), '', { path: '/', maxAge: 0 });
  return response;
}
