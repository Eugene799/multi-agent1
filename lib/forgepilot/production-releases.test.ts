import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject, VerificationCheckResult } from './types';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CF_API_TOKEN;
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.FORGEPILOT_APP_SECRETS_KEY;
delete process.env.FORGEPILOT_APP_SECRETS_KEY_OLD;

const { GET: listReleaseRoute, POST: createReleaseRoute } = await import(
  '@/app/api/deploy/releases/route'
);
const { POST: rollbackReleaseRoute } = await import(
  '@/app/api/deploy/releases/[id]/rollback/route'
);
const { POST: connectDomainRoute } = await import(
  '@/app/api/deploy/domains/route'
);
const { DELETE: deletePreviewRoute } = await import(
  '@/app/api/deploy/previews/route'
);
const {
  ProductionReleaseError,
  createProductionRelease,
  listProductionReleases,
  retireDeletedProjectProduction,
  rollbackProductionRelease,
} = await import('./production-releases');
const { publishedAppEnvToken } = await import('./app-settings');
const { rotateAppSecrets } = await import('./app-secrets-rotation');
const {
  detachCustomDomainsForProjects,
  releaseRemovedProjectDomains,
} = await import('./custom-domain');
const {
  LEGACY_WORKSPACE_ID,
  getProjectById,
  listAudit,
  writePlatformState,
} = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const {
  createAccount,
  createSession,
  sessionCookieName,
} = await import('./auth');
const {
  approveClientReview,
  createClientReviewLink,
} = await import('./client-review');
const { all, run } = await import('./db');
const {
  isProductionWorkerName,
  previewWorkerName,
  productionWorkerName,
} = await import('./deploy-publish');
const { filesFingerprint } = await import('./sandbox-verify');

