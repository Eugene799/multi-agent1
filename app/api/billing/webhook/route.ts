import { NextResponse } from 'next/server';

import {
  StripeWebhookError,
  handleStripeEvent,
  loadBillingConfig,
  verifyStripeWebhook,
  type StripeEvent,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError, logWarn } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Where Stripe delivers subscription events. A delivery is accepted only when
 * its Stripe-Signature header matches STRIPE_WEBHOOK_SECRET. Subscribe this
 * endpoint to checkout.session.completed, customer.subscription.created,
 * customer.subscription.updated and customer.subscription.deleted.
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const { config } = await loadBillingConfig();
  if (!config.webhookSecret) {
    return NextResponse.json(
      {
        error: 'Set STRIPE_WEBHOOK_SECRET as a Worker secret so billing events can be checked.',
        code: 'billing_webhook_secret_missing',
      },
      { status: 503, headers }
    );
  }

  const payload = await request.text();
  let event: StripeEvent;
  try {
    event = verifyStripeWebhook(
      payload,
      request.headers.get('stripe-signature'),
      config.webhookSecret
    );
  } catch (error) {
    if (error instanceof StripeWebhookError) {
      logWarn('billing.webhook_rejected', { reason: error.message });
      return NextResponse.json(
        {
          error: error.message,
          code:
            error.status === 400
              ? 'billing_webhook_payload_invalid'
              : 'billing_webhook_signature_invalid',
        },
        { status: error.status, headers }
      );
    }
    throw error;
  }

  try {
    const result = await handleStripeEvent(event, config);
    return NextResponse.json(
      {
        received: true,
        eventId: event.id,
        eventType: event.type,
        ...result,
      },
      { headers }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('billing.webhook_failed', error, {
      eventId: event.id,
      eventType: event.type,
    });
    return NextResponse.json(
      {
        error: 'Could not process the billing event. Stripe will retry.',
        code: 'billing_webhook_failed',
      },
      { status: 500, headers }
    );
  }
}
