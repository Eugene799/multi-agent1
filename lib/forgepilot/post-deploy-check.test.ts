import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkCriticalSecrets,
  checkHealthResponse,
  checkLatestWorkerVersion,
  checkStripePublishableKeyBinding,
  checkStripePublishableKeyMatchesConfig,
  defaultBaseUrlFromWrangler,
  describeWorkerReadError,
  evaluatePostDeployChecks,
  expectedStripePublishableKey,
  formatPostDeployReport,
  parsePostDeployArgs,
  POST_DEPLOY_CHECK_NAMES,
  STRIPE_PUBLISHABLE_KEY_NAME,
  type PostDeployInput,
} from './post-deploy-check';

const NEW_VERSION = '45409950-7bf1-4557-88f9-3292ec655c9e';
const OLD_VERSION = '5bc4371a-eda2-4f2f-acfe-fe07c0c909f7';
const PUBLISHABLE_KEY = 'pk_live_testvalueonlynotarealkey000000000000000000000000000000000000000000000000';
const WRANGLER_CONFIG = `{
  // Plain Worker variables.
  "name": "multi-agent1",
  "vars": {
    "APP_URL": "https://network-x-ai.win", // keep URLs intact
    "STRIPE_PUBLISHABLE_KEY": "${PUBLISHABLE_KEY}",
  },
}`;
const HEALTH_OK = { status: 'ok', database: 'postgres', warnings: [] };
const VERSIONS = { items: [{ id: NEW_VERSION, number: 416 }, { id: OLD_VERSION, number: 415 }] };
const DEPLOYMENTS = {
  deployments: [
    {
      id: 'dep-new',
      created_on: '2026-12-27T02:03:07.126041Z',
      versions: [{ version_id: NEW_VERSION, percentage: 100 }],
    },
    {
      id: 'dep-old',
      created_on: '2026-12-27T01:56:00.920933Z',
      versions: [{ version_id: OLD_VERSION, percentage: 100 }],
    },
  ],
};
const SETTINGS = {
  bindings: [
    { name: 'APP_URL', type: 'plain_text', text: 'https://network-x-ai.win' },
    { name: 'DATABASE_URL', type: 'secret_text' },
    { name: 'OLLAMA_API_KEY', type: 'secret_text' },
    { name: 'FORGEPILOT_VERIFY_TOKEN', type: 'secret_text' },
    { name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'plain_text', text: PUBLISHABLE_KEY },
  ],
};

function passingInput(overrides: Partial<PostDeployInput> = {}): PostDeployInput {
  return {
    workerName: 'multi-agent1',
    health: { ok: true, data: { status: 200, body: HEALTH_OK } },
    versions: { ok: true, data: VERSIONS },
    deployments: { ok: true, data: DEPLOYMENTS },
    settings: { ok: true, data: SETTINGS },
    wranglerConfig: { ok: true, data: WRANGLER_CONFIG },
    ...overrides,
  };
}

test('post-deploy check passes when health is ok, the newest version is active and the Stripe key is a plain variable', () => {
  const report = evaluatePostDeployChecks(passingInput());

  assert.equal(report.ok, true);
  assert.deepEqual(
    report.checks.map((check) => check.name),
    [
      POST_DEPLOY_CHECK_NAMES.health,
      POST_DEPLOY_CHECK_NAMES['worker-version'],
      POST_DEPLOY_CHECK_NAMES['critical-secrets'],
      POST_DEPLOY_CHECK_NAMES['stripe-publishable-key'],
      POST_DEPLOY_CHECK_NAMES['stripe-publishable-key-source'],
    ]
  );
  assert.equal(report.checks.every((check) => check.ok), true);

  const output = formatPostDeployReport(report);
  assert.equal(output.split('\n').length, 5);
  assert.equal(output.includes('\nFAIL '), false);
  assert.equal(output.includes('PASS /api/health is ok'), true);
  assert.equal(output.includes('PASS Latest Worker version is active'), true);
  assert.equal(output.includes('PASS Critical secrets are secret bindings'), true);
  assert.equal(output.includes('PASS STRIPE_PUBLISHABLE_KEY is a plain variable'), true);
  assert.equal(output.includes('PASS STRIPE_PUBLISHABLE_KEY matches wrangler.jsonc'), true);
  assert.equal(output.includes(NEW_VERSION), true);
  assert.equal(output.includes('100%'), true);
  assert.equal(
    output.includes(PUBLISHABLE_KEY),
    false,
    'the report must not print the binding value'
  );
});