const ACCOUNT_ID = 'acct-release-test';
const ZONE_ID = 'zone-release-test';
const NAMESERVERS = ['anna.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
const CREDENTIALS = { token: 'test-token', accountId: ACCOUNT_ID };

let dbDir = '';
let cookie = '';
let ownerId = '';
let viewerCookie = '';
let viewerWorkspaceId = '';
let otherWriterCookie = '';

type CloudflareCall = { url: string; method: string; body: unknown };
type Upload = { workerName: string; metadata: string; source: string };

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function cookieFor(session: string): string {
  return `${sessionCookieName()}=${session}`;
}

function getRequest(url: string, sessionCookie?: string): Request {
  return new Request(url, {
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

function jsonRequest(
  url: string,
  body: unknown,
  sessionCookie?: string
): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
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

async function savePassingProject(
  projectId: string,
  options: {
    approved?: boolean;
    workspaceId?: string;
    staleFullStack?: boolean;
  } = {}
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const base = options.staleFullStack
    ? withCheckStatus(seed, 'passed')
    : withFreshVerification(withCheckStatus(seed, 'passed'));
  const saved: BuildProject = {
    ...base,
    id: projectId,
    name: `Release app ${projectId}`,
  };
  const workspaceId = options.workspaceId ?? LEGACY_WORKSPACE_ID;
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [saved],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  if (options.approved !== false) await approveProject(saved, workspaceId);
  return saved;
}

async function approveProject(
  project: BuildProject,
  workspaceId = LEGACY_WORKSPACE_ID
): Promise<void> {
  const { token } = await createClientReviewLink({
    workspaceId,
    projectId: project.id,
    project,
    createdBy: ownerId,
  });
  await approveClientReview(token, { reviewerName: 'Client Reviewer' });
}

function activeZoneResult(): Record<string, unknown> {
  return {
    id: ZONE_ID,
    name: 'example.com',
    status: 'active',
    name_servers: NAMESERVERS,
    account: { id: ACCOUNT_ID },
  };
}

function activeCertificatePacks(): Record<string, unknown>[] {
  return [
    {
      id: 'pack-release',
      status: 'active',
      hosts: ['example.com', '*.example.com'],
      certificates: [
        { id: 'cert-release', status: 'active', hosts: ['example.com'] },
      ],
    },
  ];
}

async function withCloudflareStub<T>(
  handler: (
    url: string,
    init?: RequestInit
  ) => Response | Promise<Response>,
  work: () => Promise<T>
): Promise<{ result: T; calls: CloudflareCall[] }> {
  const original = globalThis.fetch;
  const calls: CloudflareCall[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    const url = String(input);
    let body: unknown = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // Keep the raw body for assertions.
      }
    }
    calls.push({ url, method: init?.method ?? 'GET', body });
    return handler(url, init);
  }) as typeof fetch;
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
  try {
    return { result: await work(), calls };
  } finally {
    globalThis.fetch = original;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  }
}

async function baseCloudflareHandler(
  url: string,
  init: RequestInit | undefined,
  uploads: Upload[],
  projectId: string,
  options: { failUploads?: boolean; domainAttachId?: { count: number } } = {}
): Promise<Response> {
  const method = init?.method ?? 'GET';
  const production = productionWorkerName(projectId);

  if (method === 'PUT' && url.includes('/workers/scripts/')) {
    const workerName = url.split('/').pop() ?? '';
    const form = init?.body as FormData;
    const script = form.get('worker.mjs');
    const source = script instanceof Blob ? await script.text() : '';
    uploads.push({
      workerName,
      metadata: String(form.get('metadata')),
      source,
    });
    if (options.failUploads) {
      return jsonResponse(
        { success: false, errors: [{ message: 'Upload rejected by test' }] },
        500
      );
    }
    return jsonResponse({ success: true, result: { id: workerName } });
  }
  if (method === 'DELETE' && url.includes('/workers/scripts/')) {
    return jsonResponse({ success: true, result: {} });
  }
  if (method === 'DELETE' && /\/zones\/[^/?]+$/.test(url)) {
    return jsonResponse({ success: true, result: {} });
  }
  if (method === 'POST' && url.endsWith('/subdomain')) {
    return jsonResponse({ success: true, result: { enabled: true } });
  }
  if (method === 'GET' && url.endsWith('/workers/subdomain')) {
    return jsonResponse({ success: true, result: { subdomain: 'acme-team' } });
  }
  if (method === 'GET' && url.includes('/zones?name=')) {
    return jsonResponse({ success: true, result: [activeZoneResult()] });
  }
  if (method === 'GET' && /\/zones\/[^/?]+$/.test(url)) {
    return jsonResponse({ success: true, result: activeZoneResult() });
  }
  if (method === 'PUT' && url.endsWith('/workers/domains')) {
    const body = JSON.parse(String(init?.body)) as {
      hostname: string;
      service: string;
      zone_id: string;
      zone_name: string;
    };
    const counter = options.domainAttachId ?? { count: 0 };
    counter.count += 1;
    return jsonResponse({
      success: true,
      result: {
        id: `route-new-${counter.count}`,
        cert_id: `cert-new-${counter.count}`,
        enabled: true,
        hostname: body.hostname,
        service: body.service,
        zone_id: body.zone_id,
        zone_name: body.zone_name,
      },
    });
  }
  if (method === 'DELETE' && url.includes('/workers/domains/')) {
    return jsonResponse({ success: true, result: {} });
  }
  if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
    return jsonResponse({ success: true, result: activeCertificatePacks() });
  }
  if (url.includes('.workers.dev/')) {
    const pathname = new URL(url).pathname;
    if (pathname === '/assets/app.js') {
      return new Response('createRoot(document.getElementById("root"));', {
        status: 200,
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }
    if (pathname === '/assets/app.css') {
      return new Response('.x { color: red; }', {
        status: 200,
        headers: { 'content-type': 'text/css; charset=utf-8' },
      });
    }
    if (pathname.startsWith('/api/')) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    return new Response('<!doctype html><div id="root"></div>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  if (url.endsWith(`/workers/scripts/${production}`)) {
    return jsonResponse({ success: true, result: {} });
  }
  return jsonResponse(
    { success: false, errors: [{ message: 'not found in release stub' }] },
    404
  );
}

async function seedPreviewDomain(
  projectId: string,
  options: { uniqueZone?: boolean } = {}
): Promise<{ hostname: string; zoneId: string }> {
  const now = new Date().toISOString();
  const zoneId = options.uniqueZone ? `zone-${projectId}` : ZONE_ID;
  const zoneName = options.uniqueZone ? `${projectId}.example.com` : 'example.com';
  const hostname = options.uniqueZone
    ? `app.${projectId}.example.com`
    : `${projectId}.example.com`;
  await run(
    `INSERT INTO domain_zones
       (zone_id, zone_name, workspace_id, zone_status, name_servers,
        created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
     ON CONFLICT (zone_id) DO NOTHING`,
    [
      zoneId,
      zoneName,
      LEGACY_WORKSPACE_ID,
      JSON.stringify(NAMESERVERS),
      ownerId,
      now,
      now,
    ]
  );
  await run(
    `INSERT INTO project_domains
       (id, workspace_id, project_id, hostname, zone_id, zone_name, zone_status,
        name_servers, worker_name, cloudflare_domain_id, certificate_id, status,
        https_status, last_error, created_by, created_at, updated_at,
        last_checked_at, verified_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 'cert-preview-1',
             'active', 'active', NULL, ?, ?, ?, ?, ?)`,
    [
      `dom-${projectId}`,
      LEGACY_WORKSPACE_ID,
      projectId,
      hostname,
      zoneId,
      zoneName,
      JSON.stringify(NAMESERVERS),
      previewWorkerName(projectId),
      `route-preview-${projectId}`,
      ownerId,
      now,
      now,
      now,
      now,
    ]
  );
  return { hostname, zoneId };
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-releases-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const owner = await createAccount({
    email: 'releases-owner@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Release Owner',
  });
  assert.equal(owner.workspaceId, LEGACY_WORKSPACE_ID);
  ownerId = owner.id;
  cookie = cookieFor(await createSession(owner.id));

  const viewer = await createAccount({
    email: 'releases-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Release Viewer',
  });
  viewerWorkspaceId = viewer.workspaceId;
  await run(
    'UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?',
    ['viewer', viewerWorkspaceId, viewer.id]
  );
  viewerCookie = cookieFor(await createSession(viewer.id));

  const otherWriter = await createAccount({
    email: 'releases-other@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Other Writer',
  });
  otherWriterCookie = cookieFor(await createSession(otherWriter.id));
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('production Worker names stay stable, distinct, and inside the 63-character limit', () => {
  const first = productionWorkerName('abc_def');
  const second = productionWorkerName('abc-def');
  assert.notEqual(first, second, 'ids that slug alike get different production Workers');
  assert.equal(productionWorkerName('abc_def'), first, 'the name is stable');
  assert.ok(isProductionWorkerName(first));
  assert.ok(isProductionWorkerName(second));

  const longA = productionWorkerName(`${'p'.repeat(80)}a`);
  const longB = productionWorkerName(`${'p'.repeat(80)}b`);
  assert.notEqual(longA, longB, 'long ids sharing a prefix do not collide');
  assert.ok(longA.length <= 63, 'long names fit the Cloudflare Worker limit');
  assert.ok(longB.length <= 63);
  assert.ok(isProductionWorkerName(longA));
  assert.ok(isProductionWorkerName(longB));
});

test('release routes require sign-in, workspace ownership, writer role, and both gates', async () => {
  const passing = await savePassingProject('rel-api-gates-ok');
  const stale = await savePassingProject('rel-api-gates-stale', {
    staleFullStack: true,
  });
  const unapproved = await savePassingProject('rel-api-gates-unapproved', {
    approved: false,
  });
  await savePassingProject('rel-viewer-project', {
    workspaceId: viewerWorkspaceId,
    approved: false,
  });

  const unauth = await listReleaseRoute(
    getRequest('http://localhost/api/deploy/releases?projectId=rel-api-gates-ok')
  );
  assert.equal(unauth.status, 401);

  const ownerList = await listReleaseRoute(
    getRequest(
      'http://localhost/api/deploy/releases?projectId=rel-api-gates-ok',
      cookie
    )
  );
  assert.equal(ownerList.status, 200);
  const ownerState = (await ownerList.json()) as {
    canWrite?: boolean;
    releases?: unknown[];
    activeRelease?: unknown;
    productionWorkerName?: string;
    currentBuild?: { isActive?: boolean; checkpointVersion?: number };
    gates?: {
      verification?: { open?: boolean };
      clientApproved?: boolean;
    };
  };
  assert.equal(ownerState.canWrite, true);
  assert.deepEqual(ownerState.releases, []);
  assert.equal(ownerState.activeRelease, null);
  assert.equal(ownerState.productionWorkerName, productionWorkerName(passing.id));
  assert.equal(ownerState.currentBuild?.isActive, false);
  assert.equal(ownerState.gates?.verification?.open, true);
  assert.equal(ownerState.gates?.clientApproved, true);

  const otherRead = await listReleaseRoute(
    getRequest(
      'http://localhost/api/deploy/releases?projectId=rel-api-gates-ok',
      otherWriterCookie
    )
  );
  assert.equal(otherRead.status, 404, 'another workspace cannot read this project');

  const viewerList = await listReleaseRoute(
    getRequest(
      'http://localhost/api/deploy/releases?projectId=rel-viewer-project',
      viewerCookie
    )
  );
  assert.equal(viewerList.status, 200);
  assert.equal(
    ((await viewerList.json()) as { canWrite?: boolean }).canWrite,
    false
  );

  const uploads: Upload[] = [];
  const handler = (url: string, init?: RequestInit) =>
    baseCloudflareHandler(url, init, uploads, passing.id);

  const ownerNoAuth = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: passing.id, userAuthorized: false },
        cookie
      )
    )
  );
  assert.equal(ownerNoAuth.result.status, 409);
  assert.equal(
    ((await ownerNoAuth.result.json()) as { code?: string }).code,
    'authorization_required'
  );

  const staleGate = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: stale.id, userAuthorized: true },
        cookie
      )
    )
  );
  assert.equal(staleGate.result.status, 409);
  assert.equal(
    ((await staleGate.result.json()) as { code?: string }).code,
    'verification_blocked',
    'the full-stack verification gate blocks a release'
  );

  const noApproval = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: unapproved.id, userAuthorized: true },
        cookie
      )
    )
  );
  assert.equal(noApproval.result.status, 409);
  assert.equal(
    ((await noApproval.result.json()) as { code?: string }).code,
    'client_approval_required'
  );

  const crossWorkspace = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: passing.id, userAuthorized: true },
        otherWriterCookie
      )
    )
  );
  assert.equal(crossWorkspace.result.status, 404);
  assert.equal(
    ((await crossWorkspace.result.json()) as { code?: string }).code,
    'project_not_found'
  );

  const viewerWrite = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: 'rel-viewer-project', userAuthorized: true },
        viewerCookie
      )
    )
  );
  assert.equal(viewerWrite.result.status, 403);
  assert.equal(
    ((await viewerWrite.result.json()) as { code?: string }).code,
    'forbidden'
  );

  const viewerRollback = await withCloudflareStub(handler, () =>
    rollbackReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases/rel_missing/rollback',
        { projectId: 'rel-viewer-project' },
        viewerCookie
      ),
      context('rel_missing')
    )
  );
  assert.equal(viewerRollback.result.status, 403);

  const otherRollback = await withCloudflareStub(handler, () =>
    rollbackReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases/rel_missing/rollback',
        { projectId: passing.id },
        otherWriterCookie
      ),
      context('rel_missing')
    )
  );
  assert.equal(otherRollback.result.status, 404);
  assert.equal(
    ((await otherRollback.result.json()) as { code?: string }).code,
    'project_not_found'
  );

  const missingRelease = await withCloudflareStub(handler, () =>
    rollbackReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases/rel_missing/rollback',
        { projectId: passing.id },
        cookie
      ),
      context('rel_missing')
    )
  );
  assert.equal(missingRelease.result.status, 404);
  assert.equal(
    ((await missingRelease.result.json()) as { code?: string }).code,
    'release_not_found'
  );
  assert.equal(uploads.length, 0, 'blocked requests never upload a Worker');
});

