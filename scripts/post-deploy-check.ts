/**
 * Read-only post-deploy check for the production Worker.
 *
 * It sends only GET requests:
 *   - GET <app-url>/api/health must answer HTTP 200 with status "ok" and no warnings.
 *   - The newest Worker version must be the one served at 100% by the newest deployment.
 *   - DATABASE_URL, OLLAMA_API_KEY and FORGEPILOT_VERIFY_TOKEN must stay secret bindings.
 *   - STRIPE_PUBLISHABLE_KEY must still be a plain_text binding, and its value must match
 *     vars.STRIPE_PUBLISHABLE_KEY in wrangler.jsonc.
 *
 * Usage:
 *   bun scripts/post-deploy-check.ts [base-url] [--worker <name>]
 *   bun run deploy:check
 *
 * Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (Bun loads .env.local).
 * The base URL defaults to FORGEPILOT_BASE_URL, then vars.APP_URL in
 * wrangler.jsonc, then https://network-x-ai.win; pass [base-url] to check
 * another origin. The Worker name defaults to CLOUDFLARE_WORKER_NAME, then the
 * platform Worker; pass --worker <name> to check another Worker. It reads the
 * local wrangler.jsonc file and never prints a token or a binding value.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CloudflareApiError } from '../lib/forgepilot/cloudflare-errors';
import {
  CLOUDFLARE_API_BASE,
  CLOUDFLARE_WORKER_NAME,
  resolveCloudflareCredentials,
} from '../lib/forgepilot/deploy-credentials';
import {
  defaultBaseUrlFromWrangler,
  describeWorkerReadError,
  evaluatePostDeployChecks,
  formatPostDeployReport,
  parsePostDeployArgs,
  type FetchOutcome,
  type HealthResponse,
} from '../lib/forgepilot/post-deploy-check';

const DEFAULT_APP_URL = 'https://network-x-ai.win';
const WRANGLER_CONFIG_PATH = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
const TIMEOUT_MS = 20_000;
type CloudflareEndpoint = 'versions' | 'deployments' | 'settings';

async function readHealth(baseUrl: string): Promise<FetchOutcome<HealthResponse>> {
  const url = `${baseUrl}/api/health`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    const body: unknown = await response.json().catch(() => null);
    return { ok: true, data: { status: response.status, body } };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, detail: `GET ${url} failed: ${reason}` };
  }
}

async function readCloudflare(
  accountId: string,
  token: string,
  workerName: string,
  endpoint: CloudflareEndpoint
): Promise<FetchOutcome<unknown>> {
  const url =
    `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(accountId)}` +
    `/workers/scripts/${encodeURIComponent(workerName)}/${endpoint}`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    const body = (await response.json().catch(() => null)) as {
      success?: unknown;
      result?: unknown;
      errors?: CloudflareApiError[];
    } | null;
    if (!response.ok || body?.success !== true) {
      const errors = Array.isArray(body?.errors) ? body.errors : undefined;
      return {
        ok: false,
        detail: `Cloudflare GET ${endpoint} failed: ${describeWorkerReadError(
          errors,
          response.status
        )}`,
      };
    }
    return { ok: true, data: body.result };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, detail: `Cloudflare GET ${endpoint} failed: ${reason}` };
  }
}

function readWranglerConfig(): FetchOutcome<string> {
  try {
    return { ok: true, data: readFileSync(WRANGLER_CONFIG_PATH, 'utf8') };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return {
      ok: false,
      detail: `Could not read wrangler.jsonc at ${WRANGLER_CONFIG_PATH}: ${reason}`,
    };
  }
}

async function main(): Promise<void> {
  const wranglerConfig = readWranglerConfig();
  const parsed = parsePostDeployArgs(process.argv.slice(2), process.env, {
    baseUrl: defaultBaseUrlFromWrangler(wranglerConfig, DEFAULT_APP_URL),
    workerName: CLOUDFLARE_WORKER_NAME,
  });
  if (!parsed.ok) {
    console.error(`Post-deploy check: ${parsed.error}`);
    process.exitCode = 1;
    return;
  }
  const { baseUrl, workerName } = parsed.args;

  const cloudflare = resolveCloudflareCredentials();
  const health = await readHealth(baseUrl);

  let versions: FetchOutcome<unknown>;
  let deployments: FetchOutcome<unknown>;
  let settings: FetchOutcome<unknown>;
  if (!cloudflare.configured || !cloudflare.accountId) {
    const detail =
      'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required to read the Worker versions, deployments and settings.';
    versions = { ok: false, detail };
    deployments = { ok: false, detail };
    settings = { ok: false, detail };
  } else {
    [versions, deployments, settings] = await Promise.all([
      readCloudflare(cloudflare.accountId, cloudflare.token, workerName, 'versions'),
      readCloudflare(cloudflare.accountId, cloudflare.token, workerName, 'deployments'),
      readCloudflare(cloudflare.accountId, cloudflare.token, workerName, 'settings'),
    ]);
  }

  const report = evaluatePostDeployChecks({
    workerName,
    health,
    versions,
    deployments,
    settings,
    wranglerConfig,
  });
  console.log(formatPostDeployReport(report));

  if (!report.ok) {
    if (!cloudflare.configured || !cloudflare.accountId) {
      console.error('Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to run the Worker checks.');
    }
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(
    `Post-deploy check failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
});
