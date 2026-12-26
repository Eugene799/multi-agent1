import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  loadBillingConfig,
  resolveBillingOrigin,
} from '@/lib/forgepilot/billing';
import {
  describeBillingHealth,
  runBillingHealthCheck,
} from '@/lib/forgepilot/billing-health';
import {
  hasProcessedBillingEvent,
  readBillingHealthStatus,
  recordBillingHealthStatus,
} from '@/lib/forgepilot/billing-health-status';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { isPlatformAdminEmail } from '@/lib/forgepilot/platform-admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The last live billing result and its health summary. No Stripe key, price,
 * portal, endpoint, session or event ID is stored or returned here.
 */
export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to open the admin dashboard.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (!user.isAdmin || !isPlatformAdminEmail(user.email)) {
    return NextResponse.json(
      {
        error: 'This account cannot open the platform admin dashboard.',
        code: 'forbidden',
      },
      { status: 403, headers }
    );
  }
  try {
    const { config } = await loadBillingConfig();
    const result = await readBillingHealthStatus();
    const health = describeBillingHealth(config, result);
    return NextResponse.json({ result, health }, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('admin.billing_health_read_failed', error);
    return NextResponse.json(
      { error: 'Could not read the billing health result. Retry.', code: 'billing_health_read_failed' },
      { status: 503, headers }
    );
  }
}

/**
 * Runs the live billing check now. It creates and expires one unpaid Checkout
 * session for the Basic price and never makes a charge.
 */
export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to open the admin dashboard.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  if (!user.isAdmin || !isPlatformAdminEmail(user.email)) {
    return NextResponse.json(
      {
        error: 'This account cannot open the platform admin dashboard.',
        code: 'forbidden',
      },
      { status: 403, headers }
    );
  }
  try {
    const { config, env } = await loadBillingConfig();
    const origin = resolveBillingOrigin(request, env, config);
    const result = await runBillingHealthCheck(
      { config, origin },
      { readProcessedEvent: hasProcessedBillingEvent }
    );
    await recordBillingHealthStatus(result);
    const health = describeBillingHealth(config, result);
    return NextResponse.json({ result, health }, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('admin.billing_health_run_failed', error, { email: user.email });
    return NextResponse.json(
      { error: 'Could not run the live billing check. Retry.', code: 'billing_health_run_failed' },
      { status: 503, headers }
    );
  }
}