test('a release switches custom addresses to production and rollback restores stored code', async () => {
  const project = await savePassingProject('rel-api-flow');
  const productionName = productionWorkerName(project.id);
  const { hostname: domainHost } = await seedPreviewDomain(project.id);
  const uploads: Upload[] = [];
  const domainAttachId = { count: 0 };
  const handler = (url: string, init?: RequestInit) =>
    baseCloudflareHandler(url, init, uploads, project.id, { domainAttachId });

  const first = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: project.id, userAuthorized: true },
        cookie
      )
    )
  );
  assert.equal(first.result.status, 201);
  const firstBody = (await first.result.json()) as {
    created?: boolean;
    release?: {
      id: string;
      checkpointVersion: number;
      workerName: string;
      workerUrl: string;
      isActive: boolean;
    };
    warning?: string;
    auditRecorded?: boolean;
  };
  assert.equal(firstBody.created, true);
  assert.equal(firstBody.release?.isActive, true);
  assert.equal(firstBody.release?.checkpointVersion, 1);
  assert.equal(firstBody.release?.workerName, productionName);
  assert.equal(firstBody.warning, undefined);
  assert.equal(firstBody.auditRecorded, true);
  const firstReleaseId = firstBody.release!.id;

  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]?.workerName, productionName);
  const stored = await all<{
    worker_name: string;
    worker_module: string;
    worker_metadata: string;
    is_active: number;
  }>(
    'SELECT worker_name, worker_module, worker_metadata, is_active FROM project_releases WHERE id = ?',
    [firstReleaseId]
  );
  assert.equal(stored[0]?.worker_name, productionName);
  assert.equal(stored[0]?.worker_module, uploads[0]?.source);
  assert.equal(stored[0]?.worker_metadata, uploads[0]?.metadata);
  assert.equal(Number(stored[0]?.is_active), 1);

  const savedAfterRelease = await getProjectById(project.id, LEGACY_WORKSPACE_ID);
  assert.ok(savedAfterRelease);
  assert.equal(savedAfterRelease.deployments[0]?.environment, 'production');
  assert.equal(savedAfterRelease.deployments[0]?.status, 'deployed');
  assert.equal(savedAfterRelease.deployments[0]?.provider, 'Cloudflare Workers');
  assert.match(
    savedAfterRelease.deployments[0]?.url ?? '',
    new RegExp(`https://${productionName}\\.acme-team\\.workers\\.dev`)
  );
  assert.match(savedAfterRelease.deployments[0]?.notes ?? '', /Production release rel_/);
  const audits = await listAudit(LEGACY_WORKSPACE_ID, 20);
  assert.ok(
    audits.some(
      (entry) =>
        entry.action === 'deploy.release_created' &&
        entry.detail.includes(firstReleaseId)
    ),
    'the release is written to the audit log'
  );

  const movedDomains = await all<{
    worker_name: string;
    cloudflare_domain_id: string | null;
    status: string;
    https_status: string;
  }>(
    'SELECT worker_name, cloudflare_domain_id, status, https_status FROM project_domains WHERE project_id = ? AND hostname = ?',
    [project.id, domainHost]
  );
  assert.equal(movedDomains[0]?.worker_name, productionName);
  assert.equal(movedDomains[0]?.cloudflare_domain_id, 'route-new-1');
  assert.equal(movedDomains[0]?.status, 'active');
  assert.equal(movedDomains[0]?.https_status, 'active');
  assert.ok(
    first.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.endsWith(`/workers/domains/route-preview-${project.id}`)
    ),
    'the old preview Worker route is detached'
  );
  const attachCalls = first.calls.filter(
    (call) => call.method === 'PUT' && call.url.endsWith('/workers/domains')
  );
  assert.equal(attachCalls.length, 1);
  assert.deepEqual(attachCalls[0]?.body, {
    hostname: domainHost,
    service: productionName,
    enabled: true,
    zone_id: ZONE_ID,
    zone_name: 'example.com',
  });

  // Deleting or sweeping a preview must leave a production address alone.
  const throwingFetch = (async () => {
    throw new Error('Cloudflare must not be called for a production address');
  }) as unknown as typeof fetch;
  const previewDetach = await detachCustomDomainsForProjects(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    throwingFetch
  );
  assert.equal(previewDetach.detached, 0);
  assert.equal(previewDetach.failed, 0);
  const previewRelease = await releaseRemovedProjectDomains(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    throwingFetch
  );
  assert.equal(previewRelease.removed, 0);
  assert.equal(previewRelease.zonesDeleted, 0);
  const stillThere = await all<{ worker_name: string }>(
    'SELECT worker_name FROM project_domains WHERE project_id = ? AND hostname = ?',
    [project.id, domainHost]
  );
  assert.equal(stillThere[0]?.worker_name, productionName);

  // A new address connected after a release targets the production Worker.
  const connect = await withCloudflareStub(handler, () =>
    connectDomainRoute(
      jsonRequest(
        'http://localhost/api/deploy/domains',
        { projectId: project.id, hostname: 'www.example.com' },
        cookie
      )
    )
  );
  assert.equal(connect.result.status, 201);
  const connectBody = (await connect.result.json()) as {
    domain?: { workerName?: string; hostname?: string };
  };
  assert.equal(connectBody.domain?.workerName, productionName);
  assert.equal(connectBody.domain?.hostname, 'www.example.com');
  const latestAttach = connect.calls
    .filter((call) => call.method === 'PUT' && call.url.endsWith('/workers/domains'))
    .pop();
  assert.equal(
    (latestAttach?.body as { service?: string } | undefined)?.service,
    productionName
  );

  // Release a second build, then roll back to the first in one request.
  const current = await getProjectById(project.id, LEGACY_WORKSPACE_ID);
  assert.ok(current);
  const secondProject: BuildProject = {
    ...withFreshVerification(current),
    checkpointVersion: 2,
    name: `${project.name} v2`,
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [secondProject],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(secondProject);

  const second = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: project.id, userAuthorized: true },
        cookie
      )
    )
  );
  assert.equal(second.result.status, 201);
  const secondId = ((await second.result.json()) as { release?: { id: string } })
    .release?.id;
  assert.ok(secondId && secondId !== firstReleaseId);
  assert.equal(uploads.length, 2);

  const beforeRollbackDomainCalls = second.calls.filter((call) =>
    call.url.includes('/workers/domains')
  ).length;
  const rollback = await withCloudflareStub(handler, () =>
    rollbackReleaseRoute(
      jsonRequest(
        `http://localhost/api/deploy/releases/${firstReleaseId}/rollback`,
        { projectId: project.id },
        cookie
      ),
      context(firstReleaseId)
    )
  );
  assert.equal(rollback.result.status, 200);
  const rollbackBody = (await rollback.result.json()) as {
    release?: { id: string; isActive: boolean; checkpointVersion: number };
    previousReleaseId?: string;
    message?: string;
    auditRecorded?: boolean;
  };
  assert.equal(rollbackBody.release?.id, firstReleaseId);
  assert.equal(rollbackBody.release?.isActive, true);
  assert.equal(rollbackBody.release?.checkpointVersion, 1);
  assert.equal(rollbackBody.previousReleaseId, secondId);
  assert.match(rollbackBody.message ?? '', /Database changes are not reversed/);
  assert.equal(rollbackBody.auditRecorded, true);

  const alreadyActive = await withCloudflareStub(handler, () =>
    rollbackReleaseRoute(
      jsonRequest(
        `http://localhost/api/deploy/releases/${firstReleaseId}/rollback`,
        { projectId: project.id },
        cookie
      ),
      context(firstReleaseId)
    )
  );
  assert.equal(alreadyActive.result.status, 409);
  assert.equal(
    ((await alreadyActive.result.json()) as { code?: string }).code,
    'release_already_active'
  );

  assert.equal(uploads.length, 3, 'rollback re-uploads the stored module');
  assert.equal(uploads[2]?.workerName, productionName);
  assert.equal(uploads[2]?.source, uploads[0]?.source);
  assert.equal(uploads[2]?.metadata, uploads[0]?.metadata);
  assert.equal(
    rollback.calls.filter((call) => call.url.includes('/workers/domains')).length,
    beforeRollbackDomainCalls,
    'rollback keeps the same production routes'
  );

  const releases = await listProductionReleases(LEGACY_WORKSPACE_ID, project.id);
  assert.equal(releases.length, 2);
  assert.equal(releases.find((release) => release.isActive)?.id, firstReleaseId);
  assert.equal(
    releases.find((release) => release.id === secondId)?.status,
    'superseded'
  );
  const auditsAfter = await listAudit(LEGACY_WORKSPACE_ID, 30);
  assert.ok(
    auditsAfter.some(
      (entry) =>
        entry.action === 'deploy.release_rolled_back' &&
        entry.detail.includes(firstReleaseId)
    )
  );
  const afterRollback = await getProjectById(project.id, LEGACY_WORKSPACE_ID);
  assert.equal(afterRollback?.deployments[0]?.environment, 'production');
  assert.match(
    afterRollback?.deployments[0]?.notes ?? '',
    new RegExp(`Rolled back .* to production release ${firstReleaseId}`)
  );
});

