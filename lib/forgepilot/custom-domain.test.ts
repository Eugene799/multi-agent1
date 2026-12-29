import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject, DeploymentRecord } from './types';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.CLOUDFLARE_API_TOKEN;
delete process.env.CF_API_TOKEN;
delete process.env.CLOUDFLARE_ACCOUNT_ID;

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
  certificateCoversHostname,
  certificateStateForHost,
  detachCustomDomainsForProjects,
  hostHasActiveCertificate,
  normalizeCustomHostname,
  releaseRemovedProjectDomains,
} = await import('./custom-domain');
const { LEGACY_WORKSPACE_ID, listAudit, writePlatformState } = await import(
  './store'
);
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, sessionCookieName } = await import(
  './auth'
);
const { all, run } = await import('./db');
const { previewWorkerName } = await import('./preview-names');

const ACCOUNT_ID = 'acct-domain-test';
const ZONE_ID = 'zone-example-test';
const NAMESERVERS = ['anna.ns.cloudflare.com', 'bob.ns.cloudflare.com'];

let dbDir = '';
let cookie = '';
let viewerCookie = '';
let viewerWorkspaceId = '';
let otherWriterCookie = '';
let otherWriterWorkspaceId = '';
let ownerId = '';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type CloudflareCall = { url: string; method: string; body: unknown };

async function withCloudflareStub(
  handler: (url: string, init?: RequestInit) => Response,
  run: () => Promise<Response>
): Promise<{ response: Response; calls: CloudflareCall[] }> {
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
    return { response: await run(), calls };
  } finally {
    globalThis.fetch = original;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  }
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
    notes: 'Published for a domain test.',
  };
}

