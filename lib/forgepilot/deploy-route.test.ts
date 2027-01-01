import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BuildProject, VerificationCheckResult } from './types';

let dbDir = '';
let cookie = '';
let ownerId = '';
let savedStripeKey: string | undefined;
let savedAdminEmails: string | undefined;
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
// The gate must close before credentials are consulted, so no cloud call is
// expected. Blank the tokens anyway to keep a regression from reaching the
// network when the gate unexpectedly opens.
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CF_API_TOKEN;
// A project setting can carry the real account id; the stubs set their own so a
// test can prove which calls were made.
delete process.env.CLOUDFLARE_ACCOUNT_ID;
// The route can ask GitHub for an outside verify run when a full-stack check is
// missing or a publish is pending; keep these tests off that network too.
delete process.env.GITHUB_ACTIONS_TOKEN;
// The status route checks the member's Composio connection when a server key is
// present; keep these tests off that network unless a test sets its own key.
delete process.env.COMPOSIO_API_KEY;

const postgresUrl = process.env.DATABASE_URL;

const { GET, POST } = await import('@/app/api/deploy/route');
const {
  LEGACY_WORKSPACE_ID,
  claimProjectDeploy,
  getProjectById,
  listAudit,
  releaseProjectDeployLease,
  writePlatformState,
} = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { isLoopbackUrl } = await import('./test-env');
const { run } = await import('./db');
const { previewWorkerName } = await import('./deploy-publish');
const { COMPOSIO_API_BASE } = await import('./composio');
const { resetCloudflareTokenCheckCacheForTests } = await import(
  './composio-cloudflare'
);
const { filesFingerprint } = await import('./sandbox-verify');
const { resetCloudflareTokenVerifyCacheForTests } = await import(
  './deploy-credentials'
);
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { approveClientReview, createClientReviewLink } = await import('./client-review');

const ACCOUNT_ID = 'acct-preview-test';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deployRequest(project: BuildProject): Request {
  return new Request('http://localhost/api/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify({ project, userAuthorized: true }),
  });
}