test('health check accepts only HTTP 200 with status ok and no warnings', () => {
  assert.equal(checkHealthResponse(200, HEALTH_OK).ok, true);

  const degraded = checkHealthResponse(503, { status: 'degraded', warnings: ['database down'] });
  assert.equal(degraded.ok, false);
  assert.match(degraded.detail, /HTTP 503/);
  assert.match(degraded.detail, /degraded/);

  const wrongStatus = checkHealthResponse(200, { status: 'error' });
  assert.equal(wrongStatus.ok, false);
  assert.match(wrongStatus.detail, /status "error"/);

  const noStatus = checkHealthResponse(200, {});
  assert.equal(noStatus.ok, false);
  assert.match(noStatus.detail, /status missing/);

  const nonJson = checkHealthResponse(200, null);
  assert.equal(nonJson.ok, false);
  assert.match(nonJson.detail, /not a JSON object/);

  const withWarning = checkHealthResponse(200, {
    status: 'ok',
    database: 'postgres',
    warnings: ['OLLAMA_API_KEY is not set, so builds fall back to the deterministic template tree.'],
  });
  assert.equal(withWarning.ok, false);
  assert.match(withWarning.detail, /1 warning/);
  assert.match(withWarning.detail, /OLLAMA_API_KEY/);

  const truncated = checkHealthResponse(200, {
    status: 'ok',
    warnings: ['x'.repeat(200)],
  });
  assert.equal(truncated.ok, false);
  assert.equal(truncated.detail.includes('x'.repeat(161)), false);
  assert.match(truncated.detail, /\.\.\.$/);
});

test('latest version check fails when a newer version is uploaded but not active', () => {
  const newerVersion = '99999999-9999-4999-8999-999999999999';
  const result = checkLatestWorkerVersion(
    {
      items: [
        { id: newerVersion, number: 417 },
        { id: NEW_VERSION, number: 416 },
      ],
    },
    DEPLOYMENTS,
    'multi-agent1'
  );
  assert.equal(result.ok, false);
  assert.match(result.detail, new RegExp(newerVersion));
  assert.match(result.detail, /417/);
  assert.match(result.detail, new RegExp(NEW_VERSION));
  assert.match(result.detail, /at 100%/);
});

test('latest version check fails when the newest deployment splits traffic or serves no version', () => {
  const split = checkLatestWorkerVersion(
    VERSIONS,
    {
      deployments: [
        {
          created_on: '2026-12-27T02:03:07.126041Z',
          versions: [
            { version_id: NEW_VERSION, percentage: 50 },
            { version_id: OLD_VERSION, percentage: 50 },
          ],
        },
      ],
    },
    'multi-agent1'
  );
  assert.equal(split.ok, false);
  assert.match(split.detail, /not 100% on one version/);

  const empty = checkLatestWorkerVersion(
    VERSIONS,
    { deployments: [{ created_on: '2026-12-27T02:03:07.126041Z', versions: [] }] },
    'multi-agent1'
  );
  assert.equal(empty.ok, false);
  assert.match(empty.detail, /no active version/);
});