async function saveProject(
  projectId: string,
  options: { published?: boolean; workspaceId?: string } = {}
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project: BuildProject = {
    ...seed,
    id: projectId,
    name: `Domain ${projectId}`,
    deployments:
      options.published === false ? [] : [publishedDeployment(projectId)],
  };
  await writePlatformState(options.workspaceId ?? LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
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

function pendingZoneResult(): Record<string, unknown> {
  return {
    id: ZONE_ID,
    name: 'example.com',
    status: 'pending',
    name_servers: NAMESERVERS,
    account: { id: ACCOUNT_ID },
  };
}

function zoneResult(
  id: string,
  name: string,
  status = 'active'
): Record<string, unknown> {
  return {
    id,
    name,
    status,
    name_servers: NAMESERVERS,
    account: { id: ACCOUNT_ID },
  };
}

function activeCertificateFor(host: string): Record<string, unknown>[] {
  return [
    {
      id: `pack-${host}`,
      status: 'active',
      hosts: [host],
      certificates: [{ id: `cert-${host}`, status: 'active', hosts: [host] }],
    },
  ];
}

function activeCertificatePacks(): Record<string, unknown>[] {
  return [
    {
      id: 'pack-app',
      status: 'active',
      hosts: [
        'example.com',
        '*.example.com',
        'www.example.com',
        'app.example.com',
        '*.app.example.com',
      ],
      certificates: [
        { id: 'cert-1', status: 'active', hosts: ['app.example.com'] },
      ],
    },
  ];
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-domains-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const owner = await createAccount({
    email: 'domains-owner@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Domain Owner',
  });
  assert.equal(owner.workspaceId, LEGACY_WORKSPACE_ID);
  ownerId = owner.id;
  cookie = `${sessionCookieName()}=${await createSession(owner.id)}`;

  const viewer = await createAccount({
    email: 'domains-viewer@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Domain Viewer',
  });
  await run('UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?', [
    'viewer',
    viewer.workspaceId,
    viewer.id,
  ]);
  viewerWorkspaceId = viewer.workspaceId;
  viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;

  const otherWriter = await createAccount({
    email: 'domains-other@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Domain Other Writer',
  });
  otherWriterWorkspaceId = otherWriter.workspaceId;
  otherWriterCookie = `${sessionCookieName()}=${await createSession(otherWriter.id)}`;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('web addresses are normalised, root domains are found and unsafe names are refused', () => {
  assert.deepEqual(normalizeCustomHostname('https://WWW.Example.co.uk/path?x=1'), {
    hostname: 'www.example.co.uk',
    zoneName: 'example.co.uk',
  });
  assert.deepEqual(normalizeCustomHostname('app.example.com'), {
    hostname: 'app.example.com',
    zoneName: 'example.com',
  });
  assert.deepEqual(normalizeCustomHostname('Example.COM.'), {
    hostname: 'example.com',
    zoneName: 'example.com',
  });
  assert.deepEqual(
    normalizeCustomHostname('shop.example.com', { zoneName: 'example.com' }),
    { hostname: 'shop.example.com', zoneName: 'example.com' }
  );

  for (const bad of [
    '',
    '127.0.0.1',
    'localhost',
    'app.local',
    'app.workers.dev',
    '*.example.com',
    'app.example.com:8080',
    'https://user:pass@example.com',
    'bad_label.example.com',
    'example',
  ]) {
    assert.throws(
      () => normalizeCustomHostname(bad),
      /valid|local|workers\.dev|wildcard|port|password|domain/i,
      `"${bad}" should be refused`
    );
  }
  assert.throws(
    () =>
      normalizeCustomHostname('network-x-ai.win', {
        reservedHostnames: ['network-x-ai.win'],
      }),
    /belongs to ForgePilot/
  );
  assert.throws(
    () => normalizeCustomHostname('app.example.com', { zoneName: 'other.com' }),
    /does not belong/
  );
});

test('certificate checks accept active packs for the host and refuse deeper wildcard matches', () => {
  assert.equal(certificateCoversHostname('*.example.com', 'app.example.com'), true);
  assert.equal(
    certificateCoversHostname('*.example.com', 'deep.app.example.com'),
    false
  );
  assert.equal(certificateCoversHostname('app.example.com', 'app.example.com'), true);
  assert.equal(certificateCoversHostname('*.example.com', 'example.com'), false);

  assert.equal(
    hostHasActiveCertificate(
      [
        {
          status: 'pending_validation',
          hosts: ['app.example.com'],
        },
      ],
      'app.example.com'
    ),
    false,
    'a pending pack is not active HTTPS'
  );
  assert.equal(hostHasActiveCertificate(activeCertificatePacks(), 'app.example.com'), true);
  assert.equal(hostHasActiveCertificate([], 'app.example.com'), false);
  assert.equal(
    hostHasActiveCertificate(
      [{ hosts: ['app.example.com'] }],
      'app.example.com'
    ),
    false,
    'a pack with no status is not active HTTPS'
  );
  assert.deepEqual(
    certificateStateForHost(
      [{ status: 'expired', hosts: ['app.example.com'] }],
      'app.example.com'
    ),
    { state: 'failed', status: 'expired' }
  );
  assert.deepEqual(
    certificateStateForHost(
      [{ status: 'pending_validation', hosts: ['app.example.com'] }],
      'app.example.com'
    ),
    { state: 'pending' }
  );
});

test('connecting a pending domain returns name servers, then checking attaches the Worker and turns on HTTPS', async () => {
  const project = await saveProject('proj-domain-pending');
  const workerName = previewWorkerName(project.id);

  const connect = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: pendingZoneResult() });
      }
      if (method === 'POST' && url.endsWith('/zones')) {
        return jsonResponse({ success: true, result: pendingZoneResult() });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'https://App.Example.com/landing' },
          { cookie }
        )
      )
  );

  assert.equal(connect.response.status, 201);
  const connected = (await connect.response.json()) as {
    domain?: {
      id: string;
      hostname: string;
      zoneName: string;
      status: string;
      httpsStatus: string;
      nameServers: string[];
      workerName: string;
    };
    message?: string;
    createdZone?: boolean;
  };
  assert.equal(connected.createdZone, true);
  assert.equal(connected.domain?.hostname, 'app.example.com');
  assert.equal(connected.domain?.zoneName, 'example.com');
  assert.equal(connected.domain?.status, 'pending_dns');
  assert.equal(connected.domain?.httpsStatus, 'pending');
  assert.deepEqual(connected.domain?.nameServers, NAMESERVERS);
  assert.equal(connected.domain?.workerName, workerName);
  assert.match(connected.message ?? '', /anna\.ns\.cloudflare\.com/);
  assert.match(connected.message ?? '', /Check status/);
  assert.equal(
    connect.calls.some((call) => call.url.includes('/workers/domains')),
    false,
    'the Worker domain is not attached while the zone is pending'
  );
  const createZone = connect.calls.find(
    (call) => call.method === 'POST' && call.url.endsWith('/zones')
  );
  assert.deepEqual(createZone?.body, {
    name: 'example.com',
    account: { id: ACCOUNT_ID },
    type: 'full',
  });

  const domainId = connected.domain?.id;
  assert.ok(domainId);

  // First check: name servers are active, the Worker domain is attached, and
  // Cloudflare has not listed an active certificate yet.
  const firstCheck = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-1',
            cert_id: 'cert-1',
            enabled: true,
            hostname: 'app.example.com',
            service: workerName,
            zone_id: ZONE_ID,
            zone_name: 'example.com',
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({ success: true, result: [] });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      checkDomainRoute(
        postRequest(
          `http://localhost/api/deploy/domains/${domainId}/check`,
          cookie
        ),
        context(domainId)
      )
  );

  assert.equal(firstCheck.response.status, 200);
  const firstBody = (await firstCheck.response.json()) as {
    domain?: { status: string; httpsStatus: string; cloudflareDomainId: string };
    message?: string;
  };
  assert.equal(firstBody.domain?.status, 'pending_certificate');
  assert.equal(firstBody.domain?.httpsStatus, 'pending');
  assert.equal(firstBody.domain?.cloudflareDomainId, 'route-1');
  assert.match(firstBody.message ?? '', /still issuing the HTTPS certificate/);
  const attachCall = firstCheck.calls.find(
    (call) => call.method === 'PUT' && call.url.endsWith('/workers/domains')
  );
  assert.deepEqual(attachCall?.body, {
    hostname: 'app.example.com',
    service: workerName,
    enabled: true,
    zone_id: ZONE_ID,
    zone_name: 'example.com',
  });

  // Second check: the route still exists and an active certificate now covers
  // the hostname, so the domain is live over HTTPS.
  const secondCheck = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'GET' && url.endsWith('/workers/domains/route-1')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-1',
            cert_id: 'cert-1',
            enabled: true,
            service: workerName,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({ success: true, result: activeCertificatePacks() });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      checkDomainRoute(
        postRequest(
          `http://localhost/api/deploy/domains/${domainId}/check`,
          cookie
        ),
        context(domainId)
      )
  );

  assert.equal(secondCheck.response.status, 200);
  const secondBody = (await secondCheck.response.json()) as {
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
  assert.match(secondBody.message ?? '', new RegExp(project.name));

  const list = await listDomainsRoute(
    getRequest(
      `http://localhost/api/deploy/domains?projectId=${encodeURIComponent(project.id)}`,
      cookie
    )
  );
  assert.equal(list.status, 200);
  const listBody = (await list.json()) as { domains?: Array<{ status: string }> };
  assert.equal(listBody.domains?.length, 1);
  assert.equal(listBody.domains?.[0]?.status, 'active');

  const audit = await listAudit(LEGACY_WORKSPACE_ID, 20);
  assert.ok(audit.some((row) => row.action === 'deploy.domain_connected'));
  assert.ok(audit.some((row) => row.action === 'deploy.domain_checked'));
});

