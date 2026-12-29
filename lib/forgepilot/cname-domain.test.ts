import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject, DeploymentRecord } from './types';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
for (const key of [
  'CLOUDFLARE_API_TOKEN',
  'CF_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_SAAS_ZONE',
  'CLOUDFLARE_CNAME_TARGET',
  'APP_URL',
  'NEXT_PUBLIC_APP_URL',
]) {
  delete process.env[key];
}

const { GET: listDomainsRoute, POST: connectDomainRoute } = await import(
  '@/app/api/deploy/domains/route'
);
const { DELETE: disconnectDomainRoute } = await import(
  '@/app/api/deploy/domains/[id]/route'
);
const { POST: checkDomainRoute } = await import(
  '@/app/api/deploy/domains/[id]/check/route'
);
const {
  detachCustomDomainsForProjects,
  moveProjectDomainsToWorker,
  releaseRemovedProjectDomains,
  resolveCnameSaasConfig,
} = await import('./custom-domain');
const { LEGACY_WORKSPACE_ID, writePlatformState } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, sessionCookieName } = await import(
  './auth'
);
const { all, run } = await import('./db');
const { previewWorkerName, productionWorkerName } = await import(
  './preview-names'
);

const ACCOUNT_ID = 'acct-cname-test';
const SAAS_ZONE_ID = 'zone-saas-test';
const SAAS_ZONE = 'saas-platform.test';
const CNAME_TARGET = `customers.${SAAS_ZONE}`;
const FALLBACK_ORIGIN = `proxy-fallback.${SAAS_ZONE}`;
const CREDENTIALS = { token: 'token', accountId: ACCOUNT_ID };

let dbDir = '';
let cookie = '';
let viewerWorkspaceId = '';
let viewerCookie = '';
let otherWriterCookie = '';

interface CloudflareCall {
  url: string;
  method: string;
  body: unknown;
}

interface FakeRoute {
  id: string;
  pattern: string;
  script?: string;
}

interface FakeCustomHostname {
  id: string;
  hostname: string;
  status: string;
  ssl: {
    status: string;
    validation_errors?: Array<{ message: string }>;
  };
  verification_errors?: string[];
}

