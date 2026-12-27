import { NextResponse } from 'next/server';
import { accountMailConfig } from '@/lib/forgepilot/account-email';
import { ALERT_FROM_DEFAULT, alertConfig } from '@/lib/forgepilot/alerts';
import { loadBillingConfig } from '@/lib/forgepilot/billing';
import { describeBillingHealth } from '@/lib/forgepilot/billing-health';
import { readBillingHealthStatus } from '@/lib/forgepilot/billing-health-status';
import { databaseKind, pingDatabase, sqliteStoreIsScratch } from '@/lib/forgepilot/db';
import { errorSummary, logError, logWarn } from '@/lib/forgepilot/logger';
import { findDamagedChecks } from '@/lib/forgepilot/preview-checks';
import {
  describeUnverifiedAccountCleanupStatus,
  readUnverifiedAccountCleanupStatus,
  unverifiedAccountCleanupWarning,
} from '@/lib/forgepilot/unverified-account-cleanup-status';
import { describeCronStatus, readCronStatus } from '@/lib/forgepilot/verify-cron-status';
import { outsideCheckWarning, readOutsideCheck } from '@/lib/forgepilot/verify-run-status';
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
const SHARED_ACCOUNT_MAIL_WARNING = `Account mail uses the shared ${ALERT_FROM_DEFAULT} sender. Resend delivers it only to the account owner, so verify a domain and set ALERT_EMAIL_FROM before other users need verification or reset email.`;

function accountMailSenderWarning(): string | null {
  const config = accountMailConfig();
  if (!config.apiKey) return null;
  const sender = (config.from ?? ALERT_FROM_DEFAULT).toLowerCase();
  return sender.includes(ALERT_FROM_DEFAULT) ? SHARED_ACCOUNT_MAIL_WARNING : null;
}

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
    return (await findDamagedChecks()).length;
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
  const { config: billingConfig } = await loadBillingConfig();
  const mail = alertMailStatus();
  const accountMailWarning = accountMailSenderWarning();
  const alertMail = {
    configured: mail.configured,
    hasApiKey: mail.hasApiKey,
    hasRecipient: mail.hasRecipient,
    sender: mail.sender,
  };

  // The outside check is a network read, so it starts before the database work
  // and is collected at the end: health waits for the slower of the two, not
  // for the sum. The read never throws.
  const outsideRead = readOutsideCheck();

  try {
    await pingDatabase();
    // When the Worker cron last asked GitHub for a run, so a stopped or skipped
    // cron shows here without opening GitHub.
    const verifyCron = describeCronStatus(await readCronStatus());
    // The cleanup shares the verify cron. Its last run shows when the job
    // failed or stopped, without opening the Worker logs.
    const unverifiedAccountCleanup = describeUnverifiedAccountCleanupStatus(
      await readUnverifiedAccountCleanupStatus()
    );
    const cleanupWarning = unverifiedAccountCleanupWarning(unverifiedAccountCleanup);
    // A broken sweep keeps a publish pending and nothing else notices, so the
    // count sits in the same output a reader already checks.
    const late = verifyCron.overduePreviews;
    const damaged = await damagedPreviewChecks();
    const previewChecks = damaged === null ? null : { damaged };
    // The daily cron stores the last live billing result here. A non-Stripe
    // install with no stored result adds no warning, so older health checks
    // keep the same warning list.
    const billingHealth = describeBillingHealth(
      billingConfig,
      await readBillingHealthStatus()
    );
    // A failed outside check writes no result, and nothing else names it, so
    // the last run, its verdict and the reason for a missing answer sit in the
    // same output as the count.
    const outside = await outsideRead;
    const outsideWarning = outside.status ? outsideCheckWarning(outside.status) : null;
    const warnings = [
      ...model.warnings,
      ...(cleanupWarning ? [cleanupWarning] : []),
      ...(late > 0
        ? [
            `${late} publish${late === 1 ? '' : 'es'} waited too long for an outside check. The preview sweep may be broken.`,
          ]
        : []),
      ...(damaged !== null && damaged > 0 ? [damagedWarning(damaged)] : []),
      ...(outsideWarning ? [outsideWarning] : []),
      ...billingHealth.warnings,
      ...(mail.warning ? [mail.warning] : []),
      ...(accountMailWarning ? [accountMailWarning] : []),
    ];
    return NextResponse.json(
      {
        status: 'ok',
        database,
        databaseUrlConfigured,
        sqliteScratch,
        verifyCron,
        unverifiedAccountCleanup,
        previewChecks,
        billingHealth,
        outsideCheck: outside.status,
        outsideCheckReason: outside.reason,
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
        billingHealth: null,
        outsideCheck: null,
        outsideCheckReason: 'The database check failed, so this report leaves the outside check unread.',
        ...model,
        alertMail,
        errors: errorSummary(),
      },
      { status: 503, headers }
    );
  }
}
