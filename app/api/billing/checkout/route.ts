import { NextResponse } from 'next/server';

import { resolveAppOrigin } from '@/lib/forgepilot/account-email';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  StripeApiError,
  createCheckoutSession,
  effectivePlanFor,
  loadBillingConfig,
  readWorkspaceBilling,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { isPaidPlanId } from '@/lib/forgepilot/plans';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Starts a Stripe Checkout Session for the Starter or Pro plan. */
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
      { error: 'Choose the Starter or Pro plan.', code: 'invalid_plan' },
      { status: 400, headers }
    );
  }
  const plan = body.plan;

  try {
    const { config, env } = await loadBillingConfig();
    const missing = config.missing.filter(
      (name) =>
        name === 'STRIPE_SECRET_KEY' ||
        name === 'STRIPE_WEBHOOK_SECRET' ||
        (plan === 'starter' && name === 'STRIPE_PRICE_STARTER') ||
        (plan === 'pro' && name === 'STRIPE_PRICE_PRO')
    );
    if (missing.length > 0) {
      return NextResponse.json(
        {
          error: `Paid plans are not set up yet. Missing server settings: ${missing.join(', ')}.`,
          code: 'billing_not_configured',
          missing,
        },
        { status: 503, headers }
      );
    }

    const existing = await readWorkspaceBilling(user.workspaceId);
    if (existing && effectivePlanFor(existing.plan, existing.status) !== 'free') {
      return NextResponse.json(
        {
          error:
            'This workspace already has a paid plan. Use Manage billing to change or cancel it.',
          code: 'subscription_exists',
        },
        { status: 409, headers }
      );
    }

    const session = await createCheckoutSession(
      {
        workspaceId: user.workspaceId,
        plan,
        userEmail: user.email,
        customerId: existing?.stripeCustomerId ?? null,
        origin: resolveAppOrigin(request.url, env),
      },
      config
    );
    return NextResponse.json(
      { url: session.url, sessionId: session.id },
      { headers }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    if (error instanceof StripeApiError) {
      logError('billing.checkout_failed', error, {
        workspaceId: user.workspaceId,
        plan,
        stripeStatus: error.status,
      });
      return NextResponse.json(
        { error: error.message, code: error.code ?? 'stripe_error' },
        { status: error.status === 503 ? 503 : 502, headers }
      );
    }
    logError('billing.checkout_failed', error, {
      workspaceId: user.workspaceId,
      plan,
    });
    return NextResponse.json(
      { error: 'Could not start checkout. Retry.', code: 'checkout_failed' },
      { status: 503, headers }
    );
  }
}
