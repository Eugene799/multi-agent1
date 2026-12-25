import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  StripeApiError,
  TEST_MODE_LIVE_MESSAGE,
  changeSubscriptionPlan,
  loadBillingConfig,
  missingBillingSettings,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { isPaidPlanId } from '@/lib/forgepilot/plans';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function stripeErrorStatus(status: number): number {
  if (status === 402 || status === 404 || status === 409 || status === 503) return status;
  return 502;
}

/**
 * Switches an active paid workspace to another paid plan on its current Stripe
 * subscription. Checkout is only for a workspace without a paid plan.
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to change the plan.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (user.role !== 'owner') {
    return NextResponse.json(
      { error: 'Only the workspace owner can change the plan.', code: 'forbidden' },
      { status: 403, headers }
    );
  }

  let body: { plan?: unknown };
  try {
    body = (await request.json()) as { plan?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  if (!isPaidPlanId(body.plan)) {
    return NextResponse.json(
      { error: 'Choose a paid plan.', code: 'invalid_plan' },
      { status: 400, headers }
    );
  }
  const plan = body.plan;

  try {
    const { config } = await loadBillingConfig();
    if (testBillingBlockedForRequest(config, request.url)) {
      return NextResponse.json(
        { error: TEST_MODE_LIVE_MESSAGE, code: 'test_mode_blocked' },
        { status: 503, headers }
      );
    }
    const missing = missingBillingSettings(config, plan);
    if (missing.length > 0) {
      return NextResponse.json(
        {
          error: `Plan changes are not set up yet. Missing server settings: ${missing.join(', ')}.`,
          code: 'billing_not_configured',
          missing,
        },
        { status: 503, headers }
      );
    }

    const result = await changeSubscriptionPlan(user.workspaceId, plan, config);
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    if (error instanceof StripeApiError) {
      logError('billing.plan_change_failed', error, {
        workspaceId: user.workspaceId,
        plan,
        stripeStatus: error.status,
        stripeCode: error.code,
      });
      return NextResponse.json(
        { error: error.message, code: error.code ?? 'stripe_error' },
        { status: stripeErrorStatus(error.status), headers }
      );
    }
    logError('billing.plan_change_failed', error, {
      workspaceId: user.workspaceId,
      plan,
    });
    return NextResponse.json(
      { error: 'Could not change the plan. Retry.', code: 'plan_change_failed' },
      { status: 503, headers }
    );
  }
}
