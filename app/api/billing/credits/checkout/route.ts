import { NextResponse } from 'next/server';

import { resolveAppOrigin } from '@/lib/forgepilot/account-email';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  StripeApiError,
  TEST_MODE_LIVE_MESSAGE,
  billingRecordMatchesKey,
  createCreditPackCheckoutSession,
  getEffectivePlan,
  isTestStripeKey,
  loadBillingConfig,
  missingCreditPackSettings,
  readWorkspaceBilling,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { isCreditPackId } from '@/lib/forgepilot/plans';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Starts a one-time Stripe Checkout Session for a credit pack. */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to buy credits.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (user.role !== 'owner') {
    return NextResponse.json(
      { error: 'Only the workspace owner can buy credits.', code: 'forbidden' },
      { status: 403, headers }
    );
  }

  let body: { pack?: unknown };
  try {
    body = (await request.json()) as { pack?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400, headers }
    );
  }
  if (!isCreditPackId(body.pack)) {
    return NextResponse.json(
      { error: 'Choose a credit pack.', code: 'invalid_pack' },
      { status: 400, headers }
    );
  }
  const pack = body.pack;

  try {
    const { config, env } = await loadBillingConfig();
    if (testBillingBlockedForRequest(config, request.url)) {
      return NextResponse.json(
        { error: TEST_MODE_LIVE_MESSAGE, code: 'test_mode_blocked' },
        { status: 503, headers }
      );
    }
    const missing = missingCreditPackSettings(config, pack);
    if (missing.length > 0) {
      return NextResponse.json(
        {
          error: `Credit packs are not set up yet. Missing server settings: ${missing.join(', ')}.`,
          code: 'billing_not_configured',
          missing,
        },
        { status: 503, headers }
      );
    }

    const existing = await readWorkspaceBilling(user.workspaceId);
    if (existing?.stripeLivemode === true && isTestStripeKey(config.secretKey)) {
      return NextResponse.json(
        {
          error:
            'This workspace has a live Stripe subscription. Test-mode checkout cannot replace it.',
          code: 'live_subscription_exists',
        },
        { status: 409, headers }
      );
    }
    const plan = await getEffectivePlan(user.workspaceId, { config });
    if (plan === 'free') {
      return NextResponse.json(
        {
          error:
            'Choose a paid plan before buying a credit pack. Credit packs add credits to an active plan.',
          code: 'plan_required',
        },
        { status: 409, headers }
      );
    }
    const session = await createCreditPackCheckoutSession(
      {
        workspaceId: user.workspaceId,
        pack,
        userEmail: user.email,
        customerId:
          existing && billingRecordMatchesKey(existing.stripeLivemode, config.secretKey)
            ? existing.stripeCustomerId
            : null,
        origin: resolveAppOrigin(request.url, env),
      },
      config
    );
    return NextResponse.json({ url: session.url, sessionId: session.id }, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    if (error instanceof StripeApiError) {
      logError('billing.credit_pack_checkout_failed', error, {
        workspaceId: user.workspaceId,
        pack,
        stripeStatus: error.status,
      });
      return NextResponse.json(
        { error: error.message, code: error.code ?? 'stripe_error' },
        { status: error.status === 503 ? 503 : 502, headers }
      );
    }
    logError('billing.credit_pack_checkout_failed', error, {
      workspaceId: user.workspaceId,
      pack,
    });
    return NextResponse.json(
      { error: 'Could not start credit checkout. Retry.', code: 'checkout_failed' },
      { status: 503, headers }
    );
  }
}
