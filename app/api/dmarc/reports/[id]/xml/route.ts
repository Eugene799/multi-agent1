import { NextResponse } from 'next/server';

import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  isDatabaseNotConfigured,
} from '@/lib/forgepilot/db';
import { getDmarcRawXml } from '@/lib/forgepilot/dmarc-store';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Returns the original XML for one stored report. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to download DMARC reports.', code: 'unauthenticated' },
      { status: 401 }
    );
  }

  const { id } = await context.params;
  if (!/^dmarc_[a-f0-9]{32}$/.test(id)) {
    return NextResponse.json({ error: 'No such report.', code: 'not_found' }, { status: 404 });
  }

  try {
    const xml = await getDmarcRawXml(id);
    if (!xml) {
      return NextResponse.json({ error: 'No such report.', code: 'not_found' }, { status: 404 });
    }
    return new NextResponse(xml, {
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${id}.xml"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503 }
      );
    }
    logError('dmarc.xml_failed', error, { id });
    return NextResponse.json(
      { error: 'Could not load the DMARC report.', code: 'dmarc_download_failed' },
      { status: 500 }
    );
  }
}