test('rollback runs no migrations, uses stored artifacts, and a failed upload leaves the active release unchanged', async () => {
  const project = await savePassingProject('rel-service-migrations');
  const uploads: Upload[] = [];
  const migrateCalls: string[] = [];
  const fail = { value: false };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'PUT' && url.includes('/workers/scripts/')) {
      const workerName = url.split('/').pop() ?? '';
      const form = init?.body as FormData;
      const script = form.get('worker.mjs');
      const source = script instanceof Blob ? await script.text() : '';
      uploads.push({
        workerName,
        metadata: String(form.get('metadata')),
        source,
      });
      if (fail.value) {
        return jsonResponse(
          { success: false, errors: [{ message: 'Rollback upload rejected' }] },
          500
        );
      }
      return jsonResponse({ success: true, result: {} });
    }
    return baseCloudflareHandler(url, init, uploads, project.id, {
      failUploads: false,
    });
  }) as typeof fetch;
  const options = {
    databaseSecret: async () => 'secret',
    migrate: async (projectId: string) => {
      migrateCalls.push(projectId);
      return {
        schema: `fp_app_${projectId}`,
        applied: [],
        alreadyApplied: [],
      };
    },
  };

  const first = await createProductionRelease({
    workspaceId: LEGACY_WORKSPACE_ID,
    projectId: project.id,
    userId: ownerId,
    userAuthorized: true,
    credentials: CREDENTIALS,
    fetchImpl,
    options,
  });
  assert.equal(migrateCalls.length, 1, 'release creation may run migrations');
  assert.equal(uploads.length, 1);

  const current = await getProjectById(project.id, LEGACY_WORKSPACE_ID);
  assert.ok(current);
  const secondProject: BuildProject = {
    ...withFreshVerification(current),
    checkpointVersion: 2,
    name: `${project.name} v2`,
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [secondProject],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  await approveProject(secondProject);

  const second = await createProductionRelease({
    workspaceId: LEGACY_WORKSPACE_ID,
    projectId: project.id,
    userId: ownerId,
    userAuthorized: true,
    credentials: CREDENTIALS,
    fetchImpl,
    options,
  });
  assert.equal(migrateCalls.length, 2);
  assert.equal(uploads.length, 2);

  const rolled = await rollbackProductionRelease({
    workspaceId: LEGACY_WORKSPACE_ID,
    projectId: project.id,
    releaseId: first.release.id,
    userId: ownerId,
    credentials: CREDENTIALS,
    fetchImpl,
  });
  assert.equal(rolled.release.id, first.release.id);
  assert.equal(rolled.previousReleaseId, second.release.id);
  assert.equal(migrateCalls.length, 2, 'rollback must not run migrations');
  assert.equal(uploads.length, 3);
  assert.equal(uploads[2]?.source, uploads[0]?.source);

  fail.value = true;
  await assert.rejects(
    () =>
      rollbackProductionRelease({
        workspaceId: LEGACY_WORKSPACE_ID,
        projectId: project.id,
        releaseId: second.release.id,
        userId: ownerId,
        credentials: CREDENTIALS,
        fetchImpl,
      }),
    (error: unknown) => {
      assert.ok(error instanceof ProductionReleaseError);
      assert.equal(error.code, 'rollback_failed');
      assert.equal(error.status, 502);
      assert.match(error.message, /active release did not change/);
      return true;
    }
  );
  assert.equal(uploads.length, 4, 'the failed rollback still attempted an upload');
  const activeAfterFailure = (
    await listProductionReleases(LEGACY_WORKSPACE_ID, project.id)
  ).find((release) => release.isActive);
  assert.equal(
    activeAfterFailure?.id,
    first.release.id,
    'a failed rollback upload leaves the previous active release in place'
  );
  assert.equal(migrateCalls.length, 2);
});

