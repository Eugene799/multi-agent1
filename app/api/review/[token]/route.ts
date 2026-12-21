import { NextResponse } from 'next/server';
import {
  ClientReviewError,
  getClientReviewByToken,
} from '@/lib/forgepilot/client-review';
import { logError } from '@/lib/forgepilot/logger';
import { preparePreviewDocument } from '@/lib/forgepilot/preview-document';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ token: string }> };

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

/**
 * Gives a reviewer the frozen checkpoint document, approval state and comments
 * for an active link. No session is needed, so the link itself is the whole
 * permission to read that one build.
 */
export async function GET(_request: Request, context: RouteContext) {
  const { token } = await context.params;
  try {
    const snapshot = await getClientReviewByToken(token);
    let prepared;
    try {
      prepared = preparePreviewDocument(snapshot.project);
    } catch (error) {
      logError('client_review.preview_failed', error);
      return NextResponse.json(
        {
          error: 'Could not prepare the shared preview. Retry.',
          code: 'preview_unavailable',
        },
        { status: 503, headers }
      );
    }
    if (!prepared.ok) {
      return NextResponse.json(
        { error: prepared.message, code: prepared.code },
        { status: prepared.status, headers }
      );
    }

    return NextResponse.json(
      {
        projectName: snapshot.review.projectName,
        checkpointVersion: snapshot.review.checkpointVersion,
        createdAt: snapshot.review.createdAt,
        approvedAt: snapshot.review.approvedAt,
        approvedByName: snapshot.review.approvedByName,
        approvalNote: snapshot.review.approvalNote,
        comments: snapshot.review.comments,
        preview: prepared.preview,
      },
      { headers }
    );
  } catch (error) {
    if (error instanceof ClientReviewError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status, headers }
      );
    }
    logError('client_review.read_failed', error);
    return NextResponse.json(
      {
        error: 'Could not load this review link. Retry.',
        code: 'review_unavailable',
      },
      { status: 503, headers }
    );
  }
}
