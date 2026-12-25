import { setRuntimeDatabaseUrl } from './db';
import { MAX_DMARC_MESSAGE_BYTES } from './dmarc';
import { ingestDmarcEmail } from './dmarc-store';
import { logError, logInfo, logWarn } from './logger';

export const DMARC_INBOX_ADDRESS = 'dmarc@network-x-ai.win';
export const DMARC_FORWARD_ADDRESS = 'mcmillianeugene30@gmail.com';

export interface DmarcEmailEnv {
  DATABASE_URL?: string;
  DMARC_FORWARD_TO?: string;
}

export interface DmarcEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize?: number;
  readonly canBeForwarded?: boolean;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
}

/**
 * Email Worker handler for dmarc@network-x-ai.win. It saves any DMARC XML
 * reports in the message, then forwards the original email to the verified
 * Gmail address so the current inbox flow still works. A parse or database
 * error never blocks the forward.
 */
export async function handleDmarcEmail(
  message: DmarcEmailMessage,
  env: DmarcEmailEnv
): Promise<void> {
  if (env.DATABASE_URL) setRuntimeDatabaseUrl(env.DATABASE_URL);
  const to = (message.to ?? '').trim().toLowerCase();
  const from = message.headers.get('from') ?? message.from ?? '';
  const subject = message.headers.get('subject') ?? '';
  const messageId = message.headers.get('message-id');
  let raw: ArrayBuffer | null = null;

  if (to === DMARC_INBOX_ADDRESS) {
    const size = message.rawSize;
    if (typeof size === 'number' && size > MAX_DMARC_MESSAGE_BYTES) {
      logWarn('dmarc.email_too_large', { size, limit: MAX_DMARC_MESSAGE_BYTES });
    } else {
      try {
        raw = await new Response(message.raw).arrayBuffer();
      } catch (error) {
        logError('dmarc.email_read_failed', error, { subject });
      }
    }

    if (raw) {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const result = await ingestDmarcEmail(new Uint8Array(raw), {
            source: 'email',
            subject,
            fromAddress: from,
            messageId,
            receivedAt: new Date().toISOString(),
          });
          logInfo('dmarc.email_ingested', {
            subject,
            attempt,
            total: result.total,
            stored: result.stored,
            duplicates: result.duplicates,
            ignored: result.ignored,
            errors: result.errors.length,
          });
          break;
        } catch (error) {
          if (attempt < 3) {
            logWarn('dmarc.email_ingest_retry', { subject, attempt });
          } else {
            logError('dmarc.email_ingest_failed', error, { subject });
          }
        }
      }
    }
  }

  const forwardTo = (env.DMARC_FORWARD_TO ?? '').trim() || DMARC_FORWARD_ADDRESS;
  if (message.canBeForwarded === false) {
    logWarn('dmarc.email_forward_unavailable', { subject });
    return;
  }
  try {
    await message.forward(forwardTo);
  } catch (error) {
    logError('dmarc.email_forward_failed', error, { subject });
  }
}
