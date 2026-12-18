import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject } from './types';

let dbDir = '';
// Captured before the cleanup below: the Postgres row-lock test only runs
// against a local test server, never against whatever database is configured.
const postgresUrl = process.env.DATABASE_URL;
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
// Without a key the route must fall back to the deterministic tree, so no test
// in this file can reach the network.
delete process.env.OLLAMA_API_KEY;
const { cleanUpTestRun, dropTestSchema, isLoopbackUrl } = await import('./test-run');

const { POST } = await import('@/app/api/build/route');
const {
  createAccount,
  createSession,
  resolveSession,
  sessionCookieName,
} = await import('./auth');
const {
  readPlatformState,
  reserveBuildQuota,
  BUILD_QUOTA_KEY,
  PROJECT_TOMBSTONE_LIMIT,
  PROJECT_TOMBSTONE_MAX_AGE_DAYS,
} = await import('./store');
const { all, run } = await import('./db');
const { GET: readWorkspaceState, POST: saveWorkspaceState } = await import(
  '@/app/api/projects/route'
);
const { createBuildProject, evaluateVerificationGate } = await import('./engine');
const {
  BUILD_FEEDBACK_MAX_CHARS,
  BUILD_PROMPT_MAX_CHARS,
  BUILD_QUOTA,
  INITIAL_AGENTS,
} = await import('./config');

let cookie = '';
let workspaceId = '';

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-build-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'build-route@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Build Route',
  });
  const token = await createSession(user.id);
  cookie = `${sessionCookieName()}=${token}`;
  const session = await resolveSession(token);
  assert.ok(session, 'the test account resolves to a session');
  workspaceId = session.workspaceId;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const VALID_BODY = {
  name: 'Build Route Portal',
  prompt: 'Build an order management portal with a PostgreSQL schema and items API.',
  projectType: 'fullstack-web-app',
  profile: 'quick',
  concurrencyLimit: 6,
};

function buildRequest(body: unknown, cookieHeader?: string): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookieHeader) headers.cookie = cookieHeader;
  return new Request('http://localhost/api/build', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function saveRequest(body: unknown, cookieHeader: string): Request {
  return new Request('http://localhost/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
    body: JSON.stringify(body),
  });
}

test('POST /api/build requires a signed-in session', async () => {
  const response = await POST(buildRequest(VALID_BODY));
  assert.equal(response.status, 401);
  const body = (await response.json()) as { error?: { code?: string } };
  assert.equal(body.error?.code, 'unauthenticated');
});

test('POST /api/build rejects a body it cannot trust before building', async () => {
  const cases: Array<{ body: unknown; code: string }> = [
    { body: { ...VALID_BODY, name: 'ab' }, code: 'invalid_name' },
    { body: { ...VALID_BODY, prompt: 'too short' }, code: 'invalid_prompt' },
    {
      body: { ...VALID_BODY, prompt: 'x'.repeat(BUILD_PROMPT_MAX_CHARS + 1) },
      code: 'invalid_prompt',
    },
    { body: { ...VALID_BODY, feedback: 42 }, code: 'invalid_feedback' },
    {
      body: { ...VALID_BODY, feedback: 'x'.repeat(BUILD_FEEDBACK_MAX_CHARS + 1) },
      code: 'invalid_feedback',
    },
    { body: { ...VALID_BODY, projectType: 'game-engine' }, code: 'invalid_project_type' },
    { body: { ...VALID_BODY, profile: 'turbo' }, code: 'invalid_profile' },
    { body: { ...VALID_BODY, concurrencyLimit: 99 }, code: 'invalid_concurrency' },
    {
      body: { ...VALID_BODY, agentModels: { 'not-an-agent': 'glm-5.3-flash' } },
      code: 'invalid_agent_models',
    },
    { body: { ...VALID_BODY, isAdmin: true }, code: 'unknown_field' },
    { body: 'not an object', code: 'invalid_body' },
  ];

  for (const testCase of cases) {
    const response = await POST(buildRequest(testCase.body, cookie));
    assert.equal(response.status, 400, `expected 400 for ${testCase.code}`);
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, testCase.code);
  }
});