function statusRequest(sessionCookie: string | null = cookie): Request {
  return new Request('http://localhost/api/deploy', {
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

type CloudflareCall = { url: string; method: string };

// Standing in for Cloudflare keeps the publish path off the network and
// records every call, so a test can prove which requests were made.
async function withCloudflareStub(
  handler: (url: string, init?: RequestInit) => Response,
  run: () => Promise<Response>,
  env: { token?: string; accountId?: string } = {
    token: 'test-token',
    accountId: ACCOUNT_ID,
  }
): Promise<{ response: Response; calls: CloudflareCall[] }> {
  const original = globalThis.fetch;
  const calls: CloudflareCall[] = [];
  resetCloudflareTokenVerifyCacheForTests();
  resetCloudflareTokenCheckCacheForTests();
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    return handler(url, init);
  }) as typeof fetch;
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  if (env.token) process.env.CLOUDFLARE_API_TOKEN = env.token;
  if (env.accountId) process.env.CLOUDFLARE_ACCOUNT_ID = env.accountId;
  try {
    return { response: await run(), calls };
  } finally {
    globalThis.fetch = original;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CF_API_TOKEN;
  }
}

async function savePassingProject(
  projectId?: string,
  options: { approved?: boolean } = {}
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const passed = withFreshVerification(withCheckStatus(seed, 'passed'));
  // A distinct id gives a test its own publish lease and replay marker, so one
  // test's publish cannot replay into the next. It also keeps the old demo id
  // out of the legacy workspace, where writes are blocked.
  const resolvedId =
    projectId ?? `deploy-preview-test-${randomUUID().slice(0, 12)}`;
  const savedPassing = {
    ...passed,
    id: resolvedId,
    name: `${passed.name} ${resolvedId}`,
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [savedPassing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  if (options.approved !== false) await approveProject(savedPassing);
  return savedPassing;
}

/** Records an approved review link for a build the test already saved. */
async function approveProject(
  project: BuildProject,
  workspaceId = LEGACY_WORKSPACE_ID,
  createdBy = ownerId
): Promise<void> {
  const { token } = await createClientReviewLink({
    workspaceId,
    projectId: project.id,
    project,
    createdBy,
  });
  await approveClientReview(token, { reviewerName: 'Client Reviewer' });
}

function withCheckStatus(
  project: BuildProject,
  status: VerificationCheckResult['status']
): BuildProject {
  return {
    ...project,
    checks: project.checks.map((check) => ({ ...check, status })),
  };
}

/** Gives tests a sandbox run whose full-stack check matches the build files. */
function withFreshVerification(project: BuildProject): BuildProject {
  const rows = project.checks.map((check) =>
    check.id === 'api-endpoint-checks' || check.id === 'database-schema-checks'
      ? {
          ...check,
          status: 'passed' as const,
          durationMs: 20,
          details: 'Full-stack check passed against Postgres.',
        }
      : { ...check }
  );
  return {
    ...project,
    checks: rows,
    sandboxVerification: {
      ranAt: new Date(0).toISOString(),
      fingerprint: filesFingerprint(project.files),
      rows,
    },
  };
}

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-deploy-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  savedStripeKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = 'sk_test_deploy_route';
  // The original platform Cloudflare deployment tests use this account as the
  // platform owner, because the platform target is owner-only.
  savedAdminEmails = process.env.FORGEPILOT_ADMIN_EMAILS;
  process.env.FORGEPILOT_ADMIN_EMAILS = 'deploy-route@example.com';
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'deploy-route@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Deploy Route',
  });
  assert.equal(
    user.workspaceId,
    LEGACY_WORKSPACE_ID,
    'the first account adopts the seeded workspace these tests write into'
  );
  ownerId = user.id;
  cookie = `${sessionCookieName()}=${await createSession(user.id)}`;
  // Publishing a preview needs a plan; Basic allows three live previews in
  // test mode, which this local test server honors.
  await run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, updated_at, stripe_livemode)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id) DO UPDATE SET
       plan = excluded.plan,
       status = excluded.status,
       stripe_livemode = excluded.stripe_livemode,
       updated_at = excluded.updated_at`,
    [LEGACY_WORKSPACE_ID, 'basic', 'active', new Date().toISOString(), 0]
  );
});

after(async () => {
  await dropTestSchema();
  if (savedStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = savedStripeKey;
  if (savedAdminEmails === undefined) delete process.env.FORGEPILOT_ADMIN_EMAILS;
  else process.env.FORGEPILOT_ADMIN_EMAILS = savedAdminEmails;
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('POST /api/deploy refuses saved failing checks even when the body claims they passed', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  assert.ok(seed.checks.length > 0, 'seed project should carry verification checks');

  const savedFailing = {
    ...withCheckStatus(seed, 'failed'),
    id: 'preview-saved-failing-checks-test',
    name: 'Preview Saved Failing Checks Test',
  };
  const claimedPassing = withCheckStatus(savedFailing, 'passed');

  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [savedFailing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const response = await POST(deployRequest(claimedPassing));

  assert.equal(response.status, 409, 'saved failing checks must close the gate');
  const body = (await response.json()) as {
    deployed?: boolean;
    error?: string;
    code?: string;
    blockingChecks?: Array<{ id?: string }>;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'verification_checks_failed');
  const fastChecks = savedFailing.checks.filter(
    (check) =>
      check.id !== 'api-endpoint-checks' && check.id !== 'database-schema-checks'
  );
  assert.equal(
    body.blockingChecks?.length,
    fastChecks.length,
    'every saved fast check should be reported as blocking'
  );
  for (const check of fastChecks) {
    assert.ok(
      body.blockingChecks?.some((blocking) => blocking.id === check.id),
      `expected saved check ${check.id} to block preview publish`
    );
  }

  const stored = await getProjectById(savedFailing.id);
  assert.ok(stored, 'saved project should still exist');
  assert.ok(
    stored.checks.every((check) => check.status === 'failed'),
    'the posted passing checks must not overwrite the saved state'
  );
});

test('POST /api/deploy publishes a preview without waiting for the full-stack check', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const passed = withCheckStatus(seed, 'passed');
  const fastRows: VerificationCheckResult[] = passed.checks.map((check) =>
    check.id === 'api-endpoint-checks' || check.id === 'database-schema-checks'
      ? { ...check, status: 'not-run', durationMs: 0, details: 'Not run in this preview test.' }
      : check
  );
  const staticOnly = {
    ...passed,
    checks: fastRows,
    sandboxVerification: {
      ranAt: new Date().toISOString(),
      fingerprint: filesFingerprint(passed.files),
      rows: fastRows,
    },
    id: 'preview-fast-publish-test',
    name: 'Preview Fast Publish Test',
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [staticOnly],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(staticOnly);

  const { response, calls } = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(staticOnly))
  );

  assert.equal(response.status, 200, 'the preview publishes with fast checks only');
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string; environment?: string };
    code?: string;
  };
  assert.equal(body.deployed, true);
  assert.equal(body.record?.status, 'deployed');
  assert.equal(body.record?.environment, 'preview');
  assert.equal(body.code, undefined);
  assert.equal(uploads(calls), 1, 'the preview Worker is uploaded');
});

test('POST /api/deploy refuses a preview when passed rows have no sandbox result', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const claimed = {
    ...withCheckStatus(seed, 'passed'),
    sandboxVerification: undefined,
    id: 'preview-no-sandbox-test',
    name: 'Preview No Sandbox Test',
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [claimed],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(claimed);
  const { response, calls } = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(claimed))
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { deployed?: boolean; code?: string };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'verification_checks_failed');
  assert.equal(uploads(calls), 0);
});

test('POST /api/deploy still refuses a preview when a fast check failed', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const failedFast = {
    ...withCheckStatus(seed, 'passed'),
    id: 'preview-fast-fail-test',
    name: 'Preview Fast Fail Test',
  };
  failedFast.checks = failedFast.checks.map((check) =>
    check.id === 'typescript-validation' ? { ...check, status: 'failed' } : check
  );
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [failedFast],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () => POST(deployRequest(failedFast))
  );

  assert.equal(response.status, 409);
  const body = (await response.json()) as {
    deployed?: boolean;
    code?: string;
    blockingChecks?: Array<{ id?: string }>;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'verification_checks_failed');
  assert.ok(body.blockingChecks?.some((check) => check.id === 'typescript-validation'));
  assert.equal(
    'fullStackCheck' in body,
    false,
    'a preview refusal reports only the fast checks that block it'
  );
  assert.equal(calls.length, 0, 'nothing reaches Cloudflare while a fast check fails');
});

test('POST /api/deploy uses saved passing checks even when the body claims failures', async () => {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  assert.ok(seed.checks.length > 0, 'seed project should carry verification checks');

  const savedPassing = {
    ...withFreshVerification(withCheckStatus(seed, 'passed')),
    id: 'preview-saved-passing-checks-test',
    name: 'Preview Saved Passing Checks Test',
  };
  const claimedFailing = withCheckStatus(savedPassing, 'failed');

  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [savedPassing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(savedPassing);

  const response = await POST(deployRequest(claimedFailing));

  assert.equal(response.status, 200, 'saved passing checks must open the gate');
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string };
  };
  assert.equal(body.deployed, false);
  assert.equal(
    body.record?.status,
    'blocked-missing-credentials',
    'the request proceeds past the gate instead of trusting the posted failures'
  );

  const stored = await getProjectById(savedPassing.id);
  assert.ok(stored, 'saved project should still exist');
  assert.ok(
    stored.checks.every((check) => check.status === 'passed'),
    'the posted failing checks must not overwrite the saved state'
  );
});

test('POST /api/deploy waits for client approval before publishing', async () => {
  const savedPassing = await savePassingProject('preview-approval-gate-test', {
    approved: false,
  });

  const { response, calls } = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(savedPassing))
  );
  assert.equal(response.status, 409, 'an unapproved build cannot publish');
  const body = (await response.json()) as {
    deployed?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'client_approval_required');
  assert.match(body.error ?? '', /client approval/i);
  assert.equal(calls.length, 0, 'nothing reaches Cloudflare before approval');

  const noPlan = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(savedPassing))
  );
  assert.equal(noPlan.calls.length, 0, 'a retry without an approval still uploads nothing');

  const { token } = await createClientReviewLink({
    workspaceId: LEGACY_WORKSPACE_ID,
    projectId: savedPassing.id,
    project: savedPassing,
    createdBy: ownerId,
  });
  const pending = await POST(deployRequest(savedPassing));
  assert.equal(pending.status, 409, 'a link waiting for the client does not open the gate');
  assert.equal(
    ((await pending.json()) as { code?: string }).code,
    'client_approval_required'
  );

  await approveClientReview(token, { reviewerName: 'Client Reviewer' });
  const approved = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(savedPassing))
  );
  assert.equal(approved.response.status, 200, 'client approval opens the publish gate');
  assert.equal(
    ((await approved.response.json()) as { deployed?: boolean }).deployed,
    true
  );
  assert.equal(uploads(approved.calls), 1, 'the approved build uploads once');
});

test('POST /api/deploy publishes a verified build to its own Worker and returns the live URL', async () => {
  const savedPassing = await savePassingProject('preview-publish-test');
  let uploaded: FormData | null = null;

  const { response } = await withCloudflareStub(
    (url, init) => {
      if (url.endsWith('/tokens/verify')) {
        return jsonResponse({ success: true, result: { status: 'active' } });
      }
      if (init?.method === 'PUT' && url.includes('/workers/scripts/')) {
        uploaded = init.body as FormData;
        return jsonResponse({ success: true, result: { id: 'preview' } });
      }
      if (init?.method === 'POST' && url.endsWith('/subdomain')) {
        return jsonResponse({ success: true, result: { enabled: true } });
      }
      if (init?.method === 'GET' && url.endsWith('/workers/subdomain')) {
        return jsonResponse({ success: true, result: { subdomain: 'acme-team' } });
      }
      return publishStub(url, init);
    },
    () => POST(deployRequest(savedPassing))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    liveUrl?: string;
    record?: {
      status?: string;
      environment?: string;
      url?: string;
      verifiedAt?: string;
      postPublishCheck?: {
        route?: string;
        usesDatabase?: boolean;
        ok?: boolean;
        status?: number | null;
      };
    };
  };
  assert.equal(body.deployed, true, 'a verified build must be published');
  assert.equal(body.record?.status, 'deployed');
  assert.equal(body.record?.environment, 'preview');
  assert.match(
    body.record?.verifiedAt ?? '',
    /^\d{4}-\d{2}-\d{2}T/,
    'a deployed record carries the time the URL was verified'
  );
  assert.equal(body.record?.postPublishCheck?.route, '/api/items');
  assert.equal(body.record?.postPublishCheck?.usesDatabase, true);
  assert.equal(body.record?.postPublishCheck?.ok, true, 'the record stores the passing API and database check');
  assert.equal(body.record?.postPublishCheck?.status, 200);

  const workerName = previewWorkerName(savedPassing.id);
  assert.equal(body.liveUrl, `https://${workerName}.acme-team.workers.dev`);
  assert.equal(body.record?.url, body.liveUrl);

  assert.ok(uploaded, 'the build must upload a Worker script');
  const form = uploaded as FormData;
  const metadata = JSON.parse(String(form.get('metadata'))) as {
    main_module?: string;
    compatibility_flags?: string[];
    bindings?: Array<{ type?: string; name?: string; service?: string }>;
  };
  assert.equal(metadata.main_module, 'worker.mjs');
  assert.ok(
    metadata.compatibility_flags?.includes('nodejs_compat'),
    'the Worker keeps Node compatibility for its API runtime'
  );
  assert.ok(
    metadata.bindings?.some(
      (binding) =>
        binding.type === 'service' && binding.name === 'PLATFORM' && binding.service === 'multi-agent1'
    ),
    'the published Worker can reach the platform database route'
  );
  const script = form.get('worker.mjs');
  assert.ok(script instanceof Blob, 'the Worker module must be uploaded');
  const source = await script.text();
  assert.match(
    source,
    /\/assets\/app\.js/,
    'the Worker serves a built app rather than a listing of the files'
  );
  for (const file of savedPassing.files) {
    if (file.language !== 'tsx' && file.language !== 'typescript') continue;
    assert.ok(
      !source.includes(file.content.slice(0, 80)),
      `${file.path} is compiled, not served as source text`
    );
  }

  // Running the module proves it is valid JavaScript before Cloudflare sees
  // it, and that it serves the checkpoint the build published.
  const modulePath = path.join(dbDir, `preview-${Date.now()}.mjs`);
  fs.writeFileSync(modulePath, source);
  const worker = (await import(pathToFileURL(modulePath).href)) as {
    default: { fetch: (request: Request) => Promise<Response> };
  };

  const root = await worker.default.fetch(
    new Request('https://preview.workers.dev/')
  );
  assert.equal(root.status, 200, 'the Worker serves its app shell');
  const html = await root.text();
  assert.match(html, /<title>/);
  assert.match(html, /<div id="root"><\/div>/, 'the shell mounts the app');
  assert.match(html, /\/assets\/app\.js/);
  assert.ok(!html.includes('.tsx'), 'a visitor never sees the source tree');

  const app = await worker.default.fetch(
    new Request('https://preview.workers.dev/assets/app.js')
  );
  assert.equal(app.status, 200, 'the built app is served');
  assert.match(app.headers.get('content-type') ?? '', /javascript/);
  assert.match(await app.text(), /createRoot/, 'the app boots through React');

  const styles = await worker.default.fetch(
    new Request('https://preview.workers.dev/assets/app.css')
  );
  assert.equal(styles.status, 200);
  assert.match(styles.headers.get('content-type') ?? '', /text\/css/);

  const deepLink = await worker.default.fetch(
    new Request('https://preview.workers.dev/records/42', {
      headers: { accept: 'text/html' },
    })
  );
  assert.equal(deepLink.status, 200, 'a page navigation still boots the app');
  assert.match(await deepLink.text(), /<div id="root"><\/div>/);

  const missingAsset = await worker.default.fetch(
    new Request('https://preview.workers.dev/assets/missing.js')
  );
  assert.equal(missingAsset.status, 404, 'a missing asset is not answered with HTML');

  const api = await worker.default.fetch(
    new Request('https://preview.workers.dev/api/items')
  );
  assert.equal(
    api.status,
    500,
    'the template API fails closed when its published database binding is unavailable'
  );
  const apiBody = (await api.json()) as { items?: unknown[]; error?: string };
  assert.match(apiBody.error ?? '', /Could not read workspace records/);
  assert.equal(apiBody.items, undefined, 'the API route never returns hardcoded local records');
});

