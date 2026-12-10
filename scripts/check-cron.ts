/**
 * Reads /api/health and fails when the verify cron is stale, skipped, failed
 * or has never run. A scheduled GitHub workflow runs this, so the workflow
 * failure is the alert instead of someone opening the health URL.
 *
 *   bun scripts/check-cron.ts [base-url]
 *
 * The base URL defaults to FORGEPILOT_BASE_URL, then the production Worker.
 */
import {
  checkCronHealth,
  cronCheckMessage,
  describeCronStatus,
  type VerifyCronHealth,
} from '../lib/forgepilot/verify-cron-health';

const base =
  process.argv[2]?.trim() ||
  process.env.FORGEPILOT_BASE_URL?.trim() ||
  'https://multi-agent1.eugenemcmillian26.workers.dev';

const response = await fetch(`${base.replace(/\/$/, '')}/api/health`, {
  headers: { accept: 'application/json' },
  signal: AbortSignal.timeout(20_000),
});

if (!response.ok) {
  console.error(`cron check: /api/health answered ${response.status}, so the cron cannot be read.`);
  process.exitCode = 1;
} else {
  const body = (await response.json()) as { verifyCron?: VerifyCronHealth };
  // No field means the deployed Worker is older than this check: treat it as a
  // cron with no recorded run, never as healthy.
  const health = body.verifyCron ?? describeCronStatus(null);
  const check = checkCronHealth(health);
  const message = cronCheckMessage(health, check);

  if (check.ok) {
    console.log(message);
  } else {
    console.error(`::error::${message}`);
    process.exitCode = 1;
  }
}