test('POST /api/build returns the model-backed build behind the 11-point gate', async () => {
  const response = await POST(
    buildRequest(
      { ...VALID_BODY, agentModels: { 'frontend-engineer': 'kimi-k2.7-code' } },
      cookie
    )
  );
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const body = (await response.json()) as {
    project: BuildProject;
    generationSource: string;
    generationNote: string | null;
  };

  assert.ok(body.project, 'the route returns the built project');
  assert.ok(Array.isArray(body.project.files) && body.project.files.length >= 10);
  assert.ok(Array.isArray(body.project.tasks) && body.project.tasks.length > 0);
  assert.equal(body.project.checks.length, 11);
  assert.equal(
    evaluateVerificationGate(body.project.checks).open,
    false,
    'the static build is not ready to deploy until the real full-stack check passes'
  );
  assert.equal(body.generationSource, 'deterministic-fallback');
  assert.match(body.generationNote ?? '', /OLLAMA_API_KEY is not configured/);

  const playwright = body.project.tasks.find((task) => task.agentId === 'frontend-engineer');
  assert.equal(playwright?.assignedModel, 'kimi-k2.7-code');
});

// Twenty builds in a row, each behind the model gate, outlast the default
// five seconds on a slower test database.
test('POST /api/build caps model builds for a workspace in a rolling window', { timeout: 20_000 }, async () => {
  const before = await readPlatformState(workspaceId);

  // The 201 test above already spent one of the workspace's model builds.
  for (let started = 1; started < BUILD_QUOTA.maxBuildsPerWorkspace; started += 1) {
    const response = await POST(buildRequest(VALID_BODY, cookie));
    assert.equal(response.status, 201, `build ${started + 1} keeps spending the quota`);
  }

  const limited = await POST(buildRequest(VALID_BODY, cookie));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('cache-control'), 'no-store');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);

  const body = (await limited.json()) as {
    error?: {
      code?: string;
      details?: { limit?: number; used?: number; retryAfterSeconds?: number };
    };
  };
  assert.equal(body.error?.code, 'build_quota_exceeded');
  assert.equal(body.error?.details?.limit, BUILD_QUOTA.maxBuildsPerWorkspace);
  assert.equal(body.error?.details?.used, BUILD_QUOTA.maxBuildsPerWorkspace);
  assert.ok((body.error?.details?.retryAfterSeconds ?? 0) > 0);

  const after = await readPlatformState(workspaceId);
  assert.equal(
    after.projects.length,
    before.projects.length,
    'a build rejected by the quota creates no project'
  );
});

test('POST /api/build accepts a long prompt up to the shared limit', async () => {
  const builder = await createAccount({
    email: 'build-long-prompt@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Long Prompt Builder',
  });
  const token = await createSession(builder.id);
  const longPrompt = (
    'Build a full-stack customer onboarding portal. ' +
    'Each record needs an owner, a status and an SLA deadline. '.repeat(150)
  ).trim();

  assert.ok(longPrompt.length > 4000, 'the prompt is longer than the old 4000 limit');
  assert.ok(longPrompt.length <= BUILD_PROMPT_MAX_CHARS, 'the prompt fits the shared limit');

  const response = await POST(
    buildRequest(
      { ...VALID_BODY, name: 'Long Prompt Portal', prompt: longPrompt },
      `${sessionCookieName()}=${token}`
    )
  );
  assert.equal(response.status, 201, 'the route accepts the long prompt');
  const body = (await response.json()) as { project: BuildProject };
  assert.equal(body.project.prompt, longPrompt);
  assert.ok(
    body.project.files.some((file) => file.path === 'src/app/page.tsx'),
    'the long-prompt build still produces the page'
  );
});

test('POST /api/build accepts GitHub feedback without replacing the saved prompt', async () => {
  const builder = await createAccount({
    email: 'build-feedback@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Feedback Builder',
  });
  const token = await createSession(builder.id);
  const response = await POST(
    buildRequest(
      {
        ...VALID_BODY,
        name: 'Feedback Portal',
        feedback:
          'GitHub pull request #7 feedback to fix in this build.\nReview comments:\n- src/app/page.tsx:12 @bob: Add a label.',
      },
      `${sessionCookieName()}=${token}`
    )
  );
  assert.equal(response.status, 201);
  const body = (await response.json()) as { project: BuildProject };
  assert.equal(body.project.prompt, VALID_BODY.prompt);
  assert.ok(
    body.project.logs.some((entry) => /GitHub pull request feedback/.test(entry.message)),
    'the fallback build logs that GitHub feedback was requested'
  );
});

