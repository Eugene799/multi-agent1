import { NextResponse } from 'next/server';
import { listAudit } from '@/lib/forgepilot/store';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view the audit log.', code: 'unauthenticated' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const entries = await listAudit(user.workspaceId, 25);
    return NextResponse.json(
      { workspaceId: user.workspaceId, entries },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    logError('audit.read_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not load the audit log. Please retry.' },
      { status: 503 }
    );
  }
}