test('an active zone connects at once, and duplicate or unpublished addresses are refused before Cloudflare', async () => {
  const project = await saveProject('proj-domain-active');
  const workerName = previewWorkerName(project.id);

  const connect = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({ success: true, result: [activeZoneResult()] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-active',
            cert_id: 'cert-active',
            enabled: true,
            hostname: 'www.example.com',
            service: workerName,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({ success: true, result: activeCertificatePacks() });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'www.example.com' },
          { cookie }
        )
      )
  );

  assert.equal(connect.response.status, 201);
  const body = (await connect.response.json()) as {
    createdZone?: boolean;
    domain?: { status: string; httpsStatus: string; hostname: string };
  };
  assert.equal(body.createdZone, false);
  assert.equal(body.domain?.status, 'active');
  assert.equal(body.domain?.httpsStatus, 'active');
  assert.equal(
    connect.calls.some((call) => call.method === 'POST' && call.url.endsWith('/zones')),
    false,
    'an existing zone is reused'
  );

  const duplicate = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called for a duplicate address');
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'www.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(duplicate.response.status, 409);
  assert.equal(duplicate.calls.length, 0);
  const duplicateBody = (await duplicate.response.json()) as { code?: string; error?: string };
  assert.equal(duplicateBody.code, 'hostname_in_use');
  assert.match(duplicateBody.error ?? '', /already connected to this app/);

  const unpublished = await saveProject('proj-domain-unpublished', {
    published: false,
  });
  const blocked = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called before a publish');
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: unpublished.id, hostname: 'shop.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(blocked.response.status, 409);
  assert.equal(blocked.calls.length, 0);
  const blockedBody = (await blocked.response.json()) as { code?: string; error?: string };
  assert.equal(blockedBody.code, 'project_not_published');
  assert.match(blockedBody.error ?? '', /Publish( or release)? this app first/);

  const invalid = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called for an invalid address');
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: '127.0.0.1' },
          { cookie }
        )
      )
  );
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.calls.length, 0);
  const invalidBody = (await invalid.response.json()) as { code?: string };
  assert.equal(invalidBody.code, 'invalid_hostname');

  // Another published app cannot claim an address that is already saved.
  const other = await saveProject('proj-domain-other');
  const taken = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called for a taken address');
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: other.id, hostname: 'www.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(taken.response.status, 409);
  assert.equal(taken.calls.length, 0);
  const takenBody = (await taken.response.json()) as { code?: string };
  assert.equal(takenBody.code, 'hostname_in_use');
});

