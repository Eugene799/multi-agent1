import { NextResponse } from 'next/server';
import { ALERT_FROM_DEFAULT, alertConfig } from '@/lib/forgepilot/alerts';
import { databaseKind, pingDatabase, sqliteStoreIsScratch } from '@/lib/forgepilot/db';
import { errorSummary, logError, logWarn } from '@/lib/forgepilot/logger';
import { findDamagedChecks } from '@/lib/forgepilot/preview-checks';
import { readPlatformState } from '@/lib/forgepilot/store';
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

const ALERT_MAIL_WARNING =
  'RESEND_API_KEY or ALERT_EMAIL_TO is not set, so no alert mail is sent.';

/**
 * A missing mail key is silent by design: alerts only appear in the log. This
 * block makes the missing key visible without waiting for a failed build.
 */
function alertMailStatus() {
  const config = alertConfig();
  const configured = Boolean(config.apiKey && config.to);
  return {
    configured,
    hasApiKey: Boolean(config.apiKey),
    hasRecipient: Boolean(config.to),
    sender: config.from ?? ALERT_FROM_DEFAULT,
    warning: configured ? null : ALERT_MAIL_WARNING,
  };
}

/**
 * How many settled publishes no longer match the check that settled them. A
 * rebuild repairs them, so the count is the one number a reader needs.
 */
async function damagedPreviewChecks(): Promise<number | null> {
  try {
    const damaged = await findDamagedChecks(
      async (workspaceId) => (await readPlatformState(workspaceId)).projects
    );
    return damaged.length;
  } catch (error) {
    // A store without the kept-check table must not fail the whole report.
    logWarn('health.preview_checks_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function damagedWarning(count: number): string {
  return count === 1
    ? '1 publish no longer matches its kept check. Rebuild it from the app.'
    : `${count} publishes no longer match their kept checks. Rebuild them from the app.`;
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
  const mail = alertMailStatus();
  const alertMail = {
    configured: mail.configured,
    hasApiKey: mail.hasApiKey,
    hasRecipient: mail.hasRecipient,
    sender: mail.sender,
  };

  try {
    await pingDatabase();
    // When the Worker cron last asked GitHub for a run, so a stopped or skipped
    // cron shows here without opening GitHub.
    const verifyCron = describeCronStatus(await readCronStatus());
    // A broken sweep keeps a publish pending and nothing else notices, so the
    // count sits in the same output a reader already checks.
    const late = verifyCron.overduePreviews;
    const damaged = await damagedPreviewChecks();
    const previewChecks = damaged === null ? null : { damaged };
    const warnings = [
      ...model.warnings,
      ...(late > 0
        ? [
            `${late} publish${late === 1 ? '' : 'es'} waited too long for an outside check. The preview sweep may be broken.`,
          ]
        : []),
      ...(damaged !== null && damaged > 0 ? [damagedWarning(damaged)] : []),
      ...(mail.warning ? [mail.warning] : []),
    ];
    return NextResponse.json(
      {
        status: 'ok',
        database,
        databaseUrlConfigured,
        sqliteScratch,
        verifyCron,
        previewChecks,
        ...model,
        alertMail,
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
        alertMail,
        errors: errorSummary(),
      },
      { status: 503, headers }
    );
  }
}
