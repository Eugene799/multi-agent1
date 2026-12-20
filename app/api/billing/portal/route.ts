import { NextResponse } from 'next/server';

import { resolveAppOrigin } from '@/lib/forgepilot/account-email';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  StripeApiError,
  TEST_MODE_LIVE_MESSAGE,
  billingRecordMatchesKey,
  createPortalSession,
  loadBillingConfig,
  readWorkspaceBilling,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Opens Stripe's hosted billing portal to manage or cancel the subscription. */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to manage billing.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (user.role !== 'owner') {
    return NextResponse.json(
      { error: 'Only the workspace owner can manage billing.', code: 'forbidden' },
      { status: 403, headers }
    );
  }

  try {
    const { config, env } = await loadBillingConfig();
    if (testBillingBlockedForRequest(config, request.url)) {
      return NextResponse.json(
        { error: TEST_MODE_LIVE_MESSAGE, code: 'test_mode_blocked' },
        { status: 503, headers }
      );
    }
    const existing = await readWorkspaceBilling(user.workspaceId);
    const usable =
      existing && billingRecordMatchesKey(existing.stripeLivemode, config.secretKey)
        ? existing
        : null;
    if (!usable?.stripeCustomerId) {
      return NextResponse.json(
        {
          error: 'This workspace has no billing account yet. Choose a paid plan first.',
          code: 'no_billing_customer',
        },
        { status: 409, headers }
      );
    }
    const session = await createPortalSession(
      {
        customerId: usable.stripeCustomerId,
        origin: resolveAppOrigin(request.url, env),
      },
      config
    );
    return NextResponse.json({ url: session.url }, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    if (error instanceof StripeApiError) {
      logError('billing.portal_failed', error, {
        workspaceId: user.workspaceId,
        stripeStatus: error.status,
      });
      return NextResponse.json(
        { error: error.message, code: error.code ?? 'stripe_error' },
        { status: error.status === 503 ? 503 : 502, headers }
      );
    }
    logError('billing.portal_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not open the billing portal. Retry.', code: 'portal_failed' },
      { status: 503, headers }
    );
  }
}