interface FakeDnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonRequest(
  url: string,
  body: unknown,
  options: { cookie?: string; method?: string } = {}
): Request {
  return new Request(url, {
    method: options.method ?? 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function postRequest(url: string, sessionCookie?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

function getRequest(url: string, sessionCookie?: string): Request {
  return new Request(url, {
    headers: sessionCookie ? { cookie: sessionCookie } : {},
  });
}

function context(id: string) {
  return { params: Promise.resolve({ id }) };
}

class FakeCloudflare {
  calls: CloudflareCall[] = [];
  routes: FakeRoute[] = [];
  customHostnames: FakeCustomHostname[] = [];
  dnsRecords: FakeDnsRecord[] = [];
  fallbackOrigin: string | null = null;
  fallbackStatus = 'active';
  fallbackErrors: string[] = [];
  fallbackPutStatus: string | null = null;
  fallbackPutErrors: string[] = [];
  zoneStatus = 'active';
  zoneMissing = false;
  failCustomHostnameCreate = false;
  failFallbackPut = false;
  failCustomHostnameDelete = false;
  private dnsSeq = 0;
  private hostnameSeq = 0;
  private routeSeq = 0;

  private zone() {
    return {
      id: SAAS_ZONE_ID,
      name: SAAS_ZONE,
      status: this.zoneStatus,
      name_servers: ['anna.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
      account: { id: ACCOUNT_ID },
    };
  }

  fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // Keep the raw body for assertions.
      }
    }
    this.calls.push({ url, method, body });

    const apiPath = parsed.pathname.startsWith('/client/v4')
      ? parsed.pathname.slice('/client/v4'.length)
      : parsed.pathname;
    const ok = (result: unknown) => jsonResponse({ success: true, result });
    const fail = (status: number, code: number, message: string) =>
      jsonResponse({ success: false, errors: [{ code, message }] }, status);
    const unexpected = () =>
      fail(500, 9999, `Unexpected Cloudflare call: ${method} ${url}`);

    if (method === 'GET' && apiPath === '/zones') {
      const name = parsed.searchParams.get('name');
      return ok(this.zoneMissing || name !== SAAS_ZONE ? [] : [this.zone()]);
    }

    if (apiPath === `/zones/${SAAS_ZONE_ID}/dns_records`) {
      if (method === 'GET') {
        const name = parsed.searchParams.get('name');
        return ok(
          name
            ? this.dnsRecords.filter(
                (record) =>
                  record.name.toLowerCase() === name.toLowerCase()
              )
            : this.dnsRecords
        );
      }
      if (method === 'POST') {
        const raw = body as {
          type: string;
          name: string;
          content: string;
          proxied?: boolean;
        };
        const record: FakeDnsRecord = {
          id: `dns-${++this.dnsSeq}`,
          type: raw.type,
          name: raw.name,
          content: raw.content,
          proxied: raw.proxied === true,
        };
        this.dnsRecords.push(record);
        return ok(record);
      }
      return unexpected();
    }

    if (apiPath === `/zones/${SAAS_ZONE_ID}/custom_hostnames/fallback_origin`) {
      if (method === 'GET') {
        if (!this.fallbackOrigin) {
          return fail(404, 1000, 'fallback origin not found');
        }
        return ok({
          origin: this.fallbackOrigin,
          status: this.fallbackStatus,
          ...(this.fallbackErrors.length > 0
            ? { errors: this.fallbackErrors }
            : {}),
        });
      }
      if (method === 'PUT') {
        if (this.failFallbackPut) {
          return fail(403, 9109, 'Unauthorized to access requested resource');
        }
        const raw = body as { origin: string };
        this.fallbackOrigin = raw.origin;
        return ok({
          origin: raw.origin,
          status: this.fallbackPutStatus ?? 'active',
          ...(this.fallbackPutErrors.length > 0
            ? { errors: this.fallbackPutErrors }
            : {}),
        });
      }
      return unexpected();
    }

    if (apiPath === `/zones/${SAAS_ZONE_ID}/custom_hostnames`) {
      if (method === 'GET') {
        const hostname = parsed.searchParams.get('hostname');
        return ok(
          hostname
            ? this.customHostnames.filter(
                (item) => item.hostname.toLowerCase() === hostname.toLowerCase()
              )
            : this.customHostnames
        );
      }
      if (method === 'POST') {
        if (this.failCustomHostnameCreate) {
          return fail(403, 9109, 'Unauthorized to access requested resource');
        }
        const raw = body as { hostname: string };
        const hostname: FakeCustomHostname = {
          id: `ch-${++this.hostnameSeq}`,
          hostname: raw.hostname,
          status: 'pending',
          ssl: { status: 'pending_validation' },
          verification_errors: [],
        };
        this.customHostnames.push(hostname);
        return ok(hostname);
      }
      return unexpected();
    }

    const hostnamePrefix = `/zones/${SAAS_ZONE_ID}/custom_hostnames/`;
    if (apiPath.startsWith(hostnamePrefix)) {
      const id = decodeURIComponent(apiPath.slice(hostnamePrefix.length));
      const index = this.customHostnames.findIndex((item) => item.id === id);
      if (index < 0) return fail(404, 1000, 'custom hostname not found');
      if (method === 'GET') return ok(this.customHostnames[index]);
      if (method === 'DELETE') {
        if (this.failCustomHostnameDelete) {
          return fail(500, 1000, 'custom hostname is locked');
        }
        this.customHostnames.splice(index, 1);
        return ok({ id });
      }
      return unexpected();
    }

    if (apiPath === `/zones/${SAAS_ZONE_ID}/workers/routes`) {
      if (method === 'GET') return ok(this.routes);
      if (method === 'POST') {
        const raw = body as { pattern: string; script?: string };
        const route: FakeRoute = {
          id: `rt-${++this.routeSeq}`,
          pattern: raw.pattern,
          ...(raw.script ? { script: raw.script } : {}),
        };
        this.routes.push(route);
        return ok(route);
      }
      return unexpected();
    }

    const routePrefix = `/zones/${SAAS_ZONE_ID}/workers/routes/`;
    if (apiPath.startsWith(routePrefix)) {
      const id = decodeURIComponent(apiPath.slice(routePrefix.length));
      const index = this.routes.findIndex((route) => route.id === id);
      if (index < 0) return fail(404, 1000, 'route not found');
      if (method === 'PUT') {
        const raw = body as { pattern: string; script?: string | null };
        this.routes[index] = {
          id,
          pattern: raw.pattern,
          ...(typeof raw.script === 'string' && raw.script
            ? { script: raw.script }
            : {}),
        };
        return ok(this.routes[index]);
      }
      if (method === 'DELETE') {
        this.routes.splice(index, 1);
        return ok({ id });
      }
      return unexpected();
    }

    return unexpected();
  };
}

async function withCloudflare(
  fake: FakeCloudflare,
  runRequest: () => Promise<Response>,
  env: {
    saasZone?: string | null;
    cnameTarget?: string | null;
    appUrl?: string | null;
  } = {}
): Promise<Response> {
  const keys = [
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_SAAS_ZONE',
    'CLOUDFLARE_CNAME_TARGET',
    'APP_URL',
    'NEXT_PUBLIC_APP_URL',
  ] as const;
  const saved: Partial<Record<(typeof keys)[number], string>> = {};
  for (const key of keys) {
    if (process.env[key] !== undefined) saved[key] = process.env[key];
  }
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT_ID;
  if (env.saasZone === null) delete process.env.CLOUDFLARE_SAAS_ZONE;
  else process.env.CLOUDFLARE_SAAS_ZONE = env.saasZone ?? SAAS_ZONE;
  if (env.cnameTarget) process.env.CLOUDFLARE_CNAME_TARGET = env.cnameTarget;
  else delete process.env.CLOUDFLARE_CNAME_TARGET;
  delete process.env.APP_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;
  if (env.appUrl) process.env.APP_URL = env.appUrl;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch as unknown as typeof fetch;
  try {
    return await runRequest();
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function publishedDeployment(projectId: string): DeploymentRecord {
  const worker = previewWorkerName(projectId);
  return {
    id: `dep-${projectId}`,
    environment: 'preview',
    provider: 'Cloudflare Workers',
    status: 'deployed',
    url: `https://${worker}.acct-test.workers.dev`,
    verifiedAt: new Date(0).toISOString(),
    timestamp: new Date(0).toISOString(),
    userAuthorized: true,
    credentialsConfigured: true,
    notes: 'Published for a CNAME domain test.',
  };
}

async function saveProject(
  projectId: string,
  options: { workspaceId?: string } = {}
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project: BuildProject = {
    ...seed,
    id: projectId,
    name: `CNAME ${projectId}`,
    deployments: [publishedDeployment(projectId)],
  };
  await writePlatformState(options.workspaceId ?? LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

async function connectCname(
  project: BuildProject,
  hostname: string,
  fake: FakeCloudflare
): Promise<Response> {
  return withCloudflare(fake, () =>
    connectDomainRoute(
      jsonRequest(
        'http://localhost/api/deploy/domains',
        { projectId: project.id, hostname, connection: 'cname' },
        { cookie }
      )
    )
  );
}

async function checkCname(
  domainId: string,
  fake: FakeCloudflare,
  sessionCookie: string = cookie
): Promise<Response> {
  return withCloudflare(fake, () =>
    checkDomainRoute(
      postRequest(
        `http://localhost/api/deploy/domains/${domainId}/check`,
        sessionCookie
      ),
      context(domainId)
    )
  );
}

function bodyObject(call: CloudflareCall | undefined): Record<string, unknown> {
  return (call?.body ?? {}) as Record<string, unknown>;
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-cname-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();

  const owner = await createAccount({
    email: 'cname-owner@example.com',
    password: 'correct-horse-battery-staple',
    name: 'CNAME Owner',
  });
  assert.equal(owner.workspaceId, LEGACY_WORKSPACE_ID);
  cookie = `${sessionCookieName()}=${await createSession(owner.id)}`;

  const viewer = await createAccount({
    email: 'cname-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'CNAME Viewer',
  });
  await run(
    'UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?',
    ['viewer', viewer.workspaceId, viewer.id]
  );
  viewerWorkspaceId = viewer.workspaceId;
  viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;

  const other = await createAccount({
    email: 'cname-other@example.com',
    password: 'correct-horse-battery-staple',
    name: 'CNAME Other',
  });
  otherWriterCookie = `${sessionCookieName()}=${await createSession(other.id)}`;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('CNAME SaaS config resolves defaults, custom targets and refuses unsafe setup', () => {
  assert.deepEqual(
    resolveCnameSaasConfig({ CLOUDFLARE_SAAS_ZONE: SAAS_ZONE }),
    {
      zoneName: SAAS_ZONE,
      cnameTarget: CNAME_TARGET,
      fallbackOrigin: FALLBACK_ORIGIN,
    }
  );
  assert.deepEqual(
    resolveCnameSaasConfig({
      CLOUDFLARE_SAAS_ZONE: SAAS_ZONE,
      CLOUDFLARE_CNAME_TARGET: `connect.${SAAS_ZONE}`,
    })?.cnameTarget,
    `connect.${SAAS_ZONE}`
  );
  assert.equal(
    resolveCnameSaasConfig({ APP_URL: `https://app.${SAAS_ZONE}/docs` })
      ?.zoneName,
    SAAS_ZONE
  );
  assert.equal(
    resolveCnameSaasConfig({ CLOUDFLARE_SAAS_ZONE: 'bad zone' }),
    null
  );
  assert.equal(
    resolveCnameSaasConfig({
      CLOUDFLARE_SAAS_ZONE: SAAS_ZONE,
      CLOUDFLARE_CNAME_TARGET: 'customers.other.test',
    }),
    null,
    'the CNAME target must be inside the SaaS zone'
  );
  assert.equal(
    resolveCnameSaasConfig({
      CLOUDFLARE_SAAS_ZONE: SAAS_ZONE,
      CLOUDFLARE_CNAME_TARGET: FALLBACK_ORIGIN,
    }),
    null,
    'the CNAME target cannot be the fallback origin'
  );
});

test('CNAME connect creates SaaS hostname and routes, then waits for HTTPS and preserves DNS', async () => {
  const project = await saveProject('proj-cname-connect');
  const workerName = previewWorkerName(project.id);
  const fake = new FakeCloudflare();

  const connect = await connectCname(
    project,
    'https://App.Example.org/landing',
    fake
  );
  assert.equal(connect.status, 201);
  const body = (await connect.json()) as {
    createdZone?: boolean;
    message?: string;
    warning?: string;
    domain?: {
      id: string;
      hostname: string;
      zoneName: string;
      zoneId: string;
      zoneStatus: string;
      nameServers: string[];
      workerName: string;
      connectionMode: string;
      cnameTarget: string | null;
      saasZoneId: string | null;
      customHostnameId: string | null;
      saasRouteId: string | null;
      status: string;
      httpsStatus: string;
      lastError: string | null;
    };
  };
  assert.equal(body.createdZone, false);
  assert.equal(body.domain?.hostname, 'app.example.org');
  assert.equal(body.domain?.zoneName, 'example.org');
  assert.equal(body.domain?.zoneId, '');
  assert.equal(body.domain?.zoneStatus, 'external');
  assert.deepEqual(body.domain?.nameServers, []);
  assert.equal(body.domain?.workerName, workerName);
  assert.equal(body.domain?.connectionMode, 'cname');
  assert.equal(body.domain?.cnameTarget, CNAME_TARGET);
  assert.equal(body.domain?.saasZoneId, SAAS_ZONE_ID);
  assert.equal(body.domain?.customHostnameId, 'ch-1');
  assert.equal(
    body.domain?.saasRouteId,
    fake.routes.find((route) => route.pattern === 'app.example.org/*')?.id
  );
  assert.equal(body.domain?.status, 'pending_dns');
  assert.equal(body.domain?.httpsStatus, 'pending');
  assert.equal(body.domain?.lastError, null);
  assert.equal(body.warning, undefined);
  assert.match(body.message ?? '', new RegExp(CNAME_TARGET.replace(/\./g, '\\.')));
  assert.match(body.message ?? '', /Keep your name servers/);
  assert.match(body.message ?? '', /Check status/);

  assert.equal(
    fake.calls.some((call) => call.method === 'POST' && call.url.endsWith('/zones')),
    false,
    'CNAME connection never creates a Cloudflare zone'
  );
  assert.equal(
    fake.calls.some((call) => call.url.includes('/workers/domains')),
    false,
    'CNAME connection never uses Worker custom domains'
  );
  const dnsCreates = fake.calls.filter(
    (call) => call.method === 'POST' && call.url.includes('/dns_records')
  );
  assert.equal(dnsCreates.length, 2);
  assert.deepEqual(bodyObject(dnsCreates[0]), {
    type: 'AAAA',
    name: FALLBACK_ORIGIN,
    content: '100::',
    proxied: true,
    ttl: 1,
  });
  assert.deepEqual(bodyObject(dnsCreates[1]), {
    type: 'CNAME',
    name: CNAME_TARGET,
    content: FALLBACK_ORIGIN,
    proxied: true,
    ttl: 1,
  });
  const fallbackPut = fake.calls.find(
    (call) =>
      call.method === 'PUT' && call.url.endsWith('/custom_hostnames/fallback_origin')
  );
  assert.deepEqual(fallbackPut?.body, { origin: FALLBACK_ORIGIN });
  const hostnameCreate = fake.calls.find(
    (call) =>
      call.method === 'POST' && call.url.endsWith('/custom_hostnames')
  );
  assert.deepEqual(hostnameCreate?.body, {
    hostname: 'app.example.org',
    ssl: { method: 'http', type: 'dv' },
  });

  const routeCreates = fake.calls.filter(
    (call) =>
      call.method === 'POST' && call.url.endsWith('/workers/routes')
  );
  assert.equal(routeCreates.length, 4);
  assert.deepEqual(
    routeCreates.map((call) => bodyObject(call)),
    [
      { pattern: 'app.example.org/.well-known/pki-validation/*' },
      { pattern: 'app.example.org/.well-known/acme-challenge/*' },
      { pattern: 'app.example.org/.well-known/cf-custom-hostname-challenge/*' },
      { pattern: 'app.example.org/*', script: workerName },
    ]
  );
  assert.equal(
    fake.routes.filter((route) => !route.script).length,
    3,
    'validation paths bypass the Worker'
  );
  assert.equal(
    fake.routes.find((route) => route.pattern === 'app.example.org/*')?.script,
    workerName
  );
  assert.equal(fake.fallbackOrigin, FALLBACK_ORIGIN);
  assert.equal(fake.dnsRecords.length, 2);

  const domainId = body.domain?.id;
  assert.ok(domainId);

  // First check: hostname is active but the certificate is still pending.
  fake.customHostnames[0]!.status = 'active';
  fake.customHostnames[0]!.ssl.status = 'pending_validation';
  const beforeCheckCalls = fake.calls.length;
  const firstCheck = await checkCname(domainId, fake);
  assert.equal(firstCheck.status, 200);
  const firstBody = (await firstCheck.json()) as {
    domain?: { status: string; httpsStatus: string; verifiedAt: string | null };
    message?: string;
  };
  assert.equal(firstBody.domain?.status, 'pending_certificate');
  assert.equal(firstBody.domain?.httpsStatus, 'pending');
  assert.equal(firstBody.domain?.verifiedAt, null);
  assert.match(firstBody.message ?? '', /issuing the HTTPS certificate/);
  const checkCalls = fake.calls.slice(beforeCheckCalls);
  assert.equal(
    checkCalls.some(
      (call) =>
        (call.method === 'POST' || call.method === 'PUT' || call.method === 'DELETE') &&
        call.url.includes('/workers/routes')
    ),
    false,
    'an existing route set is reused without writes'
  );
  assert.equal(
    checkCalls.some((call) => call.method === 'POST' && call.url.includes('dns_records')),
    false
  );

  // Second check: the certificate is active, so the address is live.
  fake.customHostnames[0]!.ssl.status = 'active';
  const secondCheck = await checkCname(domainId, fake);
  assert.equal(secondCheck.status, 200);
  const secondBody = (await secondCheck.json()) as {
    domain?: {
      status: string;
      httpsStatus: string;
      verifiedAt: string | null;
      lastError: string | null;
    };
    message?: string;
  };
  assert.equal(secondBody.domain?.status, 'active');
  assert.equal(secondBody.domain?.httpsStatus, 'active');
  assert.ok(secondBody.domain?.verifiedAt);
  assert.equal(secondBody.domain?.lastError, null);
  assert.match(secondBody.message ?? '', /HTTPS is on/);

  // A missing validation bypass route is restored on the next check.
  const bypass = fake.routes.find(
    (route) => route.pattern === 'app.example.org/.well-known/pki-validation/*'
  );
  assert.ok(bypass);
  fake.routes = fake.routes.filter((route) => route.id !== bypass.id);
  const repairBefore = fake.calls.length;
  const repairCheck = await checkCname(domainId, fake);
  assert.equal(repairCheck.status, 200);
  const repairCalls = fake.calls.slice(repairBefore);
  const repairs = repairCalls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/workers/routes')
  );
  assert.equal(repairs.length, 1);
  assert.deepEqual(repairs[0]?.body, {
    pattern: 'app.example.org/.well-known/pki-validation/*',
  });
  assert.equal(
    repairCalls.some((call) => call.method === 'PUT' || call.method === 'DELETE'),
    false
  );

  // Listing includes the CNAME mode and target for the panel.
  const listed = await withCloudflare(fake, () =>
    listDomainsRoute(
      getRequest(
        `http://localhost/api/deploy/domains?projectId=${encodeURIComponent(project.id)}`,
        cookie
      )
    )
  );
  assert.equal(listed.status, 200);
  const listBody = (await listed.json()) as {
    cnameAvailable?: boolean;
    domains?: Array<{
      connectionMode?: string;
      cnameTarget?: string | null;
      status?: string;
    }>;
  };
  assert.equal(listBody.cnameAvailable, true);
  assert.equal(listBody.domains?.length, 1);
  assert.equal(listBody.domains?.[0]?.connectionMode, 'cname');
  assert.equal(listBody.domains?.[0]?.cnameTarget, CNAME_TARGET);
  assert.equal(listBody.domains?.[0]?.status, 'active');

  // Reusing the SaaS zone for another app does not create a duplicate target
  // or fallback origin record.
  const otherProject = await saveProject('proj-cname-connect-two');
  const priorDnsCreates = fake.calls.filter(
    (call) => call.method === 'POST' && call.url.includes('/dns_records')
  ).length;
  const secondConnect = await connectCname(
    otherProject,
    'shop.example.net',
    fake
  );
  assert.equal(secondConnect.status, 201);
  const secondConnectBody = (await secondConnect.json()) as {
    domain?: { customHostnameId?: string | null; status?: string };
  };
  assert.equal(secondConnectBody.domain?.customHostnameId, 'ch-2');
  assert.equal(secondConnectBody.domain?.status, 'pending_dns');
  assert.equal(
    fake.calls.filter(
      (call) => call.method === 'POST' && call.url.includes('/dns_records')
    ).length,
    priorDnsCreates,
    'the CNAME target and fallback DNS records are reused'
  );
  assert.equal(
    fake.calls.filter(
      (call) =>
        call.method === 'PUT' &&
        call.url.endsWith('/custom_hostnames/fallback_origin')
    ).length,
    1,
    'an active fallback origin is reused'
  );
});

test('CNAME connect refuses root domains, bad options and missing SaaS setup honestly', async () => {
  const project = await saveProject('proj-cname-guards');
  const fake = new FakeCloudflare();

  for (const root of ['example.org', 'example.com.eg', 'example.co.ae']) {
    const apex = await connectCname(project, root, fake);
    assert.equal(apex.status, 400, `${root} is a root domain`);
    const apexBody = (await apex.json()) as { code?: string; error?: string };
    assert.equal(apexBody.code, 'invalid_hostname');
    assert.match(apexBody.error ?? '', /root domain/);
    assert.equal(fake.calls.length, 0);
  }

  const reserved = await connectCname(project, `app.${SAAS_ZONE}`, fake);
  assert.equal(reserved.status, 400);
  const reservedBody = (await reserved.json()) as { code?: string; error?: string };
  assert.equal(reservedBody.code, 'invalid_hostname');
  assert.match(reservedBody.error ?? '', /belongs to ForgePilot/);
  assert.equal(fake.calls.length, 0);

  const invalidConnection = await withCloudflare(fake, () =>
    connectDomainRoute(
      jsonRequest(
        'http://localhost/api/deploy/domains',
        {
          projectId: project.id,
          hostname: 'bad-connection.example.org',
          connection: 'ftp',
        },
        { cookie }
      )
    )
  );
  assert.equal(invalidConnection.status, 400);
  const invalidBody = (await invalidConnection.json()) as { code?: string };
  assert.equal(invalidBody.code, 'invalid_connection');
  assert.equal(fake.calls.length, 0);

  const unconfigured = await withCloudflare(
    fake,
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          {
            projectId: project.id,
            hostname: 'unconfigured.example.org',
            connection: 'cname',
          },
          { cookie }
        )
      ),
    { saasZone: null, appUrl: null }
  );
  assert.equal(unconfigured.status, 503);
  const unconfiguredBody = (await unconfigured.json()) as {
    code?: string;
    error?: string;
  };
  assert.equal(unconfiguredBody.code, 'cname_not_configured');
  assert.match(unconfiguredBody.error ?? '', /not set up on this ForgePilot server/);
  assert.equal(fake.calls.length, 0);

  fake.zoneMissing = true;
  const missingZone = await connectCname(
    project,
    'missing-zone.example.org',
    fake
  );
  assert.equal(missingZone.status, 503);
  const missingBody = (await missingZone.json()) as { code?: string; error?: string };
  assert.equal(missingBody.code, 'cname_not_configured');
  assert.match(missingBody.error ?? '', /need an active Cloudflare zone/);
  assert.equal(
    fake.calls.some((call) => call.method !== 'GET'),
    false
  );

  fake.zoneMissing = false;
  fake.zoneStatus = 'pending';
  const pendingZone = await connectCname(
    project,
    'pending-zone.example.org',
    fake
  );
  assert.equal(pendingZone.status, 503);
  const pendingBody = (await pendingZone.json()) as { code?: string; error?: string };
  assert.equal(pendingBody.code, 'cname_not_configured');
  assert.match(pendingBody.error ?? '', /active in Cloudflare/);

  fake.zoneStatus = 'active';
  fake.failFallbackPut = true;
  fake.dnsRecords = [];
  const failedSetup = await connectCname(
    project,
    'fallback-fail.example.org',
    fake
  );
  assert.equal(failedSetup.status, 502);
  const failedBody = (await failedSetup.json()) as { code?: string; error?: string };
  assert.equal(failedBody.code, 'saas_failed');
  assert.match(failedBody.error ?? '', /fallback origin/);
  assert.match(failedBody.error ?? '', /SSL and Certificates: Edit/);
  assert.equal(
    fake.customHostnames.length,
    0,
    'no custom hostname exists when SaaS setup fails'
  );

  const rows = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE project_id = ?',
    [project.id]
  );
  assert.equal(rows.length, 0, 'failed setup does not save an unusable address');
});

test('CNAME routes enforce workspace permissions and refuse duplicates before Cloudflare', async () => {
  const project = await saveProject('proj-cname-permissions');
  const fake = new FakeCloudflare();
  const connect = await connectCname(project, 'permissions.example.org', fake);
  assert.equal(connect.status, 201);
  const connected = (await connect.json()) as { domain?: { id: string } };
  const domainId = connected.domain?.id;
  assert.ok(domainId);

  const viewerProject = await saveProject('proj-cname-viewer', {
    workspaceId: viewerWorkspaceId,
  });
  const freshFake = new FakeCloudflare();
  const viewerConnect = await withCloudflare(freshFake, () =>
    connectDomainRoute(
      jsonRequest(
        'http://localhost/api/deploy/domains',
        {
          projectId: viewerProject.id,
          hostname: 'viewer.example.org',
          connection: 'cname',
        },
        { cookie: viewerCookie }
      )
    )
  );
  assert.equal(viewerConnect.status, 403);
  assert.equal(freshFake.calls.length, 0);

  const otherCheck = await checkCname(domainId, freshFake, otherWriterCookie);
  assert.equal(otherCheck.status, 404);
  assert.equal(freshFake.calls.length, 0);

  const otherDelete = await withCloudflare(freshFake, () =>
    disconnectDomainRoute(
      new Request(`http://localhost/api/deploy/domains/${domainId}`, {
        method: 'DELETE',
        headers: { cookie: otherWriterCookie },
      }),
      context(domainId)
    )
  );
  assert.equal(otherDelete.status, 404);
  assert.equal(freshFake.calls.length, 0);

  const duplicate = await connectCname(
    project,
    'permissions.example.org',
    freshFake
  );
  assert.equal(duplicate.status, 409);
  const duplicateBody = (await duplicate.json()) as { code?: string };
  assert.equal(duplicateBody.code, 'hostname_in_use');
  assert.equal(freshFake.calls.length, 0);
});

test('disconnect removes CNAME routes and hostname, leaves DNS untouched, and retries after failure', async () => {
  const project = await saveProject('proj-cname-disconnect');
  const fake = new FakeCloudflare();
  fake.routes.push({ id: 'rt-other', pattern: 'other.example.net/*', script: 'other-worker' });
  const connect = await connectCname(project, 'disconnect.example.org', fake);
  assert.equal(connect.status, 201);
  const connected = (await connect.json()) as { domain?: { id: string } };
  const domainId = connected.domain?.id;
  assert.ok(domainId);
  assert.equal(fake.routes.length, 5, 'four address routes plus an unrelated route');

  fake.failCustomHostnameDelete = true;
  const failed = await withCloudflare(fake, () =>
    disconnectDomainRoute(
      new Request(`http://localhost/api/deploy/domains/${domainId}`, {
        method: 'DELETE',
        headers: { cookie },
      }),
      context(domainId)
    )
  );
  assert.equal(failed.status, 502);
  const failedBody = (await failed.json()) as { code?: string; error?: string };
  assert.equal(failedBody.code, 'detach_failed');
  assert.match(failedBody.error ?? '', /could not remove the CNAME connection/);
  const saved = await all<{
    status: string;
    custom_hostname_id: string | null;
    last_error: string | null;
  }>(
    'SELECT status, custom_hostname_id, last_error FROM project_domains WHERE id = ?',
    [domainId]
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.status, 'error');
  assert.equal(saved[0]?.custom_hostname_id, 'ch-1');
  assert.match(saved[0]?.last_error ?? '', /CNAME connection/);
  assert.equal(fake.customHostnames.length, 1);
  assert.deepEqual(fake.routes.map((route) => route.id), ['rt-other']);

  fake.failCustomHostnameDelete = false;
  const retried = await withCloudflare(fake, () =>
    disconnectDomainRoute(
      new Request(`http://localhost/api/deploy/domains/${domainId}`, {
        method: 'DELETE',
        headers: { cookie },
      }),
      context(domainId)
    )
  );
  assert.equal(retried.status, 200);
  const retriedBody = (await retried.json()) as {
    detached?: boolean;
    message?: string;
  };
  assert.equal(retriedBody.detached, true);
  assert.match(retriedBody.message ?? '', /Cloudflare removed the CNAME connection/);
  assert.match(retriedBody.message ?? '', /DNS records are unchanged/);
  assert.equal(fake.customHostnames.length, 0);
  assert.deepEqual(fake.routes.map((route) => route.id), ['rt-other']);
  const leftover = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE id = ?',
    [domainId]
  );
  assert.equal(leftover.length, 0);
  assert.equal(fake.dnsRecords.length, 2, 'user-facing DNS records are left in place');
  assert.equal(fake.fallbackOrigin, FALLBACK_ORIGIN);
  assert.equal(
    fake.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        (call.url.includes('/dns_records') ||
          call.url.endsWith(`/zones/${SAAS_ZONE_ID}`))
    ),
    false,
    'disconnect never deletes DNS records or the SaaS zone'
  );
});

test('CNAME certificate failures are reported, then recover when validation succeeds', async () => {
  const project = await saveProject('proj-cname-cert-failure');
  const fake = new FakeCloudflare();
  const connect = await connectCname(project, 'cert.example.org', fake);
  assert.equal(connect.status, 201);
  const connected = (await connect.json()) as { domain?: { id: string } };
  const domainId = connected.domain?.id;
  assert.ok(domainId);

  fake.customHostnames[0]!.status = 'active';
  fake.customHostnames[0]!.ssl = {
    status: 'validation_timed_out',
    validation_errors: [{ message: 'CAA records block issuance.' }],
  };
  const failed = await checkCname(domainId, fake);
  assert.equal(failed.status, 200);
  const failedBody = (await failed.json()) as {
    domain?: { status: string; httpsStatus: string; lastError: string | null };
    warning?: string;
  };
  assert.equal(failedBody.domain?.status, 'error');
  assert.equal(failedBody.domain?.httpsStatus, 'pending');
  assert.match(failedBody.domain?.lastError ?? '', /certificate status: validation_timed_out/);
  assert.match(failedBody.domain?.lastError ?? '', /CAA records block issuance/);
  assert.match(failedBody.domain?.lastError ?? '', /CNAME record points to/);
  assert.match(failedBody.warning ?? '', /validation_timed_out/);

  fake.customHostnames[0]!.ssl = { status: 'deployment_timed_out' };
  const timedOut = await checkCname(domainId, fake);
  assert.equal(timedOut.status, 200);
  const timedOutBody = (await timedOut.json()) as {
    domain?: { status: string; httpsStatus: string; lastError: string | null };
  };
  assert.equal(timedOutBody.domain?.status, 'error');
  assert.equal(timedOutBody.domain?.httpsStatus, 'pending');
  assert.match(
    timedOutBody.domain?.lastError ?? '',
    /certificate status: deployment_timed_out/
  );

  fake.customHostnames[0]!.ssl = { status: 'active' };
  const recovered = await checkCname(domainId, fake);
  assert.equal(recovered.status, 200);
  const recoveredBody = (await recovered.json()) as {
    domain?: { status: string; httpsStatus: string; lastError: string | null };
  };
  assert.equal(recoveredBody.domain?.status, 'active');
  assert.equal(recoveredBody.domain?.httpsStatus, 'active');
  assert.equal(recoveredBody.domain?.lastError, null);
});

test('CNAME setup reports unhealthy, still-preparing and unactivated fallback origins', async () => {
  const project = await saveProject('proj-cname-fallback-health');
  const fake = new FakeCloudflare();

  fake.fallbackOrigin = FALLBACK_ORIGIN;
  fake.fallbackStatus = 'deployment_timed_out';
  fake.fallbackErrors = ['DNS records are not setup correctly for the fallback origin.'];
  const callsBefore = fake.calls.length;
  const unhealthy = await connectCname(project, 'unhealthy.example.org', fake);
  assert.equal(unhealthy.status, 502);
  const unhealthyBody = (await unhealthy.json()) as { code?: string; error?: string };
  assert.equal(unhealthyBody.code, 'saas_failed');
  assert.match(unhealthyBody.error ?? '', /deployment_timed_out/);
  assert.match(unhealthyBody.error ?? '', /DNS records are not setup correctly/);
  const unhealthyCalls = fake.calls.slice(callsBefore);
  assert.equal(
    unhealthyCalls.some((call) => call.method === 'PUT' || call.method === 'POST'),
    false,
    'an unhealthy fallback origin is not reused or overwritten'
  );

  fake.fallbackErrors = [];
  fake.fallbackStatus = 'initializing';
  const preparingCalls = fake.calls.length;
  const preparing = await connectCname(project, 'preparing.example.org', fake);
  assert.equal(preparing.status, 502);
  const preparingBody = (await preparing.json()) as { code?: string; error?: string };
  assert.equal(preparingBody.code, 'saas_failed');
  assert.match(preparingBody.error ?? '', /still preparing the fallback origin/);
  assert.equal(
    fake.calls
      .slice(preparingCalls)
      .some((call) => call.method === 'PUT' || call.method === 'POST'),
    false
  );

  fake.fallbackOrigin = null;
  fake.fallbackStatus = 'active';
  fake.fallbackPutStatus = 'deployment_timed_out';
  fake.fallbackPutErrors = ['Fallback origin DNS is not proxied.'];
  const putCalls = fake.calls.length;
  const failedPut = await connectCname(project, 'failed-put.example.org', fake);
  assert.equal(failedPut.status, 502);
  const failedPutBody = (await failedPut.json()) as { code?: string; error?: string };
  assert.equal(failedPutBody.code, 'saas_failed');
  assert.match(failedPutBody.error ?? '', /could not activate/);
  assert.match(failedPutBody.error ?? '', /deployment_timed_out/);
  assert.match(failedPutBody.error ?? '', /Fallback origin DNS is not proxied/);
  assert.equal(
    fake.customHostnames.length,
    0,
    'no hostname is created when the fallback origin cannot activate'
  );
  const putCallsList = fake.calls.slice(putCalls);
  assert.equal(
    putCallsList.some(
      (call) => call.method === 'POST' && call.url.endsWith('/custom_hostnames')
    ),
    false
  );
  assert.equal(
    putCallsList.some(
      (call) => call.method === 'POST' && call.url.endsWith('/workers/routes')
    ),
    false
  );
  const rows = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE project_id = ?',
    [project.id]
  );
  assert.equal(rows.length, 0);
});

