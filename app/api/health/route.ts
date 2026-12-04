import { NextResponse } from 'next/server';
import { databaseKind, getDatabaseUrl, pingDatabase } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const started = Date.now();
  const headers = { 'Cache-Control': 'no-store' };
  const databaseUrlConfigured = Boolean(await getDatabaseUrl());
  const database = await databaseKind();

  try {
    await pingDatabase();
    return NextResponse.json(
      {
        status: 'ok',
        database,
        databaseUrlConfigured,
        latencyMs: Date.now() - started,
        uptimeSeconds: Math.round(process.uptime()),
      },
      { headers }
    );
  } catch (error) {
    logError('health.database_failed', error);
    return NextResponse.json(
      {
        status: 'degraded',
        database,
        databaseUrlConfigured,
        diagnostic: databaseUrlConfigured ? 'database_connection_failed' : 'database_url_missing',
        guidance: databaseUrlConfigured
          ? 'Check the Supabase database connection settings and network access.'
          : 'Configure DATABASE_URL for this deployment.',
      },
      { status: 503, headers }
    );
  }
}
