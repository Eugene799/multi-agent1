import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import { getGithubConnection } from '@/lib/forgepilot/github-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to check GitHub.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  const { config } = await loadGithubServerContext();
  if (!config) {
    return noStoreJson({
      configured: false,
      connected: false,
      login: null,
      scopes: [],
    });
  }
  const connection = await getGithubConnection(
    user.workspaceId,
    user.id,
    config.tokenSecret
  );
  return noStoreJson({
    configured: true,
    connected: Boolean(connection),
    login: connection?.githubLogin ?? null,
    scopes: connection?.scopes ?? [],
  });
}