test('CNAME cleanup finds and removes an orphan hostname that has no saved id', async () => {
  const project = await saveProject('proj-cname-orphan');
  const fake = new FakeCloudflare();
  const connect = await connectCname(project, 'orphan.example.org', fake);
  assert.equal(connect.status, 201);
  const connected = (await connect.json()) as { domain?: { id: string } };
  const domainId = connected.domain?.id;
  assert.ok(domainId);

  // Simulate an interrupted sync: Cloudflare has the hostname and routes, but
  // the saved row only has the SaaS zone.
  await run(
    `UPDATE project_domains
        SET custom_hostname_id = NULL, saas_route_id = NULL
      WHERE id = ?`,
    [domainId]
  );
  assert.equal(fake.customHostnames[0]?.hostname, 'orphan.example.org');

  const callsBefore = fake.calls.length;
  const detach = await detachCustomDomainsForProjects(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    fake.fetch as unknown as typeof fetch,
    { includeProduction: true, removedProject: true }
  );
  assert.equal(detach.detached, 1);
  assert.equal(detach.failed, 0);
  assert.equal(fake.customHostnames.length, 0);
  assert.equal(fake.routes.length, 0);
  const cleanupCalls = fake.calls.slice(callsBefore);
  assert.equal(
    cleanupCalls.some(
      (call) =>
        call.method === 'GET' &&
        call.url.includes(
          `/custom_hostnames?hostname=orphan.example.org`
        )
    ),
    true,
    'cleanup looks up the hostname by name when no id was saved'
  );
  assert.equal(
    cleanupCalls.some(
      (call) =>
        call.method === 'DELETE' && call.url.endsWith('/custom_hostnames/ch-1')
    ),
    true
  );
  const row = await all<{
    custom_hostname_id: string | null;
    saas_zone_id: string | null;
    saas_route_id: string | null;
    status: string;
    last_error: string | null;
  }>(
    `SELECT custom_hostname_id, saas_zone_id, saas_route_id, status, last_error
       FROM project_domains WHERE id = ?`,
    [domainId]
  );
  assert.equal(row[0]?.custom_hostname_id, null);
  assert.equal(row[0]?.saas_zone_id, null);
  assert.equal(row[0]?.saas_route_id, null);
  assert.equal(row[0]?.status, 'error');
  assert.match(row[0]?.last_error ?? '', /app was removed/);
});

