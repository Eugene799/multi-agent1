import { NextResponse } from 'next/server';
import {
  addClientReviewComment,
  ClientReviewError,
} from '@/lib/forgepilot/client-review';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ token: string }> };

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

/** Adds one comment to an active review link. */
export async function POST(request: Request, context: RouteContext) {
  let payload: { authorName?: unknown; body?: unknown } | null;
  try {
    payload = (await request.json()) as {
      authorName?: unknown;
      body?: unknown;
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
    const comment = await addClientReviewComment(token, {
      authorName: payload.authorName,
      body: payload.body,
    });
    return NextResponse.json({ comment }, { status: 201, headers });
  } catch (error) {
    if (error instanceof ClientReviewError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status, headers }
      );
    }
    logError('client_review.comment_failed', error);
    return NextResponse.json(
      {
        error: 'Could not post the comment. Retry.',
        code: 'review_unavailable',
      },
      { status: 503, headers }
    );
  }
}
