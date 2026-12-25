import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
} from '@/lib/forgepilot/auth';
import { revokeGithubToken } from '@/lib/forgepilot/github-oauth';
import {
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import {
  deleteGithubConnection,
  getGithubConnection,
} from '@/lib/forgepilot/github-store';
import { recordAudit } from '@/lib/forgepilot/store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to disconnect GitHub.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot disconnect GitHub.', code: 'forbidden' },
      { status: 403 }
    );
  }

  try {
    const { config } = await loadGithubServerContext();
    const existing = config
      ? await getGithubConnection(user.workspaceId, user.id, config.tokenSecret)
      : null;
    if (existing && config) {
      // Best effort: the local encrypted token always goes away.
      await revokeGithubToken({
        accessToken: existing.accessToken,
        config,
      }).catch(() => false);
    }
    await deleteGithubConnection(user.workspaceId, user.id);
    if (existing) {
      await recordAudit(
        user.workspaceId,
        user.id,
        'github.disconnected',
        `Disconnected GitHub @${existing.githubLogin}`
      );
    }
    return noStoreJson({ ok: true });
  } catch (error) {
    logError('github.disconnect_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return NextResponse.json(
      { error: 'Could not disconnect GitHub. Try again.', code: 'github_disconnect_failed' },
      { status: 503 }
    );
  }
}
