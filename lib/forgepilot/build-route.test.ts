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
// Without a key the route must fall back to the deterministic tree. The model
// build test sets a stub transport and key, then restores both.
delete process.env.OLLAMA_API_KEY;
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { isLoopbackUrl } = await import('./test-env');

const { POST } = await import('@/app/api/build/route');
const {
  createAccount,
  createSession,
  resolveSession,
  sessionCookieName,
} = await import('./auth');
const {
  readPlatformState,
  PROJECT_TOMBSTONE_LIMIT,
  PROJECT_TOMBSTONE_MAX_AGE_DAYS,
} = await import('./store');
const { consumeBuildCredit } = await import('./credits');
const { all, run } = await import('./db');
const { GET: readWorkspaceState, POST: saveWorkspaceState } = await import(
  '@/app/api/projects/route'
);
const { createBuildProject, evaluateVerificationGate } = await import('./engine');
const {
  BUILD_FEEDBACK_MAX_CHARS,
  BUILD_PROMPT_MAX_CHARS,
  INITIAL_AGENTS,
} = await import('./config');
const { PLANS } = await import('./plans');
const BUILD_LIMIT = PLANS.basic.creditsPerMonth;

let cookie = '';
let workspaceId = '';
let savedStripeKey: string | undefined;

// Keeps these route tests in local test-mode billing: a Basic plan row in
// test mode is honored on localhost with a test key.
async function grantPlan(targetWorkspaceId: string): Promise<void> {
  await run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, updated_at, stripe_livemode)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id) DO UPDATE SET
       plan = excluded.plan,
       status = excluded.status,
       stripe_livemode = excluded.stripe_livemode,
       updated_at = excluded.updated_at`,
    [targetWorkspaceId, 'basic', 'active', new Date().toISOString(), 0]
  );
  await run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, 0, ?, 0, ?, ?)
     ON CONFLICT (workspace_id, stripe_livemode) DO UPDATE SET
       plan_credits = excluded.plan_credits,
       pack_credits = 0,
       period_end = excluded.period_end,
       updated_at = excluded.updated_at`,
    [
      targetWorkspaceId,
      PLANS.basic.creditsPerMonth,
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      new Date().toISOString(),
    ]
  );
}

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-build-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  savedStripeKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = 'sk_test_build_route';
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
  await grantPlan(workspaceId);
});

