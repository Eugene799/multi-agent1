import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { buildAdminOverview } from '@/lib/forgepilot/admin-overview';
import { isPlatformAdminEmail } from '@/lib/forgepilot/platform-admin';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Full platform overview for platform owner/operator accounts only. */
export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to open the admin dashboard.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  // Check the session flag and the allowlist again so a stale session cannot
  // reach the overview after an operator is removed from the allowlist.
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
    const overview = await buildAdminOverview(user.email);
    return NextResponse.json(overview, { headers });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('admin.overview_failed', error);
    return NextResponse.json(
      { error: 'Could not load the platform overview. Retry.', code: 'admin_overview_failed' },
      { status: 503, headers }
    );
  }
}
