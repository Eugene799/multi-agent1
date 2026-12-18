import { NextResponse } from 'next/server';

import { loadAccountEnvironment } from '@/lib/forgepilot/account-email';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import {
  ResendWebhookPayloadError,
  ResendWebhookVerificationError,
  handleResendWebhookEvent,
  resendWebhookConfig,
  verifyResendWebhook,
  type ResendWebhookEvent,
} from '@/lib/forgepilot/email-delivery';
import { logError, logWarn } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Where Resend delivers delivery, bounce and complaint events. A delivery is
 * accepted only when its Svix signature matches RESEND_WEBHOOK_SECRET.
 */
export async function POST(request: Request) {
  const config = resendWebhookConfig(await loadAccountEnvironment());
  if (!config.webhookSecret) {
    return NextResponse.json(
      {
        error: 'Set RESEND_WEBHOOK_SECRET as a Worker secret so deliveries can be checked.',
        code: 'resend_webhook_secret_missing',
      },
      { status: 503 }
    );
  }

  const payload = await request.text();
  let event: ResendWebhookEvent;
  try {
    event = verifyResendWebhook(payload, Object.fromEntries(request.headers), config.webhookSecret);
  } catch (error) {
    const badPayload = error instanceof ResendWebhookPayloadError;
    logWarn('email.webhook_rejected', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      {
        error: badPayload ? 'Webhook payload is invalid.' : 'Signature check failed.',
        code: badPayload ? 'resend_webhook_payload_invalid' : 'resend_webhook_signature_invalid',
      },
      { status: badPayload ? 400 : 401 }
    );
  }

  try {
    const result = await handleResendWebhookEvent(event);
    return NextResponse.json(
      {
        received: true,
        eventId: event.eventId,
        eventType: event.eventType,
        action: result.action,
        recipients: result.recipients,
        suppressed: result.suppressed,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    if (error instanceof ResendWebhookPayloadError) {
      logWarn('email.webhook_rejected', { reason: error.message });
      return NextResponse.json(
        { error: error.message, code: 'resend_webhook_payload_invalid' },
        { status: 400 }
      );
    }
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('email.webhook_failed', error, {
      eventId: event.eventId,
      eventType: event.eventType,
    });
    return NextResponse.json(
      { error: 'Could not store the webhook event. Resend will retry.', code: 'webhook_store_failed' },
      { status: 500 }
    );
  }
}
