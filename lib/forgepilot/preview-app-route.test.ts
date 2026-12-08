import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuildProject } from './types';

let dbDir = '';
let cookie = '';
// Project settings inject DATABASE_URL into every command; this file keeps its
// own SQLite database unless the run explicitly opted into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { GET } = await import('@/app/api/preview/app/route');
const { LEGACY_WORKSPACE_ID, writePlatformState } = await import('./store');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { createInitialProjects } = await import('./engine');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, sessionCookieName } = await import(
  './auth'
);

function previewRequest(
  projectId?: string,
  sessionCookie: string | null = cookie
): Request {
  const url = projectId
    ? `http://localhost/api/preview/app?project=${encodeURIComponent(projectId)}`
    : 'http://localhost/api/preview/app';
  return new Request(
    url,
    sessionCookie ? { headers: { cookie: sessionCookie } } : {}
  );
}

/** Saves one project in the workspace this file's account owns. */
async function saveProject(
  projectId: string,
  pageContent?: string
): Promise<BuildProject> {
  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project: BuildProject = {
    ...seed,
    id: projectId,
    name: `${seed.name} ${projectId}`,
    files: pageContent
      ? seed.files.map((file) =>
          file.path === 'src/app/page.tsx'
            ? { ...file, content: pageContent }
            : file
        )
      : seed.files,
  };
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
  return project;
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-preview-app-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'preview-app@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Preview App',
  });
  assert.equal(
    user.workspaceId,
    LEGACY_WORKSPACE_ID,
    'the first account adopts the seeded workspace these tests write into'
  );
  cookie = `${sessionCookieName()}=${await createSession(user.id)}`;
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('the preview document needs a session', async () => {
  const response = await GET(previewRequest('any-project', null));

  assert.equal(response.status, 401);
  const body = (await response.json()) as { error?: { code?: string } };
  assert.equal(body.error?.code, 'unauthenticated');
});

test('the preview document needs a project id', async () => {
  const response = await GET(previewRequest());

  assert.equal(response.status, 400);
  const body = (await response.json()) as { error?: { code?: string } };
  assert.equal(body.error?.code, 'invalid_project');
});

test("a project from another workspace reads as no project at all", async () => {
  const response = await GET(previewRequest('project-that-does-not-exist'));

  assert.equal(response.status, 404);
  const body = (await response.json()) as { error?: { code?: string } };
  assert.equal(body.error?.code, 'not_found');
});

test('a saved build comes back as one self-contained document', async () => {
  const project = await saveProject('preview-app-document');

  const response = await GET(previewRequest(project.id));

  assert.equal(response.status, 200);
  assert.match(
    response.headers.get('cache-control') ?? '',
    /no-store/,
    'a build generated per request is never cached'
  );

  const body = (await response.json()) as {
    document?: string;
    styleNote?: unknown;
    sandboxOrigin?: unknown;
    compiledAt?: unknown;
  };
  const document = body.document ?? '';
  assert.match(document, /<style>/, 'the stylesheet is inlined');
  assert.match(document, /<script>/, 'the app script is inlined');
  assert.equal(
    document.includes('/assets/app.js'),
    false,
    'the frame is not asked to fetch assets the sandbox host does not serve'
  );
  assert.match(document, /id="root"/, 'the document carries the mount point');
  assert.equal(
    typeof body.styleNote,
    'string',
    'the panel gets the styling sentence ready to show'
  );
  assert.match(String(body.compiledAt), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    body.sandboxOrigin,
    null,
    'without a configured host the panel falls back to a local sandbox'
  );
});

test('only a plain https sandbox origin is handed to the browser', async () => {
  const project = await saveProject('preview-app-origin');
  const previous = process.env.FORGEPILOT_PREVIEW_SANDBOX_ORIGIN;

  try {
    process.env.FORGEPILOT_PREVIEW_SANDBOX_ORIGIN =
      'https://forgepilot-sandbox.pages.dev/';
    let body = (await (await GET(previewRequest(project.id))).json()) as {
      sandboxOrigin?: unknown;
    };
    assert.equal(
      body.sandboxOrigin,
      'https://forgepilot-sandbox.pages.dev',
      'a trailing slash is normalised away'
    );

    for (const rejected of [
      'http://forgepilot-sandbox.pages.dev',
      'https://forgepilot-sandbox.pages.dev/?build=1',
      'not a url',
    ]) {
      process.env.FORGEPILOT_PREVIEW_SANDBOX_ORIGIN = rejected;
      body = (await (await GET(previewRequest(project.id))).json()) as {
        sandboxOrigin?: unknown;
      };
      assert.equal(
        body.sandboxOrigin,
        null,
        `${rejected} is not handed to the frame as its address`
      );
    }
  } finally {
    if (previous === undefined) delete process.env.FORGEPILOT_PREVIEW_SANDBOX_ORIGIN;
    else process.env.FORGEPILOT_PREVIEW_SANDBOX_ORIGIN = previous;
  }
});

test('a build the compiler refuses is reported instead of framed', async () => {
  const project = await saveProject(
    'preview-app-unbuildable',
    [
      "import { Play } from 'lucide-react';",
      '',
      'export default function Page() {',
      '  return <div><Play /></div>;',
      '}',
      '',
    ].join('\n')
  );

  const response = await GET(previewRequest(project.id));

  assert.equal(response.status, 422, 'a build that cannot run is not handed to the frame');
  const body = (await response.json()) as {
    error?: { code?: string; message?: string };
  };
  assert.equal(body.error?.code, 'preview_build_failed');
  assert.ok(
    (body.error?.message ?? '').length > 0,
    'the panel gets the compiler reason to show'
  );
});