test('production release moves CNAME traffic to the production Worker, while preview cleanup and removal stay safe', async () => {
  const project = await saveProject('proj-cname-release');
  const fake = new FakeCloudflare();
  const connect = await connectCname(project, 'release.example.org', fake);
  assert.equal(connect.status, 201);
  const connected = (await connect.json()) as { domain?: { id: string } };
  const domainId = connected.domain?.id;
  assert.ok(domainId);
  fake.customHostnames[0]!.status = 'active';
  fake.customHostnames[0]!.ssl.status = 'active';
  const activeCheck = await checkCname(domainId, fake);
  assert.equal(activeCheck.status, 200);

  const productionName = productionWorkerName(project.id);
  const move = await moveProjectDomainsToWorker({
    workspaceId: LEGACY_WORKSPACE_ID,
    projectId: project.id,
    workerName: productionName,
    credentials: CREDENTIALS,
    fetchImpl: fake.fetch as unknown as typeof fetch,
  });
  assert.equal(move.moved, 1);
  assert.equal(move.failed, 0);
  const movedRow = await all<{
    worker_name: string;
    status: string;
    https_status: string;
    custom_hostname_id: string | null;
    saas_route_id: string | null;
  }>(
    `SELECT worker_name, status, https_status, custom_hostname_id, saas_route_id
       FROM project_domains WHERE id = ?`,
    [domainId]
  );
  assert.equal(movedRow[0]?.worker_name, productionName);
  assert.equal(movedRow[0]?.status, 'active');
  assert.equal(movedRow[0]?.https_status, 'active');
  assert.equal(movedRow[0]?.custom_hostname_id, 'ch-1');
  assert.equal(
    fake.routes.find((route) => route.pattern === 'release.example.org/*')
      ?.script,
    productionName
  );
  assert.equal(fake.customHostnames.length, 1, 'the custom hostname is kept');
  assert.equal(
    fake.calls.some((call) => call.url.includes('/workers/domains')),
    false
  );
  assert.equal(
    fake.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        (call.url.includes('/dns_records') ||
          call.url.endsWith(`/zones/${SAAS_ZONE_ID}`))
    ),
    false
  );

  // Removing or sweeping the preview Worker must keep a production CNAME address.
  const callsBeforePreviewCleanup = fake.calls.length;
  const previewDetach = await detachCustomDomainsForProjects(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    fake.fetch as unknown as typeof fetch
  );
  assert.equal(previewDetach.detached, 0);
  assert.equal(previewDetach.failed, 0);
  const previewRelease = await releaseRemovedProjectDomains(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    fake.fetch as unknown as typeof fetch
  );
  assert.equal(previewRelease.removed, 0);
  assert.equal(previewRelease.zonesDeleted, 0);
  assert.equal(fake.calls.length, callsBeforePreviewCleanup);

  // Removing the app detaches the CNAME resources, then removes the saved row
  // without touching DNS or any Cloudflare zone.
  const detach = await detachCustomDomainsForProjects(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    fake.fetch as unknown as typeof fetch,
    { includeProduction: true, removedProject: true }
  );
  assert.equal(detach.detached, 1);
  assert.equal(detach.failed, 0);
  assert.equal(fake.customHostnames.length, 0);
  assert.equal(fake.routes.length, 0);
  const disconnectedRow = await all<{
    status: string;
    custom_hostname_id: string | null;
    saas_route_id: string | null;
    last_error: string | null;
  }>(
    `SELECT status, custom_hostname_id, saas_route_id, last_error
       FROM project_domains WHERE id = ?`,
    [domainId]
  );
  assert.equal(disconnectedRow[0]?.status, 'error');
  assert.equal(disconnectedRow[0]?.custom_hostname_id, null);
  assert.equal(disconnectedRow[0]?.saas_route_id, null);
  assert.match(disconnectedRow[0]?.last_error ?? '', /app was removed/);

  const released = await releaseRemovedProjectDomains(
    LEGACY_WORKSPACE_ID,
    [project.id],
    CREDENTIALS,
    fake.fetch as unknown as typeof fetch,
    { includeProduction: true }
  );
  assert.equal(released.removed, 1);
  assert.equal(released.zonesDeleted, 0);
  const remaining = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE id = ?',
    [domainId]
  );
  assert.equal(remaining.length, 0);
  const zoneOwners = await all<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM domain_zones WHERE workspace_id = ?',
    [LEGACY_WORKSPACE_ID]
  );
  assert.equal(Number(zoneOwners[0]?.count ?? 0), 0);
  assert.equal(fake.dnsRecords.length, 2);
  assert.equal(
    fake.calls.some(
      (call) =>
        call.method === 'DELETE' &&
        (call.url.includes('/dns_records') ||
          call.url.endsWith(`/zones/${SAAS_ZONE_ID}`))
    ),
    false
  );
});
