import { Webhook } from 'svix';

import { all, transaction } from './db';
import { logInfo } from './logger';

/** Resend events that change an address's delivery state. */
export const RESEND_DELIVERY_EVENT_TYPES = [
  'email.delivered',
  'email.bounced',
  'email.complained',
] as const;

const SUPPORTED_EVENT_TYPES = new Set<string>(RESEND_DELIVERY_EVENT_TYPES);

export type EmailSuppressionReason = 'hard_bounce' | 'complaint';

export interface ResendWebhookConfig {
  webhookSecret?: string;
}

export interface ResendBounceDetails {
  type?: string;
  subType?: string;
  message?: string;
}

export interface ResendWebhookEvent {
  eventId: string;
  eventType: string;
  emailId?: string;
  recipients: string[];
  createdAt?: string;
  bounce?: ResendBounceDetails;
  rawPayload: string;
}

export interface ResendWebhookResult {
  action: 'processed' | 'ignored';
  recipients: number;
  suppressed: number;
}

export interface EmailSuppression {
  email: string;
  reason: EmailSuppressionReason;
  detail: string | null;
  createdAt: string;
}

export class ResendWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResendWebhookVerificationError';
  }
}

export class ResendWebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResendWebhookPayloadError';
  }
}

function clean(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (/^MY_/i.test(value) || /^your[-_ ]/i.test(value) || /^placeholder/i.test(value)) {
    return undefined;
  }
  return value;
}

export function resendWebhookConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): ResendWebhookConfig {
  return { webhookSecret: clean(env.RESEND_WEBHOOK_SECRET) };
}

export function normalizeRecipient(email: string): string {
  return email.trim().toLowerCase();
}

function headerText(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first && first.trim() ? first.trim() : undefined;
}

function text(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Checks the Svix signature Resend puts on every webhook delivery, then reads
 * the event. The raw body is required: parsing and re-encoding changes the
 * bytes and breaks the check.
 */
export function verifyResendWebhook(
  payload: string,
  headers: Record<string, string | string[] | undefined>,
  secret: string
): ResendWebhookEvent {
  const id = headerText(headers['svix-id']);
  const timestamp = headerText(headers['svix-timestamp']);
  const signature = headerText(headers['svix-signature']);
  if (!id || !timestamp || !signature) {
    throw new ResendWebhookVerificationError('The delivery is missing a svix signature header.');
  }

  try {
    new Webhook(secret).verify(payload, {
      'svix-id': id,
      'svix-timestamp': timestamp,
      'svix-signature': signature,
    });
  } catch {
    throw new ResendWebhookVerificationError('The webhook signature is invalid.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new ResendWebhookPayloadError('The webhook body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ResendWebhookPayloadError('The webhook body must be a JSON object.');
  }

  const top = parsed as Record<string, unknown>;
  const data =
    top.data && typeof top.data === 'object' && !Array.isArray(top.data)
      ? (top.data as Record<string, unknown>)
      : {};
  const rawRecipients = Array.isArray(data.to)
    ? data.to
    : typeof data.to === 'string'
      ? [data.to]
      : [];
  const recipients = [
    ...new Set(
      rawRecipients
        .filter((address): address is string => typeof address === 'string')
        .map(normalizeRecipient)
        .filter(Boolean)
    ),
  ];
  const rawBounce =
    data.bounce && typeof data.bounce === 'object' && !Array.isArray(data.bounce)
      ? (data.bounce as Record<string, unknown>)
      : {};
  const bounce = {
    type: text(rawBounce.type),
    subType: text(rawBounce.subType),
    message: text(rawBounce.message),
  };

  return {
    eventId: id,
    eventType: text(top.type) ?? 'unknown',
    emailId: text(data.email_id),
    recipients,
    createdAt: text(top.created_at) ?? text(data.created_at),
    bounce: bounce.type || bounce.subType || bounce.message ? bounce : undefined,
    rawPayload: payload,
  };
}

/**
 * Resend fires email.bounced for a permanent rejection. A bounce marked
 * Temporary must not block an address; an event with no type is permanent by
 * definition, so it does block.
 */
export function isHardBounce(
  event: Pick<ResendWebhookEvent, 'eventType' | 'bounce'>
): boolean {
  if (event.eventType !== 'email.bounced') return false;
  const type = event.bounce?.type?.trim().toLowerCase();
  return type !== 'temporary' && type !== 'transient';
}

/**
 * Stores one verified delivery event for each recipient. A hard bounce or a
 * spam complaint also adds the address to the suppression list. Repeated
 * deliveries are safe: the event key and the address both ignore duplicates.
 */
export async function handleResendWebhookEvent(
  event: ResendWebhookEvent,
  now: number = Date.now()
): Promise<ResendWebhookResult> {
  if (!SUPPORTED_EVENT_TYPES.has(event.eventType)) {
    logInfo('email.webhook_ignored', { eventId: event.eventId, eventType: event.eventType });
    return { action: 'ignored', recipients: 0, suppressed: 0 };
  }
  if (event.recipients.length === 0) {
    throw new ResendWebhookPayloadError('The event names no recipient.');
  }

  const hardBounce = isHardBounce(event);
  const reason: EmailSuppressionReason | null =
    event.eventType === 'email.complained'
      ? 'complaint'
      : hardBounce
        ? 'hard_bounce'
        : null;
  const receivedAt = new Date(now).toISOString();
  const detail =
    reason === 'hard_bounce'
      ? (event.bounce?.message ?? event.bounce?.subType ?? null)
      : null;

  await transaction(async (tx) => {
    for (const recipient of event.recipients) {
      await tx.run(
        `INSERT INTO email_delivery_events
           (event_id, event_type, email_id, recipient, resend_created_at, received_at,
            bounce_type, bounce_subtype, bounce_message, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (event_id, recipient) DO NOTHING`,
        [
          event.eventId,
          event.eventType,
          event.emailId ?? null,
          recipient,
          event.createdAt ?? null,
          receivedAt,
          event.bounce?.type ?? null,
          event.bounce?.subType ?? null,
          event.bounce?.message ?? null,
          event.rawPayload,
        ]
      );

      if (reason) {
        await tx.run(
          `INSERT INTO email_suppressions
             (email, reason, email_id, event_id, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (email) DO NOTHING`,
          [
            recipient,
            reason,
            event.emailId ?? null,
            event.eventId,
            detail,
            receivedAt,
          ]
        );
      }
    }
  });

  logInfo('email.webhook_processed', {
    eventId: event.eventId,
    eventType: event.eventType,
    emailId: event.emailId,
    recipients: event.recipients.length,
    suppressed: reason ? event.recipients.length : 0,
    reason,
  });

  return {
    action: 'processed',
    recipients: event.recipients.length,
    suppressed: reason ? event.recipients.length : 0,
  };
}

/** Returns the block on an address, or null when it can still receive mail. */
export async function emailSuppressionFor(email: string): Promise<EmailSuppression | null> {
  const normalized = normalizeRecipient(email);
  if (!normalized) return null;
  const rows = await all<{
    email: string;
    reason: string;
    detail: string | null;
    created_at: string;
  }>(
    'SELECT email, reason, detail, created_at FROM email_suppressions WHERE email = ?',
    [normalized]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    email: String(row.email),
    reason: row.reason === 'complaint' ? 'complaint' : 'hard_bounce',
    detail: row.detail === null || row.detail === undefined ? null : String(row.detail),
    createdAt: String(row.created_at),
  };
}

export async function isEmailSuppressed(email: string): Promise<boolean> {
  return (await emailSuppressionFor(email)) !== null;
}
