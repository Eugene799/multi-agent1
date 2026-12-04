import { NextResponse } from 'next/server';
import { databaseKind, pingDatabase, sqliteStoreIsScratch } from '@/lib/forgepilot/db';
import { errorSummary, logError } from '@/lib/forgepilot/logger';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const started = Date.now();
  const headers = { 'Cache-Control': 'no-store' };
  const database = await databaseKind();
  const databaseUrlConfigured = database === 'postgres';
  // null when the store is Postgres or unconfigured: only a file-backed store
  // can be a scratch SQLite file.
  const sqliteScratch = database === 'sqlite' ? sqliteStoreIsScratch() : null;

  try {
    await pingDatabase();
    return NextResponse.json(
      {
        status: 'ok',
        database,
        databaseUrlConfigured,
        sqliteScratch,
        latencyMs: Date.now() - started,
        uptimeSeconds: Math.round(process.uptime()),
        errors: errorSummary(),
      },
      { headers }
    );
  } catch (error) {
    logError('health.database_failed', error);
    return NextResponse.json(
      { status: 'degraded', database, databaseUrlConfigured, sqliteScratch, errors: errorSummary() },
      { status: 503, headers }
    );
  }
}