test('domain routes require a writer, a session and Cloudflare credentials', async () => {
  const project = await saveProject('proj-domain-permissions');

  const anonymousList = await listDomainsRoute(
    getRequest(
      `http://localhost/api/deploy/domains?projectId=${encodeURIComponent(project.id)}`
    )
  );
  assert.equal(anonymousList.status, 401);

  const anonymousConnect = await withCloudflareStub(
    () => jsonResponse({ success: true, result: [] }),
    () =>
      connectDomainRoute(
        jsonRequest('http://localhost/api/deploy/domains', {
          projectId: project.id,
          hostname: 'secret.example.com',
        })
      )
  );
  assert.equal(anonymousConnect.response.status, 401);
  assert.equal(anonymousConnect.calls.length, 0);

  const viewerConnect = await withCloudflareStub(
    () => jsonResponse({ success: true, result: [] }),
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'secret.example.com' },
          { cookie: viewerCookie }
        )
      )
  );
  assert.equal(viewerConnect.response.status, 403);
  assert.equal(viewerConnect.calls.length, 0);

  const viewerProject = await saveProject('proj-domain-viewer', {
    workspaceId: viewerWorkspaceId,
  });
  const viewerList = await listDomainsRoute(
    getRequest(
      `http://localhost/api/deploy/domains?projectId=${encodeURIComponent(viewerProject.id)}`,
      viewerCookie
    )
  );
  assert.equal(viewerList.status, 200);
  const viewerCheck = await withCloudflareStub(
    () => {
      throw new Error('A viewer must not reach Cloudflare');
    },
    () =>
      checkDomainRoute(
        postRequest('http://localhost/api/deploy/domains/dom_missing/check', viewerCookie),
        context('dom_missing')
      )
  );
  assert.equal(viewerCheck.response.status, 403);
  assert.equal(viewerCheck.calls.length, 0);
  const viewerDelete = await withCloudflareStub(
    () => {
      throw new Error('A viewer must not reach Cloudflare');
    },
    () =>
      disconnectDomainRoute(
        new Request('http://localhost/api/deploy/domains/dom_missing', {
          method: 'DELETE',
          headers: { cookie: viewerCookie },
        }),
        context('dom_missing')
      )
  );
  assert.equal(viewerDelete.response.status, 403);
  assert.equal(viewerDelete.calls.length, 0);

  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CF_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('Cloudflare must not be called without credentials');
  }) as typeof fetch;
  try {
    const noCredentials = await connectDomainRoute(
      jsonRequest(
        'http://localhost/api/deploy/domains',
        { projectId: project.id, hostname: 'secret.example.com' },
        { cookie }
      )
    );
    assert.equal(noCredentials.status, 503);
    const body = (await noCredentials.json()) as { code?: string };
    assert.equal(body.code, 'missing_credentials');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Cloudflare conflicts and certificate read failures leave an honest saved state', async () => {
  const project = await saveProject('proj-domain-conflict');
  const workerName = previewWorkerName(project.id);

  const conflict = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({ success: true, result: [activeZoneResult()] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse(
          {
            success: false,
            errors: [
              {
                code: 100116,
                message: 'Domain is already attached to another worker',
              },
            ],
          },
          409
        );
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'taken.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(conflict.response.status, 502);
  const conflictBody = (await conflict.response.json()) as { code?: string; error?: string };
  assert.equal(conflictBody.code, 'attach_failed');
  assert.match(conflictBody.error ?? '', /already attached to another Worker/);

  const listAfterConflict = await listDomainsRoute(
    getRequest(
      `http://localhost/api/deploy/domains?projectId=${encodeURIComponent(project.id)}`,
      cookie
    )
  );
  const conflictList = (await listAfterConflict.json()) as {
    domains?: Array<{ status: string; lastError: string }>;
  };
  assert.equal(conflictList.domains?.[0]?.status, 'error');
  assert.match(conflictList.domains?.[0]?.lastError ?? '', /already attached/);

  const certUnreadable = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({ success: true, result: [activeZoneResult()] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-cert',
            cert_id: 'cert-1',
            enabled: true,
            hostname: 'cert.example.com',
            service: workerName,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse(
          {
            success: false,
            errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }],
          },
          403
        );
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'cert.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(certUnreadable.response.status, 201);
  const certBody = (await certUnreadable.response.json()) as {
    domain?: { status: string; httpsStatus: string; lastError: string };
    warning?: string;
  };
  assert.equal(certBody.domain?.status, 'pending_certificate');
  assert.equal(certBody.domain?.httpsStatus, 'pending');
  assert.match(certBody.warning ?? '', /certificate status could not be read/);
  assert.match(certBody.domain?.lastError ?? '', /SSL and Certificates: Read/);
  assert.match(certBody.domain?.lastError ?? '', /certificate status could not be read/);
});

test('a domain in another Cloudflare account is refused without creating a duplicate zone', async () => {
  const project = await saveProject('proj-domain-other-account');
  const result = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({
          success: true,
          result: [
            {
              id: 'foreign-zone',
              name: 'example.com',
              status: 'active',
              name_servers: NAMESERVERS,
              account: { id: 'another-account' },
            },
          ],
        });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'other.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(result.response.status, 409);
  const body = (await result.response.json()) as { code?: string; error?: string };
  assert.equal(body.code, 'zone_in_other_account');
  assert.match(body.error ?? '', /another Cloudflare account/);
  assert.equal(
    result.calls.some((call) => call.method === 'POST' && call.url.endsWith('/zones')),
    false
  );
});

test('disconnecting removes the Cloudflare route, and preview cleanup detaches saved addresses first', async () => {
  const project = await saveProject('proj-domain-disconnect');
  const workerName = previewWorkerName(project.id);

  // Connect two addresses: one active (with a route) and one pending DNS.
  const connect = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({ success: true, result: [activeZoneResult()] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-disconnect',
            cert_id: 'cert-1',
            enabled: true,
            hostname: 'bye.example.com',
            service: workerName,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({ success: true, result: activeCertificatePacks() });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'bye.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(connect.response.status, 201);
  const connected = (await connect.response.json()) as {
    domain?: { id: string };
  };
  const domainId = connected.domain?.id;
  assert.ok(domainId);

  const disconnect = await withCloudflareStub(
    (url, init) => {
      if ((init?.method ?? 'GET') === 'DELETE' && url.endsWith('/workers/domains/route-disconnect')) {
        return jsonResponse({ success: true, result: {} });
      }
      throw new Error(`Unexpected Cloudflare call: ${url}`);
    },
    () =>
      disconnectDomainRoute(
        new Request(`http://localhost/api/deploy/domains/${domainId}`, {
          method: 'DELETE',
          headers: { cookie },
        }),
        context(domainId)
      )
  );
  assert.equal(disconnect.response.status, 200);
  const disconnectBody = (await disconnect.response.json()) as {
    detached?: boolean;
    message?: string;
  };
  assert.equal(disconnectBody.detached, true);
  assert.match(disconnectBody.message ?? '', /Cloudflare removed the route/);
  assert.match(
    disconnectBody.message ?? '',
    /zone stays in Cloudflare for your other connected addresses/
  );
  const rows = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE id = ?',
    [domainId]
  );
  assert.equal(rows.length, 0, 'the disconnected row is removed');

  // A pending DNS row has no Cloudflare route, so removal does not call Cloudflare.
  await run(
    `INSERT INTO project_domains
       (id, workspace_id, project_id, hostname, zone_id, zone_name, zone_status,
        name_servers, worker_name, status, https_status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'pending_dns', 'pending', ?, ?, ?)`,
    [
      'dom_pending_cleanup',
      LEGACY_WORKSPACE_ID,
      project.id,
      'pending.example.com',
      ZONE_ID,
      'example.com',
      JSON.stringify(NAMESERVERS),
      workerName,
      ownerId,
      new Date().toISOString(),
      new Date().toISOString(),
    ]
  );
  const pendingDisconnect = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called for a pending domain');
    },
    () =>
      disconnectDomainRoute(
        new Request('http://localhost/api/deploy/domains/dom_pending_cleanup', {
          method: 'DELETE',
          headers: { cookie },
        }),
        context('dom_pending_cleanup')
      )
  );
  assert.equal(pendingDisconnect.response.status, 200);
  const pendingBody = (await pendingDisconnect.response.json()) as {
    detached?: boolean;
  };
  assert.equal(pendingBody.detached, false);
  assert.equal(pendingDisconnect.calls.length, 0);

  // Preview cleanup detaches an attached route and removes its row.
  await run(
    `INSERT INTO project_domains
       (id, workspace_id, project_id, hostname, zone_id, zone_name, zone_status,
        name_servers, worker_name, cloudflare_domain_id, status, https_status,
        created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 'active', 'active', ?, ?, ?)`,
    [
      'dom_cleanup_route',
      LEGACY_WORKSPACE_ID,
      project.id,
      'cleanup.example.com',
      ZONE_ID,
      'example.com',
      JSON.stringify(NAMESERVERS),
      workerName,
      'route-cleanup',
      ownerId,
      new Date().toISOString(),
      new Date().toISOString(),
    ]
  );
  const cleanupCalls: string[] = [];
  const cleanupFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    cleanupCalls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return jsonResponse({ success: true, result: {} });
  }) as typeof fetch;
  const cleanup = await detachCustomDomainsForProjects(
    LEGACY_WORKSPACE_ID,
    [project.id],
    { token: 'token', accountId: ACCOUNT_ID },
    cleanupFetch
  );
  assert.equal(cleanup.detached, 1);
  assert.equal(cleanup.failed, 0);
  assert.deepEqual(cleanupCalls, [
    `DELETE https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/domains/route-cleanup`,
  ]);
  const leftover = await all<{
    id: string;
    status: string;
    cloudflare_domain_id: string | null;
  }>(
    'SELECT id, status, cloudflare_domain_id FROM project_domains WHERE id = ?',
    ['dom_cleanup_route']
  );
  assert.equal(leftover.length, 1, 'the row stays until the Worker delete succeeds');
  assert.equal(leftover[0]?.status, 'error');
  assert.equal(leftover[0]?.cloudflare_domain_id, null);
  assert.match(
    String(
      (
        await all<{ last_error: string }>(
          'SELECT last_error FROM project_domains WHERE id = ?',
          ['dom_cleanup_route']
        )
      )[0]?.last_error ?? ''
    ),
    /preview Worker was being removed/
  );

  const released = await releaseRemovedProjectDomains(
    LEGACY_WORKSPACE_ID,
    [project.id],
    { token: 'token', accountId: ACCOUNT_ID },
    cleanupFetch
  );
  assert.equal(released.removed, 1, 'the preview cleanup removes its disconnecting row');
  assert.equal(released.zonesDeleted, 0, 'a zone used by other apps stays in Cloudflare');
  assert.equal(cleanupCalls.length, 1);
  const afterRelease = await all<{ id: string }>(
    'SELECT id FROM project_domains WHERE id = ?',
    ['dom_cleanup_route']
  );
  assert.equal(afterRelease.length, 0);
});