test('model generation prompt includes GitHub feedback for the next build', async () => {
  const { buildModelGenerationPrompt } = await import('./model-generation');
  const prompt = buildModelGenerationPrompt({
    projectName: 'Feedback Portal',
    projectType: 'fullstack-web-app',
    prompt: 'Build an order management portal.',
    feedback:
      'GitHub pull request #7 feedback to fix in this build.\nReview comments:\n- src/app/page.tsx:12 @bob: Add a label.',
  });
  assert.match(prompt, /GitHub pull request feedback to fix in this build:/);
  assert.match(prompt, /src\/app\/page\.tsx:12 @bob: Add a label\./);
  assert.match(prompt, /Resolve every item above\./);
});

test('POST /api/build keeps the build cap per workspace', async () => {
  const neighbour = await createAccount({
    email: 'build-quota-neighbour@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Quota Neighbour',
  });
  const token = await createSession(neighbour.id);

  const response = await POST(
    buildRequest(VALID_BODY, `${sessionCookieName()}=${token}`)
  );
  assert.equal(
    response.status,
    201,
    'another workspace still builds while the first one is capped'
  );
});

test('POST /api/build enforces the cap when builds start in parallel', async () => {
  const racer = await createAccount({
    email: 'build-quota-race@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Quota Race',
  });
  const token = await createSession(racer.id);
  const racerCookie = `${sessionCookieName()}=${token}`;

  // More simultaneous submissions than the cap allows: every one of them passes
  // auth and validation, so only the reservation itself can stop the extras.
  const attempts = BUILD_QUOTA.maxBuildsPerWorkspace + 10;
  const responses = await Promise.all(
    Array.from({ length: attempts }, (_, index) =>
      POST(
        buildRequest(
          { ...VALID_BODY, id: `race-${index}`, name: `Racing Portal ${index + 1}` },
          racerCookie
        )
      )
    )
  );

  const statuses = responses.map((response) => response.status);
  const accepted = statuses.filter((status) => status === 201);
  const limited = responses.filter((response) => response.status === 429);

  assert.equal(
    accepted.length,
    BUILD_QUOTA.maxBuildsPerWorkspace,
    'parallel builds still stop at the cap instead of overshooting it'
  );
  assert.equal(
    limited.length,
    attempts - BUILD_QUOTA.maxBuildsPerWorkspace,
    'every build past the cap is rejected'
  );
  assert.deepEqual(
    statuses.filter((status) => status !== 201 && status !== 429),
    [],
    'a reservation failure is never reported as a rejection or an unhandled error'
  );

  for (const response of limited) {
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'build_quota_exceeded');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }

  // Each save carries only the builds its client knows about, as a second tab
  // would, so saving them at the same time must not drop any accepted build.
  const acceptedProjects = await Promise.all(
    responses
      .filter((response) => response.status === 201)
      .map(
        async (response) => ((await response.json()) as { project: BuildProject }).project
      )
  );
  assert.equal(acceptedProjects.length, BUILD_QUOTA.maxBuildsPerWorkspace);

  const { agents } = await readPlatformState(racer.workspaceId);
  const saved = await Promise.all(
    acceptedProjects.map((project) =>
      saveWorkspaceState(
        saveRequest(
          { agents, projects: [project], concurrencyLimit: 6, retentionDays: 90 },
          racerCookie
        )
      )
    )
  );
  assert.deepEqual(
    saved.map((response) => response.status),
    saved.map(() => 200),
    'every parallel save is accepted'
  );

  const stored = await readPlatformState(racer.workspaceId);
  const storedIds = new Set(stored.projects.map((project) => project.id));
  for (const project of acceptedProjects) {
    assert.ok(
      storedIds.has(project.id),
      `a parallel save dropped the accepted build ${project.id}`
    );
  }
});

test('GET /api/projects reports which sandbox secrets are missing', async () => {
  const previousRunner = process.env.FORGEPILOT_VERIFY_TOKEN;
  const previousDispatch = process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.FORGEPILOT_VERIFY_TOKEN;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  try {
    const response = await readWorkspaceState(
      new Request('http://localhost/api/projects', { headers: { cookie } })
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      verifySetup?: { runnerToken?: boolean; dispatchToken?: boolean };
    };
    assert.deepEqual(body.verifySetup, { runnerToken: false, dispatchToken: false });
  } finally {
    if (previousRunner !== undefined) process.env.FORGEPILOT_VERIFY_TOKEN = previousRunner;
    if (previousDispatch !== undefined) process.env.GITHUB_ACTIONS_TOKEN = previousDispatch;
  }
});

