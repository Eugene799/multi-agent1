import { NextResponse } from 'next/server';
import { listAudit } from '@/lib/forgepilot/store';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const user = resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view the audit log.', code: 'unauthenticated' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const entries = listAudit(user.workspaceId, 25);
    return NextResponse.json(
      { workspaceId: user.workspaceId, entries },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Failed to read the audit log', error);
    return NextResponse.json(
      { error: 'Could not load the audit log. Please retry.' },
      { status: 503 }
    );
  }
}
