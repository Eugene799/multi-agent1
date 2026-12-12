import { NextResponse } from 'next/server';

import { notifyOverduePreviews } from '@/lib/forgepilot/alerts-store';
import { logError, logWarn } from '@/lib/forgepilot/logger';
import {
  checkMismatch,
  listKeptChecks,
  savePreviewCheck,
} from '@/lib/forgepilot/preview-checks';
import {
  describePreviewCheck,
  overduePreviews,
  pendingPreviews,
  withPreviewCheck,
  type PreviewEvidence,
} from '@/lib/forgepilot/preview-verify';
import {
  findProjectsWithPendingRecord,
  readPlatformState,
  writePlatformState,
} from '@/lib/forgepilot/store';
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

/**
 * The publishes that wait for a check. A caller that names a workspace gets
 * that one; a scheduled run names none, so it gets every workspace. A pending
 * publish in another workspace must not wait for anyone to save again.
 */
export async function GET(request: Request) {
  const noAccess = denied(request);
  if (noAccess) return noAccess;

  try {
    const named = request.headers.get('x-forgepilot-workspace')?.trim();
    const candidates = named
      ? (await readPlatformState(named)).projects.map((project) => ({ workspaceId: named, project }))
      : await findProjectsWithPendingRecord();
    const pending: Array<{
      projectId: string;
      deploymentId: string;
      url: string;
      queuedAt?: string;
      workspaceId: string;
    }> = [];
    for (const { workspaceId, project } of candidates) {
      for (const entry of pendingPreviews([project])) {
        pending.push({ ...entry, workspaceId });
      }
    }
    // A publish that waits past two check windows means the runner stopped
    // answering. Say so on every sweep, so a broken check cannot stay quiet.
    const now = Date.now();
    const late = overduePreviews(pending, now).map((entry) => ({
      projectId: entry.projectId,
      deploymentId: entry.deploymentId,
      url: entry.url,
      workspaceId: entry.workspaceId,
      waitedMinutes: Math.round((now - Date.parse(entry.queuedAt ?? '')) / 60_000),
    }));
    for (const entry of late) {
      logWarn('preview_check.overdue', { ...entry, source: 'queue' });
    }
    // The cron sends the same mail through the same notifier and the same
    // six-hour limit, so one wait never sends two mails.
    await notifyOverduePreviews(late, now);

    // A kept check is the copy a damaged note is rebuilt from, so every sweep
    // compares each publish with its newest check and names the ones that no
    // longer agree. The rebuild route repairs them from that copy.
    const kept = await listKeptChecks();
    const states = new Map<string, Awaited<ReturnType<typeof readPlatformState>>>();
    const damaged: Array<{
      workspaceId: string;
      projectId: string;
      deploymentId: string;
      reason: string;
    }> = [];
    for (const check of kept) {
      let state = states.get(check.workspaceId);
      if (!state) {
        state = await readPlatformState(check.workspaceId);
        states.set(check.workspaceId, state);
      }
      const record = state.projects
        .find((project) => project.id === check.projectId)
        ?.deployments?.find((entry) => entry.id === check.deploymentId);
      if (!record) continue;
      const reason = checkMismatch(record, check);
      if (!reason) continue;
      damaged.push({
        workspaceId: check.workspaceId,
        projectId: check.projectId,
        deploymentId: check.deploymentId,
        reason,
      });
    }
    for (const entry of damaged) {
      logWarn('preview_check.mismatch', entry);
    }

    return NextResponse.json(
      { pending, damaged },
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
  // A sweep across every workspace has no header to say which one, so the
  // entry the runner read carries its own workspace id.
  const workspaceId =
    (typeof record.workspaceId === 'string' ? record.workspaceId.trim() : '') ||
    verifyWorkspace(request);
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

    // The build's own note can be rewritten by a later save, so the check keeps
    // its own row: the verdict, the time and the exact note the app stored. A
    // rebuild reads that row instead of guessing from a log.
    const verdict = describePreviewCheck(record.evidence, checkedAt);
    try {
      await savePreviewCheck({
        workspaceId,
        projectId,
        deploymentId,
        url: saved?.url ?? '',
        checkedAt,
        verified: verdict.verified,
        reason: verdict.reason,
        note: saved?.notes ?? '',
      });
    } catch (error) {
      logError('preview_check.record_failed', error, { projectId, deploymentId });
    }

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
