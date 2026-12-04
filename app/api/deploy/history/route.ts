import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { listDeploymentHistory } from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json({ error: 'Sign in to view deployment history.' }, { status: 401 });
  }
  const projectId = new URL(request.url).searchParams.get('projectId');
  if (!projectId) {
    return NextResponse.json({ error: 'projectId is required.' }, { status: 400 });
  }
  try {
    const entries = await listDeploymentHistory(user.workspaceId, projectId);
    return NextResponse.json({ entries }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logError('deployment.history_failed', error, { workspaceId: user.workspaceId, projectId });
    return NextResponse.json({ error: 'Could not load deployment history.' }, { status: 503 });
  }
}
