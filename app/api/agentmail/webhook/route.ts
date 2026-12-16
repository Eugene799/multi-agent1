import { NextResponse } from 'next/server';

import {
  agentMailConfig,
  handleAgentMailEvent,
  verifyAgentMailWebhook,
  type AgentMailEvent,
} from '@/lib/forgepilot/agentmail';
import { logWarn } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Where AgentMail delivers its events. A delivery is only accepted when its
 * Svix signature matches AGENTMAIL_WEBHOOK_SECRET, so a stranger who finds this
 * URL cannot make the agent answer.
 */
export async function POST(request: Request) {
  const config = agentMailConfig();
  if (!config.webhookSecret) {
    return NextResponse.json(
      {
        error:
          'Set AGENTMAIL_WEBHOOK_SECRET as a Worker secret so deliveries can be checked.',
        code: 'agentmail_webhook_secret_missing',
      },
      { status: 503 }
    );
  }

  const payload = await request.text();
  let event: AgentMailEvent;
  try {
    event = verifyAgentMailWebhook(payload, Object.fromEntries(request.headers), config.webhookSecret);
  } catch (error) {
    logWarn('agentmail.webhook_rejected', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Signature check failed.', code: 'agentmail_signature_invalid' },
      { status: 401 }
    );
  }

  const result = await handleAgentMailEvent(event, config);
  return NextResponse.json(
    {
      received: true,
      eventId: event.eventId ?? null,
      action: result.outcome,
      ...(result.reason ? { reason: result.reason } : {}),
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
