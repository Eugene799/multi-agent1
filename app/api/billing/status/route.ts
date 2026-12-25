import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  billingStatus,
  loadBillingConfig,
  testBillingBlockedForRequest,
} from '@/lib/forgepilot/billing';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { isWorkspacePlatformAdmin } from '@/lib/forgepilot/platform-admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** The signed-in workspace's plan, limits and billing state. */
export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Not signed in.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  try {
    const { config, env } = await loadBillingConfig();
    const complimentary = await isWorkspacePlatformAdmin(user.workspaceId, env);
    const status = await billingStatus(user.workspaceId, config, {
      testModeBlocked: testBillingBlockedForRequest(config, request.url),
      complimentary,
    });
    return NextResponse.json(status, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('billing.status_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not read the billing status. Retry.', code: 'billing_status_failed' },
      { status: 503, headers }
    );
  }
}
