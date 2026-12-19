// @ts-ignore `.open-next/worker.js` exists only after `bun run build`.
import worker from './.open-next/worker.js';
import { runScheduledVerifyDispatch } from './lib/forgepilot/verify-cron';
import {
  notifyOutsideCheckFailed,
  notifyOutsideCheckUnreadable,
  notifyOverduePreviews,
} from './lib/forgepilot/alerts-store';
import { findProjectsWithPendingRecord } from './lib/forgepilot/store';
import type { VerifyCronEnv } from './lib/forgepilot/verify-cron';
import { logError } from './lib/forgepilot/logger';
import {
  sweepOrphanPreviewData,
  type PreviewDataSweepEnv,
} from './lib/forgepilot/preview-data-sweep';
import {
  handleDmarcEmail,
  type DmarcEmailEnv,
  type DmarcEmailMessage,
} from './lib/forgepilot/dmarc-inbound';

/**
 * The entry point the deployment bundles. The generated OpenNext worker exports
 * only `fetch`, so this wrapper keeps that handler and adds the Cron Trigger
 * and Email Routing handlers. Cloudflare runs the cron on its own schedule,
 * which does not drop runs the way GitHub's scheduler does.
 */
const workerHandler = {
  fetch: worker.fetch,
  async scheduled(
    controller: { cron: string },
    env: VerifyCronEnv & PreviewDataSweepEnv
  ): Promise<void> {
    // The store is passed in, so the cron module itself stays free of the
    // database layer and its tests need no database.
    await runScheduledVerifyDispatch(
      env,
      controller.cron,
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

    // Missed preview deletes can leave a schema and role behind. The sweep
    // fails closed when it cannot prove a preview is gone, and its failure
    // must not stop the verify dispatch that already ran.
    try {
      await sweepOrphanPreviewData(env);
    } catch (error) {
      logError('preview_cleanup.failed', error, { cron: controller.cron });
    }
  },
  async email(message: DmarcEmailMessage, env: DmarcEmailEnv): Promise<void> {
    await handleDmarcEmail(message, env);
  },
};

export default workerHandler;
