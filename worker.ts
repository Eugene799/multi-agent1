// @ts-ignore `.open-next/worker.js` exists only after `bun run build`.
import worker from './.open-next/worker.js';
import {
  runScheduledJobs,
  type ScheduledJobEnv,
} from './lib/forgepilot/scheduled-jobs';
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
    env: ScheduledJobEnv
  ): Promise<void> {
    await runScheduledJobs(controller, env);
  },
  async email(message: DmarcEmailMessage, env: DmarcEmailEnv): Promise<void> {
    await handleDmarcEmail(message, env);
  },
};

export default workerHandler;
