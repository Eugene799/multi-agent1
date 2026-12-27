import {
  describeCloudflareError,
  type CloudflareApiError,
} from './cloudflare-errors';

/**
 * Pure rules for the read-only post-deploy check. The CLI in
 * scripts/post-deploy-check.ts fetches the data and prints these results.
 */

export type PostDeployCheckId = 'health' | 'worker-version' | 'stripe-publishable-key';

export interface PostDeployCheck {
  id: PostDeployCheckId;
  name: string;
  ok: boolean;
  detail: string;
}

/** A read result from the script: the data, or why the read failed. */
export type FetchOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; detail: string };

export interface HealthResponse {
  status: number;
  body: unknown;
}

export interface PostDeployInput {
  workerName: string;
  health: FetchOutcome<HealthResponse>;
  versions: FetchOutcome<unknown>;
  deployments: FetchOutcome<unknown>;
  settings: FetchOutcome<unknown>;
}

export interface PostDeployReport {
  ok: boolean;
  checks: PostDeployCheck[];
}

export const POST_DEPLOY_CHECK_NAMES: Record<PostDeployCheckId, string> = {
  health: '/api/health is ok',
  'worker-version': 'Latest Worker version is active',
  'stripe-publishable-key': 'STRIPE_PUBLISHABLE_KEY is a plain variable',
};

export const STRIPE_PUBLISHABLE_KEY_NAME = 'STRIPE_PUBLISHABLE_KEY';

export interface PostDeployArgs {
  baseUrl: string;
  workerName: string;
}

export type PostDeployArgsResult =
  | { ok: true; args: PostDeployArgs }
  | { ok: false; error: string };

const USAGE = 'Usage: bun scripts/post-deploy-check.ts [base-url] [--worker <name>]';

function trimmed(value: string | undefined): string {
  return (value ?? '').trim();
}

/**
 * Reads the CLI arguments and environment overrides. Unknown options, missing
 * option values and extra arguments are errors, so a malformed command cannot
 * quietly check the default Worker instead.
 */
export function parsePostDeployArgs(
  argv: string[],
  env: Record<string, string | undefined>,
  defaults: PostDeployArgs
): PostDeployArgsResult {
  let baseUrl = trimmed(env.FORGEPILOT_BASE_URL) || defaults.baseUrl;
  let workerName = trimmed(env.CLOUDFLARE_WORKER_NAME) || defaults.workerName;
  let hasBaseArg = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index].trim();
    if (arg === '--worker') {
      const value = trimmed(argv[index + 1]);
      if (!value || value.startsWith('-')) {
        return { ok: false, error: `--worker needs a Worker name. ${USAGE}` };
      }
      workerName = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `Unknown option "${arg}". ${USAGE}` };
    }
    if (hasBaseArg) {
      return { ok: false, error: `Unexpected argument "${arg}". ${USAGE}` };
    }
    baseUrl = arg;
    hasBaseArg = true;
  }

  if (!workerName || workerName.startsWith('-')) {
    return { ok: false, error: 'The Worker name is empty.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, error: `"${baseUrl}" is not a valid http(s) base URL.` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `"${baseUrl}" is not a valid http(s) base URL.` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'The base URL must not have a query string or hash.' };
  }

  return { ok: true, args: { baseUrl: baseUrl.replace(/\/+$/, ''), workerName } };
}

/**
 * Worker reads answer error 10007 when the Worker name does not exist.
 * describeCloudflareError maps 10007 to a workers.dev subdomain hint that does
 * not apply to this read, so keep the API message and name the next step.
 */
export function describeWorkerReadError(
  errors: CloudflareApiError[] | undefined,
  status: number
): string {
  const first = errors?.[0];
  if (
    first?.code === 10007 &&
    typeof first.message === 'string' &&
    /worker.*not exist/i.test(first.message)
  ) {
    return `${first.message.trim()} Check the Worker name and deploy the Worker first.`;
  }
  return describeCloudflareError(errors, status);
}

function check(
  id: PostDeployCheckId,
  ok: boolean,
  detail: string
): PostDeployCheck {
  return { id, name: POST_DEPLOY_CHECK_NAMES[id], ok, detail };
}

function pass(id: PostDeployCheckId, detail: string): PostDeployCheck {
  return check(id, true, detail);
}

