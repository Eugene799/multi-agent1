import { NextResponse } from 'next/server';
import { logError } from '@/lib/forgepilot/logger';
import {
  ProductionReleaseError,
  rollbackProductionRelease,
} from '@/lib/forgepilot/production-releases';
import {
  RELEASE_RESPONSE_HEADERS,
  authorizeReleaseRequest,
  releaseFailure,
} from '@/lib/forgepilot/release-http';
import { recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

/** One-click rollback to an earlier saved production release. */
export async function POST(request: Request, context: RouteContext) {
  const auth = await authorizeReleaseRequest(request, { write: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const releaseId = typeof id === 'string' ? id.trim() : '';
  if (!releaseId) {
    return releaseFailure(
      400,
      'A release id is required to roll back.',
      'invalid_release'
    );
  }

  let payload: { projectId?: unknown };
  try {
    payload = (await request.json()) as { projectId?: unknown };
  } catch {
    return releaseFailure(400, 'Request body must be valid JSON.', 'invalid_json');
  }
  const projectId =
    typeof payload?.projectId === 'string' ? payload.projectId.trim() : '';
  if (!projectId) {
    return releaseFailure(
      400,
      'A saved project id is required to roll back a release.',
      'invalid_project'
    );
  }

  try {
    const result = await rollbackProductionRelease({
      workspaceId: auth.user.workspaceId,
      projectId,
      releaseId,
      userId: auth.user.id,
      credentials: auth.credentials,
    });

    let auditRecorded = true;
    try {
      await recordAudit(
        auth.user.workspaceId,
        auth.user.id,
        'deploy.release_rolled_back',
        `Project ${projectId} rolled back to production release ${result.release.id} (checkpoint v${result.release.checkpointVersion}) on Worker ${result.release.workerName}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('deploy.release_rollback_audit_failed', error, {
        workspaceId: auth.user.workspaceId,
        projectId,
        releaseId,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        ...result,
        auditRecorded,
      },
      { headers: RELEASE_RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof ProductionReleaseError) {
      return releaseFailure(error.status, error.message, error.code, {
        retryAfterSeconds: error.retryAfterSeconds,
      });
    }
    logError('deploy.release_rollback_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
      releaseId,
    });
    return releaseFailure(
      503,
      'Could not roll back the production release. Retry once the service is reachable.',
      'release_unavailable'
    );
  }
}
