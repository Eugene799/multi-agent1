import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject, DeploymentRecord } from './types';

let dbDir = '';
const TOKEN = 'preview-verify-route-token';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { GET: pendingQueue, POST: saveCheck } = await import('@/app/api/deploy/verify/route');
const { LEGACY_WORKSPACE_ID, readPlatformState, writePlatformState } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./demo-fixtures');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount } = await import('./auth');
const { run } = await import('./db');
const { errorSummary } = await import('./logger');
const { findDamagedChecks, latestPreviewCheck, restorePreviewCheck } = await import(
  './preview-checks'
);
const { GET: listDamaged, POST: rebuildPublish } = await import(
  '@/app/api/deploy/verify/rebuild/route'
);
const { createSession } = await import('./auth');

/** The second workspace, so a sweep is tested beyond the seeded one. */
let otherWorkspace = '';
let otherUserId = '';
/** The account that adopted the seeded workspace, so a person can be signed in. */
let seededUserId = '';

function pendingRecord(overrides: Partial<DeploymentRecord> = {}): DeploymentRecord {
  return {
    id: 'dep-pending',
    environment: 'preview',
    provider: 'Cloudflare Workers',
    status: 'pending',
    url: 'https://preview.example.workers.dev',
    timestamp: '2026-12-11T10:00:00.000Z',
    userAuthorized: true,
    credentialsConfigured: true,
    notes: 'The build is on the Worker, so this publish is pending.',
    ...overrides,
  };
}

async function saveProject(
  record: DeploymentRecord,
  workspaceId: string = LEGACY_WORKSPACE_ID,
  projectId: string = 'proj-preview-check'
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project = {
    ...seed,
    id: projectId,
    name: 'Pending publish',
    deployments: [record],
  } as BuildProject;
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

function evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    httpStatus: 200,
    contentType: 'text/html; charset=utf-8',
    hasMountPoint: true,
    appScriptStatus: 200,
    appScriptBoots: true,
    stylesheetStatus: 200,
    stylesheetHasRules: true,
    ...overrides,
  };
}

function getRequest(token = TOKEN): Request {
  return new Request('http://localhost/api/deploy/verify', {
    headers: { authorization: `Bearer ${token}` },
  });
}