after(async () => {
  await dropTestSchema();
  if (savedStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = savedStripeKey;
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const VALID_BODY = {
  name: 'Build Route Portal',
  prompt: 'Build an order management portal with a PostgreSQL schema and items API.',
  projectType: 'marketing-website',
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

const MODEL_CHARGE_REPLY = JSON.stringify({
  files: [
    {
      path: 'package.json',
      content: JSON.stringify({ name: 'model-charge-portal', private: true, scripts: { dev: 'next dev' } }),
      summary: 'Model package manifest',
      ownerAgentId: 'software-architect',
    },
    {
      path: '.env.example',
      content: 'DATABASE_URL=""\nOLLAMA_API_KEY=""\n',
      summary: 'Server-side variables only',
      ownerAgentId: 'devops-agent',
    },
    {
      path: 'src/app/page.tsx',
      content: 'export default function Page() {\n  return <main>Model charge page</main>;\n}\n',
      summary: 'Model page',
    },
    {
      path: 'src/app/api/items/route.ts',
      content: 'export async function GET() {\n  return Response.json({ items: [] });\n}\n',
      summary: 'Model API route',
    },
    {
      path: 'src/db/schema.ts',
      content: 'export const items = { table: "items" };\n',
      summary: 'Model schema',
    },
    {
      path: 'README.md',
      content: '# Model Charge Portal\n\nGenerated by the model.\n',
      summary: 'Model README',
    },
  ],
});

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
    {
      body: { ...VALID_BODY, agentPrompts: { 'not-an-agent': 'Custom prompt' } },
      code: 'invalid_agent_models',
    },
    {
      body: { ...VALID_BODY, agentPrompts: { 'software-architect': '   ' } },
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

test('POST /api/build refuses a full-stack template fallback when AI generation is unavailable', async () => {
  const creditsBefore = await storedPlanCredits(workspaceId);
  const response = await POST(
    buildRequest({ ...VALID_BODY, projectType: 'fullstack-web-app' }, cookie)
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = (await response.json()) as { error?: { code?: string; message?: string } };
  assert.equal(body.error?.code, 'fullstack_generation_unavailable');
  assert.match(body.error?.message ?? '', /OLLAMA_API_KEY is not configured/);
  assert.equal(
    await storedPlanCredits(workspaceId),
    creditsBefore,
    'a refused full-stack fallback refunds the charged build credit'
  );
});

test('POST /api/build returns the model-backed build behind the 11-point gate', async () => {
  const creditsBefore = await storedPlanCredits(workspaceId);
  const response = await POST(
    buildRequest(
      {
        ...VALID_BODY,
        agentModels: { 'frontend-engineer': 'kimi-k2.7-code' },
        agentPrompts: { 'software-architect': 'Saved generation prompt for the route test.' },
      },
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
  assert.equal(
    await storedPlanCredits(workspaceId),
    creditsBefore,
    'a non-model fallback build refunds its charged credit'
  );
  const fallbackCharges = await all<{ id: string }>(
    'SELECT id FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
    [workspaceId, body.project.id]
  );
  assert.equal(fallbackCharges.length, 0, 'a non-model fallback records no model charge');
});

// Twenty builds in a row, each behind the model gate, outlast the default
// five seconds on a slower test database.
test('POST /api/build spends one credit per model build and stops when credits run out', { timeout: 30_000 }, async () => {
  const savedKey = process.env.OLLAMA_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.OLLAMA_API_KEY = 'test-ollama-key';
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        model: 'test-model',
        message: { role: 'assistant', content: MODEL_CHARGE_REPLY },
        done: true,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )) as unknown as typeof fetch;
  const modelBody = {
    ...VALID_BODY,
    projectType: 'fullstack-web-app',
    prompt: 'Build a full-stack item portal with an API and PostgreSQL schema.',
  };
  try {
    const before = await readPlatformState(workspaceId);

    for (let started = 0; started < BUILD_LIMIT; started += 1) {
      const response = await POST(buildRequest(modelBody, cookie));
      assert.equal(response.status, 201, `build ${started + 1} keeps spending credits`);
    }

    const limited = await POST(buildRequest(modelBody, cookie));
    assert.equal(limited.status, 402);
    assert.equal(limited.headers.get('cache-control'), 'no-store');

    const body = (await limited.json()) as {
      error?: {
        code?: string;
        message?: string;
        details?: { credits?: number; plan?: string };
      };
    };
    assert.equal(body.error?.code, 'credits_exhausted');
    assert.match(body.error?.message ?? '', /credit pack/i);
    assert.equal(body.error?.details?.credits, 0);
    assert.equal(body.error?.details?.plan, 'basic');
    assert.equal(await storedPlanCredits(workspaceId), 0, 'every model build spent one credit');

    const after = await readPlatformState(workspaceId);
    assert.equal(
      after.projects.length,
      before.projects.length,
      'a build rejected for no credits creates no project'
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = savedKey;
  }
});

test('POST /api/build accepts a long prompt up to the shared limit', async () => {
  const builder = await createAccount({
    email: 'build-long-prompt@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Long Prompt Builder',
  });
  await grantPlan(builder.workspaceId);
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
  await grantPlan(builder.workspaceId);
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

test('improving a project patches only changed files and keeps imported files intact', async () => {
  const { improveBuildProjectWithModel } = await import('./model-build');
  const { buildModelImprovementPrompt, parseModelImprovementPlan } = await import(
    './model-generation'
  );
  const now = new Date().toISOString();
  const makeFile = (
    filePath: string,
    content: string,
    language: BuildProject['files'][number]['language'],
    ownerAgentId: BuildProject['files'][number]['ownerAgentId']
  ): BuildProject['files'][number] => ({
    path: filePath,
    language,
    ownerAgentId,
    content,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    version: 1,
    lastModifiedAt: now,
    secretScanClean: true,
    patches: [],
  });
  const importedFiles = [
    makeFile(
      'package.json',
      '{"name":"demo","dependencies":{"left-pad":"1.3.0"}}\n',
      'json',
      'software-architect'
    ),
    makeFile('README.md', '# Demo\nOld readme\n', 'markdown', 'docs'),
    makeFile(
      'src/app/page.tsx',
      'export default function Page() { return <main>Old</main>; }\n',
      'tsx',
      'frontend-engineer'
    ),
  ];
  const imported = createBuildProject({
    id: 'proj-improve-unit',
    name: 'Imported Demo',
    prompt: 'Imported from GitHub repository octo/demo (main). Keep the existing architecture and improve this project.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
    generatedFiles: importedFiles,
  });
  imported.importedFromGithub = {
    owner: 'octo',
    name: 'demo',
    defaultBranch: 'main',
    htmlUrl: 'https://github.com/octo/demo',
    commitSha: 'abc1234',
    importedAt: now,
  };
  imported.checkpointVersion = 4;
  imported.deployments = [
    {
      id: 'dep-existing',
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'deployed',
      timestamp: now,
      userAuthorized: true,
      credentialsConfigured: true,
      notes: 'Existing deployment record',
    },
  ];

  const prompt = buildModelImprovementPrompt({
    projectName: imported.name,
    prompt: 'Add a status badge to the header',
    projectType: imported.projectType,
    files: imported.files,
  });
  assert.match(prompt, /--- FILE: src\/app\/page\.tsx ---/);
  assert.match(prompt, /Old<\/main>/);
  assert.match(prompt, /Never add Next\.js files/);

  const parsed = parseModelImprovementPlan(
    JSON.stringify({
      files: [
        {
          path: 'src/app/page.tsx',
          content: 'export default function Page() { return <main>New<small>Beta</small></main>; }\n',
          summary: 'Add the status badge',
          ownerAgentId: 'frontend-engineer',
        },
      ],
    })
  );
  assert.equal(parsed.ok, true);
  const tooMany = parseModelImprovementPlan(
    JSON.stringify({
      files: Array.from({ length: 13 }, (_, index) => ({
        path: `src/file-${index}.ts`,
        content: 'export const value = 1;\n',
      })),
    })
  );
  assert.equal(tooMany.ok, false);

  const chat = async (request: { prompt: string }) => {
    assert.match(request.prompt, /Instruction: "Add a status badge to the header"/);
    assert.match(request.prompt, /# Demo\nOld readme/);
    return {
      ok: true,
      model: 'test-improve-model',
      latencyMs: 25,
      text: JSON.stringify({
        files: [
          {
            path: 'src/app/page.tsx',
            content:
              'export default function Page() { return <main>New<small>Beta</small></main>; }\n',
            summary: 'Add the status badge',
            ownerAgentId: 'frontend-engineer',
          },
          {
            path: 'src/components/Badge.tsx',
            content: 'export function Badge() { return <span>Beta</span>; }\n',
            summary: 'Add a badge component',
            ownerAgentId: 'frontend-engineer',
          },
        ],
      }),
    };
  };

  const { project, improvedFilePaths } = await improveBuildProjectWithModel(
    {
      existingProject: imported,
      id: imported.id,
      name: imported.name,
      prompt: 'Add a status badge to the header',
      projectType: imported.projectType,
      profile: imported.profile,
      concurrencyLimit: imported.concurrencyLimit,
      agentsCatalog: INITIAL_AGENTS,
    },
    { chat }
  );

  assert.deepEqual(improvedFilePaths.sort(), [
    'src/app/page.tsx',
    'src/components/Badge.tsx',
  ]);
  assert.equal(project.files.length, 4);
  assert.match(
    project.files.find((file) => file.path === 'src/app/page.tsx')?.content ?? '',
    /New<small>Beta/
  );
  assert.ok(
    project.files.some(
      (file) =>
        file.path === 'src/components/Badge.tsx' &&
        file.content.includes('export function Badge')
    )
  );
  assert.equal(
    project.files.find((file) => file.path === 'README.md')?.content,
    '# Demo\nOld readme\n'
  );
  assert.equal(
    project.files.find((file) => file.path === 'package.json')?.content,
    '{"name":"demo","dependencies":{"left-pad":"1.3.0"}}\n'
  );
  assert.equal(project.files.some((file) => file.path === 'tsconfig.json'), false);
  assert.deepEqual(project.deployments.map((deployment) => deployment.id), ['dep-existing']);
  assert.equal(project.checkpointVersion, 4);
  assert.equal(project.createdAt, imported.createdAt);
  assert.equal(project.importedFromGithub?.owner, 'octo');
  assert.equal(project.generationSource, 'model');
  assert.equal(project.generationModel, 'test-improve-model');
  assert.ok(project.logs.some((entry) => entry.message.includes('Improved 2 file(s)')));
  assert.ok(project.checks.length === 11);
});

test('POST /api/build improves a saved imported project without template replacement or manifest pinning', async () => {
  const importer = await createAccount({
    email: 'build-import-improve@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Import Improver',
  });
  await grantPlan(importer.workspaceId);
  const importerCookie = `${sessionCookieName()}=${await createSession(importer.id)}`;
  const creditsBefore = await storedPlanCredits(importer.workspaceId);
  const now = new Date().toISOString();
  const imported = createBuildProject({
    id: 'proj-imported-route',
    name: 'Demo Repo',
    prompt: 'Imported from GitHub repository octo/demo (main). Keep the existing architecture and improve this project.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
    generatedFiles: [
      {
        path: 'package.json',
        language: 'json',
        ownerAgentId: 'software-architect',
        content: '{"name":"demo","dependencies":{"next":"14.0.0","left-pad":"1.3.0"}}\n',
        sizeBytes: 73,
        version: 1,
        lastModifiedAt: now,
        secretScanClean: true,
        patches: [],
      },
      {
        path: 'src/app/page.tsx',
        language: 'tsx',
        ownerAgentId: 'frontend-engineer',
        content: 'export default function Page() { return <main>Imported</main>; }\n',
        sizeBytes: 63,
        version: 1,
        lastModifiedAt: now,
        secretScanClean: true,
        patches: [],
      },
    ],
  });
  imported.importedFromGithub = {
    owner: 'octo',
    name: 'demo',
    defaultBranch: 'main',
    htmlUrl: 'https://github.com/octo/demo',
    commitSha: 'abc1234',
    importedAt: now,
  };
  imported.deployments = [
    {
      id: 'dep-existing',
      environment: 'preview',
      provider: 'Cloudflare Workers',
      status: 'deployed',
      timestamp: now,
      userAuthorized: true,
      credentialsConfigured: true,
      notes: 'Existing deployment record',
    },
  ];

  const previousDispatchToken = process.env.GITHUB_ACTIONS_TOKEN;
  delete process.env.GITHUB_ACTIONS_TOKEN;
  let saved: Response;
  try {
    saved = await saveWorkspaceState(
      saveRequest(
        {
          agents: INITIAL_AGENTS,
          projects: [imported],
          concurrencyLimit: 6,
          retentionDays: 90,
        },
        importerCookie
      )
    );
  } finally {
    if (previousDispatchToken !== undefined) {
      process.env.GITHUB_ACTIONS_TOKEN = previousDispatchToken;
    }
  }
  assert.equal(saved.status, 200);
  const stored = (await readPlatformState(importer.workspaceId)).projects.find(
    (project) => project.id === imported.id
  );
  assert.equal(
    stored?.files.find((file) => file.path === 'package.json')?.content,
    imported.files.find((file) => file.path === 'package.json')?.content,
    'saving an imported repository keeps its package.json unchanged'
  );

  const response = await POST(
    buildRequest(
      {
        id: imported.id,
        name: imported.name,
        prompt: 'Add a dark mode toggle to the settings area.',
        projectType: imported.projectType,
        profile: imported.profile,
        concurrencyLimit: imported.concurrencyLimit,
      },
      importerCookie
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    project: BuildProject;
    improved: boolean;
    generationSource: string;
    generationNote: string;
  };

  assert.equal(body.improved, false);
  assert.equal(body.generationSource, 'deterministic-fallback');
  assert.match(body.generationNote, /OLLAMA_API_KEY is not configured/);
  assert.deepEqual(
    body.project.files.map((file) => file.path).sort(),
    imported.files.map((file) => file.path).sort()
  );
  for (const file of imported.files) {
    assert.equal(
      body.project.files.find((entry) => entry.path === file.path)?.content,
      file.content,
      `${file.path} stays unchanged when the improvement model is unavailable`
    );
  }
  assert.equal(body.project.prompt, 'Add a dark mode toggle to the settings area.');
  assert.equal(body.project.importedFromGithub?.owner, 'octo');
  assert.deepEqual(body.project.deployments.map((deployment) => deployment.id), ['dep-existing']);
  assert.ok(
    body.project.logs.some((entry) => entry.message.includes('Improvement model unavailable'))
  );
  assert.equal(
    await storedPlanCredits(importer.workspaceId),
    creditsBefore,
    'a no-op improvement refunds the charged build credit'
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
  await grantPlan(neighbour.workspaceId);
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
  await grantPlan(racer.workspaceId);
  const token = await createSession(racer.id);
  const racerCookie = `${sessionCookieName()}=${token}`;

  // More simultaneous submissions than the cap allows: every one of them passes
  // auth and validation, so only the reservation itself can stop the extras.
  const attempts = BUILD_LIMIT + 10;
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
  const limited = responses.filter((response) => response.status === 402);

  assert.equal(
    accepted.length,
    BUILD_LIMIT,
    'parallel builds still stop when credits run out instead of overspending'
  );
  assert.equal(
    limited.length,
    attempts - BUILD_LIMIT,
    'every build past the credit balance is rejected'
  );
  assert.deepEqual(
    statuses.filter((status) => status !== 201 && status !== 402),
    [],
    'a credit failure is never reported as an unhandled error'
  );

  for (const response of limited) {
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'credits_exhausted');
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
  assert.equal(acceptedProjects.length, BUILD_LIMIT);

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

test('POST /api/build records the build credit charge only for a model build', async () => {
  const builder = await createAccount({
    email: 'build-model-charge@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Model Charge Builder',
  });
  await grantPlan(builder.workspaceId);
  const token = await createSession(builder.id);
  const builderCookie = `${sessionCookieName()}=${token}`;
  const creditsBefore = await storedPlanCredits(builder.workspaceId);
  const savedKey = process.env.OLLAMA_API_KEY;
  const savedVerifyToken = process.env.FORGEPILOT_VERIFY_TOKEN;
  const originalFetch = globalThis.fetch;
  let modelReply = MODEL_CHARGE_REPLY;
  process.env.OLLAMA_API_KEY = 'test-ollama-key';
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        model: 'test-model',
        message: { role: 'assistant', content: modelReply },
        done: true,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )) as unknown as typeof fetch;

  const saveBuilderProject = async (project: BuildProject): Promise<void> => {
    const savedToken = process.env.GITHUB_ACTIONS_TOKEN;
    delete process.env.GITHUB_ACTIONS_TOKEN;
    try {
      const saved = await saveWorkspaceState(
        saveRequest(
          {
            agents: INITIAL_AGENTS,
            projects: [project],
            concurrencyLimit: 6,
            retentionDays: 90,
          },
          builderCookie
        )
      );
      assert.equal(saved.status, 200);
    } finally {
      if (savedToken === undefined) delete process.env.GITHUB_ACTIONS_TOKEN;
      else process.env.GITHUB_ACTIONS_TOKEN = savedToken;
    }
  };

  try {
    const projectId = 'proj-build-model-charge';
    const response = await POST(
      buildRequest(
        {
          ...VALID_BODY,
          id: projectId,
          name: 'Model Charge Portal',
          projectType: 'fullstack-web-app',
          prompt: 'Build a full-stack item portal with an API and PostgreSQL schema.',
        },
        builderCookie
      )
    );
    assert.equal(response.status, 201);
    const body = (await response.json()) as {
      project: BuildProject;
      generationSource: string;
    };
    assert.equal(body.generationSource, 'model');
    assert.equal(body.project.generationSource, 'model');
    assert.equal(
      await storedPlanCredits(builder.workspaceId),
      creditsBefore - 1,
      'a successful model build keeps the charged credit'
    );
    const charges = await all<{
      stripe_livemode: number | string | null;
      spent_from: string;
      refunded_at: string | null;
    }>(
      `SELECT stripe_livemode, spent_from, refunded_at FROM build_credit_charges
       WHERE workspace_id = ? AND project_id = ?`,
      [builder.workspaceId, projectId]
    );
    assert.equal(charges.length, 1);
    assert.equal(Number(charges[0]?.stripe_livemode), 0);
    assert.equal(charges[0]?.spent_from, 'plan');
    assert.equal(charges[0]?.refunded_at, null);

    await saveBuilderProject(body.project);
    modelReply = JSON.stringify({
      files: [
        {
          path: 'README.md',
          content: '# Model Charge Portal\n\nImproved by the model.\n',
          summary: 'Add the setup note',
          ownerAgentId: 'frontend-engineer',
        },
      ],
    });
    const improvedResponse = await POST(
      buildRequest(
        {
          ...VALID_BODY,
          id: projectId,
          name: 'Model Charge Portal',
          projectType: 'fullstack-web-app',
          prompt: 'Add a short setup note to the README.',
        },
        builderCookie
      )
    );
    assert.equal(improvedResponse.status, 200);
    const improvedBody = (await improvedResponse.json()) as {
      project: BuildProject;
      generationSource: string;
      improved: boolean;
    };
    assert.equal(improvedBody.generationSource, 'model');
    assert.equal(improvedBody.improved, true);
    assert.equal(
      await storedPlanCredits(builder.workspaceId),
      creditsBefore - 2,
      'a model improvement charges a second build credit'
    );
    const chargeRows = async () =>
      all<{
        refunded_at: string | null;
        superseded_at: string | null;
      }>(
        `SELECT refunded_at, superseded_at FROM build_credit_charges
         WHERE workspace_id = ? AND project_id = ? ORDER BY created_at, id`,
        [builder.workspaceId, projectId]
      );
    let rows = await chargeRows();
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((row) => row.superseded_at !== null).length, 1);
    assert.equal(
      rows.filter((row) => row.refunded_at === null && row.superseded_at === null).length,
      1,
      'only the newest model build charge can still be refunded'
    );

    await saveBuilderProject(improvedBody.project);
    process.env.FORGEPILOT_VERIFY_TOKEN = 'build-model-charge-verify-token';
    const { POST: saveVerifyResult } = await import('@/app/api/verify/[id]/route');
    const verifyRequest = (ok: boolean) =>
      new Request(`http://localhost/api/verify/${projectId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env.FORGEPILOT_VERIFY_TOKEN}`,
          'x-forgepilot-workspace': builder.workspaceId,
        },
        body: JSON.stringify({
          tsc: {
            ok,
            durationMs: 100,
            output: ok ? '' : 'src/app/page.tsx(1,1): error TS2322: Bad type.',
          },
          build: { ok, durationMs: 100, output: ok ? 'Compiled.' : 'Build failed.' },
        }),
      });
    const failed = await saveVerifyResult(verifyRequest(false), {
      params: Promise.resolve({ id: projectId }),
    });
    assert.equal(failed.status, 200);
    const failedBody = (await failed.json()) as { status?: string };
    assert.equal(failedBody.status, 'failed');
    assert.equal(
      await storedPlanCredits(builder.workspaceId),
      creditsBefore - 1,
      'sandbox failure refunds only the latest model build credit'
    );
    rows = await chargeRows();
    assert.equal(rows.filter((row) => row.refunded_at !== null).length, 1);
    assert.equal(
      rows.filter((row) => row.refunded_at === null && row.superseded_at !== null).length,
      1,
      'the older model build charge stays superseded and unrefunded'
    );
    const repeated = await saveVerifyResult(verifyRequest(false), {
      params: Promise.resolve({ id: projectId }),
    });
    assert.equal(repeated.status, 200);
    assert.equal(
      await storedPlanCredits(builder.workspaceId),
      creditsBefore - 1,
      'a repeated sandbox failure does not refund the build credit again'
    );

    const leakingReply = JSON.parse(MODEL_CHARGE_REPLY) as {
      files: Array<{ path: string; content: string }>;
    };
    const leakingPage = leakingReply.files.find(
      (file) => file.path === 'src/app/page.tsx'
    );
    assert.ok(leakingPage);
    leakingPage.content += '\nconst leaked = "sk-live-1234567890123";\n';
    modelReply = JSON.stringify(leakingReply);
    const failedModelId = 'proj-build-model-initial-failed';
    const creditsBeforeFailedModel = await storedPlanCredits(builder.workspaceId);
    const failedModel = await POST(
      buildRequest(
        {
          ...VALID_BODY,
          id: failedModelId,
          name: 'Initial Failed Model',
          projectType: 'fullstack-web-app',
          prompt: 'Build a full-stack item portal with an API and PostgreSQL schema.',
        },
        builderCookie
      )
    );
    assert.equal(failedModel.status, 201);
    const failedModelBody = (await failedModel.json()) as {
      project: BuildProject;
      generationSource: string;
    };
    assert.equal(failedModelBody.generationSource, 'model');
    assert.equal(failedModelBody.project.status, 'failed', 'a leaking model plan starts failed');
    assert.equal(
      await storedPlanCredits(builder.workspaceId),
      creditsBeforeFailedModel,
      'an already failed model build refunds its credit at once'
    );
    const failedModelCharges = await all<{ refunded_at: string | null }>(
      `SELECT refunded_at FROM build_credit_charges
       WHERE workspace_id = ? AND project_id = ?`,
      [builder.workspaceId, failedModelId]
    );
    assert.equal(failedModelCharges.length, 1, 'the failed model build records its charge');
    assert.ok(failedModelCharges[0]?.refunded_at, 'the failed model charge is refunded at once');

    process.env.OLLAMA_API_KEY = '';
    const fallbackId = 'proj-build-fallback-no-charge';
    const creditsBeforeFallback = await storedPlanCredits(builder.workspaceId);
    const fallback = await POST(
      buildRequest(
        {
          ...VALID_BODY,
          id: fallbackId,
          name: 'Fallback No Charge',
          projectType: 'marketing-website',
        },
        builderCookie
      )
    );
    assert.equal(fallback.status, 201);
    const fallbackBody = (await fallback.json()) as { generationSource: string };
    assert.equal(fallbackBody.generationSource, 'deterministic-fallback');
    assert.equal(
      await storedPlanCredits(builder.workspaceId),
      creditsBeforeFallback,
      'a non-fullstack fallback build refunds its credit'
    );
    const fallbackCharges = await all<{ id: string }>(
      'SELECT id FROM build_credit_charges WHERE workspace_id = ? AND project_id = ?',
      [builder.workspaceId, fallbackId]
    );
    assert.equal(
      fallbackCharges.length,
      0,
      'a deterministic fallback build records no refundable model charge'
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (savedKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = savedKey;
    if (savedVerifyToken === undefined) delete process.env.FORGEPILOT_VERIFY_TOKEN;
    else process.env.FORGEPILOT_VERIFY_TOKEN = savedVerifyToken;
  }
});

// The row lock is Postgres-only, so these run only when DATABASE_URL points at
// a local test Postgres (`FORGEPILOT_TEST_DATABASE_URL` keeps it in place).
// They never touch a configured remote database, whose rows are real user data.
const postgresLockSkip = isLoopbackUrl(postgresUrl)
  ? false
  : 'needs DATABASE_URL set to a local test Postgres';

async function creditWorkspace(email: string, planCredits: number): Promise<string> {
  const owner = await createAccount({
    email,
    password: 'correct-horse-battery-staple',
    name: 'Credit Lock',
  });
  const session = await resolveSession(await createSession(owner.id));
  assert.ok(session, 'the lock test account resolves to a session');
  await run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, 0, ?, 0, ?, ?)`,
    [
      session.workspaceId,
      planCredits,
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      new Date().toISOString(),
    ]
  );
  return session.workspaceId;
}

async function storedPlanCredits(workspaceId: string): Promise<number> {
  const stored = await all<{ plan_credits: number | string }>(
    'SELECT plan_credits FROM workspace_credits WHERE workspace_id = ? AND stripe_livemode = 0',
    [workspaceId]
  );
  return Number(stored[0]?.plan_credits ?? 0);
}

test(
  'the credit row lock allows one of two simultaneous spends',
  { timeout: 15_000, skip: postgresLockSkip },
  async () => {
    const workspaceId = await creditWorkspace('build-credit-lock@example.com', 1);

    const [first, second] = await Promise.all([
      consumeBuildCredit(workspaceId, false),
      consumeBuildCredit(workspaceId, false),
    ]);

    assert.equal(
      [first, second].filter((spend) => spend.allowed).length,
      1,
      'with one credit, exactly one simultaneous build is allowed'
    );

    const rejected = first.allowed ? second : first;
    assert.equal(rejected.remaining, 0);
    assert.equal(await storedPlanCredits(workspaceId), 0);
  }
);

test(
  'the credit row lock holds when credits remain',
  { timeout: 15_000, skip: postgresLockSkip },
  async () => {
    const workspaceId = await creditWorkspace('build-credit-existing@example.com', 2);

    // The seeded spend leaves one credit, so the racing batch below takes the
    // lost-update path: without `FOR UPDATE` several requests read one credit
    // and several are allowed. The lock keeps exactly one success.
    const seeded = await consumeBuildCredit(workspaceId, false);
    assert.equal(seeded.allowed, true);

    const racing = await Promise.all(
      Array.from({ length: 5 }, () => consumeBuildCredit(workspaceId, false))
    );

    assert.equal(
      racing.filter((spend) => spend.allowed).length,
      1,
      'with one credit left, only one further spend is allowed'
    );
    assert.equal(await storedPlanCredits(workspaceId), 0);
  }
);
