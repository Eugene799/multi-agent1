import {
  CREDIT_PACK_IDS,
  CREDIT_PACKS,
  PAID_PLAN_IDS,
  PLANS,
} from '../lib/forgepilot/plans';
import {
  DEFAULT_BILLING_WEBHOOK_URL,
  runStripeSetup,
  type WorkerSecretTarget,
} from '../lib/forgepilot/stripe-setup';

/**
 * Prepares Stripe billing for ForgePilot and uploads the Worker secrets.
 *
 *   bun run billing:setup                 (test key: sk_test_...)
 *   bun run billing:setup -- --live       (live key: sk_live_..., real charges)
 *   bun run billing:setup -- --skip-worker-secrets
 *
 * Needs STRIPE_SECRET_KEY. CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are
 * also needed unless --skip-worker-secrets is passed. Bun loads .env.local.
 * The script never prints a key or the webhook signing secret.
 */

function clean(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (!value || /^MY_/i.test(value) || /^your[-_ ]/i.test(value) || /^placeholder/i.test(value)) {
    return '';
  }
  return value;
}

function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0) {
    const next = args[index + 1];
    return next && !next.startsWith('--') ? next : undefined;
  }
  const prefixed = args.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : undefined;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const secretKey = clean(process.env.STRIPE_SECRET_KEY);
  if (!secretKey) {
    console.error(
      'STRIPE_SECRET_KEY is not set. Add your Stripe secret key (sk_live_... or sk_test_...) as a project secret or in .env.local, then run this script again.'
    );
    return 1;
  }
  const live = /^(sk|rk)_live_/.test(secretKey);
  if (live && !args.includes('--live')) {
    console.error(
      'This is a LIVE Stripe key and real cards will be charged. Run again with --live to confirm: bun run billing:setup -- --live'
    );
    return 1;
  }
  const webhookUrl =
    flagValue(args, '--webhook-url') ||
    clean(process.env.BILLING_WEBHOOK_URL) ||
    DEFAULT_BILLING_WEBHOOK_URL;
  const workerName =
    flagValue(args, '--worker') ||
    clean(process.env.CLOUDFLARE_WORKER_NAME) ||
    'multi-agent1';
  const skipWorkerSecrets = args.includes('--skip-worker-secrets');
  const accountId =
    clean(process.env.CLOUDFLARE_ACCOUNT_ID) || clean(process.env.CF_ACCOUNT_ID);
  const apiToken =
    clean(process.env.CLOUDFLARE_API_TOKEN) || clean(process.env.CF_API_TOKEN);

  let worker: WorkerSecretTarget | null = null;
  if (!skipWorkerSecrets) {
    if (!accountId || !apiToken) {
      console.error(
        'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are needed to upload the Worker secrets. Set both, or pass --skip-worker-secrets to skip that step.'
      );
      return 1;
    }
    worker = { accountId, apiToken, workerName };
  }

  console.log(`Setting up Stripe billing in ${live ? 'LIVE' : 'test'} mode.`);
  console.log(`Webhook URL: ${webhookUrl}`);
  if (worker) console.log(`Worker secrets will be uploaded to Worker: ${worker.workerName}`);
  try {
    const summary = await runStripeSetup({
      secretKey,
      webhookUrl,
      worker,
      allowLive: live && args.includes('--live'),
      log: (line) => console.log(`- ${line}`),
    });
    console.log('');
    console.log('Stripe billing setup complete.');
    for (const planId of PAID_PLAN_IDS) {
      console.log(
        `${PLANS[planId].name} price: ${summary.plans[planId].priceId} ($${PLANS[planId].priceMonthlyUsd} / month USD, ${PLANS[planId].creditsPerMonth} credits)`
      );
    }
    for (const packId of CREDIT_PACK_IDS) {
      console.log(
        `${CREDIT_PACKS[packId].name} pack price: ${summary.creditPacks[packId].priceId} ($${CREDIT_PACKS[packId].priceUsd} one time USD)`
      );
    }
    console.log(
      `Webhook endpoint: ${summary.webhook.endpointId} (${summary.webhook.events.join(', ')})`
    );
    console.log(
      `Customer Portal configuration: ${summary.portal.configurationId} (card update, plan switching, cancel)`
    );
    if (!live) {
      console.log(
        'Test mode: checkout and plan changes work only in local development. The live site will not open Checkout or activate paid plans with a test key.'
      );
    }
    if (summary.uploadedSecrets.length > 0) {
      console.log(`Uploaded Worker secrets: ${summary.uploadedSecrets.join(', ')}.`);
      console.log(
        'Billing is ready. Open Settings > Account as a workspace owner and choose a plan to test a purchase.'
      );
    } else {
      console.log(
        `Worker secrets not uploaded. Set these on Worker ${workerName}: ${summary.skippedSecrets.join(', ')}.`
      );
      console.log(
        'Copy the new webhook signing secret from the Stripe Dashboard under the webhook endpoint above. Stripe cannot verify deliveries until STRIPE_WEBHOOK_SECRET on the Worker matches that endpoint.'
      );
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Stripe billing setup failed.');
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Stripe billing setup failed.');
    process.exitCode = 1;
  });
