import {
  notifyOutsideCheckFailed,
  notifyOutsideCheckUnreadable,
  notifyOverduePreviews,
} from './alerts-store';
import { setRuntimeDatabaseUrl } from './db';
import { logError } from './logger';
import {
  sweepOrphanPreviewData,
  type PreviewDataSweepEnv,
} from './preview-data-sweep';
import { findProjectsWithPendingRecord } from './store';
import { runUnverifiedAccountCleanup } from './unverified-account-cleanup';
import { runScheduledVerifyDispatch, type VerifyCronEnv } from './verify-cron';

export type ScheduledJobEnv = VerifyCronEnv & PreviewDataSweepEnv;

export interface ScheduledJobDeps {
  setDatabaseUrl?: (url: string | undefined) => void;
  runVerify?: (cron: string, env: ScheduledJobEnv) => Promise<unknown>;
  sweepPreviews?: (env: ScheduledJobEnv) => Promise<unknown>;
  cleanupAccounts?: () => Promise<unknown>;
}

function defaultRunVerify(cron: string, env: ScheduledJobEnv): Promise<unknown> {
  // The store is passed in, so the verify cron module stays free of the
  // database layer and its tests need no database.
  return runScheduledVerifyDispatch(
    env,
    cron,
    undefined,
    findProjectsWithPendingRecord,
    // A cron has no request, so the bindings are the only source here.
    (notices) =>
      notifyOverduePreviews(notices, Date.now(), {
        apiKey: env.RESEND_API_KEY,
        to: env.ALERT_EMAIL_TO,
        from: env.ALERT_EMAIL_FROM,
      }),
    // A broken outside check shows only on GitHub until this mail names it.
    // A read that gave no answer is mailed too, so a dead token speaks.
    (read) => {
      const mail = {
        apiKey: env.RESEND_API_KEY,
        to: env.ALERT_EMAIL_TO,
        from: env.ALERT_EMAIL_FROM,
      };
      return read.status
        ? notifyOutsideCheckFailed(read, Date.now(), mail)
        : notifyOutsideCheckUnreadable(read, Date.now(), mail);
    }
  );
}

/**
 * Runs the Worker's Cron Trigger jobs. Each job is isolated: one failure is
 * logged and never stops the jobs after it.
 */
export async function runScheduledJobs(
  controller: { cron: string },
  env: ScheduledJobEnv,
  deps: ScheduledJobDeps = {}
): Promise<void> {
  // A cron has no request, so the bindings are the only database source.
  (deps.setDatabaseUrl ?? setRuntimeDatabaseUrl)(env.DATABASE_URL);

  try {
    await (deps.runVerify ?? defaultRunVerify)(controller.cron, env);
  } catch (error) {
    logError('verify.cron_failed', error, { cron: controller.cron });
  }

  // Missed preview deletes can leave a schema and role behind. The sweep
  // fails closed when it cannot prove a preview is gone.
  try {
    await (deps.sweepPreviews ?? sweepOrphanPreviewData)(env);
  } catch (error) {
    logError('preview_cleanup.failed', error, { cron: controller.cron });
  }

  // Junk signups must not pile up.
  try {
    await (deps.cleanupAccounts ?? runUnverifiedAccountCleanup)();
  } catch (error) {
    logError('account.unverified_cleanup_cron_failed', error, {
      cron: controller.cron,
    });
  }
}