test('latest version check picks the highest version number and newest deployment regardless of list order', () => {
  const result = checkLatestWorkerVersion(
    { items: [{ id: OLD_VERSION, number: 415 }, { id: NEW_VERSION, number: 416 }] },
    {
      deployments: [
        {
          created_on: '2026-12-27T01:56:00.920933Z',
          versions: [{ version_id: OLD_VERSION, percentage: 100 }],
        },
        {
          created_on: '2026-12-27T02:03:07.126041Z',
          versions: [{ version_id: NEW_VERSION, percentage: 100 }],
        },
      ],
    },
    'multi-agent1'
  );
  assert.equal(result.ok, true);
  assert.match(result.detail, /version #416/);
});

test('latest version check handles missing or failed Cloudflare data', () => {
  assert.equal(checkLatestWorkerVersion({ items: [] }, DEPLOYMENTS, 'multi-agent1').ok, false);
  assert.equal(checkLatestWorkerVersion(VERSIONS, { deployments: [] }, 'multi-agent1').ok, false);
  assert.match(
    checkLatestWorkerVersion({ items: [] }, DEPLOYMENTS, 'multi-agent1').detail,
    /no versions for Worker multi-agent1/
  );
  assert.match(
    checkLatestWorkerVersion(VERSIONS, { deployments: [] }, 'multi-agent1').detail,
    /no deployments for Worker multi-agent1/
  );

  const report = evaluatePostDeployChecks(
    passingInput({
      versions: { ok: false, detail: 'Cloudflare GET versions failed: Authentication error' },
    })
  );
  assert.equal(report.ok, false);
  assert.equal(report.checks[0].ok, true, 'the other checks still run and report');
  assert.equal(report.checks[1].ok, false);
  assert.match(report.checks[1].detail, /Authentication error/);
  assert.equal(report.checks[2].ok, true);
});

test('Stripe check requires one non-empty plain_text binding', () => {
  const good = checkStripePublishableKeyBinding(SETTINGS, 'multi-agent1');
  assert.equal(good.ok, true);
  assert.match(good.detail, /plain_text/);
  assert.match(good.detail, new RegExp(`${PUBLISHABLE_KEY.length} characters`));
  assert.equal(good.detail.includes(PUBLISHABLE_KEY), false);

  const missing = checkStripePublishableKeyBinding(
    { bindings: [{ name: 'APP_URL', type: 'plain_text', text: 'https://network-x-ai.win' }] },
    'multi-agent1'
  );
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /no STRIPE_PUBLISHABLE_KEY binding/);

  const secret = checkStripePublishableKeyBinding(
    {
      bindings: [
        { name: 'APP_URL', type: 'plain_text', text: 'https://network-x-ai.win' },
        { name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'secret_text' },
      ],
    },
    'multi-agent1'
  );
  assert.equal(secret.ok, false);
  assert.match(secret.detail, /secret_text/);
  assert.match(secret.detail, /not a plain variable/);

  const empty = checkStripePublishableKeyBinding(
    { bindings: [{ name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'plain_text', text: '   ' }] },
    'multi-agent1'
  );
  assert.equal(empty.ok, false);
  assert.match(empty.detail, /value is empty/);

  const duplicate = checkStripePublishableKeyBinding(
    {
      bindings: [
        { name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'plain_text', text: PUBLISHABLE_KEY },
        { name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'plain_text', text: PUBLISHABLE_KEY },
      ],
    },
    'multi-agent1'
  );
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.detail, /2 STRIPE_PUBLISHABLE_KEY bindings/);
});

test('evaluate reports each failed read without hiding the other checks', () => {
  const report = evaluatePostDeployChecks(
    passingInput({
      health: { ok: false, detail: 'GET https://network-x-ai.win/api/health failed: offline' },
      deployments: { ok: false, detail: 'Cloudflare GET deployments failed: HTTP 403' },
      settings: { ok: false, detail: 'Cloudflare GET settings failed: HTTP 403' },
    })
  );
  assert.equal(report.ok, false);
  assert.equal(report.checks.filter((check) => check.ok).length, 0);
  assert.match(report.checks[0].detail, /offline/);
  assert.match(report.checks[1].detail, /HTTP 403/);
  assert.match(report.checks[2].detail, /HTTP 403/);
  assert.match(report.checks[3].detail, /HTTP 403/);
  assert.match(report.checks[4].detail, /HTTP 403/);

  const output = formatPostDeployReport(report);
  assert.equal(output.split('\n').length, 5);
  assert.equal(output.split('\n').every((line) => line.startsWith('FAIL ')), true);
});