function postRequest(body: unknown, token = TOKEN): Request {
  return new Request('http://localhost/api/deploy/verify', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** A rebuild sent by the signed-in owner of the seeded workspace. */
async function ownerRequest(body: unknown): Promise<Request> {
  return sessionRequest(body, await createSession(seededUserId));
}

/** The same request with a browser session cookie and no runner token. */
function sessionRequest(body: unknown, session: string): Request {
  return new Request('http://localhost/api/deploy/verify/rebuild', {
    method: 'POST',
    headers: { cookie: `fp_session=${session}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-preview-verify-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  process.env.FORGEPILOT_VERIFY_TOKEN = TOKEN;
  await cleanUpTestRun();
  // The first account adopts the seeded workspace; the second gets its own, so
  // a sweep can be shown to read more than one.
  const first = await createAccount({
    email: 'preview-verify@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Preview Verify',
  });
  seededUserId = first.id;
  const second = await createAccount({
    email: 'preview-verify-2@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Preview Verify Two',
  });
  otherWorkspace = second.workspaceId;
  otherUserId = second.id;
  assert.notEqual(otherWorkspace, LEGACY_WORKSPACE_ID, 'the second account has its own workspace');
});

after(async () => {
  delete process.env.FORGEPILOT_VERIFY_TOKEN;
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('the pending queue needs the runner token', async () => {
  const denied = await pendingQueue(getRequest('wrong-token'));
  assert.equal(denied.status, 401);
  const body = (await denied.json()) as { code?: string };
  assert.equal(body.code, 'unauthorized');
});

test('the queue names the publishes that wait for a check', async () => {
  await saveProject(pendingRecord());

  const response = await pendingQueue(getRequest());
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pending?: Array<{
      projectId: string;
      deploymentId: string;
      url: string;
      api?: { path: string; usesDatabase: boolean };
    }>;
  };
  assert.deepEqual(body.pending, [
    {
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      url: 'https://preview.example.workers.dev',
      queuedAt: '2026-12-11T10:00:00.000Z',
      workspaceId: LEGACY_WORKSPACE_ID,
      api: { path: '/api/items', usesDatabase: true },
    },
  ]);
});

test('a sweep with no workspace named reads every workspace', async () => {
  await saveProject(pendingRecord());
  // A build id belongs to one workspace, so the second workspace needs its own.
  await saveProject(pendingRecord({ id: 'dep-other' }), otherWorkspace, 'proj-preview-other');

  const response = await pendingQueue(getRequest());
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pending?: Array<{ deploymentId: string; workspaceId: string }>;
  };
  const byWorkspace = new Map((body.pending ?? []).map((entry) => [entry.workspaceId, entry]));
  assert.equal(
    byWorkspace.get(LEGACY_WORKSPACE_ID)?.deploymentId,
    'dep-pending',
    'the seeded workspace is still read'
  );
  assert.equal(
    byWorkspace.get(otherWorkspace)?.deploymentId,
    'dep-other',
    'a publish outside the seeded workspace is swept too'
  );
});

test('a sweep finds a pending record however the stored JSON is written', async () => {
  const project = await saveProject(pendingRecord({ id: 'dep-spaced' }));
  // The same data, written with tabs, so a colon is followed by a tab and not
  // by the key of the next value. A text match for "status":"pending" or
  // "status": "pending" would find nothing and report no error.
  const reworded = JSON.stringify(project, null, 2)
    .split('"status": "pending"')
    .join('"status":\n\t"pending"');
  assert.ok(reworded.includes('"status":\n\t"pending"'), 'the tab is in place');
  assert.equal(reworded.includes('"status":"pending"'), false, 'no compact match is left');
  assert.equal(reworded.includes('"status": "pending"'), false, 'no spaced match is left');
  await run('UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?', [
    reworded,
    LEGACY_WORKSPACE_ID,
    'proj-preview-check',
  ]);

  const response = await pendingQueue(getRequest());
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pending?: Array<{ projectId: string; deploymentId: string }>;
  };
  const found = (body.pending ?? []).find((entry) => entry.deploymentId === 'dep-spaced');
  assert.equal(found?.projectId, 'proj-preview-check', 'the reworded JSON is still found');
});

test('a stored project that cannot be read is logged, not skipped in silence', async () => {
  await saveProject(pendingRecord({ id: 'dep-broken' }));
  await run('UPDATE projects SET data = ? WHERE workspace_id = ? AND id = ?', [
    '{"id":"proj-preview-check","deployments":[{"status":"pending"}',
    LEGACY_WORKSPACE_ID,
    'proj-preview-check',
  ]);

  const before = errorSummary().byEvent['preview_sweep.project_unreadable'] ?? 0;
  const response = await pendingQueue(getRequest());

  assert.equal(response.status, 200, 'one unreadable row does not fail the sweep');
  const after = errorSummary().byEvent['preview_sweep.project_unreadable'] ?? 0;
  assert.ok(after > before, 'the unreadable row is reported');
  const sample = errorSummary().recent.at(-1);
  assert.equal(sample?.event, 'preview_sweep.project_unreadable');
  assert.equal(sample?.fields.projectId, 'proj-preview-check', 'the log names the project');
  assert.equal(sample?.fields.workspaceId, LEGACY_WORKSPACE_ID);

  // A later valid save can replace the unreadable row instead of inheriting
  // its parse error and failing every write to this project.
  await saveProject(pendingRecord({ id: 'dep-recovered', status: 'deployed' }));
  const recovered = await readPlatformState(LEGACY_WORKSPACE_ID);
  assert.equal(
    recovered.projects.find((project) => project.id === 'proj-preview-check')?.deployments[0]?.id,
    'dep-recovered',
  );
  assert.ok(errorSummary().byEvent['state.project_unreadable_on_save'] > 0);
});

test('a publish that waited too long for its check raises a warning', async () => {
  await saveProject(pendingRecord({ id: 'dep-old', timestamp: '2026-12-11T08:00:00.000Z' }));

  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  try {
    const response = await pendingQueue(getRequest());
    assert.equal(response.status, 200);
  } finally {
    console.warn = original;
  }

  const overdue = warnings.find(
    (line) => line.includes('preview_check.overdue') && line.includes('"deploymentId":"dep-old"')
  );
  assert.ok(overdue, 'the sweep warns about the long wait');
  assert.match(overdue ?? '', /"projectId":"proj-preview-check"/);
  assert.match(overdue ?? '', /"deploymentId":"dep-old"/);
  assert.match(overdue ?? '', /"waitedMinutes":\d+/);
});

test('a late publish mails once, because the queue and the cron share one limit', async () => {
  await saveProject(pendingRecord({ id: 'dep-mail', timestamp: '2026-12-11T08:00:00.000Z' }));

  const mails: string[] = [];
  const realFetch = globalThis.fetch;
  const savedKey = process.env.RESEND_API_KEY;
  const savedTo = process.env.ALERT_EMAIL_TO;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_TO = 'owner@example.test';
  globalThis.fetch = (async (url: string | URL | Request) => {
    mails.push(String(url));
    return new Response('{"id":"mail-1"}', { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const first = await pendingQueue(getRequest());
    assert.equal(first.status, 200);
    assert.equal(mails.length, 1, 'the first late sweep sends one mail');

    const second = await pendingQueue(getRequest());
    assert.equal(second.status, 200, 'the sweep still answers owners');
    assert.equal(mails.length, 1, 'the six-hour limit stops the second mail');
  } finally {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = savedKey;
    if (savedTo === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = savedTo;
    await run('DELETE FROM meta WHERE key = ?', ['alert.preview_overdue.at']);
  }
});

test('a check settles the record in the workspace the entry came from', async () => {
  await saveProject(pendingRecord());
  await saveProject(pendingRecord({ id: 'dep-other' }), otherWorkspace, 'proj-preview-other');

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-other',
      deploymentId: 'dep-other',
      workspaceId: otherWorkspace,
      evidence: evidence(),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { status?: string };
  assert.equal(body.status, 'deployed');

  const other = await readPlatformState(otherWorkspace);
  const otherRecord = other.projects
    .find((entry) => entry.id === 'proj-preview-other')
    ?.deployments?.find((entry) => entry.id === 'dep-other');
  assert.equal(otherRecord?.status, 'deployed');

  const seeded = await readPlatformState(LEGACY_WORKSPACE_ID);
  const seededRecord = seeded.projects
    .find((entry) => entry.id === 'proj-preview-check')
    ?.deployments?.find((entry) => entry.id === 'dep-pending');
  assert.equal(seededRecord?.status, 'pending', 'the other workspace is left alone');
});

test('a check from outside settles the publish in the ledger', async () => {
  await saveProject(pendingRecord());

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      evidence: evidence(),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { saved?: boolean; status?: string; verifiedAt?: string };
  assert.equal(body.saved, true);
  assert.equal(body.status, 'deployed');
  assert.match(body.verifiedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

  const state = await readPlatformState(LEGACY_WORKSPACE_ID);
  const stored = state.projects.find((entry) => entry.id === 'proj-preview-check');
  assert.equal(stored?.deployments?.[0]?.status, 'deployed');
  assert.match(stored?.deployments?.[0]?.notes ?? '', /Outside check from GitHub Actions/);
});

test('a post-publish API check is saved on the deployment record', async () => {
  await saveProject(pendingRecord({ id: 'dep-api' }));

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-api',
      evidence: evidence({
        api: {
          route: '/api/items',
          usesDatabase: true,
          status: 200,
          contentType: 'application/json; charset=utf-8',
          jsonValid: true,
        },
      }),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { status?: string; notes?: string };
  assert.equal(body.status, 'deployed');
  assert.match(body.notes ?? '', /database query succeeded/);
  const state = await readPlatformState(LEGACY_WORKSPACE_ID);
  const stored = state.projects
    .find((entry) => entry.id === 'proj-preview-check')
    ?.deployments?.find((entry) => entry.id === 'dep-api');
  assert.equal(stored?.postPublishCheck?.route, '/api/items');
  assert.equal(stored?.postPublishCheck?.usesDatabase, true);
  assert.equal(stored?.postPublishCheck?.ok, true);
  assert.equal(stored?.postPublishCheck?.status, 200);
});

test('a check that found a dead page records a failure', async () => {
  await saveProject(pendingRecord());

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      evidence: evidence({ httpStatus: 404, hasMountPoint: false }),
    })
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { status?: string; verifiedAt?: string; notes?: string };
  assert.equal(body.status, 'failed');
  assert.equal(body.verifiedAt, undefined);
  assert.match(body.notes ?? '', /answered 404/);
});

test('a repeated check does not rewrite a settled publish', async () => {
  await saveProject(pendingRecord({ status: 'deployed' }));

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-pending',
      evidence: evidence(),
    })
  );

  assert.equal(response.status, 409);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'not_pending');
});

test('a check without its evidence is refused', async () => {
  const response = await saveCheck(
    postRequest({ projectId: 'proj-preview-check', deploymentId: 'dep-pending' })
  );
  assert.equal(response.status, 400);
});

test('a saved check keeps its own copy of the note and time', async () => {
  await saveProject(pendingRecord({ id: 'dep-ledger' }));

  const response = await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-ledger',
      evidence: evidence(),
    })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { verifiedAt?: string; notes?: string };

  const kept = await latestPreviewCheck(LEGACY_WORKSPACE_ID, 'proj-preview-check', 'dep-ledger');
  assert.ok(kept, 'the check is kept in its own row');
  assert.equal(kept?.checkedAt, body.verifiedAt, 'the stored verify time is kept');
  assert.equal(kept?.note, body.notes, 'the exact note the app stored is kept');
  assert.equal(kept?.verified, true);
});

test('a damaged note is rebuilt from the kept check', async () => {
  await saveProject(pendingRecord({ id: 'dep-damaged' }));
  await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-damaged',
      evidence: evidence(),
    })
  );
  const kept = await latestPreviewCheck(LEGACY_WORKSPACE_ID, 'proj-preview-check', 'dep-damaged');
  assert.ok(kept);

  // A later save rewrites the note and drops the verify time, the way the probe did.
  const state = await readPlatformState(LEGACY_WORKSPACE_ID);
  const stored = state.projects.find((entry) => entry.id === 'proj-preview-check');
  assert.ok(stored);
  const damaged: BuildProject = {
    ...stored!,
    deployments: (stored?.deployments ?? []).map((entry) =>
      entry.id === 'dep-damaged'
        ? { ...entry, notes: 'probe: rewritten', verifiedAt: undefined }
        : entry
    ),
  };

  const rebuilt = restorePreviewCheck(damaged, kept!);
  assert.ok(rebuilt);
  const row = rebuilt?.deployments.find((entry) => entry.id === 'dep-damaged');
  assert.equal(row?.notes, kept?.note, 'the note is copied back exactly');
  assert.equal(row?.verifiedAt, kept?.checkedAt, 'the verify time is copied back');
  assert.equal(row?.status, 'deployed');
});

async function damageIn(
  workspaceId: string,
  projectId: string,
  deploymentId: string
): Promise<void> {
  const state = await readPlatformState(workspaceId);
  const project = state.projects.find((entry) => entry.id === projectId);
  assert.ok(project, `the build ${projectId} is stored`);
  await writePlatformState(workspaceId, {
    ...state,
    projects: state.projects.map((entry) =>
      entry.id === projectId
        ? {
            ...entry,
            deployments: (entry.deployments ?? []).map((record) =>
              record.id === deploymentId
                ? { ...record, notes: 'probe: rewritten by a later save', verifiedAt: undefined }
                : record
            ),
          }
        : entry
    ),
  });
}

async function damageNote(deploymentId: string): Promise<void> {
  await damageIn(LEGACY_WORKSPACE_ID, 'proj-preview-check', deploymentId);
}

test('a sweep logs a publish whose note no longer matches its kept check', async () => {
  await saveProject(pendingRecord({ id: 'dep-kept' }));
  await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-kept',
      evidence: evidence(),
    })
  );
  await damageNote('dep-kept');

  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  let response: Response;
  try {
    response = await pendingQueue(getRequest());
  } finally {
    console.warn = original;
  }

  assert.equal(response.status, 200);
  const damaged = await findDamagedChecks();
  assert.ok(
    damaged.some((entry) => entry.deploymentId === 'dep-kept'),
    'the scan names the damaged publish'
  );

  const line = warnings.find(
    (entry) => entry.includes('preview_check.mismatch') && entry.includes('"deploymentId":"dep-kept"')
  );
  assert.ok(line, 'the mismatch is logged');
  assert.match(line ?? '', /dep-kept/);
});

test('a rebuild copies the kept note and verify time back', async () => {
  await saveProject(pendingRecord({ id: 'dep-rebuild' }));
  await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-rebuild',
      evidence: evidence(),
    })
  );
  const kept = await latestPreviewCheck(LEGACY_WORKSPACE_ID, 'proj-preview-check', 'dep-rebuild');
  assert.ok(kept);
  await damageNote('dep-rebuild');

  const response = await rebuildPublish(
    await ownerRequest({ projectId: 'proj-preview-check', deploymentId: 'dep-rebuild' })
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    restored?: boolean;
    status?: string;
    verifiedAt?: string;
    notes?: string;
  };
  assert.equal(body.restored, true);
  assert.equal(body.notes, kept?.note, 'the stored note is back');
  assert.equal(body.verifiedAt, kept?.checkedAt, 'the stored verify time is back');
  assert.equal(body.status, 'deployed');

  const swept = await findDamagedChecks();
  assert.equal(
    swept.some((entry) => entry.deploymentId === 'dep-rebuild'),
    false,
    'the rebuilt publish is whole again'
  );
});

test('a rebuild needs a kept check', async () => {
  await saveProject(pendingRecord({ id: 'dep-unchecked' }));
  const response = await rebuildPublish(
    await ownerRequest({ projectId: 'proj-preview-check', deploymentId: 'dep-unchecked' })
  );
  assert.equal(response.status, 404);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'no_check');
});

test('a rebuild needs a signed-in person, not the runner token', async () => {
  const response = await rebuildPublish(
    postRequest({ projectId: 'proj-preview-check', deploymentId: 'dep-rebuild' })
  );
  assert.equal(response.status, 401);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'unauthorized');
});

test('a signed-in person rebuilds a damaged publish with no runner token', async () => {
  await saveProject(pendingRecord({ id: 'dep-other-rebuild' }), otherWorkspace, 'proj-preview-other');
  await saveCheck(
    postRequest({
      projectId: 'proj-preview-other',
      deploymentId: 'dep-other-rebuild',
      workspaceId: otherWorkspace,
      evidence: evidence(),
    })
  );
  const kept = await latestPreviewCheck(otherWorkspace, 'proj-preview-other', 'dep-other-rebuild');
  assert.ok(kept);
  await damageIn(otherWorkspace, 'proj-preview-other', 'dep-other-rebuild');

  const session = await createSession(otherUserId);
  const response = await rebuildPublish(
    sessionRequest(
      { projectId: 'proj-preview-other', deploymentId: 'dep-other-rebuild' },
      session
    )
  );

  assert.equal(response.status, 200);
  const body = (await response.json()) as { restored?: boolean; notes?: string; verifiedAt?: string };
  assert.equal(body.restored, true);
  assert.equal(body.notes, kept?.note, 'the kept note is back');
  assert.equal(body.verifiedAt, kept?.checkedAt, 'the kept verify time is back');
});

test('a signed-in person lists only their own damaged publishes', async () => {
  await saveProject(pendingRecord({ id: 'dep-listed' }));
  await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-listed',
      evidence: evidence(),
    })
  );
  await damageNote('dep-listed');

  const session = await createSession(otherUserId);
  const mine = await listDamaged(
    new Request('http://localhost/api/deploy/verify/rebuild', {
      headers: { cookie: `fp_session=${session}` },
    })
  );
  assert.equal(mine.status, 200);
  const mineBody = (await mine.json()) as { damaged?: Array<{ deploymentId: string }> };
  assert.deepEqual(mineBody.damaged, [], 'their own workspace holds nothing damaged');

  const anonymous = await listDamaged(
    new Request('http://localhost/api/deploy/verify/rebuild')
  );
  assert.equal(anonymous.status, 401, 'a listing needs a session or the token');
});

test('a signed-in person cannot rebuild a publish of another workspace', async () => {
  await saveProject(pendingRecord({ id: 'dep-seeded-rebuild' }));
  await saveCheck(
    postRequest({
      projectId: 'proj-preview-check',
      deploymentId: 'dep-seeded-rebuild',
      evidence: evidence(),
    })
  );
  await damageNote('dep-seeded-rebuild');

  const session = await createSession(otherUserId);
  const response = await rebuildPublish(
    sessionRequest(
      {
        projectId: 'proj-preview-check',
        deploymentId: 'dep-seeded-rebuild',
        // A body workspace must not move a person outside their own workspace.
        workspaceId: LEGACY_WORKSPACE_ID,
      },
      session
    )
  );

  assert.equal(response.status, 404);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'no_check', 'nothing is copied from another workspace');

  const state = await readPlatformState(LEGACY_WORKSPACE_ID);
  const record = state.projects
    .find((entry) => entry.id === 'proj-preview-check')
    ?.deployments?.find((entry) => entry.id === 'dep-seeded-rebuild');
  assert.equal(record?.notes, 'probe: rewritten by a later save', 'the other workspace is untouched');
});