test('a failed certificate becomes an error instead of a permanent pending state', async () => {
  const project = await saveProject('proj-domain-cert-failed');
  const workerName = previewWorkerName(project.id);
  const result = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=example.com')) {
        return jsonResponse({ success: true, result: [activeZoneResult()] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${ZONE_ID}`)) {
        return jsonResponse({ success: true, result: activeZoneResult() });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-failedcert',
            cert_id: 'cert-failed',
            enabled: true,
            hostname: 'failedcert.example.com',
            service: workerName,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({
          success: true,
          result: [
            {
              id: 'pack-failed',
              status: 'validation_timed_out',
              hosts: ['failedcert.example.com'],
            },
          ],
        });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'failedcert.example.com' },
          { cookie }
        )
      )
  );
  assert.equal(result.response.status, 201);
  const body = (await result.response.json()) as {
    domain?: { status: string; httpsStatus: string; lastError: string | null };
    warning?: string;
  };
  assert.equal(body.domain?.status, 'error');
  assert.equal(body.domain?.httpsStatus, 'pending');
  assert.match(body.domain?.lastError ?? '', /validation_timed_out/);
  assert.match(body.warning ?? '', /could not issue the HTTPS certificate/);
  const saved = await all<{ status: string; https_status: string }>(
    'SELECT status, https_status FROM project_domains WHERE hostname = ?',
    ['failedcert.example.com']
  );
  assert.equal(saved[0]?.status, 'error');
  assert.equal(saved[0]?.https_status, 'pending');
});

test('a zone claimed by one workspace cannot be used by another workspace or taken from the platform', async () => {
  const zoneId = 'zone-shared-test';
  const zoneName = 'sharedzone.com';
  const projectA = await saveProject('proj-domain-shared-a');
  const projectA2 = await saveProject('proj-domain-shared-a2');
  const projectB = await saveProject('proj-domain-shared-b', {
    workspaceId: otherWriterWorkspaceId,
  });
  const workerA = previewWorkerName(projectA.id);
  const workerA2 = previewWorkerName(projectA2.id);
  const zone = zoneResult(zoneId, zoneName);

  const connectA = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/zones?name=${zoneName}`)) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === 'POST' && url.endsWith('/zones')) {
        return jsonResponse({ success: true, result: zone });
      }
      if (method === 'GET' && url.endsWith(`/zones/${zoneId}`)) {
        return jsonResponse({ success: true, result: zone });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-shared-a',
            cert_id: 'cert-shared-a',
            enabled: true,
            hostname: 'a.sharedzone.com',
            service: workerA,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({
          success: true,
          result: activeCertificateFor('a.sharedzone.com'),
        });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: projectA.id, hostname: 'a.sharedzone.com' },
          { cookie }
        )
      )
  );
  assert.equal(connectA.response.status, 201);
  const bodyA = (await connectA.response.json()) as {
    createdZone?: boolean;
    domain?: { id: string; status: string; httpsStatus: string };
  };
  assert.equal(bodyA.createdZone, true);
  assert.equal(bodyA.domain?.status, 'active');
  assert.equal(bodyA.domain?.httpsStatus, 'active');
  const domainA = bodyA.domain?.id;
  assert.ok(domainA);
  const owners = await all<{ workspace_id: string }>(
    'SELECT workspace_id FROM domain_zones WHERE zone_id = ?',
    [zoneId]
  );
  assert.equal(owners[0]?.workspace_id, LEGACY_WORKSPACE_ID);

  // Another workspace cannot reuse the active zone for any other hostname.
  const connectB = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/zones?name=${zoneName}`)) {
        return jsonResponse({ success: true, result: [zone] });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: projectB.id, hostname: 'b.sharedzone.com' },
          { cookie: otherWriterCookie }
        )
      )
  );
  assert.equal(connectB.response.status, 409);
  const bodyB = (await connectB.response.json()) as { code?: string; error?: string };
  assert.equal(bodyB.code, 'zone_in_other_workspace');
  assert.match(bodyB.error ?? '', /connected to another workspace/);
  assert.equal(
    connectB.calls.some(
      (call) => call.method === 'PUT' && call.url.endsWith('/workers/domains')
    ),
    false,
    'no Worker route is attached for another workspace\'s zone'
  );

  // A zone already in the platform account without an owner record stays protected.
  const platformZone = zoneResult('zone-platform-owned', 'platform-owned.com');
  const connectPlatform = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/zones?name=platform-owned.com')) {
        return jsonResponse({ success: true, result: [platformZone] });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: projectA.id, hostname: 'app.platform-owned.com' },
          { cookie }
        )
      )
  );
  assert.equal(connectPlatform.response.status, 409);
  const bodyPlatform = (await connectPlatform.response.json()) as { code?: string; error?: string };
  assert.equal(bodyPlatform.code, 'zone_in_other_workspace');
  assert.match(bodyPlatform.error ?? '', /not owned by this workspace/);

  // Status checks and disconnects from another workspace see nothing.
  const crossCheck = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called across workspaces');
    },
    () =>
      checkDomainRoute(
        postRequest(
          `http://localhost/api/deploy/domains/${domainA}/check`,
          otherWriterCookie
        ),
        context(domainA)
      )
  );
  assert.equal(crossCheck.response.status, 404);
  assert.equal(crossCheck.calls.length, 0);
  const crossDelete = await withCloudflareStub(
    () => {
      throw new Error('Cloudflare must not be called across workspaces');
    },
    () =>
      disconnectDomainRoute(
        new Request(`http://localhost/api/deploy/domains/${domainA}`, {
          method: 'DELETE',
          headers: { cookie: otherWriterCookie },
        }),
        context(domainA)
      )
  );
  assert.equal(crossDelete.response.status, 404);
  assert.equal(crossDelete.calls.length, 0);

  // The owning workspace can reuse its zone for another app.
  const connectA2 = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/zones?name=${zoneName}`)) {
        return jsonResponse({ success: true, result: [zone] });
      }
      if (method === 'GET' && url.endsWith(`/zones/${zoneId}`)) {
        return jsonResponse({ success: true, result: zone });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-shared-a2',
            cert_id: 'cert-shared-a2',
            enabled: true,
            hostname: 'a2.sharedzone.com',
            service: workerA2,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({
          success: true,
          result: activeCertificateFor('a2.sharedzone.com'),
        });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: projectA2.id, hostname: 'a2.sharedzone.com' },
          { cookie }
        )
      )
  );
  assert.equal(connectA2.response.status, 201);
  const bodyA2 = (await connectA2.response.json()) as {
    createdZone?: boolean;
    domain?: { status: string; httpsStatus: string };
  };
  assert.equal(bodyA2.createdZone, false);
  assert.equal(bodyA2.domain?.status, 'active');
  assert.equal(bodyA2.domain?.httpsStatus, 'active');
});

test('disconnecting the last address deletes its zone and failed cleanup changes nothing', async () => {
  const project = await saveProject('proj-domain-release');
  const zoneId = 'zone-release-test';
  const zoneName = 'releaseexample.com';
  const workerName = previewWorkerName(project.id);
  const zone = zoneResult(zoneId, zoneName);
  const connect = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/zones?name=${zoneName}`)) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === 'POST' && url.endsWith('/zones')) {
        return jsonResponse({ success: true, result: zone });
      }
      if (method === 'GET' && url.endsWith(`/zones/${zoneId}`)) {
        return jsonResponse({ success: true, result: zone });
      }
      if (method === 'PUT' && url.endsWith('/workers/domains')) {
        return jsonResponse({
          success: true,
          result: {
            id: 'route-release',
            cert_id: 'cert-release',
            enabled: true,
            hostname: 'app.releaseexample.com',
            service: workerName,
          },
        });
      }
      if (method === 'GET' && url.includes('/ssl/certificate_packs')) {
        return jsonResponse({
          success: true,
          result: activeCertificateFor('app.releaseexample.com'),
        });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      connectDomainRoute(
        jsonRequest(
          'http://localhost/api/deploy/domains',
          { projectId: project.id, hostname: 'app.releaseexample.com' },
          { cookie }
        )
      )
  );
  assert.equal(connect.response.status, 201);
  const connected = (await connect.response.json()) as {
    domain?: { id: string; status: string };
  };
  assert.equal(connected.domain?.status, 'active');
  const domainId = connected.domain?.id;
  assert.ok(domainId);

  const failedDelete = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE' && url.endsWith(`/zones/${zoneId}`)) {
        return jsonResponse(
          { success: false, errors: [{ code: 1000, message: 'zone is locked' }] },
          500
        );
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      disconnectDomainRoute(
        new Request(`http://localhost/api/deploy/domains/${domainId}`, {
          method: 'DELETE',
          headers: { cookie },
        }),
        context(domainId)
      )
  );
  assert.equal(failedDelete.response.status, 502);
  const failedBody = (await failedDelete.response.json()) as { error?: string };
  assert.match(failedBody.error ?? '', /could not delete its zone/);
  assert.equal(
    (await all<{ id: string }>('SELECT id FROM project_domains WHERE id = ?', [domainId]))
      .length,
    1,
    'a failed zone delete keeps the saved address'
  );
  assert.equal(
    (await all<{ zone_id: string }>('SELECT zone_id FROM domain_zones WHERE zone_id = ?', [zoneId]))
      .length,
    1,
    'a failed zone delete keeps the zone owner'
  );

  const succeeded = await withCloudflareStub(
    (url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE' && url.endsWith(`/zones/${zoneId}`)) {
        return jsonResponse({ success: true, result: { id: zoneId } });
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url}`);
    },
    () =>
      disconnectDomainRoute(
        new Request(`http://localhost/api/deploy/domains/${domainId}`, {
          method: 'DELETE',
          headers: { cookie },
        }),
        context(domainId)
      )
  );
  assert.equal(succeeded.response.status, 200);
  const successBody = (await succeeded.response.json()) as {
    detached?: boolean;
    message?: string;
  };
  assert.equal(successBody.detached, true);
  assert.match(successBody.message ?? '', /Cloudflare deleted the releaseexample\.com zone/);
  assert.match(successBody.message ?? '', /Change the name servers at your registrar/);
  assert.equal(
    succeeded.calls.some((call) => call.url.includes('/workers/domains')),
    false,
    'zone deletion removes the route without a separate Worker domain call'
  );
  assert.equal(
    (await all<{ id: string }>('SELECT id FROM project_domains WHERE id = ?', [domainId])).length,
    0
  );
  assert.equal(
    (await all<{ zone_id: string }>('SELECT zone_id FROM domain_zones WHERE zone_id = ?', [zoneId]))
      .length,
    0
  );
});