const ARG_DEFAULTS = { baseUrl: 'https://network-x-ai.win', workerName: 'multi-agent1' };

test('argument parsing takes environment defaults and positional or flag overrides', () => {
  assert.deepEqual(parsePostDeployArgs([], {}, ARG_DEFAULTS), {
    ok: true,
    args: ARG_DEFAULTS,
  });
  assert.deepEqual(
    parsePostDeployArgs(
      [],
      {
        FORGEPILOT_BASE_URL: ' https://staging.example.test/ ',
        CLOUDFLARE_WORKER_NAME: ' worker-b ',
      },
      ARG_DEFAULTS
    ),
    { ok: true, args: { baseUrl: 'https://staging.example.test', workerName: 'worker-b' } }
  );
  assert.deepEqual(
    parsePostDeployArgs(
      ['https://other.example.test/', '--worker', 'worker-c'],
      { FORGEPILOT_BASE_URL: 'https://staging.example.test' },
      ARG_DEFAULTS
    ),
    { ok: true, args: { baseUrl: 'https://other.example.test', workerName: 'worker-c' } }
  );
  assert.deepEqual(
    parsePostDeployArgs(['--worker', 'worker-d', 'http://localhost:8787'], {}, ARG_DEFAULTS),
    { ok: true, args: { baseUrl: 'http://localhost:8787', workerName: 'worker-d' } }
  );
});

test('argument parsing rejects missing values, unknown options, extra arguments and bad URLs', () => {
  for (const argv of [['--worker'], ['--worker', '--worker2'], ['--worker', ''], ['--worker', '-x']]) {
    const result = parsePostDeployArgs(argv, {}, ARG_DEFAULTS);
    assert.equal(result.ok, false, `argv ${JSON.stringify(argv)}`);
    if (!result.ok) assert.match(result.error, /--worker needs a Worker name/);
  }
  for (const argv of [['--base-url', 'https://example.test'], ['--wat'], ['--worker=worker-b']]) {
    const result = parsePostDeployArgs(argv, {}, ARG_DEFAULTS);
    assert.equal(result.ok, false, `argv ${JSON.stringify(argv)}`);
    if (!result.ok) assert.match(result.error, /Unknown option/);
  }
  const extra = parsePostDeployArgs(['https://a.test', 'https://b.test'], {}, ARG_DEFAULTS);
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.match(extra.error, /Unexpected argument/);

  for (const baseUrl of [
    'not a url',
    'ftp://example.test',
    'https://example.test/?x=1',
    'https://example.test/#x',
  ]) {
    const result = parsePostDeployArgs([baseUrl], {}, ARG_DEFAULTS);
    assert.equal(result.ok, false, baseUrl);
  }
  const emptyWorker = parsePostDeployArgs(
    [],
    { CLOUDFLARE_WORKER_NAME: '   ' },
    { ...ARG_DEFAULTS, workerName: '' }
  );
  assert.equal(emptyWorker.ok, false);
  if (!emptyWorker.ok) assert.match(emptyWorker.error, /Worker name is empty/);

  const badDefault = parsePostDeployArgs([], {}, { ...ARG_DEFAULTS, baseUrl: 'not a url' });
  assert.equal(badDefault.ok, false);
  if (!badDefault.ok) assert.match(badDefault.error, /not a valid http\(s\) base URL/);
});