function fail(id: PostDeployCheckId, detail: string): PostDeployCheck {
  return check(id, false, detail);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function versionLabel(id: string, number?: number): string {
  return number === undefined ? `version ${id}` : `version #${number} (${id})`;
}

function warningLabel(count: number): string {
  return `${count} warning${count === 1 ? '' : 's'}`;
}

/**
 * GET /api/health must answer HTTP 200 with status "ok" and an empty warning
 * list. A warning means part of the deployment is not healthy even when the
 * endpoint still reports status "ok" (for example, a missing model key).
 */
export function checkHealthResponse(status: number, body: unknown): PostDeployCheck {
  const payload = record(body);
  const reported = typeof payload?.status === 'string' ? payload.status : null;
  const warnings = Array.isArray(payload?.warnings)
    ? payload.warnings.filter(
        (warning): warning is string => typeof warning === 'string' && warning.trim() !== ''
      )
    : [];
  const database = typeof payload?.database === 'string' ? payload.database : null;

  if (status !== 200) {
    const parts = [`HTTP ${status}`];
    if (reported) parts.push(`status "${reported}"`);
    if (warnings.length > 0) parts.push(warningLabel(warnings.length));
    return fail('health', `GET /api/health returned ${parts.join(', ')}.`);
  }
  if (!payload) {
    return fail(
      'health',
      'GET /api/health returned HTTP 200, but its body is not a JSON object.'
    );
  }
  if (reported !== 'ok') {
    return fail(
      'health',
      `GET /api/health returned HTTP 200 with status ${
        reported ? `"${reported}"` : 'missing'
      }.`
    );
  }
  if (warnings.length > 0) {
    const first = warnings[0].length > 160 ? `${warnings[0].slice(0, 157)}...` : warnings[0];
    return fail(
      'health',
      `GET /api/health returned HTTP 200 with status "ok", but reported ${warningLabel(
        warnings.length
      )}: ${first}`
    );
  }

  const extras = [database ? `database: ${database}` : null, 'warnings: 0']
    .filter((part): part is string => Boolean(part))
    .join(', ');
  return pass('health', `GET /api/health returned HTTP 200 with status "ok" (${extras}).`);
}

/**
 * The newest uploaded Worker version must be the only version the newest
 * deployment serves at 100%. An upload that was never deployed, a rollback or
 * a split traffic deployment all fail this check.
 */
export function checkLatestWorkerVersion(
  versionsResult: unknown,
  deploymentsResult: unknown,
  workerName = 'the Worker'
): PostDeployCheck {
  const versionsRecord = record(versionsResult);
  const rawVersions = Array.isArray(versionsResult)
    ? versionsResult
    : Array.isArray(versionsRecord?.items)
      ? versionsRecord.items
      : [];
  const versions = rawVersions
    .map((item) => record(item))
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item.id === 'string' && item.id.trim() !== '')
    )
    .map((item) => ({
      id: item.id as string,
      ...(typeof item.number === 'number' && Number.isFinite(item.number)
        ? { number: item.number }
        : {}),
    }));

  if (versions.length === 0) {
    return fail('worker-version', `Cloudflare returned no versions for Worker ${workerName}.`);
  }

  // The newest version has the highest number. If the API sends no numbers,
  // it lists the newest version first, so keep the first item.
  let latest = versions[0];
  for (const version of versions) {
    if (
      version.number !== undefined &&
      (latest.number === undefined || version.number > latest.number)
    ) {
      latest = version;
    }
  }

  const deploymentsRecord = record(deploymentsResult);
  const rawDeployments = Array.isArray(deploymentsResult)
    ? deploymentsResult
    : Array.isArray(deploymentsRecord?.deployments)
      ? deploymentsRecord.deployments
      : [];
  const deployments = rawDeployments
    .map((item) => record(item))
    .filter((item): item is Record<string, unknown> => Boolean(item));

  if (deployments.length === 0) {
    return fail('worker-version', `Cloudflare returned no deployments for Worker ${workerName}.`);
  }

  // Pick the newest deployment by its timestamp. If no timestamp is usable,
  // the first item stays selected because Cloudflare lists newest first.
  const timeOf = (deployment: Record<string, unknown>): number => {
    const created = typeof deployment.created_on === 'string' ? Date.parse(deployment.created_on) : NaN;
    return Number.isFinite(created) ? created : -Infinity;
  };
  let deployment = deployments[0];
  for (const candidate of deployments) {
    if (timeOf(candidate) > timeOf(deployment)) deployment = candidate;
  }

  const shares = (Array.isArray(deployment.versions) ? deployment.versions : [])
    .map((item) => record(item))
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(
          item &&
            typeof item.version_id === 'string' &&
            item.version_id.trim() !== '' &&
            typeof item.percentage === 'number' &&
            Number.isFinite(item.percentage)
        )
    )
    .map((item) => ({
      versionId: item.version_id as string,
      percentage: item.percentage as number,
    }));
  const active = shares.filter((share) => share.percentage > 0);
  const createdAt =
    typeof deployment.created_on === 'string' && Number.isFinite(Date.parse(deployment.created_on))
      ? deployment.created_on
      : null;
  const deployedAt = createdAt ? ` (created ${createdAt})` : '';

  if (active.length === 0) {
    return fail(
      'worker-version',
      `The latest deployment for Worker ${workerName} has no active version.`
    );
  }

  const full = active.filter((share) => share.percentage === 100);
  if (active.length !== 1 || full.length !== 1) {
    const list = active
      .map((share) => `${versionLabel(share.versionId)} at ${share.percentage}%`)
      .join(', ');
    return fail(
      'worker-version',
      `The latest deployment for Worker ${workerName}${deployedAt} is not 100% on one version (${list}).`
    );
  }

  const activeId = full[0].versionId;
  if (activeId !== latest.id) {
    const activeVersion = versions.find((version) => version.id === activeId);
    return fail(
      'worker-version',
      `The latest version of Worker ${workerName} is ${versionLabel(
        latest.id,
        latest.number
      )}, but the latest deployment${deployedAt} serves ${versionLabel(
        activeId,
        activeVersion?.number
      )} at 100%.`
    );
  }

  return pass(
    'worker-version',
    `Worker ${workerName} ${versionLabel(
      latest.id,
      latest.number
    )} is active at 100% in the latest deployment${deployedAt}.`
  );
}

