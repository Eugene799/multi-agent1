import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { logError } from '@/lib/forgepilot/logger';
import {
  compilePreviewApp,
  describeRuntimeClasses,
  describeStyleGaps,
} from '@/lib/forgepilot/preview-build';
import {
  bundlePreviewDocument,
  type PreviewDocument,
  type PreviewFailure,
} from '@/lib/forgepilot/preview-frame';
import { getProjectById } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';

/** A document longer than this is refused rather than sent to the browser. */
const MAX_DOCUMENT_LENGTH = 2 * 1024 * 1024;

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

    const built = compilePreviewApp(project);
    if (!built.ok) {
      return failure(422, 'preview_build_failed', built.error);
    }

    const document = bundlePreviewDocument(built.app);
    if (document.length > MAX_DOCUMENT_LENGTH) {
      return failure(
        413,
        'preview_too_large',
        `This build's preview document is larger than ${MAX_DOCUMENT_LENGTH / (1024 * 1024)} MB, so it is not loaded into the frame.`
      );
    }

    const body: PreviewDocument = {
      document,
      // Built here so the panel never imports the compiler into its bundle.
      styleNote: `${describeStyleGaps(built.app.styleGaps)}${describeRuntimeClasses(
        built.app.runtimeClassNames
      )}`.trim(),
    };
    return NextResponse.json(body, {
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
