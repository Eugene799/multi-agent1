// @ts-ignore `.open-next/worker.js` exists only after `bun run build`.
import worker from './.open-next/worker.js';
import { runScheduledVerifyDispatch } from './lib/forgepilot/verify-cron';
import { findProjectsWithPendingRecord } from './lib/forgepilot/store';
import type { VerifyCronEnv } from './lib/forgepilot/verify-cron';

/**
 * The entry point the deployment bundles. The generated OpenNext worker exports
 * only `fetch`, so this wrapper keeps that handler and adds the Cron Trigger
 * handler. Cloudflare runs the cron on its own schedule, which does not drop
 * runs the way GitHub's scheduler does.
 */
export default {
  fetch: worker.fetch,
  async scheduled(controller: { cron: string }, env: VerifyCronEnv): Promise<void> {
    // The store is passed in, so the cron module itself stays free of the
    // database layer and its tests need no database.
    await runScheduledVerifyDispatch(env, controller.cron, undefined, findProjectsWithPendingRecord);
  },
};
