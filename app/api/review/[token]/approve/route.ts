import { NextResponse } from 'next/server';
import {
  approveClientReview,
  ClientReviewError,
} from '@/lib/forgepilot/client-review';
import { logError } from '@/lib/forgepilot/logger';
import { recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ token: string }> };

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

/** Records the reviewer's approval for the frozen build behind this link. */
export async function POST(request: Request, context: RouteContext) {
  let payload: { reviewerName?: unknown; note?: unknown } | null;
  try {
    payload = (await request.json()) as {
      reviewerName?: unknown;
      note?: unknown;
    } | null;
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  if (!payload || typeof payload !== 'object') {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }

  const { token } = await context.params;
  try {
    const result = await approveClientReview(token, {
      reviewerName: payload.reviewerName,
      note: payload.note,
    });

    try {
      await recordAudit(
        result.workspaceId,
        'client-review',
        'client_review.approved',
        `${result.projectId} checkpoint v${result.checkpointVersion} approved by ${result.approvedByName}`
      );
    } catch (error) {
      // The approval is already saved, so an audit write failure is logged
      // rather than turning a valid approval into an error.
      logError('client_review.approval_audit_failed', error, {
        workspaceId: result.workspaceId,
        projectId: result.projectId,
      });
    }

    return NextResponse.json(
      {
        approvedAt: result.approvedAt,
        approvedByName: result.approvedByName,
        approvalNote: result.approvalNote,
        comments: result.comments,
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
    logError('client_review.approve_failed', error);
    return NextResponse.json(
      {
        error: 'Could not save the approval. Retry.',
        code: 'review_unavailable',
      },
      { status: 503, headers }
    );
  }
}
