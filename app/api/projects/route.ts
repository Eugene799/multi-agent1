import { NextResponse } from 'next/server';
import { readPlatformState, recordAudit, writePlatformState } from '@/lib/forgepilot/store';
import { validatePlatformState } from '@/lib/forgepilot/state-validation';
import { canWrite, readSessionCookie, resolveSession, type SessionUser } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { resolveCloudflareCredentials } from '@/lib/forgepilot/deploy-credentials';
import { retireDeletedProjectProduction } from '@/lib/forgepilot/production-releases';
import { pinFilesManifest } from '@/lib/forgepilot/sandbox-manifest';
import {
  dispatchVerifyRun,
  markVerifyRequested,
  projectIdsNeedingVerify,
  verifySetup,
} from '@/lib/forgepilot/verify-dispatch';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function currentUser(request: Request): Promise<SessionUser | null> {
  return resolveSession(readSessionCookie(request.headers.get('cookie')));
}

function unauthenticated() {
  return NextResponse.json(
    { error: 'Sign in to use this workspace.', code: 'unauthenticated' },
    { status: 401 }
  );
}

export async function GET(request: Request) {
  const user = await currentUser(request);
  if (!user) return unauthenticated();

  try {
    const state = await readPlatformState(user.workspaceId);
    // Which sandbox secrets are set, so the tsc and build rows can say why they
    // stay NOT RUN instead of leaving a reader to guess.
    return NextResponse.json(
      { ...state, verifySetup: verifySetup() },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    logError('state.read_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not load the workspace state. Please retry.' },
      { status: 503 }
    );
  }
}

export async function POST(request: Request) {
  const user = await currentUser(request);
  if (!user) return unauthenticated();
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'This account has read-only access to the workspace.', code: 'forbidden' },
      { status: 403 }
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  const result = validatePlatformState(payload);
  if (!result.ok) {
    return NextResponse.json(
      { error: 'Workspace state failed validation.', issues: result.issues },
      { status: 400 }
    );
  }

  try {
    // The stored build is the one the sandbox installs, so the versions in its
    // package.json are written here. A plan can name a version npm cannot
    // resolve, and then the install stops before tsc or the build can run.
    const projects = result.state.projects.map((project) => {
      // Imported repositories keep the manifest they came with. Adding the
      // Next.js sandbox versions would change an unrelated project's file and
      // its next push would send those changes to GitHub.
      if (project.importedFromGithub || project.preservePackageManifest) return project;
      const pinned = pinFilesManifest(project.files);
      return pinned.changed ? { ...project, files: pinned.files } : project;
    });
    // A new or changed build has no real tsc and build rows yet. Ask GitHub to
    // run the sandbox now, for this workspace and these builds; a failure here
    // must not fail the save.
    const wanting = projectIdsNeedingVerify(projects);
    const dispatch = wanting.length > 0 ? await dispatchVerifyRun(user.workspaceId, wanting) : null;
    const verifyRequested = dispatch?.outcome === 'sent';
    // The marker, or GitHub's reason for refusing, goes into the same write as
    // the builds, so two saves that race cannot leave it behind or drop the
    // other save's work.
    const state = dispatch
      ? {
          ...result.state,
          projects: markVerifyRequested(
            projects,
            wanting,
            verifyRequested ? new Date().toISOString() : null,
            verifyRequested ? undefined : dispatch.reason
          ),
        }
      : { ...result.state, projects };

    const saved = await writePlatformState(user.workspaceId, state);
    let cleanupNote = '';
    const removedIds = result.state.removedProjectIds ?? [];
    if (removedIds.length > 0) {
      const credentials = resolveCloudflareCredentials();
      if (credentials.configured && credentials.accountId) {
        try {
          const retired = await retireDeletedProjectProduction({
            workspaceId: user.workspaceId,
            projectIds: removedIds,
            credentials: {
              token: credentials.token,
              accountId: credentials.accountId,
            },
          });
          cleanupNote = retired.note;
        } catch (error) {
          logError('state.removed_cleanup_failed', error, {
            workspaceId: user.workspaceId,
            userId: user.id,
          });
          cleanupNote =
            'Production cleanup for the removed app did not finish; the next preview sweep will retry.';
        }
      }
    }
    await recordAudit(
      user.workspaceId,
      user.id,
      'state.saved',
      `${result.state.projects.length} builds, ${result.state.agents.length} agents${cleanupNote ? ` · ${cleanupNote}` : ''}`
    );

    return NextResponse.json({
      ok: true,
      updatedAt: saved.updatedAt,
      verifyRequested,
      ...(cleanupNote ? { cleanupNote } : {}),
    });
  } catch (error) {
    logError('state.write_failed', error, {
      workspaceId: user.workspaceId,
      userId: user.id,
    });
    return NextResponse.json(
      { error: 'Could not save the workspace state. Please retry.' },
      { status: 503 }
    );
  }
}