test('Worker read errors keep the not-found message without the workers.dev hint', () => {
  const notFound = describeWorkerReadError(
    [{ code: 10007, message: 'This Worker does not exist on your account.' }],
    404
  );
  assert.match(notFound, /This Worker does not exist on your account\./);
  assert.match(notFound, /Check the Worker name/);
  assert.equal(notFound.includes('workers.dev subdomain'), false);

  const auth = describeWorkerReadError([{ code: 1000, message: 'Invalid API Token' }], 403);
  assert.match(auth, /Invalid API Token/);
  assert.match(auth, /Cloudflare did not accept this token/);

  assert.equal(describeWorkerReadError([], 403), 'HTTP 403');
  assert.equal(describeWorkerReadError(undefined, 502), 'HTTP 502');
});

test('critical secrets must stay secret_text bindings and values are never printed', () => {
  const good = checkCriticalSecrets(SETTINGS, 'multi-agent1');
  assert.equal(good.ok, true);
  assert.match(good.detail, /DATABASE_URL, OLLAMA_API_KEY, FORGEPILOT_VERIFY_TOKEN/);
  assert.match(good.detail, /secret_text/);

  const missing = checkCriticalSecrets(
    { bindings: SETTINGS.bindings.filter((binding) => binding.name !== 'OLLAMA_API_KEY') },
    'multi-agent1'
  );
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /OLLAMA_API_KEY is missing/);
  assert.equal(missing.detail.includes('DATABASE_URL is missing'), false);

  const leakedDsn = 'postgres://user:secret-pass@db.example.test/app';
  const plain = checkCriticalSecrets(
    {
      bindings: SETTINGS.bindings.map((binding) =>
        binding.name === 'DATABASE_URL'
          ? { name: 'DATABASE_URL', type: 'plain_text', text: leakedDsn }
          : binding
      ),
    },
    'multi-agent1'
  );
  assert.equal(plain.ok, false);
  assert.match(plain.detail, /DATABASE_URL is a plain variable \(plain_text\), not a secret binding/);
  assert.equal(plain.detail.includes(leakedDsn), false);
  assert.equal(plain.detail.includes('secret-pass'), false);

  const duplicate = checkCriticalSecrets(
    {
      bindings: [...SETTINGS.bindings, { name: 'OLLAMA_API_KEY', type: 'secret_text' }],
    },
    'multi-agent1'
  );
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.detail, /OLLAMA_API_KEY has 2 bindings/);
});

test('wrangler.jsonc parsing accepts comments and trailing commas and reads the Stripe key', () => {
  assert.deepEqual(expectedStripePublishableKey(WRANGLER_CONFIG), {
    ok: true,
    data: PUBLISHABLE_KEY,
  });
  assert.deepEqual(
    expectedStripePublishableKey(`{
      /* block comment */
      "vars": {
        "STRIPE_PUBLISHABLE_KEY": "pk_test_block" // line comment
      }
    }`),
    { ok: true, data: 'pk_test_block' }
  );

  const invalid = expectedStripePublishableKey('{ not json');
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.detail, /not valid JSON/);

  const noVars = expectedStripePublishableKey('{ "name": "multi-agent1" }');
  assert.equal(noVars.ok, false);
  if (!noVars.ok) assert.match(noVars.detail, /no vars object/);

  const noKey = expectedStripePublishableKey(
    '{ "vars": { "APP_URL": "https://network-x-ai.win" } }'
  );
  assert.equal(noKey.ok, false);
  if (!noKey.ok) assert.match(noKey.detail, /no STRIPE_PUBLISHABLE_KEY string in vars/);

  const nonString = expectedStripePublishableKey(
    '{ "vars": { "STRIPE_PUBLISHABLE_KEY": 123 } }'
  );
  assert.equal(nonString.ok, false);

  const arrayRoot = expectedStripePublishableKey('[]');
  assert.equal(arrayRoot.ok, false);
  if (!arrayRoot.ok) assert.match(arrayRoot.detail, /does not contain a JSON object/);
});