test('deleting a preview keeps live production data, and retiring a removed app cleans production resources', async () => {
  const project = await savePassingProject('rel-preview-safety');
  const productionName = productionWorkerName(project.id);
  const previewName = previewWorkerName(project.id);
  const seededDomain = await seedPreviewDomain(project.id, { uniqueZone: true });
  const uploads: Upload[] = [];
  const domainAttachId = { count: 0 };
  const handler = (url: string, init?: RequestInit) =>
    baseCloudflareHandler(url, init, uploads, project.id, { domainAttachId });

  const release = await withCloudflareStub(handler, () =>
    createReleaseRoute(
      jsonRequest(
        'http://localhost/api/deploy/releases',
        { projectId: project.id, userAuthorized: true },
        cookie
      )
    )
  );
  assert.equal(release.result.status, 201);

  const previewDelete = await withCloudflareStub(handler, () =>
    deletePreviewRoute(
      new Request('http://localhost/api/deploy/previews', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ workerName: previewName }),
      })
    )
  );
  assert.equal(previewDelete.result.status, 200);
  const previewBody = (await previewDelete.result.json()) as {
    deleted?: boolean;
    message?: string;
  };
  assert.equal(previewBody.deleted, true);
  assert.match(
    previewBody.message ?? '',
    /kept because this app has an active production release/,
    'the preview delete keeps the shared schema while production is live'
  );
  assert.ok(
    previewDelete.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.endsWith(`/workers/scripts/${previewName}`)
    )
  );
  assert.equal(
    previewDelete.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.endsWith(`/workers/scripts/${productionName}`)
    ),
    false,
    'deleting a preview must not delete the production Worker'
  );
  assert.equal(
    previewDelete.calls.some((call) => call.url.includes('/workers/domains')),
    false,
    'deleting a preview must not detach a production address'
  );

  const releasesAfterPreviewDelete = await listProductionReleases(
    LEGACY_WORKSPACE_ID,
    project.id
  );
  assert.equal(releasesAfterPreviewDelete[0]?.isActive, true);
  const domainsAfterPreviewDelete = await all<{ worker_name: string }>(
    'SELECT worker_name FROM project_domains WHERE project_id = ?',
    [project.id]
  );
  assert.equal(domainsAfterPreviewDelete[0]?.worker_name, productionName);

  const retired = await withCloudflareStub(handler, () =>
    retireDeletedProjectProduction({
      workspaceId: LEGACY_WORKSPACE_ID,
      projectIds: [project.id],
      credentials: CREDENTIALS,
    })
  );
  assert.equal(retired.result.workersDeleted, 1);
  assert.equal(retired.result.failed, 0);
  assert.match(retired.result.note, /production Worker\(s\) were deleted/);
  assert.match(retired.result.note, /custom web address\(es\) were removed with the app/);
  assert.ok(
    retired.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.includes('/workers/domains/route-new-1')
    ),
    'the production custom domain route is detached'
  );
  assert.ok(
    retired.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.endsWith(`/workers/scripts/${productionName}`)
    ),
    'the production Worker is deleted with the app'
  );
  assert.ok(
    retired.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.endsWith(`/zones/${seededDomain.zoneId}`)
    ),
    'the now-unused zone is deleted'
  );

  const releasesAfterRetire = await listProductionReleases(
    LEGACY_WORKSPACE_ID,
    project.id
  );
  assert.equal(releasesAfterRetire.length, 0);
  const domainsAfterRetire = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE project_id = ?',
    [project.id]
  );
  assert.equal(domainsAfterRetire.length, 0);
  const zonesAfterRetire = await all<{ zone_id: string }>(
    'SELECT zone_id FROM domain_zones WHERE zone_id = ?',
    [seededDomain.zoneId]
  );
  assert.equal(zonesAfterRetire.length, 0);
});

