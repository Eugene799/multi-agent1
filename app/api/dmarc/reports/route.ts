import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { listDmarcReports } from '@/lib/forgepilot/dmarc-store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view DMARC reports.', code: 'unauthenticated' },
      { status: 401 }
    );
  }

  try {
    const payload = await listDmarcReports();
    return NextResponse.json(payload, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('dmarc.list_failed', error);
    return NextResponse.json(
      { error: 'Could not load DMARC reports right now.', code: 'dmarc_list_failed' },
      { status: 500 }
    );
  }
}
