import { NextResponse } from 'next/server';
import { databaseKind, pingDatabase, sqliteStoreIsScratch } from '@/lib/forgepilot/db';
import { errorSummary, logError } from '@/lib/forgepilot/logger';
import { describeCronStatus, readCronStatus } from '@/lib/forgepilot/verify-cron-status';
import { DEFAULT_OLLAMA_CLOUD_MODEL, OLLAMA_CLOUD_HOST } from '@/lib/forgepilot/ollama-client';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * A missing OLLAMA_API_KEY does not stop the app, but every build then falls
 * back to the deterministic template tree. A Cloudflare build that no longer
 * carries the key used to show up only as a build note, so this endpoint
 * reports the key's presence before the first build runs.
 */
function modelGenerationStatus() {
  const key = (process.env.OLLAMA_API_KEY ?? '').trim();
  const configured = Boolean(key && key !== 'MY_OLLAMA_API_KEY');

  return {
    modelGeneration: {
      provider: 'ollama',
      endpoint: OLLAMA_CLOUD_HOST,
      defaultModel: DEFAULT_OLLAMA_CLOUD_MODEL,
      configured,
    },
    warnings: configured
      ? []
      : ['OLLAMA_API_KEY is not set, so builds fall back to the deterministic template tree.'],
  };
}

export async function GET() {
  const started = Date.now();
  const headers = { 'Cache-Control': 'no-store' };
  const database = await databaseKind();
  const databaseUrlConfigured = database === 'postgres';
  // null when the store is Postgres or unconfigured: only a file-backed store
  // can be a scratch SQLite file.
  const sqliteScratch = database === 'sqlite' ? sqliteStoreIsScratch() : null;
  const model = modelGenerationStatus();

  try {
    await pingDatabase();
    // When the Worker cron last asked GitHub for a run, so a stopped or skipped
    // cron shows here without opening GitHub.
    const verifyCron = describeCronStatus(await readCronStatus());
    // A broken sweep keeps a publish pending and nothing else notices, so the
    // count sits in the same output a reader already checks.
    const late = verifyCron.overduePreviews;
    const warnings = [
      ...model.warnings,
      ...(late > 0
        ? [
            `${late} publish${late === 1 ? '' : 'es'} waited too long for an outside check. The preview sweep may be broken.`,
          ]
        : []),
    ];
    return NextResponse.json(
      {
        status: 'ok',
        database,
        databaseUrlConfigured,
        sqliteScratch,
        verifyCron,
        ...model,
        warnings,
        latencyMs: Date.now() - started,
        uptimeSeconds: Math.round(process.uptime()),
        errors: errorSummary(),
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
        sqliteScratch,
        ...model,
        errors: errorSummary(),
      },
      { status: 503, headers }
    );
  }
}
