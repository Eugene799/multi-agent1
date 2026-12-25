import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import { type PreviewFailure } from '@/lib/forgepilot/preview-frame';
import { preparePreviewDocument } from '@/lib/forgepilot/preview-document';
import { getProjectById } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';

function failure(status: number, code: string, message: string) {
  const body: PreviewFailure = { error: { code, message } };
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * Hands the preview panel the current checkpoint as one self-contained
 * document. The panel mounts it in a sandboxed frame with an opaque origin, so
 * everything it receives is the compiled build and nothing about the session.
 */
export async function GET(request: Request) {
  const user = await resolveSession(
    readSessionCookie(request.headers.get('cookie'))
  );
  if (!user) {
    return failure(401, 'unauthenticated', 'Sign in to preview a build.');
  }

  const projectId = (new URL(request.url).searchParams.get('project') ?? '').trim();
  if (!projectId || projectId.length > 100) {
    return failure(400, 'invalid_project', 'Name the build with ?project=<id>.');
  }

  try {
    const project = await getProjectById(projectId, user.workspaceId);
    if (!project) {
      return failure(404, 'not_found', 'This workspace has no such build.');
    }

    const prepared = preparePreviewDocument(project);
    if (!prepared.ok) {
      return failure(prepared.status, prepared.code, prepared.message);
    }

    return NextResponse.json(prepared.preview, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    // Reading the build or assembling its document failed: neither is the
    // caller's fault, and neither may reach the frame as half a preview.
    logError('preview.app_failed', error, {
      workspaceId: user.workspaceId,
      projectId,
    });
    return failure(
      503,
      'preview_unavailable',
      'Could not prepare this build. Please retry.'
    );
  }
}
