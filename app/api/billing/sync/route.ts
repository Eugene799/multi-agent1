import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  StripeApiError,
  TEST_MODE_LIVE_MESSAGE,
  loadBillingConfig,
  syncCheckoutSession,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Confirms the workspace's completed Checkout Session with Stripe when the
 * buyer returns. The webhook is still the main path; this closes the gap if a
 * delivery is late.
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to confirm a payment.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (user.role !== 'owner') {
    return NextResponse.json(
      { error: 'Only the workspace owner can change the plan.', code: 'forbidden' },
      { status: 403, headers }
    );
  }

  let body: { sessionId?: unknown };
  try {
    body = (await request.json()) as { sessionId?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (sessionId.length < 5 || sessionId.length > 200) {
    return NextResponse.json(
      { error: 'A checkout session id is required.', code: 'invalid_session_id' },
      { status: 400, headers }
    );
  }

  try {
    const { config } = await loadBillingConfig();
    if (testBillingBlockedForRequest(config, request.url)) {
      return NextResponse.json(
        { error: TEST_MODE_LIVE_MESSAGE, code: 'test_mode_blocked' },
        { status: 503, headers }
      );
    }
    if (!config.secretKey) {
      return NextResponse.json(
        {
          error: 'Billing is not configured: STRIPE_SECRET_KEY is not set.',
          code: 'billing_not_configured',
          missing: config.missing,
        },
        { status: 503, headers }
      );
    }
    const result = await syncCheckoutSession(user.workspaceId, sessionId, config);
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    if (error instanceof StripeApiError) {
      logError('billing.sync_failed', error, {
        workspaceId: user.workspaceId,
        stripeStatus: error.status,
      });
      return NextResponse.json(
        { error: error.message, code: error.code ?? 'stripe_error' },
        {
          status: error.status === 404 ? 404 : error.status === 503 ? 503 : 502,
          headers,
        }
      );
    }
    logError('billing.sync_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not confirm the payment. Retry.', code: 'sync_failed' },
      { status: 503, headers }
    );
  }
}
