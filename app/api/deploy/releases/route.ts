import { NextResponse } from 'next/server';
import { canWrite } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import {
  ProductionReleaseError,
  createProductionRelease,
  getProductionReleaseState,
} from '@/lib/forgepilot/production-releases';
import {
  RELEASE_RESPONSE_HEADERS,
  authorizeReleaseRequest,
  releaseFailure,
} from '@/lib/forgepilot/release-http';
import { recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Lists production releases and the gates for the current build. */
export async function GET(request: Request) {
  const auth = await authorizeReleaseRequest(request, { write: false });
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const projectId = (url.searchParams.get('projectId') ?? '').trim();
  if (!projectId) {
    return releaseFailure(
      400,
      'A project id is required to list production releases.',
      'invalid_project'
    );
  }

  try {
    const state = await getProductionReleaseState(
      auth.user.workspaceId,
      projectId
    );
    if (!state) {
      return releaseFailure(
        404,
        'This workspace has no such build.',
        'project_not_found'
      );
    }
    return NextResponse.json(
      {
        ok: true,
        ...state,
        canWrite: canWrite(auth.user.role),
      },
      { headers: RELEASE_RESPONSE_HEADERS }
    );
  } catch (error) {
    logError('deploy.releases_list_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
    });
    return releaseFailure(
      503,
      'Could not read production releases. Retry once the database is reachable.',
      'release_unavailable'
    );
  }
}

/** Releases the approved current build to the production Worker. */
export async function POST(request: Request) {
  const auth = await authorizeReleaseRequest(request, { write: true });
  if (!auth.ok) return auth.response;

  let payload: { projectId?: unknown; userAuthorized?: unknown };
  try {
    payload = (await request.json()) as {
      projectId?: unknown;
      userAuthorized?: unknown;
    };
  } catch {
    return releaseFailure(400, 'Request body must be valid JSON.', 'invalid_json');
  }

  const projectId =
    typeof payload?.projectId === 'string' ? payload.projectId.trim() : '';
  const userAuthorized = payload?.userAuthorized === true;
  if (!projectId) {
    return releaseFailure(
      400,
      'A saved project id is required to release a build.',
      'invalid_project'
    );
  }

  try {
    const result = await createProductionRelease({
      workspaceId: auth.user.workspaceId,
      projectId,
      userId: auth.user.id,
      userAuthorized,
      credentials: auth.credentials,
    });

    let auditRecorded = true;
    try {
      await recordAudit(
        auth.user.workspaceId,
        auth.user.id,
        'deploy.release_created',
        `Checkpoint v${result.release.checkpointVersion} released to production Worker ${result.release.workerName} (release ${result.release.id})`
      );
    } catch (error) {
      auditRecorded = false;
      logError('deploy.release_created_audit_failed', error, {
        workspaceId: auth.user.workspaceId,
        projectId,
        releaseId: result.release.id,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        created: true,
        ...result,
        auditRecorded,
      },
      { status: 201, headers: RELEASE_RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof ProductionReleaseError) {
      return releaseFailure(error.status, error.message, error.code, {
        retryAfterSeconds: error.retryAfterSeconds,
      });
    }
    logError('deploy.release_create_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
    });
    return releaseFailure(
      503,
      'Could not create the production release. Retry once the service is reachable.',
      'release_unavailable'
    );
  }
}
