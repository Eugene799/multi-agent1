import { NextResponse } from 'next/server';
import { loadAccountEnvironment, resolveAppOrigin } from '@/lib/forgepilot/account-email';
import { canWrite, readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  ClientReviewError,
  createClientReviewLink,
  readClientReviewState,
  revokeClientReviewLink,
} from '@/lib/forgepilot/client-review';
import { logError } from '@/lib/forgepilot/logger';
import { getProjectById, recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

const headers = { 'Cache-Control': 'no-store' };

function failure(status: number, error: string, code?: string) {
  return NextResponse.json(
    code ? { error, code } : { error },
    { status, headers }
  );
}

async function signedInUser(request: Request) {
  return resolveSession(readSessionCookie(request.headers.get('cookie')));
}

/** Reads the active review link, its approval and its client comments. */
export async function GET(request: Request, context: RouteContext) {
  const user = await signedInUser(request);
  if (!user) {
    return failure(401, 'Sign in to view client review links.', 'unauthenticated');
  }

  const { id } = await context.params;
  try {
    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return failure(404, 'This workspace has no such build.', 'not_found');
    }
    const state = await readClientReviewState(user.workspaceId, id, project);
    return NextResponse.json(state, { headers });
  } catch (error) {
    if (error instanceof ClientReviewError) {
      return failure(error.status, error.message, error.code);
    }
    logError('client_review.read_failed', error, {
      workspaceId: user.workspaceId,
      projectId: id,
    });
    return failure(
      503,
      'Could not read the client review status. Retry once the database is reachable.',
      'review_unavailable'
    );
  }
}

/**
 * Creates a review link for the saved build and returns the full URL once.
 * Only the token hash is stored, so the link cannot be shown again later.
 */
export async function POST(request: Request, context: RouteContext) {
  const user = await signedInUser(request);
  if (!user) {
    return failure(401, 'Sign in to create a client review link.', 'unauthenticated');
  }
  if (!canWrite(user.role)) {
    return failure(
      403,
      'This account has read-only access to the workspace.',
      'forbidden'
    );
  }

  const { id } = await context.params;
  try {
    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return failure(404, 'This workspace has no such build.', 'not_found');
    }

    const { link, token } = await createClientReviewLink({
      workspaceId: user.workspaceId,
      projectId: id,
      project,
      createdBy: user.id,
    });
    const origin = resolveAppOrigin(request.url, await loadAccountEnvironment());
    const reviewUrl = `${origin}/review/${encodeURIComponent(token)}`;

    let auditRecorded = true;
    try {
      await recordAudit(
        user.workspaceId,
        user.id,
        'client_review.link_created',
        `${project.name} checkpoint v${project.checkpointVersion}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('client_review.link_created_audit_failed', error, {
        workspaceId: user.workspaceId,
        projectId: id,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        link,
        reviewUrl,
        auditRecorded,
        message:
          'Review link created. Copy it now; it is shown only once and replaces any older link for this build.',
      },
      { status: 201, headers }
    );
  } catch (error) {
    if (error instanceof ClientReviewError) {
      return failure(error.status, error.message, error.code);
    }
    logError('client_review.create_failed', error, {
      workspaceId: user.workspaceId,
      projectId: id,
    });
    return failure(
      503,
      'Could not create the review link. Retry once the database is reachable.',
      'review_unavailable'
    );
  }
}

/** Revokes an active review link, closing the approval gate for its build. */
export async function DELETE(request: Request, context: RouteContext) {
  const user = await signedInUser(request);
  if (!user) {
    return failure(401, 'Sign in to revoke a client review link.', 'unauthenticated');
  }
  if (!canWrite(user.role)) {
    return failure(
      403,
      'This account has read-only access to the workspace.',
      'forbidden'
    );
  }

  let payload: { linkId?: unknown };
  try {
    payload = (await request.json()) as { linkId?: unknown };
  } catch {
    return failure(400, 'Request body must be valid JSON.', 'invalid_json');
  }
  const linkId =
    typeof payload?.linkId === 'string' ? payload.linkId.trim() : '';
  if (!linkId || linkId.length > 100) {
    return failure(400, 'A review link id is required.', 'invalid_link');
  }

  const { id } = await context.params;
  try {
    const revokedAt = await revokeClientReviewLink(
      user.workspaceId,
      id,
      linkId
    );
    let auditRecorded = true;
    try {
      await recordAudit(
        user.workspaceId,
        user.id,
        'client_review.link_revoked',
        `${id} review link ${linkId}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('client_review.link_revoked_audit_failed', error, {
        workspaceId: user.workspaceId,
        projectId: id,
        linkId,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        revokedAt,
        auditRecorded,
        message:
          'The review link was revoked. Publishing now waits for a new approval.',
      },
      { headers }
    );
  } catch (error) {
    if (error instanceof ClientReviewError) {
      return failure(error.status, error.message, error.code);
    }
    logError('client_review.revoke_failed', error, {
      workspaceId: user.workspaceId,
      projectId: id,
      linkId,
    });
    return failure(
      503,
      'Could not revoke the review link. Retry once the database is reachable.',
      'review_unavailable'
    );
  }
}
