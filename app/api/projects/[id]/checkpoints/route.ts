import { NextResponse } from 'next/server';
import {
  listProjectCheckpoints,
  recordAudit,
  restoreProjectCheckpoint,
} from '@/lib/forgepilot/store';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

async function currentUser(request: Request) {
  return resolveSession(readSessionCookie(request.headers.get('cookie')));
}

export async function GET(request: Request, context: RouteContext) {
  const user = await currentUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Sign in to use this workspace.' }, { status: 401 });
  }

  const { id } = await context.params;
  try {
    const checkpoints = await listProjectCheckpoints(user.workspaceId, id);
    return NextResponse.json({ checkpoints }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    logError('checkpoint.list_failed', error, { workspaceId: user.workspaceId, projectId: id });
    return NextResponse.json({ error: 'Could not load checkpoint history.' }, { status: 503 });
  }
}

export async function POST(request: Request, context: RouteContext) {
  const user = await currentUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Sign in to use this workspace.' }, { status: 401 });
  }
  if (!canWrite(user.role)) {
    return NextResponse.json({ error: 'This account has read-only access.' }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }
  const version = (payload as { checkpointVersion?: unknown } | null)?.checkpointVersion;
  if (!Number.isSafeInteger(version) || Number(version) < 0) {
    return NextResponse.json({ error: 'A valid checkpointVersion is required.' }, { status: 400 });
  }

  const { id } = await context.params;
  try {
    const project = await restoreProjectCheckpoint(user.workspaceId, id, Number(version));
    if (!project) {
      return NextResponse.json({ error: 'Checkpoint not found in this workspace.' }, { status: 404 });
    }
    await recordAudit(user.workspaceId, user.id, 'checkpoint.restored', `${id} v${version}`);
    return NextResponse.json({ project });
  } catch (error) {
    logError('checkpoint.restore_failed', error, { workspaceId: user.workspaceId, projectId: id });
    return NextResponse.json({ error: 'Could not restore this checkpoint.' }, { status: 503 });
  }
}
