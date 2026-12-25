import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { freeFoundingBuildingClaim } from '@/lib/forgepilot/founding-claims';
import { FOUNDING_APP_LIMIT, foundingAppById } from '@/lib/forgepilot/founding-hundred';
import { isPlatformAdminEmail } from '@/lib/forgepilot/platform-admin';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/**
 * Frees a stuck building claim for a platform owner/operator account. The
 * request must name the slot, user and claim time from the overview, so a
 * stale request cannot free a newer claim in the same slot. The claim must
 * still be in the building state; ready claims are never removed. The freed
 * slot and app become available for a new claim at once.
 */
export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to manage Founding 100 claims.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (!user.isAdmin || !isPlatformAdminEmail(user.email)) {
    return NextResponse.json(
      { error: 'This account cannot manage Founding 100 claims.', code: 'forbidden' },
      { status: 403, headers }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const rawSlot = record.slot;
  if (
    typeof rawSlot !== 'number' ||
    !Number.isInteger(rawSlot) ||
    rawSlot < 1 ||
    rawSlot > FOUNDING_APP_LIMIT
  ) {
    return NextResponse.json(
      {
        error: `Choose a Founding 100 slot between 1 and ${FOUNDING_APP_LIMIT}.`,
        code: 'invalid_slot',
      },
      { status: 400, headers }
    );
  }
  const rawUserId = record.userId;
  const rawClaimedAt = record.claimedAt;
  if (
    typeof rawUserId !== 'string' ||
    rawUserId.trim() === '' ||
    typeof rawClaimedAt !== 'string' ||
    rawClaimedAt.trim() === ''
  ) {
    return NextResponse.json(
      {
        error: 'Send the slot, user ID and claimed time of the building claim.',
        code: 'invalid_claim',
      },
      { status: 400, headers }
    );
  }

  try {
    const result = await freeFoundingBuildingClaim({
      slot: rawSlot,
      userId: rawUserId,
      claimedAt: rawClaimedAt,
    });
    if (!result.ok) {
      if (result.reason === 'not_found') {
        return NextResponse.json(
          { error: `No Founding 100 claim uses slot ${rawSlot}.`, code: 'claim_not_found' },
          { status: 404, headers }
        );
      }
      if (result.reason === 'changed') {
        return NextResponse.json(
          {
            error: `Slot ${rawSlot} changed since the dashboard loaded. Reload the overview and try again.`,
            code: 'claim_changed',
          },
          { status: 409, headers }
        );
      }
      return NextResponse.json(
        {
          error: `Slot ${rawSlot} is ready, not building. Only a building claim can be freed.`,
          code: 'claim_not_building',
        },
        { status: 409, headers }
      );
    }

    const claim = result.claim;
    const appName = foundingAppById(claim.appId)?.name ?? claim.appId;
    try {
      await recordAudit(
        claim.workspaceId,
        claim.userId,
        'admin.founding_claim_freed',
        `Admin ${user.email} freed Founding 100 slot ${claim.slot} (${appName}) while it was building; the slot and app are available again.`
      );
    } catch (auditError) {
      logError('admin.founding_claim_audit_failed', auditError, { slot: claim.slot });
    }

    return NextResponse.json(
      {
        ok: true,
        freed: {
          slot: claim.slot,
          appId: claim.appId,
          appName,
          userId: claim.userId,
          workspaceId: claim.workspaceId,
          status: 'building',
          claimedAt: claim.claimedAt,
        },
      },
      { headers }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('admin.founding_claim_free_failed', error, { slot: rawSlot });
    return NextResponse.json(
      { error: 'Could not free the building claim. Please retry.', code: 'founding_claim_free_failed' },
      { status: 503, headers }
    );
  }
}