test('a failed post-publish API check is recorded on the deployment', async () => {
  const savedPassing = await savePassingProject('preview-api-check-fail-test');

  const { response } = await withCloudflareStub(
    (url, init) => {
      if (url.endsWith('/api/items')) {
        return jsonResponse({ error: 'database is down' }, 500);
      }
      return publishStub(url, init);
    },
    () => POST(deployRequest(savedPassing))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: {
      status?: string;
      verifiedAt?: string;
      notes?: string;
      postPublishCheck?: { route?: string; ok?: boolean; status?: number | null; detail?: string };
    };
  };
  assert.equal(body.deployed, false, 'a broken database API is not a working preview');
  assert.equal(body.record?.status, 'failed');
  assert.equal(body.record?.verifiedAt, undefined);
  assert.equal(body.record?.postPublishCheck?.route, '/api/items');
  assert.equal(body.record?.postPublishCheck?.ok, false);
  assert.equal(body.record?.postPublishCheck?.status, 500);
  assert.match(body.record?.postPublishCheck?.detail ?? '', /answered 500/);
  assert.match(body.record?.notes ?? '', /Post-publish API check/);
});

test('POST /api/deploy requires a signed-in session before publishing', async () => {
  const savedPassing = await savePassingProject();

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () =>
      POST(
        new Request('http://localhost/api/deploy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: savedPassing, userAuthorized: true }),
        })
      )
  );

  assert.equal(response.status, 401, 'an anonymous request cannot deploy');
  const body = (await response.json()) as {
    code?: string;
    deployed?: boolean;
    record?: unknown;
  };
  assert.equal(body.code, 'unauthenticated');
  assert.equal(body.deployed, undefined);
  assert.equal(body.record, undefined);
  assert.equal(calls.length, 0, 'an anonymous request never reaches Cloudflare');
});

test('POST /api/deploy refuses a read-only viewer before publishing', async () => {
  const viewer = await createAccount({
    email: 'deploy-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Deploy Viewer',
  });
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const savedPassing = withCheckStatus(seed, 'passed');
  await writePlatformState(viewer.workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [savedPassing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  // The role is read when a request resolves its session, so the member this
  // account starts as becomes a viewer before the deploy is attempted.
  await run('UPDATE memberships SET role = ? WHERE user_id = ?', [
    'viewer',
    viewer.id,
  ]);
  const viewerCookie = `${sessionCookieName()}=${await createSession(
    viewer.id
  )}`;

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () =>
      POST(
        new Request('http://localhost/api/deploy', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: viewerCookie,
          },
          body: JSON.stringify({ project: savedPassing, userAuthorized: true }),
        })
      )
  );

  assert.equal(response.status, 403, 'a read-only viewer cannot publish');
  const body = (await response.json()) as {
    code?: string;
    deployed?: boolean;
    record?: unknown;
  };
  assert.equal(body.code, 'forbidden');
  assert.equal(body.deployed, undefined);
  assert.equal(body.record, undefined);
  assert.equal(calls.length, 0, 'a viewer never reaches Cloudflare');
});

test("POST /api/deploy refuses a project from another workspace", async () => {
  const savedPassing = await savePassingProject();
  const stranger = await createAccount({
    email: 'deploy-stranger@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Deploy Stranger',
  });
  assert.notEqual(
    stranger.workspaceId,
    LEGACY_WORKSPACE_ID,
    'a later account gets a workspace of its own'
  );
  const strangerCookie = `${sessionCookieName()}=${await createSession(
    stranger.id
  )}`;

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () =>
      POST(
        new Request('http://localhost/api/deploy', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: strangerCookie,
          },
          body: JSON.stringify({ project: savedPassing, userAuthorized: true }),
        })
      )
  );

  assert.equal(
    response.status,
    404,
    "another workspace's project reads as no project at all"
  );
  assert.equal(calls.length, 0, 'nothing is published for another workspace');
});

test('POST /api/deploy reports a failed preview when Cloudflare rejects the upload', async () => {
  const savedPassing = await savePassingProject();

  const { response, calls } = await withCloudflareStub(
    (url, init) => {
      if (url.endsWith('/tokens/verify')) {
        return jsonResponse({ success: true, result: { status: 'active' } });
      }
      if (init?.method === 'PUT' && url.includes('/workers/scripts/')) {
        return jsonResponse(
          { success: false, errors: [{ message: 'Authentication error' }] },
          403
        );
      }
      return jsonResponse({ success: true, result: {} });
    },
    () => POST(deployRequest(savedPassing))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    liveUrl?: string;
    record?: { status?: string; url?: string; notes?: string };
  };
  assert.equal(body.deployed, false, 'a rejected upload must not claim a deployment');
  assert.equal(body.record?.status, 'failed');
  assert.equal(body.record?.url, undefined);
  assert.equal(body.liveUrl, undefined);
  assert.match(body.record?.notes ?? '', /Authentication error/);
  assert.equal(
    calls.filter(
      (call) => call.method === 'POST' && call.url.endsWith('/subdomain')
    ).length,
    0,
    'a failed upload must not enable workers.dev'
  );
});

test('GET /api/deploy reports a rejected stored token without publishing', async () => {
  const { response, calls } = await withCloudflareStub(
    (url) => {
      assert.ok(
        url.endsWith('/tokens/verify'),
        `the status path must only verify the token, got ${url}`
      );
      return jsonResponse(
        { success: false, errors: [{ message: 'Invalid API Token' }] },
        401
      );
    },
    () => GET(statusRequest())
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    cloudflareConfigured?: boolean;
    cloudflareTokenVerified?: boolean | null;
    cloudflareTokenDetail?: string;
  };
  assert.equal(body.cloudflareConfigured, true);
  assert.equal(body.cloudflareTokenVerified, false);
  assert.match(body.cloudflareTokenDetail ?? '', /Invalid API Token/);
  assert.ok(
    calls.every((call) => call.method === 'GET' && call.url.endsWith('/tokens/verify')),
    'a status check may only verify the token, never upload'
  );
  assert.equal(
    calls[0]?.url,
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/tokens/verify`,
    'the account endpoint is tried first'
  );
});

test('GET /api/deploy reports a verified stored token', async () => {
  const { response } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: { status: 'active' } }),
    () => GET(statusRequest())
  );

  const body = (await response.json()) as {
    cloudflareTokenVerified?: boolean | null;
    cloudflareTokenDetail?: string;
  };
  assert.equal(body.cloudflareTokenVerified, true);
  assert.match(body.cloudflareTokenDetail ?? '', /status: active/);
});

test('GET /api/deploy leaves the token unverified without an account id', async () => {
  const { response, calls } = await withCloudflareStub(
    () => {
      throw new Error('no Cloudflare call is expected without an account id');
    },
    () => GET(statusRequest()),
    { token: 'test-token' }
  );

  assert.equal(calls.length, 0);
  const body = (await response.json()) as {
    cloudflareTokenVerified?: boolean | null;
    cloudflareTokenDetail?: string;
  };
  assert.equal(body.cloudflareTokenVerified, null);
  assert.match(body.cloudflareTokenDetail ?? '', /CLOUDFLARE_ACCOUNT_ID/);
});

test('GET /api/deploy does not verify the token without a session', async () => {
  const { response, calls } = await withCloudflareStub(
    () => {
      throw new Error('an anonymous status request must not call Cloudflare');
    },
    () => GET(statusRequest(null))
  );

  assert.equal(calls.length, 0);
  const body = (await response.json()) as {
    cloudflareConfigured?: boolean;
    cloudflareTokenVerified?: boolean | null;
    cloudflareTokenDetail?: string;
  };
  assert.equal(body.cloudflareConfigured, true);
  assert.equal(body.cloudflareTokenVerified, null);
  assert.match(body.cloudflareTokenDetail ?? '', /Sign in/);
});

test('GET /api/deploy reuses one cached token verification', async () => {
  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: { status: 'active' } }),
    async () => {
      const first = await GET(statusRequest());
      const second = await GET(statusRequest());
      return jsonResponse({
        first: await first.json(),
        second: await second.json(),
      });
    }
  );

  assert.equal(calls.length, 1, 'a second mount must make no Cloudflare call');
  const body = (await response.json()) as {
    first: { cloudflareTokenVerified?: boolean | null };
    second: { cloudflareTokenVerified?: boolean | null };
  };
  assert.equal(body.first.cloudflareTokenVerified, true);
  assert.equal(body.second.cloudflareTokenVerified, true);
});

test('GET /api/deploy reports a read-only Composio token with the missing permission', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  const savedAuth = process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
  process.env.COMPOSIO_API_KEY = 'composio-status-key';
  process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = 'ac_status_cloudflare';
  const proxies: Array<{ method: string; endpoint: string }> = [];
  const handler = (url: string, init?: RequestInit): Response => {
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [
          { id: 'ca_cf_status', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/proxy`) {
      const payload = JSON.parse(String(init?.body)) as { method: string; endpoint: string };
      proxies.push({ method: payload.method, endpoint: payload.endpoint });
      if (payload.method === 'GET' && payload.endpoint === '/accounts') {
        return jsonResponse({
          status: 200,
          data: {
            success: true,
            result: [{ id: 'acct_status', name: 'Read Only Account' }],
          },
        });
      }
      if (
        payload.method === 'POST' &&
        payload.endpoint.startsWith(
          '/accounts/acct_status/workers/scripts/multi-agent1-permission-probe-'
        ) &&
        payload.endpoint.endsWith('/subdomain')
      ) {
        return jsonResponse({
          status: 403,
          data: {
            success: false,
            errors: [{ message: 'No access to the specified resource.' }],
          },
        });
      }
    }
    throw new Error(`Unexpected request ${url}`);
  };
  try {
    const { response } = await withCloudflareStub(handler, () => GET(statusRequest()), {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      composio?: {
        connected?: boolean;
        detail?: string;
        accounts?: Array<{
          id?: string;
          tokenCheck?: { ok?: boolean; missingPermissions?: string[]; detail?: string };
        }>;
      };
    };
    assert.equal(body.composio?.connected, true);
    const account = body.composio?.accounts?.[0];
    assert.equal(account?.id, 'acct_status');
    assert.equal(account?.tokenCheck?.ok, false);
    assert.deepEqual(account?.tokenCheck?.missingPermissions, ['Workers Scripts: Edit']);
    assert.match(account?.tokenCheck?.detail ?? '', /missing Workers Scripts: Edit/);
    assert.match(account?.tokenCheck?.detail ?? '', /Click Reconnect Cloudflare/);
    assert.match(body.composio?.detail ?? '', /missing Workers Scripts: Edit/);
    assert.equal(proxies.length, 2, 'only the account lookup and the permission probe ran');
    assert.deepEqual(proxies[0], { method: 'GET', endpoint: '/accounts' });
    assert.equal(proxies[1].method, 'POST');
    assert.match(
      proxies[1].endpoint,
      /^\/accounts\/acct_status\/workers\/scripts\/multi-agent1-permission-probe-[a-f0-9]+\/subdomain$/
    );
  } finally {
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
    if (savedAuth === undefined) delete process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
    else process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = savedAuth;
  }
});

