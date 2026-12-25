import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  FOUNDING_APP_LIMIT,
  FOUNDING_APPS,
  foundingAppById,
} from '@/lib/forgepilot/founding-hundred';
import {
  listFoundingClaims,
  releaseStaleFoundingClaims,
} from '@/lib/forgepilot/founding-claims';
import { logError } from '@/lib/forgepilot/logger';
import { workspaceHasActivePaidPlan } from '@/lib/forgepilot/billing';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const RESPONSE_HEADERS = { 'Cache-Control': 'no-store' };

/** Lists the Founding 100 catalog, remaining slots, and the caller's claim. */
export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view the Founding 100 apps.', code: 'unauthenticated' },
      { status: 401, headers: RESPONSE_HEADERS }
    );
  }

  try {
    await releaseStaleFoundingClaims();
    const claims = await listFoundingClaims();
    const eligible = await workspaceHasActivePaidPlan(user.workspaceId);
    const claimedAppIds = new Set(claims.map((claim) => claim.appId));
    const own = claims.find((claim) => claim.workspaceId === user.workspaceId) ?? null;
    const apps = FOUNDING_APPS.map(({ prompt: _prompt, ...app }) => ({
      ...app,
      claimed: claimedAppIds.has(app.id),
      claimedByYou: own?.appId === app.id,
    }));

    return NextResponse.json(
      {
        limit: FOUNDING_APP_LIMIT,
        claimed: claims.length,
        remaining: Math.max(0, FOUNDING_APP_LIMIT - claims.length),
        eligible,
        apps,
        claim: own
          ? {
              slot: own.slot,
              appId: own.appId,
              appName: foundingAppById(own.appId)?.name ?? own.appId,
              status: own.status,
              projectId: own.projectId,
              claimedAt: own.claimedAt,
            }
          : null,
      },
      { headers: RESPONSE_HEADERS }
    );
  } catch (error) {
    logError('founding.read_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return NextResponse.json(
      {
        error: 'Could not load the Founding 100 catalog. Please retry.',
        code: 'founding_unavailable',
      },
      { status: 503, headers: RESPONSE_HEADERS }
    );
  }
}
