import { AgentMailClient } from 'agentmail';
import { Webhook } from 'svix';

import { logError, logInfo, logWarn } from './logger';

/**
 * The agent's own mailbox. AgentMail gives the agent an address a person can
 * reply to, so an answer to a build mail comes back as mail and the app can act
 * on it. Every value comes from a secret or a variable; none is committed.
 */
export interface AgentMailConfig {
  apiKey?: string;
  inboxId?: string;
  webhookSecret?: string;
}

/** A stable client id makes inbox creation safe to retry without a second inbox. */
export const AGENTMAIL_INBOX_CLIENT_ID = 'forgepilot-agent-inbox-v1';
export const AGENTMAIL_DISPLAY_NAME = 'ForgePilot agent';

/**
 * A webhook must answer fast, and AgentMail retries a slow endpoint. One short
 * call is enough; a reply that misses is not worth a second attempt.
 */
export const AGENTMAIL_TIMEOUT_SECONDS = 4;

/** The text the agent sends back when a reply arrives in its inbox. */
export const AGENTMAIL_ACK_TEXT = [
  'Your message reached the agent inbox for ForgePilot.',
  '',
  'The agent read it. Open the app to change a build, a publish or an alert.',
].join('\n');

function value(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** Reads the three settings, and leaves any unset one undefined. */
export function agentMailConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): AgentMailConfig {
  return {
    apiKey: value(env.AGENTMAIL_API_KEY),
    inboxId: value(env.AGENTMAIL_INBOX_ID),
    webhookSecret: value(env.AGENTMAIL_WEBHOOK_SECRET),
  };
}

/**
 * Builds the SDK client. Without a key there is no mailbox, so this returns
 * null and every caller skips mail instead of failing.
 */
export function agentMailClient(
  config: AgentMailConfig = agentMailConfig(),
  fetchImpl: typeof fetch = fetch
): AgentMailClient | null {
  if (!config.apiKey) return null;
  return new AgentMailClient({
    apiKey: config.apiKey,
    fetch: fetchImpl,
    timeoutInSeconds: AGENTMAIL_TIMEOUT_SECONDS,
    maxRetries: 0,
  });
}

export type AgentMailOutcome = 'sent' | 'skipped' | 'failed';

export interface AgentMailResult {
  outcome: AgentMailOutcome;
  inboxId?: string;
  messageId?: string;
  reason?: string;
}