test('key rotation reissues stored release tokens and uploads active production Workers', async () => {
  const oldKey = 'release-rotation-old-app-secrets-key-12345';
  const newKey = 'release-rotation-new-app-secrets-key-67890';
  const savedKey = process.env.FORGEPILOT_APP_SECRETS_KEY;
  const project = await savePassingProject('rel-api-key-rotation');
  const productionName = productionWorkerName(project.id);
  const uploads: Upload[] = [];
  const handler = (url: string, init?: RequestInit) =>
    baseCloudflareHandler(url, init, uploads, project.id);
  try {
    process.env.FORGEPILOT_APP_SECRETS_KEY = oldKey;
    const first = await withCloudflareStub(handler, () =>
      createReleaseRoute(
        jsonRequest(
          'http://localhost/api/deploy/releases',
          { projectId: project.id, userAuthorized: true },
          cookie
        )
      )
    );
    assert.equal(first.result.status, 201);
    const firstBody = (await first.result.json()) as {
      release?: { id: string };
    };
    const firstId = firstBody.release!.id;
    const oldToken = publishedAppEnvToken(project.id, oldKey);
    const newToken = publishedAppEnvToken(project.id, newKey);
    assert.equal(uploads.length, 1);
    assert.ok(
      uploads[0]?.source.includes(oldToken),
      'the first release embeds a token signed with the old key'
    );
    assert.equal(uploads[0]?.source.includes(newToken), false);

    const current = await getProjectById(project.id, LEGACY_WORKSPACE_ID);
    assert.ok(current);
    const secondProject: BuildProject = {
      ...withFreshVerification(current),
      checkpointVersion: 2,
      name: `${project.name} v2`,
    };
    await writePlatformState(LEGACY_WORKSPACE_ID, {
      agents: INITIAL_AGENTS,
      projects: [secondProject],
      concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
      retentionDays: 90,
    });
    await approveProject(secondProject);
    const second = await withCloudflareStub(handler, () =>
      createReleaseRoute(
        jsonRequest(
          'http://localhost/api/deploy/releases',
          { projectId: project.id, userAuthorized: true },
          cookie
        )
      )
    );
    assert.equal(second.result.status, 201);
    const secondBody = (await second.result.json()) as {
      release?: { id: string };
    };
    const secondId = secondBody.release!.id;
    assert.equal(uploads.length, 2);
    assert.ok(uploads[1]?.source.includes(oldToken));

    const readRows = () =>
      all<{
        id: string;
        worker_module: string;
        worker_metadata: string;
      }>(
        `SELECT id, worker_module, worker_metadata FROM project_releases
          WHERE project_id = ? ORDER BY id ASC`,
        [project.id]
      );
    const beforeRows = await readRows();
    const beforeById = new Map(beforeRows.map((row) => [row.id, row]));

    process.env.FORGEPILOT_APP_SECRETS_KEY = newKey;
    const uploadedBefore = uploads.length;
    const rotated = await withCloudflareStub(handler, () =>
      rotateAppSecrets({
        encryptionKey: newKey,
        oldEncryptionKey: oldKey,
        uploadActive: { credentials: CREDENTIALS },
      })
    );
    assert.equal(rotated.result.ok, true);
    assert.equal(rotated.result.settings.unreadable.length, 0);
    const releaseRotation = rotated.result.releaseTokens;
    assert.ok(releaseRotation);
    assert.equal(releaseRotation.failed.length, 0);
    assert.equal(releaseRotation.uploadFailures.length, 0);
    assert.ok(releaseRotation.reissued >= 2);
    assert.equal(
      releaseRotation.activeReleases,
      1,
      'only the active release with an app token is uploaded'
    );
    assert.equal(releaseRotation.uploaded, 1);

    const afterRows = await readRows();
    assert.equal(afterRows.length, 2);
    assert.ok(afterRows.some((row) => row.id === firstId));
    assert.ok(afterRows.some((row) => row.id === secondId));
    for (const row of afterRows) {
      assert.ok(
        row.worker_module.includes(newToken),
        'every stored release, including the rollback copy, carries the new token'
      );
      assert.equal(row.worker_module.includes(oldToken), false);
      assert.equal(
        row.worker_metadata,
        beforeById.get(row.id)?.worker_metadata,
        'release metadata is unchanged'
      );
    }
    assert.equal(uploads.length, uploadedBefore + 1);
    const uploaded = uploads[uploadedBefore];
    assert.equal(uploaded?.workerName, productionName);
    assert.ok(uploaded?.source.includes(newToken));
    assert.equal(uploaded?.source.includes(oldToken), false);

    const secondRun = await rotateAppSecrets({
      encryptionKey: newKey,
      oldEncryptionKey: oldKey,
    });
    assert.equal(secondRun.ok, true);
    assert.equal(
      secondRun.releaseTokens?.reissued,
      0,
      'reissuing the same key is idempotent'
    );
    assert.ok((secondRun.releaseTokens?.alreadyCurrent ?? 0) >= 2);
    assert.equal(secondRun.releaseTokens?.activeReleases, 1);
  } finally {
    if (savedKey === undefined) delete process.env.FORGEPILOT_APP_SECRETS_KEY;
    else process.env.FORGEPILOT_APP_SECRETS_KEY = savedKey;
  }
});