test('GET /api/deploy accepts a Composio token that can edit Workers', async () => {
  const savedKey = process.env.COMPOSIO_API_KEY;
  const savedAuth = process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
  process.env.COMPOSIO_API_KEY = 'composio-status-key';
  process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = 'ac_status_cloudflare';
  const handler = (url: string, init?: RequestInit): Response => {
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [
          { id: 'ca_cf_status', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/proxy`) {
      const payload = JSON.parse(String(init?.body)) as { method: string; endpoint: string };
      if (payload.method === 'GET' && payload.endpoint === '/accounts') {
        return jsonResponse({
          status: 200,
          data: { success: true, result: [{ id: 'acct_status', name: 'Edit Account' }] },
        });
      }
      if (payload.method === 'POST' && payload.endpoint.endsWith('/subdomain')) {
        return jsonResponse({
          status: 404,
          data: {
            success: false,
            errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }],
          },
        });
      }
    }
    throw new Error(`Unexpected request ${url}`);
  };
  try {
    const { response } = await withCloudflareStub(handler, () => GET(statusRequest()), {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      composio?: {
        connected?: boolean;
        detail?: string;
        accounts?: Array<{
          id?: string;
          tokenCheck?: { ok?: boolean; missingPermissions?: string[] };
        }>;
      };
    };
    assert.equal(body.composio?.connected, true);
    const account = body.composio?.accounts?.[0];
    assert.equal(account?.tokenCheck?.ok, true);
    assert.deepEqual(account?.tokenCheck?.missingPermissions, []);
    assert.equal(body.composio?.detail, 'Connected Cloudflare account is ready.');
  } finally {
    if (savedKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedKey;
    if (savedAuth === undefined) delete process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
    else process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = savedAuth;
  }
});

test('POST /api/deploy writes the deployment record and an audit entry itself', async () => {
  const savedPassing = await savePassingProject('deploy-record-test');

  const { response } = await withCloudflareStub(
    (url, init) => {
      if (url.endsWith('/tokens/verify')) {
        return jsonResponse({ success: true, result: { status: 'active' } });
      }
      if (init?.method === 'PUT' && url.includes('/workers/scripts/')) {
        return jsonResponse({ success: true, result: { id: 'preview' } });
      }
      if (init?.method === 'POST' && url.endsWith('/subdomain')) {
        return jsonResponse({ success: true, result: { enabled: true } });
      }
      return publishStub(url, init);
    },
    () => POST(deployRequest(savedPassing))
  );

  const body = (await response.json()) as {
    deployed?: boolean;
    persisted?: boolean;
    record?: { id?: string; status?: string; url?: string };
  };
  assert.equal(body.deployed, true);
  assert.equal(body.persisted, true, 'the route reports that it wrote the record');

  // The stored project, not the response body, is what the views read.
  const stored = await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID);
  assert.ok(stored, 'the project should still exist');
  const newest = stored.deployments[0];
  assert.equal(newest?.id, body.record?.id);
  assert.equal(newest?.status, 'deployed');
  assert.equal(newest?.environment, 'preview');
  assert.match(newest?.url ?? '', /^https:\/\/.*\.workers\.dev$/);

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 5);
  const entry = audit.find((row) => row.action === 'deploy.deployed');
  assert.ok(entry, 'a successful publish is audited');
  assert.match(entry.detail, new RegExp(savedPassing.id));
});

test('POST /api/deploy records a rejected token server-side too', async () => {
  const savedPassing = await savePassingProject();

  const { response } = await withCloudflareStub(
    () =>
      jsonResponse(
        { success: false, errors: [{ message: 'Invalid API Token' }] },
        401
      ),
    () => POST(deployRequest(savedPassing))
  );

  const body = (await response.json()) as { deployed?: boolean; persisted?: boolean };
  assert.equal(body.deployed, false);
  assert.equal(body.persisted, true);

  const stored = await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID);
  assert.equal(stored?.deployments[0]?.status, 'failed');
  const audit = await listAudit(LEGACY_WORKSPACE_ID, 5);
  assert.ok(
    audit.some((row) => row.action === 'deploy.failed'),
    'a rejected publish is audited'
  );
});

test('POST /api/deploy stops at a missing account id without calling Cloudflare', async () => {
  const savedPassing = await savePassingProject();

  const { response, calls } = await withCloudflareStub(
    () => jsonResponse({ success: true, result: {} }),
    () => POST(deployRequest(savedPassing)),
    { token: 'test-token' }
  );

  assert.equal(calls.length, 0, 'no Cloudflare call is made without an account id');
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string; notes?: string };
  };
  assert.equal(body.deployed, false);
  assert.equal(body.record?.status, 'blocked-missing-credentials');
  assert.match(body.record?.notes ?? '', /CLOUDFLARE_ACCOUNT_ID/);
});

function publishStub(url: string, init?: RequestInit): Response {
  if (url.endsWith('/tokens/verify')) {
    return jsonResponse({ success: true, result: { status: 'active' } });
  }
  if (init?.method === 'PUT' && url.includes('/workers/scripts/')) {
    return jsonResponse({ success: true, result: {} });
  }
  if (init?.method === 'POST' && url.endsWith('/subdomain')) {
    return jsonResponse({ success: true, result: { enabled: true } });
  }
  if (init?.method === 'GET' && url.endsWith('/workers/scripts')) {
    // A publish reads this list to count the workspace's previews first.
    return jsonResponse({ success: true, result: [{ id: 'multi-agent1' }] });
  }
  if (url.includes('.workers.dev/')) {
    if (url.endsWith('/assets/app.js')) {
      return new Response(
        'createRoot(document.getElementById("root"));' +
          'React.createElement(\'h1\', { className: "text-2xl font-bold text-slate-900" }, "SLA Portal");',
        {
          status: 200,
          headers: { 'content-type': 'application/javascript; charset=utf-8' },
        }
      );
    }
    if (url.endsWith('/assets/app.css')) {
      return new Response(
        '.text-2xl { font-size: 1.5rem; line-height: 2rem; }\n' +
          '.font-bold { font-weight: 700; }\n' +
          '.text-slate-900 { color: oklch(20.8% 0.042 265.755); }',
        { status: 200, headers: { 'content-type': 'text/css; charset=utf-8' } }
      );
    }
    if (url.endsWith('/api/items')) return jsonResponse({ items: [] });
    return new Response('<!doctype html><div id="root"></div>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  return jsonResponse({ success: true, result: { subdomain: 'acme-team' } });
}

/** Answers the preview URL with 404, so a publish stays pending. */
function unreachablePreviewStub(url: string, init?: RequestInit): Response {
  if (url.includes('.workers.dev/')) {
    return new Response('not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
  return publishStub(url, init);
}

function uploads(calls: CloudflareCall[]): number {
  return calls.filter(
    (call) => call.method === 'PUT' && call.url.includes('/workers/scripts/')
  ).length;
}

test('a second publish of one build reuses the first result instead of uploading again', async () => {
  const savedPassing = await savePassingProject('preview-replay-test');
  const before = (await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID))
    ?.deployments.length ?? 0;

  const { calls } = await withCloudflareStub(publishStub, async () => {
    const first = await POST(deployRequest(savedPassing));
    const firstBody = (await first.json()) as { record?: { id?: string } };

    const second = await POST(deployRequest(savedPassing));
    const secondBody = (await second.json()) as {
      deployed?: boolean;
      replayed?: boolean;
      record?: { id?: string };
    };

    assert.equal(second.status, 200);
    assert.equal(secondBody.deployed, true);
    assert.equal(secondBody.replayed, true, 'the second click reports the reuse');
    assert.equal(
      secondBody.record?.id,
      firstBody.record?.id,
      'a double-click yields one record, not a duplicate'
    );
    return jsonResponse({ ok: true });
  });

  assert.equal(uploads(calls), 1, 'the Worker is uploaded once for one build');

  const stored = await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID);
  assert.equal(
    stored?.deployments.length,
    before + 1,
    'the replayed request does not append a second record'
  );
});

test('a failed publish after upload stays retryable instead of replaying the failure', async () => {
  const savedPassing = await savePassingProject('preview-retry-fail-test');
  let apiCalls = 0;

  const { calls } = await withCloudflareStub(
    (url, init) => {
      if (url.endsWith('/api/items')) {
        apiCalls += 1;
        return apiCalls === 1
          ? jsonResponse({ error: 'database warming up' }, 500)
          : jsonResponse({ items: [] });
      }
      return publishStub(url, init);
    },
    async () => {
      const first = await POST(deployRequest(savedPassing));
      const firstBody = (await first.json()) as {
        deployed?: boolean;
        record?: { status?: string; id?: string };
      };
      assert.equal(firstBody.deployed, false);
      assert.equal(firstBody.record?.status, 'failed');

      const second = await POST(deployRequest(savedPassing));
      const secondBody = (await second.json()) as {
        deployed?: boolean;
        replayed?: boolean;
        record?: { status?: string; id?: string };
      };
      assert.equal(secondBody.replayed, undefined, 'a failed result is not replayed');
      assert.equal(secondBody.deployed, true);
      assert.equal(secondBody.record?.status, 'deployed');
      assert.notEqual(secondBody.record?.id, firstBody.record?.id);
      return jsonResponse({ ok: true });
    }
  );

  assert.equal(uploads(calls), 2, 'the failed publish is retried and uploads again');
});

test('the publish record names the classes the preview cannot style', async () => {
  const savedPassing = await savePassingProject('preview-style-gap-test');
  const page = savedPassing.files.find((file) => file.path === 'src/app/page.tsx');
  assert.ok(page, 'the generated tree carries a page');
  const withModelClasses: BuildProject = withFreshVerification({
    ...savedPassing,
    files: savedPassing.files.map((file) =>
      file.path === 'src/app/page.tsx'
        ? {
            ...file,
            content: page.content.replace(
              'className="max-w-5xl mx-auto p-8 space-y-6"',
              'className="max-w-5xl mx-auto p-8 animate-pulse bg-gradient-to-r"'
            ),
          }
        : file
    ),
  });
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [withModelClasses],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(withModelClasses);

  const { response } = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(withModelClasses))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { notes?: string };
  };
  assert.equal(body.deployed, true);
  assert.match(
    body.record?.notes ?? '',
    /could not be compiled for the preview/,
    'the record says the page is partly unstyled'
  );
  assert.match(body.record?.notes ?? '', /animate-pulse|bg-gradient-to-r/);

  const stored = await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID);
  assert.match(
    stored?.deployments[0]?.notes ?? '',
    /could not be compiled for the preview/,
    'the ledger keeps the warning, not just the reply'
  );
});

test('the publish record names a class the page chooses at runtime', async () => {
  const savedPassing = await savePassingProject('preview-runtime-class-test');
  const page = savedPassing.files.find((file) => file.path === 'src/app/page.tsx');
  assert.ok(page, 'the generated tree carries a page');
  const withRuntimeClass: BuildProject = withFreshVerification({
    ...savedPassing,
    files: savedPassing.files.map((file) =>
      file.path === 'src/app/page.tsx'
        ? {
            ...file,
            content: page.content.replace(
              'className="max-w-5xl mx-auto p-8 space-y-6"',
              'className={`max-w-5xl mx-auto p-8 space-y-6 ${\["animate-pulse"\][0]}`}'
            ),
          }
        : file
    ),
  });
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [withRuntimeClass],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(withRuntimeClass);

  const { response } = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(withRuntimeClass))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { notes?: string };
  };
  assert.equal(body.deployed, true);
  assert.match(
    body.record?.notes ?? '',
    /chosen at runtime/,
    'the record says a class was chosen at runtime'
  );
  assert.match(body.record?.notes ?? '', /\["animate-pulse"\]\[0\]/);
});

// The URL answers 200 but its stylesheet has nothing in it, so the page cannot
// be styled no matter what its heading carries.
function emptyStylesheetStub(url: string, init?: RequestInit): Response {
  if (url.endsWith('/assets/app.css')) {
    return new Response('', {
      status: 200,
      headers: { 'content-type': 'text/css; charset=utf-8' },
    });
  }
  return publishStub(url, init);
}

test('a preview served an empty stylesheet is not recorded as deployed', async () => {
  const savedPassing = await savePassingProject('preview-empty-css-test');

  const { response } = await withCloudflareStub(emptyStylesheetStub, () =>
    POST(deployRequest(savedPassing))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string; verifiedAt?: string; notes?: string };
  };
  assert.equal(body.deployed, false, 'an empty stylesheet is a page that cannot be styled');
  assert.equal(body.record?.status, 'failed');
  assert.equal(body.record?.verifiedAt, undefined);
  assert.match(
    body.record?.notes ?? '',
    /empty stylesheet/,
    'the record names the evidence it failed on'
  );
});

// The browser ran the page and found nothing inside #root, so the publish has
// evidence the preview is blank rather than a guess about its markup.
function unmountedPageStub(url: string, init?: RequestInit): Response {
  if (url.includes('/browser-run/script')) {
    return jsonResponse({
      success: true,
      result: {
        elements: 0,
        text: 'This preview could not start: boom',
        rules: 3,
        matched: 0,
        blanket: 0,
      },
    });
  }
  return publishStub(url, init);
}

test('a preview whose app mounts nothing when rendered is not recorded as deployed', async () => {
  const savedPassing = await savePassingProject('preview-unmounted-test');

  const { response } = await withCloudflareStub(unmountedPageStub, () =>
    POST(deployRequest(savedPassing))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string; verifiedAt?: string; notes?: string };
  };
  assert.equal(body.deployed, false, 'a page that renders empty is not a working preview');
  assert.equal(body.record?.status, 'failed');
  assert.equal(body.record?.verifiedAt, undefined);
  assert.match(
    body.record?.notes ?? '',
    /mounted nothing inside #root/,
    'the record names what the browser saw'
  );
});

// The render check needs a token scope the publish token may not carry, so its
// absence must not fail a publish the served assets already proved.
function unrenderablePageStub(url: string, init?: RequestInit): Response {
  if (url.includes('/browser-run/script')) {
    return jsonResponse(
      { success: false, errors: [{ code: 9109, message: 'Unauthorized' }] },
      403
    );
  }
  return publishStub(url, init);
}

test('a publish whose render check cannot run still deploys and says so', async () => {
  const savedPassing = await savePassingProject('preview-render-unavailable-test');

  const { response } = await withCloudflareStub(unrenderablePageStub, () =>
    POST(deployRequest(savedPassing))
  );

  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string; notes?: string };
  };
  assert.equal(body.deployed, true, 'the served assets are still evidence the preview works');
  assert.match(
    body.record?.notes ?? '',
    /rendered check did not run/,
    'the record says the render was not checked instead of implying it was'
  );
});

// A heading styled by a class chosen at runtime leaves nothing the stylesheet
// can be matched to, which is not evidence of a broken page.
function runtimeClassStub(url: string, init?: RequestInit): Response {
  if (url.endsWith('/assets/app.css')) {
    return new Response('.p-4 { padding: 1rem; }', {
      status: 200,
      headers: { 'content-type': 'text/css; charset=utf-8' },
    });
  }
  return publishStub(url, init);
}

test('a preview whose heading classes are computed still deploys', async () => {
  const savedPassing = await savePassingProject('preview-runtime-css-test');

  const { response } = await withCloudflareStub(runtimeClassStub, () =>
    POST(deployRequest(savedPassing))
  );

  const body = (await response.json()) as {
    deployed?: boolean;
    record?: { status?: string; verifiedAt?: string };
  };
  assert.equal(body.deployed, true, 'an unmatched heading is not evidence of a broken page');
  assert.equal(body.record?.status, 'deployed');
  assert.match(body.record?.verifiedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
});

test('an upload whose URL does not answer is recorded as pending with its publish details', async () => {
  const savedPassing = await savePassingProject('preview-dead-url-test');
  const page = savedPassing.files.find((file) => file.path === 'src/app/page.tsx');
  assert.ok(page, 'the generated tree carries a page');
  const withRuntimeClass: BuildProject = withFreshVerification({
    ...savedPassing,
    files: savedPassing.files.map((file) =>
      file.path === 'src/app/page.tsx'
        ? {
            ...file,
            content: page.content.replace(
              'className="max-w-5xl mx-auto p-8 space-y-6"',
              'className={`max-w-5xl mx-auto p-8 space-y-6 ${["animate-pulse"][0]}`}'
            ),
          }
        : file
    ),
  });
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [withRuntimeClass],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(withRuntimeClass);

  const { response } = await withCloudflareStub(unreachablePreviewStub, () =>
    POST(deployRequest(withRuntimeClass))
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    deployed?: boolean;
    record?: {
      status?: string;
      notes?: string;
      verifiedAt?: string;
    };
  };
  assert.equal(body.deployed, false, 'an upload is not a deployed preview');
  assert.equal(
    body.record?.status,
    'pending',
    'the platform cannot read the preview, so it waits for an outside check'
  );
  assert.equal(body.record?.verifiedAt, undefined);
  const notes = body.record?.notes ?? '';
  // The seed project carries one API route and one SQL migration.
  assert.match(notes, /API routes bundled: \/api\/items\./);
  if (postgresUrl) {
    assert.match(
      notes,
      /The database schema "[^"]+" is ready: (?:1 migration\(s\) applied, 0 already applied|0 migration\(s\) applied, 1 already applied)\./,
      'the Postgres suite says the migration was applied or already applied'
    );
  } else {
    assert.match(
      notes,
      /No database connection is configured here, so 1 migration file\(s\) did not run/,
      'the SQLite suite has no database connection and says the migration did not run'
    );
  }
  assert.match(
    notes,
    /Only a check from outside this Worker can confirm the page/,
    'the note says what settles the record, in words that still read once it is settled'
  );
  assert.doesNotMatch(notes, /this publish is pending/);
  assert.match(notes, /HTTP 404/);
  assert.match(notes, /chosen at runtime/, 'a pending record still says why part of the page is plain');

  const stored = await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID);
  assert.equal(stored?.deployments[0]?.status, 'pending');
});

test('the record note starts the style note as a new sentence', async () => {
  const savedPassing = await savePassingProject('preview-note-space-test');
  const page = savedPassing.files.find((file) => file.path === 'src/app/page.tsx');
  assert.ok(page, 'the generated tree carries a page');
  const withRuntimeClass: BuildProject = withFreshVerification({
    ...savedPassing,
    files: savedPassing.files.map((file) =>
      file.path === 'src/app/page.tsx'
        ? {
            ...file,
            content: page.content.replace(
              'className="max-w-5xl mx-auto p-8 space-y-6"',
              'className={`max-w-5xl mx-auto p-8 space-y-6 ${\["animate-pulse"\][0]}`}'
            ),
          }
        : file
    ),
  });
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [withRuntimeClass],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(withRuntimeClass);

  const { response } = await withCloudflareStub(publishStub, () =>
    POST(deployRequest(withRuntimeClass))
  );

  const body = (await response.json()) as { record?: { notes?: string } };
  const notes = body.record?.notes ?? '';
  assert.match(notes, /\S\. \d+ class name\(s\)/, 'the style note follows a full stop and a space');
  assert.doesNotMatch(
    notes,
    /\S\.\d+ class name/,
    'the style note never runs into the sentence before it'
  );
});

test('an edited build at the same checkpoint needs a new client approval before it publishes', async () => {
  const savedPassing = await savePassingProject('preview-edited-test');

  const { calls } = await withCloudflareStub(publishStub, async () => {
    const first = await POST(deployRequest(savedPassing));
    assert.equal(first.status, 200, 'the approved original build publishes');

    const firstFile = savedPassing.files[0];
    assert.ok(firstFile, 'the build carries files');
    const edited: BuildProject = withFreshVerification({
      ...savedPassing,
      files: [
        ...savedPassing.files,
        { ...firstFile, path: 'src/edited.ts', content: 'export const edited = true;\n' },
      ],
    });
    await writePlatformState(LEGACY_WORKSPACE_ID, {
      agents: INITIAL_AGENTS,
      projects: [edited],
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      retentionDays: 90,
    });

    const blocked = await POST(deployRequest(edited));
    assert.equal(blocked.status, 409, 'edited files need a fresh approval');
    const blockedBody = (await blocked.json()) as { code?: string; replayed?: boolean };
    assert.equal(blockedBody.code, 'client_approval_required');
    assert.equal(blockedBody.replayed, undefined);

    await approveProject(edited);
    const second = await POST(deployRequest(edited));
    const secondBody = (await second.json()) as { replayed?: boolean };
    assert.equal(
      secondBody.replayed,
      undefined,
      'changed files are a new publish, not a replay'
    );
    return jsonResponse({ ok: true });
  });

  assert.equal(uploads(calls), 2, 'the approved edited build reaches Cloudflare');
});

test('POST /api/deploy refuses a workspace with no active plan before anything is uploaded', async () => {
  const unplanned = await createAccount({
    email: 'deploy-no-plan@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Deploy No Plan',
  });
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const passedSeed = withCheckStatus(seed, 'passed');
  const fastRows: VerificationCheckResult[] = passedSeed.checks.map((check) =>
    check.id === 'api-endpoint-checks' || check.id === 'database-schema-checks'
      ? { ...check, status: 'not-run' as const, durationMs: 0, details: 'Not run in this plan test.' }
      : check
  );
  const savedPassing = {
    ...passedSeed,
    checks: fastRows,
    sandboxVerification: {
      ranAt: new Date().toISOString(),
      fingerprint: filesFingerprint(passedSeed.files),
      rows: fastRows,
    },
  };
  await writePlatformState(unplanned.workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [savedPassing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(savedPassing, unplanned.workspaceId, unplanned.id);
  const noPlanCookie = `${sessionCookieName()}=${await createSession(unplanned.id)}`;

  const { response, calls } = await withCloudflareStub(publishStub, () =>
    POST(
      new Request('http://localhost/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: noPlanCookie },
        body: JSON.stringify({ project: savedPassing, userAuthorized: true }),
      })
    )
  );

  assert.equal(response.status, 402, 'no active plan is a refusal, not a publish');
  const body = (await response.json()) as {
    deployed?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'plan_required');
  assert.match(body.error ?? '', /no active plan/i);
  assert.equal(uploads(calls), 0, 'nothing reaches Cloudflare without a plan');
});

test('POST /api/deploy blocks a test-key live site even when a preview override is set', async () => {
  const savedPassing = await savePassingProject('preview-live-test-key');
  process.env.FORGEPILOT_PREVIEW_LIMIT = '5';
  const previousAdminEmails = process.env.FORGEPILOT_ADMIN_EMAILS;
  delete process.env.FORGEPILOT_ADMIN_EMAILS;
  let response: Response;
  let calls: CloudflareCall[] = [];
  try {
    ({ response, calls } = await withCloudflareStub(publishStub, () =>
      POST(
        new Request('https://network-x-ai.win/api/deploy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ project: savedPassing, userAuthorized: true }),
        })
      )
    ));
  } finally {
    delete process.env.FORGEPILOT_PREVIEW_LIMIT;
    if (previousAdminEmails === undefined) delete process.env.FORGEPILOT_ADMIN_EMAILS;
    else process.env.FORGEPILOT_ADMIN_EMAILS = previousAdminEmails;
  }
  assert.equal(response.status, 402, 'a test key on the live site cannot publish previews');
  const body = (await response.json()) as {
    deployed?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'plan_required');
  assert.match(body.error ?? '', /test key/i);
  assert.equal(uploads(calls), 0, 'nothing reaches Cloudflare');
});

test('POST /api/deploy does not publish a test-card plan when the key is live', async () => {
  const savedPassing = await savePassingProject('preview-live-key-test-row');
  const previousKey = process.env.STRIPE_SECRET_KEY;
  const previousAdminEmails = process.env.FORGEPILOT_ADMIN_EMAILS;
  process.env.STRIPE_SECRET_KEY = 'sk_live_deploy_route';
  delete process.env.FORGEPILOT_ADMIN_EMAILS;
  let response: Response;
  let calls: CloudflareCall[] = [];
  try {
    ({ response, calls } = await withCloudflareStub(publishStub, () =>
      POST(
        new Request('https://network-x-ai.win/api/deploy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ project: savedPassing, userAuthorized: true }),
        })
      )
    ));
  } finally {
    process.env.STRIPE_SECRET_KEY = previousKey;
    if (previousAdminEmails === undefined) delete process.env.FORGEPILOT_ADMIN_EMAILS;
    else process.env.FORGEPILOT_ADMIN_EMAILS = previousAdminEmails;
  }
  assert.equal(response.status, 402, 'the stored test-card plan is not honored on a live key');
  const body = (await response.json()) as {
    deployed?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'plan_required');
  assert.match(body.error ?? '', /no active plan/i);
  assert.equal(uploads(calls), 0, 'nothing reaches Cloudflare');
});

test('a workspace at its preview limit is refused before anything is uploaded', async () => {
  const savedPassing = await savePassingProject('preview-limit-test');
  const preview = previewWorkerName(savedPassing.id);
  const before =
    (await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID))?.deployments
      .length ?? 0;
  process.env.FORGEPILOT_PREVIEW_LIMIT = '1';

  let calls: CloudflareCall[] = [];
  let body: {
    deployed?: boolean;
    code?: string;
    error?: string;
    used?: number;
    limit?: number;
    retryAfterSeconds?: number;
  } = {};
  let response: Response;
  try {
    ({ response, calls } = await withCloudflareStub(
      (url, init) => {
        if (init?.method === 'GET' && url.endsWith('/workers/scripts')) {
          return jsonResponse({
            success: true,
            result: [
              { id: 'multi-agent1', modified_on: new Date().toISOString() },
              { id: preview, modified_on: new Date().toISOString() },
            ],
          });
        }
        return publishStub(url, init);
      },
      () => POST(deployRequest(savedPassing))
    ));
    body = (await response.json()) as typeof body;
  } finally {
    delete process.env.FORGEPILOT_PREVIEW_LIMIT;
  }

  assert.equal(response.status, 429, 'the cap is a refusal, not a publish');
  assert.equal(body.deployed, false);
  assert.equal(body.code, 'preview_limit_reached');
  assert.equal(body.used, 1);
  assert.equal(body.limit, 1);
  assert.ok((body.retryAfterSeconds ?? 0) >= 60, 'a retry time is named');
  assert.equal(
    response.headers.get('retry-after'),
    String(body.retryAfterSeconds),
    'the header carries the same retry time as the body'
  );
  assert.match(body.error ?? '', /Delete an old preview, or sweep/);
  assert.equal(uploads(calls), 0, 'nothing reaches Cloudflare');

  const stored = await getProjectById(savedPassing.id, LEGACY_WORKSPACE_ID);
  assert.equal(
    stored?.deployments.length ?? 0,
    before,
    'a refused publish writes no ledger record'
  );
});

test('a publish already running for one build is refused instead of uploading again', async () => {
  const savedPassing = await savePassingProject('preview-in-flight-test');
  const original = globalThis.fetch;
  const calls: CloudflareCall[] = [];
  let openUpload: () => void = () => {};
  let uploadStarted: () => void = () => {};
  const release = new Promise<void>((resolve) => {
    openUpload = resolve;
  });
  const started = new Promise<void>((resolve) => {
    uploadStarted = resolve;
  });

  resetCloudflareTokenVerifyCacheForTests();
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/tokens/verify')) {
      return jsonResponse({ success: true, result: { status: 'active' } });
    }
    if (init?.method === 'PUT' && url.includes('/workers/scripts/')) {
      uploadStarted();
      await release;
      return jsonResponse({ success: true, result: {} });
    }
    return publishStub(url, init);
  }) as typeof fetch;

  try {
    const publishing = POST(deployRequest(savedPassing));
    await started;

    const second = await POST(deployRequest(savedPassing));
    assert.equal(
      second.status,
      409,
      'a second publish while the first is in flight is refused'
    );
    const secondBody = (await second.json()) as {
      code?: string;
      deployed?: boolean;
      retryAfterSeconds?: number;
    };
    assert.equal(secondBody.code, 'deploy_in_progress');
    assert.equal(secondBody.deployed, false);
    assert.ok((secondBody.retryAfterSeconds ?? 0) > 0);
    assert.match(second.headers.get('retry-after') ?? '', /^\d+$/);
    assert.equal(uploads(calls), 1, 'only the first request uploads');

    openUpload();
    const first = await publishing;
    assert.equal(first.status, 200);
  } finally {
    openUpload();
    globalThis.fetch = original;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  }
});

test('the deploy lease holds one publisher per project and only its owner releases it', async () => {
  const first = await claimProjectDeploy(
    LEGACY_WORKSPACE_ID,
    'lease-project',
    'build-a',
    'owner-a'
  );
  assert.equal(first.kind, 'acquired');

  const second = await claimProjectDeploy(
    LEGACY_WORKSPACE_ID,
    'lease-project',
    'build-a',
    'owner-b'
  );
  assert.equal(second.kind, 'busy', 'a second request does not take the lease');

  await releaseProjectDeployLease(LEGACY_WORKSPACE_ID, 'lease-project', 'owner-b');
  assert.equal(
    (
      await claimProjectDeploy(
        LEGACY_WORKSPACE_ID,
        'lease-project',
        'build-a',
        'owner-c'
      )
    ).kind,
    'busy',
    'a request that does not hold the lease cannot release it'
  );

  await releaseProjectDeployLease(LEGACY_WORKSPACE_ID, 'lease-project', 'owner-a');
  assert.equal(
    (
      await claimProjectDeploy(
        LEGACY_WORKSPACE_ID,
        'lease-project',
        'build-a',
        'owner-c'
      )
    ).kind,
    'acquired'
  );
});

test('an expired lease does not block the next publisher', async () => {
  const expired = await claimProjectDeploy(
    LEGACY_WORKSPACE_ID,
    'lease-expired',
    'build-a',
    'owner-a',
    { ttlMs: -1 }
  );
  assert.equal(expired.kind, 'acquired');

  const next = await claimProjectDeploy(
    LEGACY_WORKSPACE_ID,
    'lease-expired',
    'build-a',
    'owner-b'
  );
  assert.equal(next.kind, 'acquired', 'a stale lease is taken over');
});

// The row lock is Postgres-only, so this runs only against a local test
// Postgres, never a configured remote database.
const postgresLockSkip = isLoopbackUrl(postgresUrl)
  ? false
  : 'needs DATABASE_URL set to a local test Postgres';

test(
  'the deploy lease row lock lets one of two simultaneous claims win',
  { timeout: 15_000, skip: postgresLockSkip },
  async () => {
    const claims = await Promise.all([
      claimProjectDeploy(LEGACY_WORKSPACE_ID, 'lease-race', 'build-a', 'owner-a'),
      claimProjectDeploy(LEGACY_WORKSPACE_ID, 'lease-race', 'build-a', 'owner-b'),
    ]);

    assert.equal(
      claims.filter((claim) => claim.kind === 'acquired').length,
      1,
      'without the lock both requests would publish'
    );
    assert.equal(claims.filter((claim) => claim.kind === 'busy').length, 1);
  }
);

test('POST /api/deploy with target composio publishes through the member Cloudflare connection', async () => {
  const savedPassing = await savePassingProject('preview-composio-test');
  const workerName = previewWorkerName(savedPassing.id);
  const directExecutions: Array<Record<string, unknown>> = [];
  const proxyEndpoints: string[] = [];
  const savedComposioKey = process.env.COMPOSIO_API_KEY;
  const savedComposioAuth = process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
  const savedAppUrl = process.env.APP_URL;
  process.env.COMPOSIO_API_KEY = 'composio-deploy-route-key';
  process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = 'ac_composio_cloudflare';
  process.env.APP_URL = 'https://network-x-ai.win';

  const handler = (url: string, init?: RequestInit): Response => {
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [
          {
            id: 'ca_cf_route',
            toolkit: { slug: 'cloudflare_api_key' },
            status: 'ACTIVE',
            state: { val: { displayName: 'Member Cloudflare' } },
          },
        ],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT`) {
      directExecutions.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ successful: true, data: { ok: true } });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/proxy`) {
      const payload = JSON.parse(String(init?.body)) as {
        endpoint: string;
        method: string;
      };
      proxyEndpoints.push(`${payload.method} ${payload.endpoint}`);
      if (payload.method === 'GET' && payload.endpoint === '/accounts') {
        return jsonResponse({
          status: 200,
          data: {
            success: true,
            result: [
              { id: 'acct_user_1', name: 'Member Cloudflare' },
              { id: 'acct_user_2', name: 'Second Cloudflare Account' },
            ],
          },
        });
      }
      const accountId = payload.endpoint.startsWith('/accounts/')
        ? (payload.endpoint.split('/')[2] ?? '')
        : '';
      if (
        payload.method === 'GET' &&
        accountId &&
        payload.endpoint === `/accounts/${accountId}/workers/scripts`
      ) {
        return jsonResponse({ status: 200, data: { success: true, result: [] } });
      }
      if (
        payload.method === 'GET' &&
        accountId &&
        payload.endpoint === `/accounts/${accountId}/workers/subdomain`
      ) {
        return jsonResponse({
          status: 200,
          data: { success: true, result: { subdomain: 'member-team' } },
        });
      }
      if (payload.method === 'POST' && accountId && payload.endpoint.endsWith('/subdomain')) {
        return jsonResponse({
          status: 200,
          data: { success: true, result: { enabled: true } },
        });
      }
      return jsonResponse({ status: 404, data: { success: false } });
    }
    return publishStub(url, init);
  };

  let response: Response;
  let replayResponse: Response;
  let accountTwoResponse: Response;
  let platformResponse: Response;
  let directCountAfterFirst = 0;
  let directCountAfterReplay = 0;
  let directCountAfterAccountTwo = 0;
  let calls: CloudflareCall[] = [];
  try {
    ({ response } = await withCloudflareStub(
      handler,
      () =>
        POST(
          new Request('http://localhost/api/deploy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie },
            body: JSON.stringify({
              project: savedPassing,
              userAuthorized: true,
              target: 'composio',
              cloudflareAccountId: 'acct_user_1',
            }),
          })
        ),
      {}
    ));
    directCountAfterFirst = directExecutions.length;
    replayResponse = await withCloudflareStub(
      handler,
      () =>
        POST(
          new Request('http://localhost/api/deploy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie },
            body: JSON.stringify({
              project: savedPassing,
              userAuthorized: true,
              target: 'composio',
              cloudflareAccountId: 'acct_user_1',
            }),
          })
        ),
      {}
    ).then((result) => result.response);
    directCountAfterReplay = directExecutions.length;
    accountTwoResponse = await withCloudflareStub(
      handler,
      () =>
        POST(
          new Request('http://localhost/api/deploy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie },
            body: JSON.stringify({
              project: savedPassing,
              userAuthorized: true,
              target: 'composio',
              cloudflareAccountId: 'acct_user_2',
            }),
          })
        ),
      {}
    ).then((result) => result.response);
    directCountAfterAccountTwo = directExecutions.length;
    ({ response: platformResponse, calls } = await withCloudflareStub(
      handler,
      () =>
        POST(
          new Request('http://localhost/api/deploy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie },
            body: JSON.stringify({
              project: savedPassing,
              userAuthorized: true,
              target: 'platform',
            }),
          })
        ),
      {}
    ));
  } finally {
    if (savedComposioKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedComposioKey;
    if (savedComposioAuth === undefined) delete process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
    else process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = savedComposioAuth;
    if (savedAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = savedAppUrl;
  }

  assert.equal(response!.status, 200);
  const body = (await response!.json()) as {
    deployed?: boolean;
    liveUrl?: string;
    record?: { status?: string; notes?: string; url?: string };
  };
  assert.equal(body.deployed, true);
  assert.equal(body.record?.status, 'deployed');
  assert.equal(body.liveUrl, `https://${workerName}.member-team.workers.dev`);
  assert.equal(body.record?.url, body.liveUrl);
  assert.match(body.record?.notes ?? '', /Composio connected Cloudflare account "Member Cloudflare" \(acct_user_1\)/);

  assert.equal(directCountAfterFirst, 1);
  const direct = directExecutions[0];
  assert.equal(direct.connected_account_id, 'ca_cf_route');
  const args = direct.arguments as Record<string, unknown>;
  assert.equal(args.account_id, 'acct_user_1');
  assert.equal(args.script_name, workerName);
  assert.equal(args.compatibility_date, '2026-12-01');
  assert.deepEqual(args.compatibility_flags, ['nodejs_compat']);
  const script = String(args.script_content);
  assert.match(script, /const PLATFORM_ORIGIN = "https:\/\/network-x-ai\.win";/);
  assert.match(script, /PLATFORM_ORIGIN \+ '\/api\/deploy\/app-env'/);
  assert.match(script, /PLATFORM_ORIGIN \+ '\/api\/deploy\/db'/);
  assert.deepEqual(proxyEndpoints.slice(0, 4), [
    'GET /accounts',
    'GET /accounts/acct_user_1/workers/scripts',
    `POST /accounts/acct_user_1/workers/scripts/${workerName}/subdomain`,
    'GET /accounts/acct_user_1/workers/subdomain',
  ]);
  assert.equal(
    proxyEndpoints.some((entry) => entry.includes('CLOUDFLARE') || entry.includes('/tools')),
    false
  );

  const replayBody = (await replayResponse!.json()) as {
    replayed?: boolean;
    deployed?: boolean;
  };
  assert.equal(replayBody.replayed, true, 'a repeated Composio publish reuses its result');
  assert.equal(replayBody.deployed, true);
  assert.equal(directCountAfterReplay, 1, 'the replay does not upload the Worker again');

  const accountTwoBody = (await accountTwoResponse!.json()) as {
    replayed?: boolean;
    deployed?: boolean;
    liveUrl?: string;
  };
  assert.equal(accountTwoBody.replayed, undefined, 'another Cloudflare account is not a replay');
  assert.equal(accountTwoBody.deployed, true);
  assert.equal(
    directCountAfterAccountTwo,
    2,
    'the same build uploads once to each selected account'
  );
  assert.equal(
    ((directExecutions[1].arguments as Record<string, unknown>).account_id),
    'acct_user_2'
  );
  assert.equal(
    proxyEndpoints.includes(
      `POST /accounts/acct_user_2/workers/scripts/${workerName}/subdomain`
    ),
    true
  );

  const platformBody = (await platformResponse!.json()) as {
    deployed?: boolean;
    replayed?: boolean;
    record?: { status?: string };
  };
  assert.equal(platformBody.deployed, false, 'the platform claim does not replay the Composio result');
  assert.equal(platformBody.replayed, undefined);
  assert.equal(platformBody.record?.status, 'blocked-missing-credentials');
  assert.equal(
    calls.some((call) => call.url.includes('api.cloudflare.com') || call.url.includes(`${COMPOSIO_API_BASE}/tools`)),
    false,
    'the platform target never calls the member Composio connection'
  );
});

test('POST /api/deploy asks for Reconnect Cloudflare on the Deployment page when no account is listed', async () => {
  const savedPassing = await savePassingProject('preview-composio-no-accounts');
  const savedComposioKey = process.env.COMPOSIO_API_KEY;
  const savedComposioAuth = process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
  process.env.COMPOSIO_API_KEY = 'composio-deploy-route-key';
  process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = 'ac_composio_cloudflare';
  const handler = (url: string, init?: RequestInit): Response => {
    if (url.startsWith(`${COMPOSIO_API_BASE}/connected_accounts`)) {
      return jsonResponse({
        items: [
          { id: 'ca_cf_empty', toolkit: { slug: 'cloudflare_api_key' }, status: 'ACTIVE' },
        ],
      });
    }
    if (url === `${COMPOSIO_API_BASE}/tools/execute/proxy`) {
      const payload = JSON.parse(String(init?.body)) as { endpoint: string; method: string };
      if (payload.method === 'GET' && payload.endpoint === '/accounts') {
        return jsonResponse({ status: 200, data: { success: true, result: [] } });
      }
    }
    throw new Error(`Unexpected request ${url}`);
  };
  try {
    const { response, calls } = await withCloudflareStub(
      handler,
      () =>
        POST(
          new Request('http://localhost/api/deploy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie },
            body: JSON.stringify({
              project: savedPassing,
              userAuthorized: true,
              target: 'composio',
            }),
          })
        ),
      {}
    );
    assert.equal(response.status, 409);
    const body = (await response.json()) as {
      deployed?: boolean;
      code?: string;
      error?: string;
      record?: { status?: string; notes?: string };
    };
    assert.equal(body.deployed, false);
    assert.equal(body.code, 'cloudflare_account_unavailable');
    assert.equal(body.record?.status, 'blocked-missing-credentials');
    assert.match(
      body.error ?? '',
      /Click Reconnect Cloudflare on the Deployment page and retry/
    );
    assert.doesNotMatch(body.error ?? '', /Integrations/);
    assert.equal(body.record?.notes, body.error);
    assert.equal(
      calls.some((call) => call.url.includes('CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT')),
      false,
      'no Worker upload runs when the connection lists no Cloudflare account'
    );
  } finally {
    if (savedComposioKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedComposioKey;
    if (savedComposioAuth === undefined) delete process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE;
    else process.env.COMPOSIO_AUTH_CONFIG_CLOUDFLARE = savedComposioAuth;
  }
});

test('non-admin callers cannot use the platform Cloudflare target and default to Composio', async () => {
  const caller = await createAccount({
    email: 'platform-target-member@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Platform Target Member',
  });
  assert.equal(caller.isAdmin, false);
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const savedPassing = withFreshVerification(withCheckStatus(seed, 'passed'));
  await writePlatformState(caller.workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [savedPassing],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(savedPassing, caller.workspaceId, caller.id);
  await run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, updated_at, stripe_livemode)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id) DO UPDATE SET
       plan = excluded.plan,
       status = excluded.status,
       stripe_livemode = excluded.stripe_livemode,
       updated_at = excluded.updated_at`,
    [caller.workspaceId, 'basic', 'active', new Date().toISOString(), 0]
  );
  const memberCookie = `${sessionCookieName()}=${await createSession(caller.id)}`;
  const call = (target?: 'platform' | 'composio') =>
    POST(
      new Request('http://localhost/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: memberCookie },
        body: JSON.stringify({
          project: savedPassing,
          userAuthorized: true,
          ...(target ? { target } : {}),
        }),
      })
    );

  const platformAttempt = await withCloudflareStub(publishStub, () =>
    call('platform')
  );
  assert.equal(platformAttempt.response.status, 403);
  const platformBody = (await platformAttempt.response.json()) as {
    deployed?: boolean;
    code?: string;
    error?: string;
  };
  assert.equal(platformBody.deployed, false);
  assert.equal(platformBody.code, 'platform_target_forbidden');
  assert.match(platformBody.error ?? '', /platform owner/i);
  assert.match(
    platformBody.error ?? '',
    /Connect Cloudflare or Reconnect Cloudflare on the Deployment page/
  );
  assert.doesNotMatch(platformBody.error ?? '', /Integrations/);
  assert.equal(platformAttempt.calls.length, 0, 'the platform account is never contacted');

  const savedComposioKey = process.env.COMPOSIO_API_KEY;
  delete process.env.COMPOSIO_API_KEY;
  try {
    const defaultAttempt = await withCloudflareStub(publishStub, () => call());
    assert.equal(defaultAttempt.response.status, 503);
    const defaultBody = (await defaultAttempt.response.json()) as {
      deployed?: boolean;
      code?: string;
      error?: string;
    };
    assert.equal(defaultBody.deployed, false);
    assert.equal(defaultBody.code, 'composio_not_configured');
    assert.match(defaultBody.error ?? '', /Composio/i);
    assert.equal(
      defaultAttempt.calls.length,
      0,
      'a non-admin default publish never falls back to the platform account'
    );
  } finally {
    if (savedComposioKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = savedComposioKey;
  }
});
