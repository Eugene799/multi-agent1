import { NextResponse } from 'next/server';
import { databaseKind, pingDatabase } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const started = Date.now();
  const headers = { 'Cache-Control': 'no-store' };

  try {
    await pingDatabase();
    return NextResponse.json(
      {
        status: 'ok',
        database: databaseKind(),
        latencyMs: Date.now() - started,
        uptimeSeconds: Math.round(process.uptime()),
      },
      { headers }
    );
  } catch (error) {
    logError('health.database_failed', error);
    return NextResponse.json(
      { status: 'degraded', database: databaseKind() },
      { status: 503, headers }
    );
  }
}