test('Stripe check requires the Worker value to match wrangler.jsonc', () => {
  const wranglerConfig = { ok: true as const, data: WRANGLER_CONFIG };

  const good = checkStripePublishableKeyMatchesConfig(SETTINGS, wranglerConfig, 'multi-agent1');
  assert.equal(good.ok, true);
  assert.match(good.detail, /matches vars\.STRIPE_PUBLISHABLE_KEY in wrangler\.jsonc/);
  assert.equal(good.detail.includes(PUBLISHABLE_KEY), false);

  const otherKey = 'pk_live_othervalue000000000000000000000000000000000000000000000000000000000000';
  const mismatch = checkStripePublishableKeyMatchesConfig(
    {
      bindings: [
        { name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'plain_text', text: otherKey },
      ],
    },
    wranglerConfig,
    'multi-agent1'
  );
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.detail, /does not match vars\.STRIPE_PUBLISHABLE_KEY/);
  assert.match(mismatch.detail, new RegExp(`${otherKey.length} characters`));
  assert.equal(mismatch.detail.includes(otherKey), false);
  assert.equal(mismatch.detail.includes(PUBLISHABLE_KEY), false);

  const secret = checkStripePublishableKeyMatchesConfig(
    { bindings: [{ name: STRIPE_PUBLISHABLE_KEY_NAME, type: 'secret_text' }] },
    wranglerConfig,
    'multi-agent1'
  );
  assert.equal(secret.ok, false);
  assert.match(secret.detail, /not a plain variable/);

  const missing = checkStripePublishableKeyMatchesConfig(
    { bindings: [] },
    wranglerConfig,
    'multi-agent1'
  );
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /no STRIPE_PUBLISHABLE_KEY binding/);

  const unreadable = checkStripePublishableKeyMatchesConfig(
    SETTINGS,
    { ok: false, detail: 'Could not read wrangler.jsonc at /repo/wrangler.jsonc: missing' },
    'multi-agent1'
  );
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.detail, /Could not read wrangler\.jsonc/);

  const badConfig = checkStripePublishableKeyMatchesConfig(
    SETTINGS,
    { ok: true, data: '{ not json' },
    'multi-agent1'
  );
  assert.equal(badConfig.ok, false);
  assert.match(badConfig.detail, /not valid JSON/);

  const noKeyConfig = checkStripePublishableKeyMatchesConfig(
    SETTINGS,
    { ok: true, data: '{ "vars": {} }' },
    'multi-agent1'
  );
  assert.equal(noKeyConfig.ok, false);
  assert.match(noKeyConfig.detail, /no STRIPE_PUBLISHABLE_KEY string in vars/);
});

test('default base URL follows APP_URL in wrangler.jsonc and falls back when missing or unreadable', () => {
  assert.equal(
    defaultBaseUrlFromWrangler({ ok: true, data: WRANGLER_CONFIG }, 'https://fallback.test'),
    'https://network-x-ai.win'
  );
  assert.equal(
    defaultBaseUrlFromWrangler(
      { ok: true, data: '{ "vars": { "APP_URL": "https://staging.example.test/", } }' },
      'https://fallback.test'
    ),
    'https://staging.example.test'
  );
  assert.equal(
    defaultBaseUrlFromWrangler({ ok: true, data: '{ "vars": {} }' }, 'https://fallback.test'),
    'https://fallback.test'
  );
  assert.equal(
    defaultBaseUrlFromWrangler({ ok: true, data: '{ not json' }, 'https://fallback.test'),
    'https://fallback.test'
  );
  assert.equal(
    defaultBaseUrlFromWrangler({ ok: false, detail: 'missing' }, 'https://fallback.test'),
    'https://fallback.test'
  );
});

test('evaluate reports a wrangler.jsonc read failure only on the config match check', () => {
  const report = evaluatePostDeployChecks(
    passingInput({
      wranglerConfig: {
        ok: false,
        detail: 'Could not read wrangler.jsonc at /repo/wrangler.jsonc: missing',
      },
    })
  );
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.checks.map((check) => check.ok),
    [true, true, true, true, false]
  );
  assert.match(report.checks[4].detail, /Could not read wrangler\.jsonc/);
});