test('release token rotation rejects a wrong-project Worker name and retries a failed active upload', async () => {
  const oldKey = 'release-retry-old-app-secrets-key-12345';
  const newKey = 'release-retry-new-app-secrets-key-67890';
  const savedKey = process.env.FORGEPILOT_APP_SECRETS_KEY;
  const project = await savePassingProject('rel-api-key-retry');
  const productionName = productionWorkerName(project.id);
  const uploads: Upload[] = [];
  let failUploads = false;
  const handler = (url: string, init?: RequestInit) =>
    baseCloudflareHandler(url, init, uploads, project.id, { failUploads });
  try {
    process.env.FORGEPILOT_APP_SECRETS_KEY = oldKey;
    const created = await withCloudflareStub(handler, () =>
      createReleaseRoute(
        jsonRequest(
          'http://localhost/api/deploy/releases',
          { projectId: project.id, userAuthorized: true },
          cookie
        )
      )
    );
    assert.equal(created.result.status, 201);
    const createdBody = (await created.result.json()) as {
      release?: { id: string };
    };
    const releaseId = createdBody.release!.id;
    const oldToken = publishedAppEnvToken(project.id, oldKey);
    const newToken = publishedAppEnvToken(project.id, newKey);
    assert.ok(uploads[0]?.source.includes(oldToken));

    const wrongWorker = productionWorkerName('some-other-project');
    await run('UPDATE project_releases SET worker_name = ? WHERE id = ?', [
      wrongWorker,
      releaseId,
    ]);
    process.env.FORGEPILOT_APP_SECRETS_KEY = newKey;
    const wrong = await withCloudflareStub(handler, () =>
      rotateAppSecrets({
        encryptionKey: newKey,
        oldEncryptionKey: oldKey,
        uploadActive: { credentials: CREDENTIALS },
      })
    );
    const wrongFailures =
      wrong.result.releaseTokens?.uploadFailures.filter(
        (failure) => failure.releaseId === releaseId
      ) ?? [];
    assert.equal(wrongFailures.length, 1);
    assert.match(
      wrongFailures[0]?.reason ?? '',
      /not this app's production Worker/
    );
    assert.equal(
      uploads.some((upload) => upload.workerName === wrongWorker),
      false,
      'a stored release cannot upload to another project Worker'
    );
    assert.equal(wrong.result.ok, false);

    await run('UPDATE project_releases SET worker_name = ? WHERE id = ?', [
      productionName,
      releaseId,
    ]);
    failUploads = true;
    const failed = await withCloudflareStub(handler, () =>
      rotateAppSecrets({
        encryptionKey: newKey,
        oldEncryptionKey: oldKey,
        uploadActive: { credentials: CREDENTIALS },
      })
    );
    const failedUploads =
      failed.result.releaseTokens?.uploadFailures.filter(
        (failure) => failure.releaseId === releaseId
      ) ?? [];
    assert.equal(failedUploads.length, 1);
    assert.match(failedUploads[0]?.reason ?? '', /Upload rejected by test/);
    assert.equal(failed.result.ok, false);

    failUploads = false;
    const beforeRetry = uploads.length;
    const retry = await withCloudflareStub(handler, () =>
      rotateAppSecrets({
        encryptionKey: newKey,
        oldEncryptionKey: oldKey,
        uploadActive: { credentials: CREDENTIALS },
      })
    );
    assert.equal(retry.result.ok, true);
    assert.equal(retry.result.releaseTokens?.reissued, 0);
    const ourUploads = uploads
      .slice(beforeRetry)
      .filter((upload) => upload.workerName === productionName);
    assert.equal(ourUploads.length, 1);
    assert.ok(ourUploads[0]?.source.includes(newToken));
    assert.equal(ourUploads[0]?.source.includes(oldToken), false);
    const [row] = await all<{ worker_module: string }>(
      'SELECT worker_module FROM project_releases WHERE id = ?',
      [releaseId]
    );
    assert.ok(row?.worker_module.includes(newToken));
    assert.equal(row?.worker_module.includes(oldToken), false);
  } finally {
    if (savedKey === undefined) delete process.env.FORGEPILOT_APP_SECRETS_KEY;
    else process.env.FORGEPILOT_APP_SECRETS_KEY = savedKey;
  }
});
