import { NextResponse } from 'next/server';

import { logError } from '@/lib/forgepilot/logger';
import {
  pendingPreviews,
  withPreviewCheck,
  type PreviewEvidence,
} from '@/lib/forgepilot/preview-verify';
import { readPlatformState, writePlatformState } from '@/lib/forgepilot/store';
import { verifyAuth, verifyWorkspace } from '@/lib/forgepilot/verify-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The publish check the platform cannot do itself: a Worker's fetch to a
 * workers.dev preview never reaches it, so a runner outside Cloudflare reads
 * the page and saves what it saw against the publish that waits for it.
 */

function denied(request: Request) {
  const auth = verifyAuth(request);
  if (auth === 'missing') {
    return NextResponse.json(
      {
        error:
          'Set FORGEPILOT_VERIFY_TOKEN as a Worker secret so the CI runner can save results.',
        code: 'verify_token_missing',
      },
      { status: 503 }
    );
  }
  if (auth === 'denied') {
    return NextResponse.json({ error: 'Not authorized.', code: 'unauthorized' }, { status: 401 });
  }
  return null;
}

function isEvidence(value: unknown): value is PreviewEvidence {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const status = (field: unknown) => field === null || typeof field === 'number';
  return (
    status(record.httpStatus) &&
    typeof record.contentType === 'string' &&
    typeof record.hasMountPoint === 'boolean' &&
    status(record.appScriptStatus) &&
    typeof record.appScriptBoots === 'boolean' &&
    status(record.stylesheetStatus) &&
    typeof record.stylesheetHasRules === 'boolean'
  );
}

/** The publishes that wait for a check, so the runner knows what to fetch. */
export async function GET(request: Request) {
  const noAccess = denied(request);
  if (noAccess) return noAccess;

  try {
    const state = await readPlatformState(verifyWorkspace(request));
    const pending = pendingPreviews(state.projects);
    return NextResponse.json(
      { pending },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    logError('preview_verify.read_failed', error);
    return NextResponse.json({ error: 'Could not read the pending publishes.' }, { status: 503 });
  }
}

/** One publish's check, saved against the record that waited for it. */
export async function POST(request: Request) {
  const noAccess = denied(request);
  if (noAccess) return noAccess;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'The body must be JSON.' }, { status: 400 });
  }
  const record = (body ?? {}) as Record<string, unknown>;
  const projectId = typeof record.projectId === 'string' ? record.projectId.trim() : '';
  const deploymentId = typeof record.deploymentId === 'string' ? record.deploymentId.trim() : '';
  if (!projectId || !deploymentId || !isEvidence(record.evidence)) {
    return NextResponse.json(
      {
        error:
          'Send projectId, deploymentId and evidence with the page status, content type, mount point, app script and stylesheet.',
      },
      { status: 400 }
    );
  }

  try {
    const workspaceId = verifyWorkspace(request);
    const state = await readPlatformState(workspaceId);
    const project = state.projects.find((entry) => entry.id === projectId);
    if (!project) {
      return NextResponse.json({ error: 'No such build.', code: 'not_found' }, { status: 404 });
    }

    const checkedAt = new Date().toISOString();
    const updated = withPreviewCheck(project, deploymentId, record.evidence, checkedAt);
    if (!updated) {
      return NextResponse.json(
        { error: 'No pending publish matches that record.', code: 'not_pending' },
        { status: 409 }
      );
    }

    await writePlatformState(workspaceId, {
      ...state,
      projects: state.projects.map((entry) => (entry.id === projectId ? updated : entry)),
    });

    const saved = (updated.deployments ?? []).find((entry) => entry.id === deploymentId);
    return NextResponse.json({
      saved: true,
      status: saved?.status,
      verifiedAt: saved?.verifiedAt,
      notes: saved?.notes,
    });
  } catch (error) {
    logError('preview_verify.save_failed', error, { projectId, deploymentId });
    return NextResponse.json({ error: 'Could not save the check.' }, { status: 503 });
  }
}
