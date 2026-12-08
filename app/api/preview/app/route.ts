import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { compilePreviewApp, describeStyleGaps } from '@/lib/forgepilot/preview-build';
import { bundlePreviewDocument } from '@/lib/forgepilot/preview-frame';
import { getProjectById } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** A document above this size is refused rather than posted into a frame. */
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

/**
 * The address the frame is loaded from: a second site, so the generated app
 * never shares an origin with this workspace. Only a plain https origin is
 * handed to the browser; anything else leaves the frame on the local fallback.
 */
function sandboxOrigin(): string | null {
  const configured = (process.env.FORGEPILOT_PREVIEW_SANDBOX_ORIGIN ?? '').trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== 'https:' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function failure(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {}
) {
  return NextResponse.json({ error: { code, message } }, { status, headers });
}

/**
 * Hands the preview panel the current checkpoint as one self-contained
 * document. The frame is a different site, so it cannot read this workspace:
 * the caller proves the session here, and everything it receives is the
 * compiled build, nothing else.
 */
export async function GET(request: Request) {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return failure(401, 'unauthenticated', 'Sign in to preview a build.');
  }

  const projectId = (new URL(request.url).searchParams.get('project') ?? '').trim();
  if (projectId.length === 0 || projectId.length > 100) {
    return failure(400, 'invalid_project', 'Name the build with ?project=<id>.');
  }

  let project: Awaited<ReturnType<typeof getProjectById>>;
  try {
    project = await getProjectById(projectId, user.workspaceId);
  } catch (error) {
    logError('preview.app_lookup_failed', error, {
      workspaceId: user.workspaceId,
      projectId,
    });
    return failure(503, 'preview_unavailable', 'Could not read this build. Please retry.');
  }
  if (!project) {
    return failure(404, 'not_found', 'This workspace has no such build.');
  }

  const built = compilePreviewApp(project);
  if (!built.ok) {
    return failure(422, 'preview_build_failed', built.error, {
      'Cache-Control': 'no-store',
    });
  }

  let document: string;
  try {
    document = bundlePreviewDocument(built.app);
  } catch (error) {
    logError('preview.app_bundle_failed', error, {
      workspaceId: user.workspaceId,
      projectId,
    });
    return failure(503, 'preview_unavailable', 'Could not assemble the preview document.');
  }

  if (new TextEncoder().encode(document).length > MAX_DOCUMENT_BYTES) {
    return failure(
      413,
      'preview_too_large',
      `This build's preview document is larger than ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB, so it is not loaded into the frame.`
    );
  }

  return NextResponse.json(
    {
      document,
      // The sentence is built here so the panel never has to import the
      // compiler (and its runtime bundle) into the browser.
      styleNote: describeStyleGaps(built.app.styleGaps),
      sandboxOrigin: sandboxOrigin(),
      compiledAt: new Date().toISOString(),
    },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
}
