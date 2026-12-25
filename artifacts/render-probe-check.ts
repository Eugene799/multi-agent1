import { verifyRenderedPreview } from '../lib/forgepilot/preview-render';

const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !accountId) {
  console.log('no Cloudflare credentials in this environment; skipped');
  process.exit(0);
}

const url = 'https://multi-agent1-preview-proj-sla-portal.eugenemcmillian26.workers.dev';
const evidence = await verifyRenderedPreview(url, { token, accountId });
console.log(
  JSON.stringify({
    ran: evidence.ran,
    reason: evidence.reason,
    rootElements: evidence.rootElements,
    styleRules: evidence.rules,
    matchedRules: evidence.matchedRules,
    blanketRules: evidence.blanketRules,
  })
);