/** The SDK throws ApiError; its body carries the sentence a reader needs. */
function failureReason(error: unknown): string {
  const body = (error as { body?: { message?: unknown } }).body;
  if (body && typeof body.message === 'string' && body.message.trim()) {
    return body.message.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The inbox the agent sends from. A configured id wins. Without one the app
 * reuses the first inbox on the account, so a restart does not spend the free
 * plan's inbox allowance on a second address.
 */
export async function ensureAgentInbox(
  client: AgentMailClient,
  config: AgentMailConfig = agentMailConfig()
): Promise<string> {
  if (config.inboxId) return config.inboxId;

  const existing = await client.inboxes.list({ limit: 1 });
  if (existing.inboxes.length > 0) return existing.inboxes[0].inboxId;

  const created = await client.inboxes.create({
    displayName: AGENTMAIL_DISPLAY_NAME,
    clientId: AGENTMAIL_INBOX_CLIENT_ID,
  });
  return created.inboxId;
}

/** One outgoing mail from the agent's inbox. */
export interface AgentMailOutgoing {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * Sends one mail from the agent inbox. A missing key is not an error: the app
 * keeps working and says so in the log.
 */
export async function sendAgentMail(
  mail: AgentMailOutgoing,
  config: AgentMailConfig = agentMailConfig(),
  fetchImpl: typeof fetch = fetch
): Promise<AgentMailResult> {
  const client = agentMailClient(config, fetchImpl);
  if (!client) {
    const reason = 'AGENTMAIL_API_KEY is not set';
    logWarn('agentmail.skipped', { reason });
    return { outcome: 'skipped', reason };
  }

  try {
    const inboxId = await ensureAgentInbox(client, config);
    const sent = await client.inboxes.messages.send(inboxId, {
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    });
    logInfo('agentmail.sent', { inboxId, messageId: sent.messageId });
    return { outcome: 'sent', inboxId, messageId: sent.messageId };
  } catch (error) {
    logError('agentmail.send_failed', error, { to: mail.to });
    return { outcome: 'failed', reason: failureReason(error) };
  }
}

/** One reply in the thread of a message the agent received. */
export interface AgentMailReply {
  inboxId: string;
  messageId: string;
  text: string;
  html?: string;
}

/** Answers a message through the same inbox, so the thread stays together. */
export async function replyToAgentMail(
  reply: AgentMailReply,
  config: AgentMailConfig = agentMailConfig(),
  fetchImpl: typeof fetch = fetch
): Promise<AgentMailResult> {
  const client = agentMailClient(config, fetchImpl);
  if (!client) {
    const reason = 'AGENTMAIL_API_KEY is not set';
    logWarn('agentmail.reply_skipped', { reason });
    return { outcome: 'skipped', reason };
  }

  try {
    const sent = await client.inboxes.messages.reply(reply.inboxId, reply.messageId, {
      text: reply.text,
      html: reply.html,
    });
    logInfo('agentmail.replied', {
      inboxId: reply.inboxId,
      messageId: reply.messageId,
      replyId: sent.messageId,
    });
    return { outcome: 'sent', inboxId: reply.inboxId, messageId: sent.messageId };
  } catch (error) {
    logError('agentmail.reply_failed', error, { inboxId: reply.inboxId });
    return { outcome: 'failed', reason: failureReason(error) };
  }
}

/** The parts of a delivery this app reads. */
export interface AgentMailEvent {
  eventType: string;
  eventId?: string;
  inboxId?: string;
  messageId?: string;
  from: string[];
  subject?: string;
  text?: string;
}

function headerText(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first && first.trim() ? first.trim() : undefined;
}

/**
 * Checks the Svix signature AgentMail puts on every delivery, then reads the
 * event. The raw body is required: a parsed body changes the bytes and fails
 * the check. Throws when the signature or the body is wrong.
 */
export function verifyAgentMailWebhook(
  payload: string,
  headers: Record<string, string | string[] | undefined>,
  secret: string
): AgentMailEvent {
  const id = headerText(headers['svix-id']);
  const timestamp = headerText(headers['svix-timestamp']);
  const signature = headerText(headers['svix-signature']);
  if (!id || !timestamp || !signature) {
    throw new Error('The delivery is missing a svix signature header.');
  }

  new Webhook(secret).verify(payload, {
    'svix-id': id,
    'svix-timestamp': timestamp,
    'svix-signature': signature,
  });

  const parsed = JSON.parse(payload) as {
    event_type?: unknown;
    event_id?: unknown;
    message?: {
      inbox_id?: unknown;
      message_id?: unknown;
      from_?: unknown;
      subject?: unknown;
      text?: unknown;
    };
  };
  const message = parsed.message ?? {};
  const from = Array.isArray(message.from_)
    ? message.from_.filter((address): address is string => typeof address === 'string')
    : [];

  return {
    eventType: typeof parsed.event_type === 'string' ? parsed.event_type : 'unknown',
    eventId: typeof parsed.event_id === 'string' ? parsed.event_id : undefined,
    inboxId: typeof message.inbox_id === 'string' ? message.inbox_id : undefined,
    messageId: typeof message.message_id === 'string' ? message.message_id : undefined,
    from,
    subject: typeof message.subject === 'string' ? message.subject : undefined,
    text: typeof message.text === 'string' ? message.text : undefined,
  };
}

/**
 * Acts on a verified delivery. A reply that arrives in the agent inbox gets an
 * acknowledgement from the same inbox, so a person knows the agent saw it. Any
 * other event is logged and left alone.
 */
export async function handleAgentMailEvent(
  event: AgentMailEvent,
  config: AgentMailConfig = agentMailConfig(),
  fetchImpl: typeof fetch = fetch
): Promise<AgentMailResult> {
  if (event.eventType !== 'message.received') {
    logInfo('agentmail.event_ignored', { eventType: event.eventType, eventId: event.eventId });
    return { outcome: 'skipped', reason: `No action for ${event.eventType}.` };
  }
  if (!event.inboxId || !event.messageId) {
    const reason = 'The delivery names no inbox or message.';
    logWarn('agentmail.event_incomplete', { eventId: event.eventId, reason });
    return { outcome: 'skipped', reason };
  }

  logInfo('agentmail.message_received', {
    eventId: event.eventId,
    inboxId: event.inboxId,
    from: event.from,
    subject: event.subject,
  });

  return replyToAgentMail(
    { inboxId: event.inboxId, messageId: event.messageId, text: AGENTMAIL_ACK_TEXT },
    config,
    fetchImpl
  );
}