/**
 * STRIPE_PUBLISHABLE_KEY must exist as a plain Worker variable: binding type
 * "plain_text" with a non-empty value. A missing binding or a "secret_text"
 * binding fails, because Stripe's publishable key is designed to be public and
 * must come from wrangler.jsonc vars.
 */
export function checkStripePublishableKeyBinding(
  settingsResult: unknown,
  workerName = 'the Worker'
): PostDeployCheck {
  const settings = record(settingsResult);
  const bindings = Array.isArray(settings?.bindings) ? settings.bindings : [];
  const matches = bindings
    .map((item) => record(item))
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && item.name === STRIPE_PUBLISHABLE_KEY_NAME)
    );

  if (matches.length === 0) {
    return fail(
      'stripe-publishable-key',
      `Worker ${workerName} has no ${STRIPE_PUBLISHABLE_KEY_NAME} binding. Keep it in wrangler.jsonc vars and deploy again.`
    );
  }
  if (matches.length > 1) {
    return fail(
      'stripe-publishable-key',
      `Worker ${workerName} has ${matches.length} ${STRIPE_PUBLISHABLE_KEY_NAME} bindings; keep exactly one plain variable.`
    );
  }

  const binding = matches[0];
  const type = typeof binding.type === 'string' ? binding.type : 'unknown';
  if (type !== 'plain_text') {
    const kind =
      type === 'secret_text' ? 'a secret binding (secret_text)' : `a ${type} binding`;
    return fail(
      'stripe-publishable-key',
      `${STRIPE_PUBLISHABLE_KEY_NAME} on Worker ${workerName} is ${kind}, not a plain variable (plain_text). Keep its value in wrangler.jsonc vars and deploy again.`
    );
  }

  const text = typeof binding.text === 'string' ? binding.text : '';
  if (text.trim() === '') {
    return fail(
      'stripe-publishable-key',
      `${STRIPE_PUBLISHABLE_KEY_NAME} on Worker ${workerName} is a plain variable, but its value is empty.`
    );
  }

  return pass(
    'stripe-publishable-key',
    `${STRIPE_PUBLISHABLE_KEY_NAME} on Worker ${workerName} is a plain variable (plain_text, ${text.length} characters).`
  );
}

/** Runs all three read-only checks and reports whether every one passed. */
export function evaluatePostDeployChecks(input: PostDeployInput): PostDeployReport {
  const health = input.health.ok
    ? checkHealthResponse(input.health.data.status, input.health.data.body)
    : fail('health', input.health.detail);

  const workerVersion = !input.versions.ok
    ? fail('worker-version', input.versions.detail)
    : !input.deployments.ok
      ? fail('worker-version', input.deployments.detail)
      : checkLatestWorkerVersion(
          input.versions.data,
          input.deployments.data,
          input.workerName
        );

  const stripePublishableKey = input.settings.ok
    ? checkStripePublishableKeyBinding(input.settings.data, input.workerName)
    : fail('stripe-publishable-key', input.settings.detail);

  const checks = [health, workerVersion, stripePublishableKey];
  return { ok: checks.every((entry) => entry.ok), checks };
}

/** One PASS or FAIL line per check, in the same style as scripts/live-smoke.ts. */
export function formatPostDeployReport(report: PostDeployReport): string {
  return report.checks
    .map((entry) => `${entry.ok ? 'PASS' : 'FAIL'} ${entry.name} — ${entry.detail}`)
    .join('\n');
}