test('POST /api/projects deletes only the builds a save names', { timeout: 20_000 }, async () => {
  const owner = await createAccount({
    email: 'projects-delete@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Projects Delete',
  });
  const ownerToken = await createSession(owner.id);
  const ownerCookie = `${sessionCookieName()}=${ownerToken}`;
  const session = await resolveSession(ownerToken);
  assert.ok(session, 'the delete test account resolves to a session');

  const project = (id: string): BuildProject =>
    createBuildProject({
      id,
      name: `Delete ${id}`,
      prompt: 'Build an order management portal with a PostgreSQL schema and items API.',
      projectType: 'fullstack-web-app',
      profile: 'quick',
      concurrencyLimit: 6,
      agentsCatalog: INITIAL_AGENTS,
    });

  const kept = project('delete-kept');
  const removed = project('delete-removed');
  const body = (
    projects: BuildProject[],
    removedProjectIds?: string[],
    restoredProjectIds?: string[]
  ) =>
    saveRequest(
      {
        agents: INITIAL_AGENTS,
        projects,
        concurrencyLimit: 6,
        retentionDays: 90,
        ...(removedProjectIds ? { removedProjectIds } : {}),
        ...(restoredProjectIds ? { restoredProjectIds } : {}),
      },
      ownerCookie
    );

  assert.equal(
    (await saveWorkspaceState(body([kept, removed]))).status,
    200,
    'both builds save'
  );

  assert.equal(
    (
      await saveWorkspaceState(
        body([kept], [removed.id])
      )
    ).status,
    200,
    'the deletion save is accepted'
  );

  assert.equal(
    (await saveWorkspaceState(body([kept], ['   ']))).status,
    400,
    'a blank project id is rejected instead of deleting anything'
  );

  const stored = await readPlatformState(session.workspaceId);
  assert.deepEqual(
    stored.projects.map((entry) => entry.id).sort(),
    [kept.id],
    'only the named build is deleted'
  );

  // A tab that still holds the deleted build cannot save it back.
  assert.equal(
    (await saveWorkspaceState(body([kept, removed]))).status,
    200,
    'the stale save is accepted'
  );
  assert.deepEqual(
    (await readPlatformState(session.workspaceId)).projects.map((entry) => entry.id).sort(),
    [kept.id],
    'a stale save does not bring the deleted build back'
  );

  const [tombstone] = await all<{ data: string; deleted_at: string | null }>(
    'SELECT data, deleted_at FROM projects WHERE id = ?',
    [removed.id]
  );
  assert.ok(tombstone?.deleted_at, 'the deleted build keeps its deletion stamp');
  assert.equal(
    tombstone?.data,
    '',
    'a stale save cannot refill the deleted build row'
  );

  // An explicit restore does bring it back.
  assert.equal(
    (await saveWorkspaceState(body([kept, removed], undefined, [removed.id]))).status,
    200,
    'the restore save is accepted'
  );
  assert.deepEqual(
    (await readPlatformState(session.workspaceId)).projects.map((entry) => entry.id).sort(),
    [kept.id, removed.id].sort(),
    'a restore can bring the deleted build back'
  );

  const seededStamp = async (id: string, deletedAt: Date) =>
    run(
      `INSERT INTO projects (id, name, status, profile, updated_at, data, workspace_id, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        id,
        'completed',
        'quick',
        new Date().toISOString(),
        '',
        session.workspaceId,
        deletedAt.toISOString(),
      ]
    );

  const stampsFor = async (): Promise<string[]> =>
    (
      await all<{ id: string }>(
        'SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NOT NULL',
        [session.workspaceId]
      )
    ).map((stamp) => stamp.id);
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  // The horizon is a fixed ceiling: a stamp on either side of it, pruned by a
  // save that deletes nothing.
  await seededStamp('stamp-inside-horizon', daysAgo(PROJECT_TOMBSTONE_MAX_AGE_DAYS - 1));
  await seededStamp('stamp-past-horizon', daysAgo(PROJECT_TOMBSTONE_MAX_AGE_DAYS + 1));

  assert.equal(
    (await saveWorkspaceState(body([kept, removed]))).status,
    200,
    'a save without deletions is accepted'
  );

  const aged = await stampsFor();
  assert.equal(
    aged.includes('stamp-past-horizon'),
    false,
    'a stamp past the horizon is pruned'
  );
  assert.equal(
    aged.includes('stamp-inside-horizon'),
    true,
    'a stamp inside the horizon is kept'
  );

  // The count cap keeps the newest stamps, however many are deleted.
  const seededStamps = Array.from(
    { length: PROJECT_TOMBSTONE_LIMIT + 1 },
    (_, index) => `stamp-seed-${index}`
  );
  for (const [index, id] of seededStamps.entries()) {
    await seededStamp(id, new Date(Date.now() - index * 60_000));
  }

  assert.equal(
    (await saveWorkspaceState(body([kept, removed], ['stamp-unused']))).status,
    200,
    'the cap-triggering save is accepted'
  );

  const capped = await stampsFor();
  assert.equal(
    capped.length,
    PROJECT_TOMBSTONE_LIMIT,
    'a workspace keeps at most the newest stamps'
  );
  assert.equal(
    capped.includes(`stamp-seed-${PROJECT_TOMBSTONE_LIMIT}`),
    false,
    'the oldest stamp is pruned'
  );
});

// The row lock is Postgres-only, so these run only when DATABASE_URL points at
// a local test Postgres (`FORGEPILOT_TEST_DATABASE_URL` keeps it in place).
// They never touch a configured remote database, whose rows are real user data.
const postgresLockSkip = isLoopbackUrl(postgresUrl)
  ? false
  : 'needs DATABASE_URL set to a local test Postgres';

async function quotaWorkspace(email: string): Promise<string> {
  const racer = await createAccount({
    email,
    password: 'correct-horse-battery-staple',
    name: 'Quota Lock',
  });
  const session = await resolveSession(await createSession(racer.id));
  assert.ok(session, 'the lock test account resolves to a session');
  return session.workspaceId;
}

async function storedQuotaStarts(workspaceId: string): Promise<number> {
  const stored = await all<{ value: string }>(
    'SELECT value FROM settings WHERE workspace_id = ? AND key = ?',
    [workspaceId, BUILD_QUOTA_KEY]
  );
  return (JSON.parse(String(stored[0].value)) as number[]).length;
}

test(
  'the build quota row lock allows one of two simultaneous reservations',
  { timeout: 15_000, skip: postgresLockSkip },
  async () => {
    const workspaceId = await quotaWorkspace('build-quota-lock@example.com');

    const [first, second] = await Promise.all([
      reserveBuildQuota(workspaceId, 1, 60_000),
      reserveBuildQuota(workspaceId, 1, 60_000),
    ]);

    assert.equal(
      [first, second].filter((reservation) => reservation.allowed).length,
      1,
      'with a limit of one, exactly one simultaneous reservation is allowed'
    );

    const limited = first.allowed ? second : first;
    assert.equal(limited.used, 1);
    assert.equal(limited.limit, 1);
    assert.ok(limited.retryAfterSeconds > 0);
    assert.equal(await storedQuotaStarts(workspaceId), 1);
  }
);

test(
  'the build quota row lock holds when the quota row already exists',
  { timeout: 15_000, skip: postgresLockSkip },
  async () => {
    const workspaceId = await quotaWorkspace('build-quota-existing@example.com');

    // The first build creates the quota row, so the racing batch below takes
    // the lost-update path: without `FOR UPDATE` several of them read one
    // start, all append, and several are allowed past a limit of two. The
    // lock makes the outcome exact no matter how the connections interleave.
    const seeded = await reserveBuildQuota(workspaceId, 2, 60_000);
    assert.equal(seeded.allowed, true);

    const racing = await Promise.all(
      Array.from({ length: 5 }, () => reserveBuildQuota(workspaceId, 2, 60_000))
    );

    assert.equal(
      racing.filter((reservation) => reservation.allowed).length,
      1,
      'with one of two builds spent, only one further reservation is allowed'
    );
    assert.equal(await storedQuotaStarts(workspaceId), 2);
  }
);
