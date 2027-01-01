import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}


const {
  createGithubOAuthState,
  decryptGithubSecret,
  encryptGithubSecret,
  exchangeGithubCode,
  resolveGithubCallbackUrl,
  resolveGithubOAuthConfig,
  verifyGithubOAuthState,
} = await import('./github-oauth');
const {
  GithubOverwriteError,
  gitBlobSha,
  prepareGithubFiles,
  pushProjectToGithub,
} = await import('./github-api');
const {
  getGithubConnection,
  getGithubRepoLink,
  recordGithubPush,
  saveGithubConnection,
  saveGithubRepoLink,
} = await import('./github-store');
const { getGithubConnectionForUser } = await import('./github-server');
const { all } = await import('./db');
const {
  createAccount,
  createSession,
  sessionCookieName,
} = await import('./auth');
const { createInitialProjects } = await import('./demo-fixtures');
const { INITIAL_AGENTS, PLATFORM_CONFIG } = await import('./config');
const { listAudit, readPlatformState, writePlatformState } = await import('./store');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { GET: startOAuth } = await import('@/app/api/github/oauth/start/route');
const { GET: oauthCallback } = await import('@/app/api/github/oauth/callback/route');
const { GET: githubStatus } = await import('@/app/api/github/status/route');
const { POST: githubDisconnect } = await import('@/app/api/github/disconnect/route');
const { GET: listRepos } = await import('@/app/api/github/repos/route');
const { POST: importRepo } = await import('@/app/api/github/import/route');
const {
  GET: readLink,
  POST: linkRepo,
  DELETE: unlinkRepo,
} = await import('@/app/api/projects/[id]/github/route');
const { POST: pushRoute } = await import('@/app/api/projects/[id]/github/push/route');
const { GET: pullRequestStatus, POST: pullRequestAction } = await import(
  '@/app/api/projects/[id]/github/pr/route'
);

const PROJECT_ID = 'proj-github-test';
const REPO_URL = 'https://github.com/octo-tester/demo-app';
const TOKEN_VALUE = 'gho_secret_token_value';

let dbDir = '';
let cookie = '';
let userId = '';
let workspaceId = '';

const envSnapshot = Object.fromEntries(
  [
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'APP_URL',
    'GITHUB_OAUTH_CALLBACK_URL',
    'GITHUB_OAUTH_SCOPE',
    'FORGEPILOT_TOKEN_KEY',
  ].map((key) => [key, process.env[key]])
) as Record<string, string | undefined>;

function restoreEnv() {
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function withFetch<T>(
  stub: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  run: () => Promise<T>
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub as unknown as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function authRequest(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      cookie,
    },
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const repoDetail = {
  id: 9001,
  name: 'demo-app',
  full_name: 'octo-tester/demo-app',
  owner: { login: 'octo-tester' },
  default_branch: 'main',
  html_url: REPO_URL,
  private: false,
  archived: false,
  updated_at: '2026-12-01T00:00:00Z',
  permissions: { push: true, admin: false, maintain: false },
};

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-github-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  process.env.GITHUB_CLIENT_ID = 'test-github-client';
  process.env.GITHUB_CLIENT_SECRET = 'test-github-client-secret';
  process.env.APP_URL = 'https://app.example.test';
  delete process.env.GITHUB_OAUTH_CLIENT_ID;
  delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
  delete process.env.GITHUB_OAUTH_CALLBACK_URL;
  delete process.env.GITHUB_OAUTH_SCOPE;
  delete process.env.FORGEPILOT_TOKEN_KEY;
  await cleanUpTestRun();
  const user = await createAccount({
    email: 'github-route@example.test',
    password: 'correct-horse-battery-staple',
    name: 'GitHub Route',
  });
  userId = user.id;
  workspaceId = user.workspaceId;
  cookie = `${sessionCookieName()}=${await createSession(user.id)}`;

  const [seed] = createInitialProjects(INITIAL_AGENTS);
  assert.ok(seed, 'seed project should exist');
  const project = {
    ...seed,
    id: PROJECT_ID,
    name: 'GitHub Push Test',
    files: [
      {
        ...seed.files[0],
        path: 'src/app/page.tsx',
        content: 'export default function Page() { return <div>Hello</div>; }\n',
        secretScanClean: true,
      },
      {
        ...seed.files[0],
        path: '.env.example',
        content: 'API_KEY=""\n',
        secretScanClean: true,
      },
    ],
  };
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [project],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
  });
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
  restoreEnv();
});

test('GitHub OAuth config reuses the common live secret names and derives a token key', () => {
  const config = resolveGithubOAuthConfig({
    GITHUB_CLIENT_ID: 'client-id',
    GITHUB_CLIENT_SECRET: 'client-secret',
  });
  assert.ok(config);
  assert.equal(config.clientId, 'client-id');
  assert.equal(config.clientSecret, 'client-secret');
  assert.equal(config.scope, 'repo');
  assert.equal(config.tokenSecret, 'github-oauth-client-secret:client-secret');

  const preferred = resolveGithubOAuthConfig({
    GITHUB_OAUTH_CLIENT_ID: 'oauth-id',
    GITHUB_OAUTH_CLIENT_SECRET: 'oauth-secret',
    GITHUB_OAUTH_SCOPE: 'public_repo',
    FORGEPILOT_TOKEN_KEY: 'separate-key',
  });
  assert.equal(preferred?.clientId, 'oauth-id');
  assert.equal(preferred?.scope, 'public_repo');
  assert.equal(preferred?.tokenSecret, 'separate-key');
  assert.equal(
    resolveGithubOAuthConfig({ GITHUB_CLIENT_ID: 'MY_GITHUB_CLIENT_ID', GITHUB_CLIENT_SECRET: 'x' }),
    null
  );

  assert.equal(
    resolveGithubCallbackUrl({ APP_URL: 'https://app.example.test' }, 'http://localhost:3000/api/github/oauth/start'),
    'https://app.example.test/api/github/oauth/callback'
  );
});

test('GitHub tokens encrypt at rest and tampering fails', () => {
  const encrypted = encryptGithubSecret(TOKEN_VALUE, 'key-material');
  assert.match(encrypted, /^v1\./);
  assert.equal(encrypted.includes(TOKEN_VALUE), false);
  assert.equal(decryptGithubSecret(encrypted, 'key-material'), TOKEN_VALUE);
  assert.throws(() => decryptGithubSecret(encrypted, 'other-key'));

  const parts = encrypted.split('.');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  ciphertext[0] ^= 0xff;
  const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${ciphertext.toString('base64url')}`;
  assert.throws(() => decryptGithubSecret(tampered, 'key-material'));
});

test('OAuth state is bound to the signed-in user, workspace, tab and expiry', () => {
  const now = 1_000_000;
  const state = createGithubOAuthState(
    { userId: 'user-a', workspaceId: 'ws-a', returnTo: 'deployment' },
    'key-material',
    now
  );
  const verified = verifyGithubOAuthState(
    state,
    'key-material',
    { userId: 'user-a', workspaceId: 'ws-a' },
    now + 1_000
  );
  assert.equal(verified?.returnTo, 'deployment');
  assert.equal(
    verifyGithubOAuthState(state, 'key-material', { userId: 'user-b', workspaceId: 'ws-a' }, now),
    null
  );
  assert.equal(
    verifyGithubOAuthState(state, 'other-key', { userId: 'user-a', workspaceId: 'ws-a' }, now),
    null
  );
  assert.equal(
    verifyGithubOAuthState(
      state,
      'key-material',
      { userId: 'user-a', workspaceId: 'ws-a' },
      now + 11 * 60 * 1000
    ),
    null
  );
});

test('GitHub token exchange sends the code and reads the returned token', async () => {
  let seenBody = '';
  const config = resolveGithubOAuthConfig({
    GITHUB_CLIENT_ID: 'client-id',
    GITHUB_CLIENT_SECRET: 'client-secret',
  });
  assert.ok(config);
  const token = await exchangeGithubCode({
    config,
    code: 'test-code',
    redirectUri: 'https://app.example.test/api/github/oauth/callback',
    now: 2_000,
    fetchImpl: (async (url, init) => {
      assert.equal(String(url), 'https://github.com/login/oauth/access_token');
      seenBody = String(init?.body ?? '');
      return jsonResponse({
        access_token: 'gho_exchange',
        refresh_token: 'ghr_refresh',
        expires_in: 3600,
        scope: 'repo read:user',
      });
    }) as typeof fetch,
  });
  assert.equal(token.accessToken, 'gho_exchange');
  assert.equal(token.refreshToken, 'ghr_refresh');
  assert.equal(token.expiresAt, new Date(2_000 + 3600 * 1000).toISOString());
  assert.deepEqual(token.scopes, ['repo', 'read:user']);
  assert.match(seenBody, /code=test-code/);
  assert.match(seenBody, /client_id=client-id/);
});

test('prepared files skip unsafe and secret env paths and block secret-scan failures', () => {
  const project = {
    id: 'prep',
    files: [
      { path: 'src/a.ts', content: 'export const a = 1;\n', secretScanClean: true },
      { path: '.env', content: 'TOKEN=secret', secretScanClean: true },
      { path: '.envrc', content: 'export TOKEN=secret', secretScanClean: true },
      { path: '.env.local', content: 'TOKEN=secret', secretScanClean: false },
      { path: '.env.example', content: 'TOKEN=""\n', secretScanClean: true },
      { path: '../escape.ts', content: 'nope', secretScanClean: true },
      { path: 'src/leak.ts', content: 'const key = "abc";', secretScanClean: false },
      { path: 'src/unscanned.ts', content: 'export const unscanned = 1;' },
    ],
  } as unknown as Parameters<typeof prepareGithubFiles>[0];
  const prepared = prepareGithubFiles(project);
  assert.deepEqual(prepared.files.map((file) => file.path), ['.env.example', 'src/a.ts']);
  assert.deepEqual(prepared.skipped.sort(), ['.env', '.env.local', '.envrc', '../escape.ts'].sort());
  assert.deepEqual(prepared.blocked.map((item) => item.path), ['src/leak.ts', 'src/unscanned.ts']);
  assert.equal(prepared.files.find((file) => file.path === 'src/a.ts')?.blobSha, gitBlobSha('export const a = 1;\n'));
});

test('start OAuth redirects to GitHub with a protected state cookie', async () => {
  const signedOut = await startOAuth(
    new Request('https://app.example.test/api/github/oauth/start')
  );
  assert.equal(signedOut.status, 302);
  assert.match(signedOut.headers.get('location') ?? '', /github_error=sign_in/);

  const response = await startOAuth(
    authRequest('https://app.example.test/api/github/oauth/start?returnTo=deployment')
  );
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location') ?? '');
  assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(location.searchParams.get('client_id'), 'test-github-client');
  assert.equal(
    location.searchParams.get('redirect_uri'),
    'https://app.example.test/api/github/oauth/callback'
  );
  assert.equal(location.searchParams.get('scope'), 'repo');
  assert.ok(location.searchParams.get('state'));
  const setCookie = response.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /fp_github_oauth_state=/);
  assert.match(setCookie, /HttpOnly/i);
});

let oauthState = '';
let oauthError = '';

test('OAuth callback exchanges the code, encrypts the token and connects the user', async () => {
  const start = await startOAuth(
    authRequest('https://app.example.test/api/github/oauth/start?returnTo=deployment')
  );
  oauthState = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
  assert.ok(oauthState);

  const seenBodies: string[] = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      if (url === 'https://github.com/login/oauth/access_token') {
        seenBodies.push(String(init?.body ?? ''));
        return jsonResponse({ access_token: TOKEN_VALUE, scope: 'repo', token_type: 'bearer' });
      }
      if (url === 'https://api.github.com/user') {
        return jsonResponse({ id: 4242, login: 'octo-tester', name: 'Octo Tester' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    () =>
      oauthCallback(
        new Request(
          `https://app.example.test/api/github/oauth/callback?code=test-code&state=${encodeURIComponent(oauthState)}`,
          {
            headers: {
              cookie: `${cookie}; fp_github_oauth_state=${encodeURIComponent(oauthState)}`,
            },
          }
        )
      )
  );

  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location') ?? '');
  assert.equal(location.origin, 'https://app.example.test');
  assert.equal(location.searchParams.get('tab'), 'deployment');
  assert.equal(location.searchParams.get('github'), 'connected');
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0/);
  assert.match(seenBodies[0] ?? '', /code=test-code/);

  const connection = await getGithubConnection(workspaceId, userId, 'github-oauth-client-secret:test-github-client-secret');
  assert.equal(connection?.githubLogin, 'octo-tester');
  assert.equal(connection?.accessToken, TOKEN_VALUE);

  const rows = await all<{ token_encrypted: string }>(
    'SELECT token_encrypted FROM github_connections WHERE workspace_id = ? AND user_id = ?',
    [workspaceId, userId]
  );
  assert.equal(rows.length, 1);
  assert.match(rows[0].token_encrypted, /^v1\./);
  assert.equal(rows[0].token_encrypted.includes(TOKEN_VALUE), false);

  const audit = await listAudit(workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'github.connected'));
});

test('OAuth callback rejects a mismatched state', async () => {
  const response = await oauthCallback(
    new Request(
      `https://app.example.test/api/github/oauth/callback?code=bad-code&state=${encodeURIComponent(oauthState)}`,
      { headers: { cookie: `${cookie}; fp_github_oauth_state=wrong-state` } }
    )
  );
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location') ?? '');
  assert.equal(location.searchParams.get('github'), 'error');
  assert.equal(location.searchParams.get('github_error'), 'invalid_state');
  oauthError = location.searchParams.get('github_error') ?? '';
  assert.equal(oauthError, 'invalid_state');
});

test('status reports the connected login and never exposes the token', async () => {
  const response = await githubStatus(
    authRequest('https://app.example.test/api/github/status')
  );
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(TOKEN_VALUE), false);
  const body = JSON.parse(text) as Record<string, unknown>;
  assert.equal(body.configured, true);
  assert.equal(body.connected, true);
  assert.equal(body.login, 'octo-tester');
  assert.equal('accessToken' in body, false);
});

test('repository list keeps only repositories the user can push to', async () => {
  let authHeader = '';
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      assert.match(url, /\/user\/repos\?/);
      authHeader = new Headers(init?.headers).get('authorization') ?? '';
      return jsonResponse([
        repoDetail,
        { ...repoDetail, id: 9002, name: 'read-only', full_name: 'octo-tester/read-only', permissions: { push: false } },
        { ...repoDetail, id: 9003, name: 'archived', full_name: 'octo-tester/archived', archived: true },
      ]);
    },
    () => listRepos(authRequest('https://app.example.test/api/github/repos?page=1'))
  );
  assert.equal(response.status, 200);
  assert.equal(authHeader, `Bearer ${TOKEN_VALUE}`);
  const body = (await response.json()) as { repos: Array<{ fullName: string }>; hasMore: boolean };
  assert.deepEqual(body.repos.map((repo) => repo.fullName), ['octo-tester/demo-app']);
  assert.equal(body.hasMore, false);
});

test('linking a repository verifies write access and saves the link', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      assert.equal(url, 'https://api.github.com/repos/octo-tester/demo-app');
      assert.equal(init?.method ?? 'GET', 'GET');
      return jsonResponse(repoDetail);
    },
    () =>
      linkRepo(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ repository: `${REPO_URL}.git` }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { link: { owner: string; name: string; defaultBranch: string } };
  assert.equal(body.link.owner, 'octo-tester');
  assert.equal(body.link.name, 'demo-app');
  assert.equal(body.link.defaultBranch, 'main');

  const read = await readLink(
    authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github`),
    params(PROJECT_ID)
  );
  const readBody = (await read.json()) as { link: { owner: string; name: string } | null };
  assert.equal(readBody.link?.name, 'demo-app');
});

test('importing a repository saves a linked project with only safe text files', async () => {
  const before = await readPlatformState(workspaceId);
  let authHeader = '';
  const blobs: Record<string, string> = {
    'sha-package': Buffer.from(
      '{"name":"demo-app","dependencies":{"left-pad":"1.3.0"}}\n',
      'utf8'
    ).toString('base64'),
    'sha-page': Buffer.from(
      'export default function Page() { return <main>Old demo</main>; }\n',
      'utf8'
    ).toString('base64'),
    'sha-readme': Buffer.from('# Demo App\n', 'utf8').toString('base64'),
    'sha-script': Buffer.from('#!/usr/bin/env bash\necho deploy\n', 'utf8').toString('base64'),
    'sha-binary': Buffer.from([0x89, 0x50, 0x00, 0x01]).toString('base64'),
  };

  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      authHeader = new Headers(init?.headers).get('authorization') ?? authHeader;
      if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
        return jsonResponse(repoDetail);
      }
      if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
        return jsonResponse({ object: { sha: 'import-commit' } });
      }
      if (url.endsWith('/git/commits/import-commit') && method === 'GET') {
        return jsonResponse({ tree: { sha: 'import-tree' } });
      }
      if (url.includes('/git/trees/import-tree?recursive=1') && method === 'GET') {
        return jsonResponse({
          truncated: false,
          tree: [
            { path: 'package.json', type: 'blob', sha: 'sha-package', mode: '100644', size: 60 },
            { path: 'src/app/page.tsx', type: 'blob', sha: 'sha-page', mode: '100644', size: 69 },
            { path: 'README.md', type: 'blob', sha: 'sha-readme', mode: '100644', size: 12 },
            { path: 'scripts/deploy.sh', type: 'blob', sha: 'sha-script', mode: '100755', size: 30 },
            { path: '.env', type: 'blob', sha: 'sha-env', mode: '100644', size: 30 },
            { path: 'logo.png', type: 'blob', sha: 'sha-logo', mode: '100644', size: 100 },
            { path: 'link.ts', type: 'blob', sha: 'sha-link', mode: '120000', size: 10 },
            { path: 'node_modules/pkg/index.js', type: 'blob', sha: 'sha-nm', mode: '100644', size: 10 },
            { path: 'assets/data.txt', type: 'blob', sha: 'sha-binary', mode: '100644', size: 4 },
            { path: 'huge.txt', type: 'blob', sha: 'sha-huge', mode: '100644', size: 300_000 },
            { path: 'vendor', type: 'commit', sha: 'sha-submodule', mode: '160000' },
          ],
        });
      }
      if (url.includes('/git/blobs/') && method === 'GET') {
        const sha = decodeURIComponent(url.split('/git/blobs/')[1] ?? '');
        const content = blobs[sha];
        if (content) return jsonResponse({ content, encoding: 'base64', size: 1 });
        return jsonResponse({ message: 'Not Found' }, 404);
      }
      throw new Error(`Unexpected GitHub call ${method} ${url}`);
    },
    () =>
      importRepo(
        authRequest('https://app.example.test/api/github/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ repository: `${REPO_URL}.git` }),
        })
      )
  );

  assert.equal(response.status, 201);
  assert.equal(authHeader, `Bearer ${TOKEN_VALUE}`);
  const body = (await response.json()) as {
    project: {
      id: string;
      name: string;
      files: Array<{ path: string; content: string; gitMode?: string }>;
      tasks: Array<{ targetFiles: string[]; status?: string; outputSummary?: string }>;
      logs: Array<{ message: string }>;
      importedFromGithub?: { owner: string; name: string; commitSha?: string };
      preservePackageManifest?: boolean;
      importWarnings?: string[];
    };
    link: { owner: string; name: string; defaultBranch: string };
    summary: {
      importedFiles: number;
      skippedCount: number;
      skippedPaths: string[];
      branch: string;
      commitSha: string;
    };
  };

  assert.match(body.project.id, /^proj-import-/);
  assert.equal(body.project.name, 'demo-app');
  assert.deepEqual(
    body.project.files.map((file) => file.path).sort(),
    ['package.json', 'README.md', 'scripts/deploy.sh', 'src/app/page.tsx'].sort()
  );
  assert.match(
    body.project.files.find((file) => file.path === 'package.json')?.content ?? '',
    /left-pad/
  );
  assert.equal(
    body.project.files.find((file) => file.path === 'scripts/deploy.sh')?.gitMode,
    '100755'
  );
  assert.equal(body.project.files.some((file) => file.path === '.env'), false);
  assert.equal(body.project.importedFromGithub?.commitSha, 'import-commit');
  assert.equal(body.project.preservePackageManifest, true);
  assert.ok(body.project.tasks.length > 0);
  assert.ok(
    body.project.tasks.every((task) =>
      task.targetFiles.includes('scripts/deploy.sh')
    )
  );
  assert.ok(
    body.project.tasks.every((task) => task.status === 'planned'),
    'import tasks for agents that did not run stay planned'
  );
  assert.ok(
    body.project.tasks.every((task) => task.outputSummary === undefined),
    'import tasks carry no canned agent summaries'
  );
  assert.match(body.project.importWarnings?.[0] ?? '', /skipped/);
  assert.equal(body.summary.importedFiles, 4);
  assert.ok(body.summary.skippedCount >= 5);
  assert.ok(body.summary.skippedPaths.includes('.env'));
  assert.ok(body.summary.skippedPaths.includes('node_modules/pkg/index.js'));
  assert.ok(body.summary.skippedPaths.includes('assets/data.txt'));
  assert.ok(body.project.logs.some((entry) => entry.message.includes('Imported GitHub repository')));

  const link = await getGithubRepoLink(workspaceId, body.project.id);
  assert.equal(link?.owner, 'octo-tester');
  assert.equal(link?.name, 'demo-app');

  const after = await readPlatformState(workspaceId);
  assert.equal(after.projects.length, before.projects.length + 1);
  assert.ok(
    after.projects.some(
      (project) =>
        project.id === body.project.id && project.importedFromGithub?.name === 'demo-app'
    )
  );
  const audit = await listAudit(workspaceId);
  assert.ok(
    audit.some(
      (entry) =>
        entry.action === 'github.repo.imported' &&
        entry.detail.includes('octo-tester/demo-app')
    )
  );

  // Linking a different repository clears the old import origin so the
  // workspace does not keep naming the first repository.
  const relink = await withFetch(
    async (input) => {
      const url = String(input);
      if (url === 'https://api.github.com/repos/octo-tester/other-app') {
        return jsonResponse({
          ...repoDetail,
          id: 9003,
          name: 'other-app',
          full_name: 'octo-tester/other-app',
          owner: { login: 'octo-tester' },
        });
      }
      throw new Error(`Unexpected GitHub call ${url}`);
    },
    () =>
      linkRepo(
        authRequest(
          `https://app.example.test/api/projects/${body.project.id}/github`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ repository: 'octo-tester/other-app' }),
          }
        ),
        params(body.project.id)
      )
  );
  assert.equal(relink.status, 200);
  const relinked = (await readPlatformState(workspaceId)).projects.find(
    (project) => project.id === body.project.id
  );
  assert.equal(relinked?.importedFromGithub, undefined);
  assert.equal(relinked?.preservePackageManifest, true);
  assert.equal((await getGithubRepoLink(workspaceId, body.project.id))?.name, 'other-app');
});

test('importing a repository rejects a repository the account cannot push to', async () => {
  const before = await readPlatformState(workspaceId);
  const response = await withFetch(
    async (input) => {
      const url = String(input);
      if (url === 'https://api.github.com/repos/octo-tester/read-only') {
        return jsonResponse({
          ...repoDetail,
          id: 9002,
          name: 'read-only',
          full_name: 'octo-tester/read-only',
          permissions: { push: false },
        });
      }
      throw new Error(`Unexpected GitHub call ${url}`);
    },
    () =>
      importRepo(
        authRequest('https://app.example.test/api/github/import', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ repository: 'octo-tester/read-only' }),
        })
      )
  );
  assert.equal(response.status, 403);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'github_repo_read_only');
  assert.equal((await readPlatformState(workspaceId)).projects.length, before.projects.length);
});

function createPushFetch() {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  let blobCount = 0;
  const impl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const body =
      typeof init.body === 'string' && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ method, url, body });
    if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (url.endsWith('/git/commits/base-commit') && method === 'GET') {
      return jsonResponse({ tree: { sha: 'base-tree' } });
    }
    if (url.includes('/git/trees/base-tree?recursive=1') && method === 'GET') {
      return jsonResponse({
        tree: [{ path: 'README.md', type: 'blob', sha: 'readme-sha', mode: '100644' }],
        truncated: false,
      });
    }
    if (url.includes('/pulls?state=open') && method === 'GET') {
      return jsonResponse([]);
    }
    if (url.includes('/git/ref/heads/forgepilot/') && method === 'GET') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.endsWith('/git/blobs') && method === 'POST') {
      blobCount += 1;
      return jsonResponse({ sha: `blob-${blobCount}` });
    }
    if (url.endsWith('/git/trees') && method === 'POST') {
      return jsonResponse({ sha: 'new-tree' });
    }
    if (url.endsWith('/git/commits') && method === 'POST') {
      return jsonResponse({ sha: 'new-commit' });
    }
    if (url.endsWith('/git/refs') && method === 'POST') {
      return jsonResponse({ ref: body?.ref, object: { sha: body?.sha } });
    }
    if (url.endsWith('/pulls') && method === 'POST') {
      return jsonResponse({
        number: 7,
        html_url: 'https://github.com/octo-tester/demo-app/pull/7',
      });
    }
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  };
  return { impl: impl as typeof fetch, calls };
}

test('push creates a branch commit and pull request, then records the result', async () => {
  const fake = createPushFetch();
  const response = await withFetch(fake.impl, () =>
    pushRoute(
      authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commitMessage: 'Add the generated page',
          openPullRequest: true,
        }),
      }),
      params(PROJECT_ID)
    )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    pushed: boolean;
    branch: string;
    commitSha: string;
    prUrl: string;
    prNumber: number;
    filesChanged: string[];
  };
  assert.equal(body.pushed, true);
  assert.equal(body.branch, 'forgepilot/proj-github-test-v1');
  assert.equal(body.commitSha, 'new-commit');
  assert.equal(body.prUrl, 'https://github.com/octo-tester/demo-app/pull/7');
  assert.equal(body.prNumber, 7);
  assert.deepEqual([...body.filesChanged].sort(), ['.env.example', 'src/app/page.tsx']);

  const treeCall = fake.calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/trees'));
  assert.equal(treeCall?.body?.base_tree, 'base-tree');
  const commitCall = fake.calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/commits'));
  assert.deepEqual(commitCall?.body?.parents, ['base-commit']);
  const refCall = fake.calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/refs'));
  assert.equal(refCall?.body?.ref, 'refs/heads/forgepilot/proj-github-test-v1');
  assert.equal(refCall?.body?.sha, 'new-commit');
  const prCall = fake.calls.find((call) => call.method === 'POST' && call.url.endsWith('/pulls'));
  assert.equal(prCall?.body?.base, 'main');
  assert.equal(prCall?.body?.head, 'forgepilot/proj-github-test-v1');

  const link = await getGithubRepoLink(workspaceId, PROJECT_ID);
  assert.equal(link?.lastCommitSha, 'new-commit');
  assert.equal(link?.lastPrUrl, 'https://github.com/octo-tester/demo-app/pull/7');
  assert.equal(link?.branchName, 'forgepilot/proj-github-test-v1');
  assert.deepEqual([...(link?.pushedPaths ?? [])].sort(), ['.env.example', 'src/app/page.tsx']);
  const audit = await listAudit(workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'github.pushed'));
});

test('pull request status reports open, merged and closed states', async () => {
  const cases = [
    { state: 'open', merged: false, expected: 'open' },
    { state: 'closed', merged: true, expected: 'merged' },
    { state: 'closed', merged: false, expected: 'closed' },
  ];
  for (const item of cases) {
    const response = await withFetch(
      async (input, init) => {
        const url = String(input);
        assert.equal(init?.method ?? 'GET', 'GET');
        if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7') {
          return jsonResponse({ state: item.state, merged: item.merged });
        }
        if (
          url ===
          'https://api.github.com/repos/octo-tester/demo-app/pulls/7/reviews?per_page=100'
        ) {
          return jsonResponse([]);
        }
        if (
          url ===
          'https://api.github.com/repos/octo-tester/demo-app/pulls/7/comments?per_page=100'
        ) {
          return jsonResponse([]);
        }
        throw new Error(`Unexpected GitHub call: GET ${url}`);
      },
      () =>
        pullRequestStatus(
          authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`),
          params(PROJECT_ID)
        )
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { state: string };
    assert.equal(body.state, item.expected);
  }
});

test('pull request status reports merge conflicts, review state and failed checks', async () => {
  const calls: string[] = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      calls.push(url);
      assert.equal(init?.method ?? 'GET', 'GET');
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7') {
        return jsonResponse({
          state: 'open',
          merged: false,
          draft: false,
          mergeable: false,
          mergeable_state: 'dirty',
          html_url: 'https://github.com/octo-tester/demo-app/pull/7',
          head: { sha: 'head-sha' },
        });
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/pulls/7/reviews?per_page=100'
      ) {
        return jsonResponse([
          { user: { login: 'alice' }, state: 'CHANGES_REQUESTED' },
          { user: { login: 'bob' }, state: 'APPROVED' },
        ]);
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/pulls/7/comments?per_page=100'
      ) {
        return jsonResponse([]);
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100'
      ) {
        return jsonResponse({
          check_runs: [
            {
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/1',
            },
            { name: 'lint', status: 'completed', conclusion: 'success' },
            { name: 'tests', status: 'in_progress', conclusion: null },
          ],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status'
      ) {
        return jsonResponse({
          state: 'failure',
          statuses: [
            {
              context: 'ci/legacy',
              state: 'failure',
              target_url: 'https://ci.example.test/run/1',
            },
          ],
        });
      }
      throw new Error(`Unexpected GitHub call: GET ${url}`);
    },
    () =>
      pullRequestStatus(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    state: string;
    draft: boolean;
    mergeable: boolean | null;
    mergeableState: string;
    conflicts: boolean | null;
    reviewState: string;
    checks: {
      state: string;
      total: number;
      passed: number;
      failed: number;
      pending: number;
      items: Array<{ name: string; status: string; conclusion: string; url?: string }>;
    };
  };
  assert.equal(body.state, 'open');
  assert.equal(body.mergeable, false);
  assert.equal(body.mergeableState, 'dirty');
  assert.equal(body.conflicts, true);
  assert.equal(body.reviewState, 'changes_requested');
  assert.equal(body.checks.state, 'failure');
  assert.equal(body.checks.total, 4);
  assert.equal(body.checks.failed, 2);
  assert.equal(body.checks.passed, 1);
  assert.equal(body.checks.pending, 1);
  assert.deepEqual(
    body.checks.items.map((item) => item.name),
    ['build', 'lint', 'tests', 'ci/legacy']
  );
  assert.equal(body.checks.items[0]?.url, 'https://github.com/octo-tester/demo-app/actions/runs/1');
  assert.equal(body.checks.items[3]?.url, 'https://ci.example.test/run/1');
  assert.equal(calls.length, 5);
});

test('pull request status reports approved reviews, requested reviewers and passed checks', async () => {
  const cases = [
    {
      reviews: [{ user: { login: 'bob' }, state: 'APPROVED' }],
      requested: [],
      expectedReview: 'approved',
    },
    {
      reviews: [],
      requested: [{ login: 'carol' }],
      expectedReview: 'review_requested',
    },
  ];
  for (const item of cases) {
    const response = await withFetch(
      async (input, init) => {
        const url = String(input);
        assert.equal(init?.method ?? 'GET', 'GET');
        if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7') {
          return jsonResponse({
            state: 'open',
            merged: false,
            draft: false,
            mergeable: true,
            mergeable_state: 'clean',
            requested_reviewers: item.requested,
            head: { sha: 'head-sha' },
          });
        }
        if (
          url ===
          'https://api.github.com/repos/octo-tester/demo-app/pulls/7/reviews?per_page=100'
        ) {
          return jsonResponse(item.reviews);
        }
        if (
          url ===
          'https://api.github.com/repos/octo-tester/demo-app/pulls/7/comments?per_page=100'
        ) {
          return jsonResponse([]);
        }
        if (
          url ===
          'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100'
        ) {
          return jsonResponse({
            check_runs: [
              { name: 'build', status: 'completed', conclusion: 'success' },
              { name: 'optional', status: 'completed', conclusion: 'skipped' },
            ],
          });
        }
        if (
          url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status'
        ) {
          return jsonResponse({ state: 'pending', statuses: [] });
        }
        throw new Error(`Unexpected GitHub call: GET ${url}`);
      },
      () =>
        pullRequestStatus(
          authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`),
          params(PROJECT_ID)
        )
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      conflicts: boolean | null;
      reviewState: string;
      requestedReviewers: string[];
      checks: { state: string; total: number; passed: number; failed: number; pending: number };
    };
    assert.equal(body.conflicts, false);
    assert.equal(body.reviewState, item.expectedReview);
    assert.deepEqual(body.requestedReviewers, item.requested.map((reviewer) => reviewer.login));
    assert.equal(body.checks.state, 'success');
    assert.equal(body.checks.total, 2);
    assert.equal(body.checks.passed, 2);
    assert.equal(body.checks.failed, 0);
    assert.equal(body.checks.pending, 0);
  }
});

test('pull request status treats a completed check with no conclusion as pending', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      assert.equal(init?.method ?? 'GET', 'GET');
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7') {
        return jsonResponse({
          state: 'open',
          merged: false,
          mergeable: true,
          mergeable_state: 'clean',
          head: { sha: 'head-sha' },
        });
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/pulls/7/reviews?per_page=100'
      ) {
        return jsonResponse([]);
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/pulls/7/comments?per_page=100'
      ) {
        return jsonResponse([]);
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100'
      ) {
        return jsonResponse({
          check_runs: [{ name: 'slow', status: 'completed', conclusion: null }],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status'
      ) {
        return jsonResponse({ state: 'pending', statuses: [] });
      }
      throw new Error(`Unexpected GitHub call: GET ${url}`);
    },
    () =>
      pullRequestStatus(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    checks: { state: string; total: number; passed: number; failed: number; pending: number };
  };
  assert.equal(body.checks.state, 'pending');
  assert.equal(body.checks.total, 1);
  assert.equal(body.checks.failed, 0);
  assert.equal(body.checks.pending, 1);
});

test('pull request status collects review comments and failed check details for the next build', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      assert.equal(init?.method ?? 'GET', 'GET');
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7') {
        return jsonResponse({
          state: 'open',
          merged: false,
          draft: false,
          mergeable: true,
          mergeable_state: 'clean',
          head: { sha: 'head-sha' },
        });
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/pulls/7/reviews?per_page=100'
      ) {
        return jsonResponse([
          {
            user: { login: 'alice' },
            state: 'CHANGES_REQUESTED',
            body: 'Please validate the form before submit.',
            html_url: 'https://github.com/octo-tester/demo-app/pull/7#pullrequestreview-1',
          },
        ]);
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/pulls/7/comments?per_page=100'
      ) {
        return jsonResponse([
          {
            id: 11,
            user: { login: 'bob' },
            path: 'src/app/page.tsx',
            line: 12,
            body: 'Add a label to the input.',
            html_url: 'https://github.com/octo-tester/demo-app/pull/7#discussion_r11',
          },
        ]);
      }
      if (
        url ===
        'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100'
      ) {
        return jsonResponse({
          check_runs: [
            {
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/1',
              output: {
                title: 'Build failed',
                summary: 'Type error in page.tsx',
                text: 'Line 12: missing input label',
              },
            },
          ],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status'
      ) {
        return jsonResponse({ state: 'success', statuses: [] });
      }
      throw new Error(`Unexpected GitHub call: GET ${url}`);
    },
    () =>
      pullRequestStatus(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    feedback: {
      reviewComments: Array<{
        author: string;
        body: string;
        kind: string;
        state?: string;
        path?: string;
        line?: number;
        url?: string;
      }>;
      failedChecks: Array<{ name: string; conclusion: string; details?: string; url?: string }>;
      prompt: string;
    };
  };
  assert.equal(body.feedback.reviewComments.length, 2);
  const inline = body.feedback.reviewComments[0];
  assert.equal(inline?.author, 'bob');
  assert.equal(inline?.kind, 'review_comment');
  assert.equal(inline?.path, 'src/app/page.tsx');
  assert.equal(inline?.line, 12);
  assert.equal(inline?.body, 'Add a label to the input.');
  const review = body.feedback.reviewComments[1];
  assert.equal(review?.author, 'alice');
  assert.equal(review?.kind, 'review');
  assert.equal(review?.state, 'changes_requested');
  assert.equal(review?.body, 'Please validate the form before submit.');
  assert.equal(body.feedback.failedChecks.length, 1);
  assert.equal(body.feedback.failedChecks[0]?.name, 'build');
  assert.equal(body.feedback.failedChecks[0]?.conclusion, 'failure');
  assert.match(body.feedback.failedChecks[0]?.details ?? '', /Build failed/);
  assert.match(body.feedback.failedChecks[0]?.details ?? '', /missing input label/);
  assert.match(body.feedback.prompt, /GitHub pull request #7 feedback to fix in this build/);
  assert.match(body.feedback.prompt, /src\/app\/page\.tsx:12 @bob: Add a label to the input\./);
  assert.match(body.feedback.prompt, /review \(changes requested\) @alice: Please validate/);
  assert.match(body.feedback.prompt, /build \(failure\): Build failed/);
  assert.match(body.feedback.prompt, /Fix every item above in this build/);
});

test('pull request actions require a valid action and explicit confirmation', async () => {
  let fetched = false;
  const fetchStub = (async () => {
    fetched = true;
    throw new Error('unexpected GitHub call');
  }) as typeof fetch;
  const missingConfirm = await withFetch(fetchStub, () =>
    pullRequestAction(
      authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'merge' }),
      }),
      params(PROJECT_ID)
    )
  );
  assert.equal(missingConfirm.status, 400);
  assert.equal(
    ((await missingConfirm.json()) as { code: string }).code,
    'github_confirmation_required'
  );

  const badAction = await withFetch(fetchStub, () =>
    pullRequestAction(
      authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'rename', confirm: true }),
      }),
      params(PROJECT_ID)
    )
  );
  assert.equal(badAction.status, 400);
  assert.equal(((await badAction.json()) as { code: string }).code, 'github_invalid_action');
  assert.equal(fetched, false);
});

test('merge, close and reopen pull request actions update GitHub and return the new state', async () => {
  const cases = [
    {
      action: 'merge',
      method: 'PUT',
      url: 'https://api.github.com/repos/octo-tester/demo-app/pulls/7/merge',
      requestBody: {},
      githubBody: { merged: true },
      expectedState: 'merged',
      auditAction: 'github.pr.merged',
    },
    {
      action: 'close',
      method: 'PATCH',
      url: 'https://api.github.com/repos/octo-tester/demo-app/pulls/7',
      requestBody: { state: 'closed' },
      githubBody: { state: 'closed', merged: false },
      expectedState: 'closed',
      auditAction: 'github.pr.closed',
    },
    {
      action: 'reopen',
      method: 'PATCH',
      url: 'https://api.github.com/repos/octo-tester/demo-app/pulls/7',
      requestBody: { state: 'open' },
      githubBody: { state: 'open', merged: false },
      expectedState: 'open',
      auditAction: 'github.pr.reopened',
    },
  ];
  for (const item of cases) {
    let seenBody: unknown = null;
    const response = await withFetch(
      async (input, init) => {
        assert.equal(String(input), item.url);
        assert.equal((init?.method ?? 'GET').toUpperCase(), item.method);
        seenBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        return jsonResponse(item.githubBody);
      },
      () =>
        pullRequestAction(
          authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: item.action, confirm: true }),
          }),
          params(PROJECT_ID)
        )
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { state: string };
    assert.equal(body.state, item.expectedState);
    assert.deepEqual(seenBody, item.requestBody);
    const audit = await listAudit(workspaceId);
    assert.ok(audit.some((entry) => entry.action === item.auditAction));
  }
});

test('merge reports a clear error when GitHub says the pull request cannot merge', async () => {
  const response = await withFetch(
    async (input, init) => {
      assert.equal(String(input), 'https://api.github.com/repos/octo-tester/demo-app/pulls/7/merge');
      assert.equal((init?.method ?? 'GET').toUpperCase(), 'PUT');
      return jsonResponse({ message: 'Pull Request is not mergeable' }, 405);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'merge', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 405);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_pull_not_mergeable');
  assert.match(body.error, /could not merge this pull request/i);
});

test('update branch action updates an open pull request and records it', async () => {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body =
        typeof init?.body === 'string' && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      calls.push({ method, url, body });
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({
          state: 'open',
          merged: false,
          head: { sha: 'head-abc' },
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7/update-branch' &&
        method === 'PUT'
      ) {
        return jsonResponse(
          {
            message: 'Updating pull request branch.',
            url: 'https://github.com/octo-tester/demo-app/pull/7',
          },
          202
        );
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'update_branch', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { state: string; updated: boolean };
  assert.equal(body.state, 'open');
  assert.equal(body.updated, true);
  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url}`),
    [
      'GET https://api.github.com/repos/octo-tester/demo-app/pulls/7',
      'PUT https://api.github.com/repos/octo-tester/demo-app/pulls/7/update-branch',
    ]
  );
  assert.deepEqual(calls[1]?.body, { expected_head_sha: 'head-abc' });
  const audit = await listAudit(workspaceId, 100);
  assert.ok(
    audit.some(
      (entry) =>
        entry.action === 'github.pr.updated' &&
        entry.detail === 'Updated branch for pull request #7 in octo-tester/demo-app'
    )
  );
});

test('update branch action reports merge conflicts so the panel can offer a fresh branch push', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({
          state: 'open',
          merged: false,
          head: { sha: 'head-abc' },
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7/update-branch' &&
        method === 'PUT'
      ) {
        return jsonResponse(
          {
            message: 'Validation Failed',
            errors: [{ message: 'merge conflict between base and head' }],
          },
          422
        );
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'update_branch', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_pull_update_conflict');
  assert.match(body.error, /merge conflicts/i);
  assert.match(body.error, /fresh branch/i);
});

test('update branch action treats an up-to-date branch as success', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({ state: 'open', merged: false });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7/update-branch' &&
        method === 'PUT'
      ) {
        return jsonResponse(
          { message: 'There are no new commits on the base branch.' },
          422
        );
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'update_branch', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { state: string; updated: boolean };
  assert.equal(body.state, 'open');
  assert.equal(body.updated, false);
});

test('update branch action refuses a closed pull request without calling GitHub again', async () => {
  const calls: string[] = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url}`);
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({ state: 'closed', merged: false });
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'update_branch', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 409);
  assert.equal(((await response.json()) as { code: string }).code, 'github_pull_not_open');
  assert.deepEqual(calls, ['GET https://api.github.com/repos/octo-tester/demo-app/pulls/7']);
});

test('rerun failed checks action reruns each failed workflow run once and records it', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({ state: 'open', merged: false, head: { sha: 'head-sha' } });
      }
      if (
        url ===
          'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100' &&
        method === 'GET'
      ) {
        return jsonResponse({
          check_runs: [
            {
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/1',
            },
            {
              name: 'lint',
              status: 'completed',
              conclusion: 'failure',
              details_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/2',
            },
            {
              name: 'ok',
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/3',
            },
            {
              name: 'deploy',
              status: 'completed',
              conclusion: 'timed_out',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/777/job/4',
            },
          ],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status' &&
        method === 'GET'
      ) {
        return jsonResponse({ state: 'success', statuses: [] });
      }
      if (url.endsWith('/actions/runs/555/rerun-failed-jobs') && method === 'POST') {
        return jsonResponse({ message: 'ok' }, 201);
      }
      if (url.endsWith('/actions/runs/777/rerun-failed-jobs') && method === 'POST') {
        return jsonResponse({ message: 'ok' }, 201);
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'rerun_checks', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { state: string; reruns: number };
  assert.equal(body.state, 'open');
  assert.equal(body.reruns, 2);
  assert.deepEqual(
    calls.filter((call) => call.method === 'POST').map((call) => call.url),
    [
      'https://api.github.com/repos/octo-tester/demo-app/actions/runs/555/rerun-failed-jobs',
      'https://api.github.com/repos/octo-tester/demo-app/actions/runs/777/rerun-failed-jobs',
    ]
  );
  const audit = await listAudit(workspaceId, 100);
  assert.ok(
    audit.some(
      (entry) =>
        entry.action === 'github.checks.rerun' &&
        entry.detail === 'Reran failed checks for pull request #7 in octo-tester/demo-app'
    )
  );
});

test('rerun failed checks action reports a clear error when GitHub refuses', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({ state: 'open', merged: false, head: { sha: 'head-sha' } });
      }
      if (
        url ===
          'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100' &&
        method === 'GET'
      ) {
        return jsonResponse({
          check_runs: [
            {
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/1',
            },
          ],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status' &&
        method === 'GET'
      ) {
        return jsonResponse({ state: 'success', statuses: [] });
      }
      if (url.endsWith('/actions/runs/555/rerun-failed-jobs') && method === 'POST') {
        return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'rerun_checks', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 403);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_checks_rerun_forbidden');
  assert.match(body.error, /GitHub refused to rerun the failed checks/i);
  assert.match(body.error, /Actions/i);
});

test('rerun failed checks action reports a clear error when GitHub rejects the rerun', async () => {
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({ state: 'open', merged: false, head: { sha: 'head-sha' } });
      }
      if (
        url ===
          'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100' &&
        method === 'GET'
      ) {
        return jsonResponse({
          check_runs: [
            {
              name: 'build',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/1',
            },
          ],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status' &&
        method === 'GET'
      ) {
        return jsonResponse({ state: 'success', statuses: [] });
      }
      if (url.endsWith('/actions/runs/555/rerun-failed-jobs') && method === 'POST') {
        return jsonResponse({ message: 'This workflow run cannot be rerun' }, 422);
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'rerun_checks', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 422);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_checks_rerun_failed');
  assert.match(body.error, /GitHub could not rerun the failed checks/i);
  assert.match(body.error, /cannot be rerun/i);
});

test('rerun failed checks action reports a clear error for checks GitHub cannot rerun', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({ state: 'open', merged: false, head: { sha: 'head-sha' } });
      }
      if (
        url ===
          'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100' &&
        method === 'GET'
      ) {
        return jsonResponse({
          check_runs: [
            {
              name: 'external check',
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://checks.example.test/run/1',
            },
          ],
        });
      }
      if (
        url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status' &&
        method === 'GET'
      ) {
        return jsonResponse({ state: 'success', statuses: [] });
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'rerun_checks', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_checks_not_rerunnable');
  assert.match(body.error, /does not let ForgePilot rerun these failed checks/i);
  assert.equal(calls.some((call) => call.method === 'POST'), false);
});

function createRerunFetch(options: {
  calls?: Array<{ method: string; url: string }>;
  pull?: Record<string, unknown>;
  checkRuns?: unknown[];
  statuses?: unknown[];
  rerunResults?: Record<string, { body: unknown; status: number }>;
}) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    options.calls?.push({ method, url });
    if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
      return jsonResponse(
        options.pull ?? { state: 'open', merged: false, head: { sha: 'head-sha' } }
      );
    }
    if (
      method === 'GET' &&
      url ===
        'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/check-runs?per_page=100'
    ) {
      return jsonResponse({ check_runs: options.checkRuns ?? [] });
    }
    if (
      method === 'GET' &&
      url === 'https://api.github.com/repos/octo-tester/demo-app/commits/head-sha/status'
    ) {
      return jsonResponse({ state: 'success', statuses: options.statuses ?? [] });
    }
    const rerunMatch = /\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(url);
    if (method === 'POST' && rerunMatch) {
      const result = options.rerunResults?.[rerunMatch[1] ?? ''];
      return result
        ? jsonResponse(result.body, result.status)
        : jsonResponse({ message: 'ok' }, 201);
    }
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  }) as typeof fetch;
}

function postRerunChecks() {
  return pullRequestAction(
    authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'rerun_checks', confirm: true }),
    }),
    params(PROJECT_ID)
  );
}

test('rerun failed checks action explains when the workflow is already running', async () => {
  const fetchImpl = createRerunFetch({
    checkRuns: [
      {
        name: 'build',
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/1',
      },
    ],
    rerunResults: {
      '555': { status: 403, body: { message: 'This workflow is already running' } },
    },
  });
  const response = await withFetch(fetchImpl, postRerunChecks);
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_checks_rerun_running');
  assert.match(body.error, /already running/i);
  assert.match(body.error, /Wait for it to finish/i);
});

test('rerun failed checks action reports checks that cannot be rerun', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const fetchImpl = createRerunFetch({
    calls,
    checkRuns: [
      {
        name: 'build',
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/1',
      },
      {
        name: 'external check',
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://checks.example.test/run/1',
      },
    ],
    statuses: [{ context: 'ci/legacy', state: 'failure' }],
  });
  const response = await withFetch(fetchImpl, postRerunChecks);
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    state: string;
    reruns: number;
    skipped: number;
    refusal?: string;
  };
  assert.equal(body.state, 'open');
  assert.equal(body.reruns, 1);
  assert.equal(body.skipped, 2);
  assert.equal(body.refusal, undefined);
  assert.deepEqual(
    calls.filter((call) => call.method === 'POST').map((call) => call.url),
    ['https://api.github.com/repos/octo-tester/demo-app/actions/runs/555/rerun-failed-jobs']
  );
  const audit = await listAudit(workspaceId, 100);
  assert.ok(audit.some((entry) => entry.action === 'github.checks.rerun'));
});

test('rerun failed checks action audits started reruns when a later run is refused', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const fetchImpl = createRerunFetch({
    calls,
    checkRuns: [
      {
        name: 'build',
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://github.com/octo-tester/demo-app/actions/runs/555/job/1',
      },
      {
        name: 'deploy',
        status: 'completed',
        conclusion: 'failure',
        html_url: 'https://github.com/octo-tester/demo-app/actions/runs/777/job/1',
      },
    ],
    rerunResults: {
      '777': { status: 403, body: { message: 'Resource not accessible by integration' } },
    },
  });
  const response = await withFetch(fetchImpl, postRerunChecks);
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    reruns: number;
    skipped: number;
    refusal?: string;
  };
  assert.equal(body.reruns, 1);
  assert.equal(body.skipped, 0);
  assert.match(body.refusal ?? '', /GitHub refused to rerun the failed checks/i);
  assert.match(body.refusal ?? '', /Resource not accessible by integration/i);
  assert.match(body.refusal ?? '', /already asked GitHub to rerun 1 workflow run/i);
  assert.deepEqual(
    calls.filter((call) => call.method === 'POST').map((call) => call.url),
    [
      'https://api.github.com/repos/octo-tester/demo-app/actions/runs/555/rerun-failed-jobs',
      'https://api.github.com/repos/octo-tester/demo-app/actions/runs/777/rerun-failed-jobs',
    ]
  );
  const audit = await listAudit(workspaceId, 100);
  assert.ok(
    audit.some(
      (entry) =>
        entry.action === 'github.checks.rerun' &&
        entry.detail === 'Reran failed checks for pull request #7 in octo-tester/demo-app'
    )
  );
});

test('rerun failed checks action reports a missing pull request commit clearly', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const fetchImpl = createRerunFetch({
    calls,
    pull: { state: 'open', merged: false },
  });
  const response = await withFetch(fetchImpl, postRerunChecks);
  assert.equal(response.status, 502);
  const body = (await response.json()) as { code: string; error: string };
  assert.equal(body.code, 'github_incomplete_pull');
  assert.match(body.error, /did not return the pull request commit/i);
  assert.equal(calls.length, 1);
});

test('delete branch action deletes the pull request head branch', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({
          state: 'closed',
          merged: true,
          head: {
            ref: 'forgepilot/proj-github-test-v1',
            repo: { full_name: 'octo-tester/demo-app' },
          },
        });
      }
      if (
        url ===
          'https://api.github.com/repos/octo-tester/demo-app/git/refs/heads/forgepilot/proj-github-test-v1' &&
        method === 'DELETE'
      ) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'delete_branch', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { state: string; branch: string };
  assert.equal(body.state, 'merged');
  assert.equal(body.branch, 'forgepilot/proj-github-test-v1');
  assert.deepEqual(calls, [
    { method: 'GET', url: 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' },
    {
      method: 'DELETE',
      url: 'https://api.github.com/repos/octo-tester/demo-app/git/refs/heads/forgepilot/proj-github-test-v1',
    },
  ]);
  const audit = await listAudit(workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'github.branch.deleted'));
});

test('delete branch action can delete an old branch by name', async () => {
  let deletedUrl = '';
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') {
        deletedUrl = url;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'delete_branch',
            confirm: true,
            branch: 'forgepilot/proj-github-test-v1-old',
          }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 200);
  assert.equal(
    deletedUrl,
    'https://api.github.com/repos/octo-tester/demo-app/git/refs/heads/forgepilot/proj-github-test-v1-old'
  );
  const body = (await response.json()) as { branch: string; state?: string };
  assert.equal(body.branch, 'forgepilot/proj-github-test-v1-old');
  assert.equal(body.state, undefined);
  const audit = await listAudit(workspaceId, 100);
  assert.ok(
    audit.some(
      (entry) =>
        entry.action === 'github.branch.deleted' &&
        entry.detail ===
          'Deleted branch forgepilot/proj-github-test-v1-old in octo-tester/demo-app'
    )
  );
});

test('delete branch action refuses a branch outside the project ForgePilot branches', async () => {
  let fetched = false;
  const response = await withFetch(
    async () => {
      fetched = true;
      throw new Error('A blocked branch delete must not call GitHub');
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'delete_branch',
            confirm: true,
            branch: 'release/prod',
          }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code: string }).code, 'github_branch_not_owned');
  assert.equal(fetched, false);
});

test('delete branch action refuses to delete the default branch', async () => {
  let deleted = false;
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://api.github.com/repos/octo-tester/demo-app/pulls/7' && method === 'GET') {
        return jsonResponse({
          state: 'open',
          merged: false,
          head: { ref: 'main', repo: { full_name: 'octo-tester/demo-app' } },
        });
      }
      if (method === 'DELETE') deleted = true;
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    },
    () =>
      pullRequestAction(
        authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'delete_branch', confirm: true }),
        }),
        params(PROJECT_ID)
      )
  );
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code: string }).code, 'github_invalid_input');
  assert.equal(deleted, false);
});

test('relinking clears old push history and ignores a late push record', async () => {
  const relinked = await saveGithubRepoLink({
    workspaceId,
    projectId: PROJECT_ID,
    repoId: '9002',
    owner: 'octo-tester',
    name: 'new-app',
    defaultBranch: 'main',
    htmlUrl: 'https://github.com/octo-tester/new-app',
    privateRepo: true,
    linkedBy: userId,
  });
  assert.equal(relinked.name, 'new-app');
  assert.equal(relinked.branchName, undefined);
  assert.equal(relinked.lastCommitSha, undefined);

  const recorded = await recordGithubPush({
    workspaceId,
    projectId: PROJECT_ID,
    repoId: '9001',
    branchName: 'stale-branch',
    commitSha: 'stale-commit',
    pushedAt: new Date().toISOString(),
    pushedPaths: ['src/old.ts'],
  });
  assert.equal(recorded, false);
  const link = await getGithubRepoLink(workspaceId, PROJECT_ID);
  assert.equal(link?.branchName, undefined);
  assert.deepEqual(link?.pushedPaths, []);
});

test('pull request status requires a linked pull request', async () => {
  const response = await pullRequestStatus(
    authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github/pr`),
    params(PROJECT_ID)
  );
  assert.equal(response.status, 409);
  const body = (await response.json()) as { code: string };
  assert.equal(body.code, 'github_pull_not_linked');
});

test('push refuses to overwrite a different existing file even when it was pushed before', async () => {
  const files = [
    {
      path: 'src/app/page.tsx',
      content: 'new content',
      blobSha: gitBlobSha('new content'),
    },
  ];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main')) {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (url.endsWith('/git/commits/base-commit')) {
      return jsonResponse({ tree: { sha: 'base-tree' } });
    }
    if (url.includes('/git/trees/base-tree?recursive=1')) {
      return jsonResponse({
        tree: [{ path: 'src/app/page.tsx', type: 'blob', sha: 'different-sha', mode: '100644' }],
        truncated: false,
      });
    }
    throw new Error(`A blocked overwrite must not call ${method} ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    () =>
      pushProjectToGithub({
        token: 'token',
        link: {
          owner: 'octo-tester',
          name: 'demo-app',
          defaultBranch: 'main',
          htmlUrl: REPO_URL,
          pushedPaths: ['src/app/page.tsx'],
        },
        project: { id: 'proj-collision', name: 'Collision', checkpointVersion: 1 },
        files,
        openPullRequest: true,
        fetchImpl,
      }),
    (error: unknown) =>
      error instanceof GithubOverwriteError &&
      error.collisions.length === 1 &&
      error.collisions[0] === 'src/app/page.tsx'
  );
});

test('push keeps an unchanged executable file and preserves the mode of a changed executable', async () => {
  const unchangedContent = '#!/usr/bin/env bash\necho ok\n';
  const changedContent = '#!/usr/bin/env bash\necho better\n';
  const files = [
    {
      path: 'scripts/run.sh',
      content: unchangedContent,
      blobSha: gitBlobSha(unchangedContent),
      mode: '100755' as const,
    },
    {
      path: 'scripts/deploy.sh',
      content: changedContent,
      blobSha: gitBlobSha(changedContent),
      mode: '100755' as const,
    },
  ];
  let treeBody: Record<string, unknown> | null = null;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const body =
      typeof init.body === 'string' && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (url.includes('/git/ref/heads/') && method === 'GET') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.endsWith('/git/commits/base-commit') && method === 'GET') {
      return jsonResponse({ tree: { sha: 'base-tree' } });
    }
    if (url.includes('/git/trees/base-tree?recursive=1') && method === 'GET') {
      return jsonResponse({
        truncated: false,
        tree: [
          {
            path: 'scripts/run.sh',
            type: 'blob',
            sha: gitBlobSha(unchangedContent),
            mode: '100755',
          },
          { path: 'scripts/deploy.sh', type: 'blob', sha: 'old-sha', mode: '100755' },
        ],
      });
    }
    if (url.endsWith('/git/blobs') && method === 'POST') return jsonResponse({ sha: 'new-blob' });
    if (url.endsWith('/git/trees') && method === 'POST') {
      treeBody = body;
      return jsonResponse({ sha: 'new-tree' });
    }
    if (url.endsWith('/git/commits') && method === 'POST') return jsonResponse({ sha: 'new-commit' });
    if (url.endsWith('/git/refs') && method === 'POST') return jsonResponse({ ref: body?.ref });
    if (url.includes('/pulls?state=open') && method === 'GET') return jsonResponse([]);
    if (url.endsWith('/pulls') && method === 'POST') {
      return jsonResponse({
        number: 12,
        html_url: 'https://github.com/octo-tester/demo-app/pull/12',
      });
    }
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  }) as typeof fetch;

  const outcome = await pushProjectToGithub({
    token: 'token',
    link: {
      owner: 'octo-tester',
      name: 'demo-app',
      defaultBranch: 'main',
      htmlUrl: REPO_URL,
      pushedPaths: [],
    },
    project: { id: 'proj-exec', name: 'Exec Repo', checkpointVersion: 1 },
    files,
    openPullRequest: true,
    allowOverwrite: true,
    fetchImpl,
  });

  assert.equal(outcome.pushed, true);
  assert.deepEqual(outcome.collisions, ['scripts/deploy.sh']);
  assert.deepEqual(outcome.filesUnchanged, ['scripts/run.sh']);
  assert.deepEqual(outcome.filesChanged, ['scripts/deploy.sh']);
  const entries =
    (treeBody as { tree?: Array<{ path: string; mode: string }> } | null)?.tree ?? [];
  assert.equal(entries.find((entry) => entry.path === 'scripts/deploy.sh')?.mode, '100755');
  assert.equal(
    entries.some((entry) => entry.path === 'scripts/run.sh'),
    false,
    'an unchanged executable file is not rewritten'
  );
});

test('push to an empty repository writes the first commit to the default branch without a PR', async () => {
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const body =
      typeof init.body === 'string' && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ method, url, body });
    if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.endsWith('/git/blobs') && method === 'POST') return jsonResponse({ sha: 'blob-first' });
    if (url.endsWith('/git/trees') && method === 'POST') return jsonResponse({ sha: 'first-tree' });
    if (url.endsWith('/git/commits') && method === 'POST') return jsonResponse({ sha: 'first-commit' });
    if (url.endsWith('/git/refs') && method === 'POST') return jsonResponse({ ref: body?.ref });
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  }) as typeof fetch;

  const outcome = await pushProjectToGithub({
    token: 'token',
    link: {
      owner: 'octo-tester',
      name: 'demo-app',
      defaultBranch: 'main',
      htmlUrl: REPO_URL,
      pushedPaths: [],
    },
    project: { id: 'proj-empty', name: 'Empty Repo', checkpointVersion: 1 },
    files: [
      {
        path: 'src/app/page.tsx',
        content: 'first',
        blobSha: gitBlobSha('first'),
      },
    ],
    openPullRequest: true,
    fetchImpl,
  });

  assert.equal(outcome.pushed, true);
  assert.equal(outcome.branch, 'main');
  assert.equal(outcome.prUrl, undefined);
  assert.ok(outcome.warnings.some((warning) => /repository was empty/i.test(warning)));
  const treeCall = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/trees'));
  assert.equal(treeCall?.body && 'base_tree' in treeCall.body, false);
  const commitCall = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/commits'));
  assert.deepEqual(commitCall?.body?.parents, []);
  const refCall = calls.find((call) => call.method === 'POST' && call.url.endsWith('/git/refs'));
  assert.equal(refCall?.body?.ref, 'refs/heads/main');
  assert.equal(calls.some((call) => call.url.endsWith('/pulls')), false);
});

test('push reuses the saved suffixed branch and its open pull request', async () => {
  const branchRefs = new Map<string, string>([
    ['forgepilot/proj-reuse-v1', 'someone-else'],
  ]);
  const commitTrees = new Map<string, string>([['base-commit', 'base-tree']]);
  const openPrs = new Map<string, { number: number; html_url: string }>();
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  let blobCount = 0;
  let treeCount = 0;
  let commitCount = 0;

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const body =
      typeof init.body === 'string' && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ method, url, body });
    if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (url.includes('/git/ref/heads/') && method === 'GET') {
      const branch = url.split('/git/ref/heads/')[1] ?? '';
      const sha = branchRefs.get(branch);
      return sha
        ? jsonResponse({ object: { sha } })
        : jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.includes('/git/commits/') && method === 'GET') {
      const sha = decodeURIComponent(url.split('/git/commits/')[1] ?? '');
      const tree = commitTrees.get(sha);
      if (!tree) throw new Error(`Unknown commit ${sha}`);
      return jsonResponse({ tree: { sha: tree } });
    }
    if (url.includes('/git/trees/') && method === 'GET') {
      const treeSha = url.split('/git/trees/')[1]?.split('?')[0] ?? '';
      if (treeSha === 'base-tree') {
        return jsonResponse({ tree: [], truncated: false });
      }
      if (treeSha === 'tree-1') {
        return jsonResponse({
          tree: [
            {
              path: 'src/index.ts',
              type: 'blob',
              sha: gitBlobSha('one'),
              mode: '100644',
            },
          ],
          truncated: false,
        });
      }
      throw new Error(`Unknown tree ${treeSha}`);
    }
    if (url.endsWith('/pulls/11') && method === 'GET') {
      return jsonResponse({ state: 'open', merged: false });
    }
    if (url.includes('/pulls?state=open') && method === 'GET') {
      const head = new URL(url).searchParams.get('head') ?? '';
      const branch = head.slice('octo-tester:'.length);
      const pr = openPrs.get(branch);
      return jsonResponse(pr ? [pr] : []);
    }
    if (url.endsWith('/git/blobs') && method === 'POST') {
      blobCount += 1;
      return jsonResponse({ sha: `blob-${blobCount}` });
    }
    if (url.endsWith('/git/trees') && method === 'POST') {
      treeCount += 1;
      return jsonResponse({ sha: `tree-${treeCount}` });
    }
    if (url.endsWith('/git/commits') && method === 'POST') {
      commitCount += 1;
      const sha = `commit-${commitCount}`;
      commitTrees.set(sha, String(body?.tree ?? ''));
      return jsonResponse({ sha });
    }
    if (url.endsWith('/git/refs') && method === 'POST') {
      const branch = String(body?.ref ?? '').replace('refs/heads/', '');
      branchRefs.set(branch, String(body?.sha ?? ''));
      return jsonResponse({ ref: body?.ref, object: { sha: body?.sha } });
    }
    if (url.includes('/git/refs/heads/') && method === 'PATCH') {
      const branch = url.split('/git/refs/heads/')[1] ?? '';
      assert.equal(body?.force, false);
      branchRefs.set(branch, String(body?.sha ?? ''));
      return jsonResponse({ object: { sha: body?.sha } });
    }
    if (url.endsWith('/pulls') && method === 'POST') {
      const branch = String(body?.head ?? '');
      const pr = {
        number: 11,
        html_url: 'https://github.com/octo-tester/demo-app/pull/11',
      };
      openPrs.set(branch, pr);
      return jsonResponse(pr);
    }
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  }) as typeof fetch;

  const baseInput = {
    token: 'token',
    project: { id: 'proj-reuse', name: 'Reuse', checkpointVersion: 1 },
    openPullRequest: true,
    fetchImpl,
  };
  const first = await pushProjectToGithub({
    ...baseInput,
    link: {
      owner: 'octo-tester',
      name: 'demo-app',
      defaultBranch: 'main',
      htmlUrl: REPO_URL,
      pushedPaths: [],
    },
    files: [
      {
        path: 'src/index.ts',
        content: 'one',
        blobSha: gitBlobSha('one'),
      },
    ],
  });
  assert.equal(first.branch, 'forgepilot/proj-reuse-v1-2');
  assert.equal(first.commitSha, 'commit-1');
  assert.equal(first.prCreated, true);

  const second = await pushProjectToGithub({
    ...baseInput,
    link: {
      owner: 'octo-tester',
      name: 'demo-app',
      defaultBranch: 'main',
      htmlUrl: REPO_URL,
      branchName: first.branch,
      lastCommitSha: first.commitSha,
      lastPrNumber: 11,
      pushedPaths: ['src/index.ts'],
    },
    files: [
      {
        path: 'src/index.ts',
        content: 'two',
        blobSha: gitBlobSha('two'),
      },
    ],
  });
  assert.equal(second.branch, first.branch);
  assert.equal(second.commitSha, 'commit-2');
  assert.equal(second.prCreated, false);
  assert.equal(second.prUrl, first.prUrl);
  assert.equal(second.prNumber, 11);

  const commitCalls = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/git/commits')
  );
  assert.deepEqual(commitCalls[1]?.body?.parents, ['commit-1']);
  const treeCalls = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/git/trees')
  );
  assert.equal(treeCalls[1]?.body?.base_tree, 'tree-1');
  assert.equal(
    calls.filter((call) => call.method === 'POST' && call.url.endsWith('/git/refs')).length,
    1
  );
  assert.equal(
    calls.filter(
      (call) =>
        call.method === 'PATCH' &&
        call.url.endsWith('/git/refs/heads/forgepilot/proj-reuse-v1-2')
    ).length,
    1
  );
  assert.equal(
    calls.filter((call) => call.method === 'POST' && call.url.endsWith('/pulls')).length,
    1
  );
});

test('push starts a fresh branch and pull request after the linked pull request is merged or closed', async () => {
  for (const finished of [
    { state: 'closed', merged: true, label: 'merged' },
    { state: 'closed', merged: false, label: 'closed' },
  ] as const) {
    const branchRefs = new Map<string, string>([
      ['forgepilot/proj-finished-v1', 'old-branch-commit'],
    ]);
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    let blobCount = 0;
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      const body =
        typeof init.body === 'string' && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      calls.push({ method, url, body });
      if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
        return jsonResponse(repoDetail);
      }
      if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
        return jsonResponse({ object: { sha: 'base-commit' } });
      }
      if (url.endsWith('/pulls/7') && method === 'GET') {
        return jsonResponse({ state: finished.state, merged: finished.merged });
      }
      if (url.includes('/git/ref/heads/') && method === 'GET') {
        const branch = url.split('/git/ref/heads/')[1] ?? '';
        const sha = branchRefs.get(branch);
        return sha
          ? jsonResponse({ object: { sha } })
          : jsonResponse({ message: 'Not Found' }, 404);
      }
      if (url.includes('/git/commits/') && method === 'GET') {
        assert.equal(decodeURIComponent(url.split('/git/commits/')[1] ?? ''), 'base-commit');
        return jsonResponse({ tree: { sha: 'base-tree' } });
      }
      if (url.includes('/git/trees/') && method === 'GET') {
        assert.match(url, /base-tree/);
        return jsonResponse({ tree: [], truncated: false });
      }
      if (url.endsWith('/git/blobs') && method === 'POST') {
        blobCount += 1;
        return jsonResponse({ sha: `blob-${blobCount}` });
      }
      if (url.endsWith('/git/trees') && method === 'POST') {
        return jsonResponse({ sha: 'new-tree' });
      }
      if (url.endsWith('/git/commits') && method === 'POST') {
        return jsonResponse({ sha: 'new-commit' });
      }
      if (url.endsWith('/git/refs') && method === 'POST') {
        return jsonResponse({ ref: body?.ref, object: { sha: body?.sha } });
      }
      if (url.endsWith('/pulls') && method === 'POST') {
        return jsonResponse({
          number: 8,
          html_url: 'https://github.com/octo-tester/demo-app/pull/8',
        });
      }
      throw new Error(`Unexpected GitHub call: ${method} ${url}`);
    }) as typeof fetch;

    const outcome = await pushProjectToGithub({
      token: 'token',
      link: {
        owner: 'octo-tester',
        name: 'demo-app',
        defaultBranch: 'main',
        htmlUrl: REPO_URL,
        branchName: 'forgepilot/proj-finished-v1',
        lastCommitSha: 'old-branch-commit',
        lastPrNumber: 7,
        pushedPaths: ['src/index.ts'],
      },
      project: { id: 'proj-finished', name: 'Finished', checkpointVersion: 1 },
      files: [
        {
          path: 'src/index.ts',
          content: 'new',
          blobSha: gitBlobSha('new'),
        },
      ],
      openPullRequest: true,
      fetchImpl,
    });

    assert.equal(outcome.pushed, true);
    assert.equal(outcome.branch, 'forgepilot/proj-finished-v1-2');
    assert.equal(outcome.prNumber, 8);
    assert.equal(outcome.prCreated, true);
    assert.equal(outcome.previousBranch, 'forgepilot/proj-finished-v1');
    assert.equal(outcome.previousPrNumber, 7);
    assert.equal(outcome.previousPrState, finished.label);
    const commitCall = calls.find(
      (call) => call.method === 'POST' && call.url.endsWith('/git/commits')
    );
    assert.deepEqual(commitCall?.body?.parents, ['base-commit']);
    const refCall = calls.find(
      (call) => call.method === 'POST' && call.url.endsWith('/git/refs')
    );
    assert.equal(refCall?.body?.ref, 'refs/heads/forgepilot/proj-finished-v1-2');
    assert.equal(
      calls.some((call) => call.method === 'PATCH' && call.url.includes('/git/refs/heads/')),
      false
    );
    const prCall = calls.find(
      (call) => call.method === 'POST' && call.url.endsWith('/pulls')
    );
    assert.equal(prCall?.body?.head, 'forgepilot/proj-finished-v1-2');
    assert.equal(prCall?.body?.base, 'main');
  }
});

test('push with freshBranch starts a new branch and pull request while the linked pull request is open', async () => {
  const branchRefs = new Map<string, string>([
    ['forgepilot/proj-fresh-v1', 'old-branch-commit'],
  ]);
  const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
  let blobCount = 0;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const body =
      typeof init.body === 'string' && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ method, url, body });
    if (url === 'https://api.github.com/repos/octo-tester/demo-app' && method === 'GET') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main') && method === 'GET') {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (url.endsWith('/pulls/7') && method === 'GET') {
      return jsonResponse({ state: 'open', merged: false });
    }
    if (url.includes('/git/ref/heads/') && method === 'GET') {
      const branch = url.split('/git/ref/heads/')[1] ?? '';
      const sha = branchRefs.get(branch);
      return sha
        ? jsonResponse({ object: { sha } })
        : jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.includes('/git/commits/') && method === 'GET') {
      assert.equal(decodeURIComponent(url.split('/git/commits/')[1] ?? ''), 'base-commit');
      return jsonResponse({ tree: { sha: 'base-tree' } });
    }
    if (url.includes('/git/trees/') && method === 'GET') {
      assert.match(url, /base-tree/);
      return jsonResponse({ tree: [], truncated: false });
    }
    if (url.endsWith('/git/blobs') && method === 'POST') {
      blobCount += 1;
      return jsonResponse({ sha: `blob-${blobCount}` });
    }
    if (url.endsWith('/git/trees') && method === 'POST') {
      return jsonResponse({ sha: 'new-tree' });
    }
    if (url.endsWith('/git/commits') && method === 'POST') {
      return jsonResponse({ sha: 'new-commit' });
    }
    if (url.endsWith('/git/refs') && method === 'POST') {
      return jsonResponse({ ref: body?.ref, object: { sha: body?.sha } });
    }
    if (url.endsWith('/pulls') && method === 'POST') {
      return jsonResponse({
        number: 8,
        html_url: 'https://github.com/octo-tester/demo-app/pull/8',
      });
    }
    throw new Error(`Unexpected GitHub call: ${method} ${url}`);
  }) as typeof fetch;

  const outcome = await pushProjectToGithub({
    token: 'token',
    link: {
      owner: 'octo-tester',
      name: 'demo-app',
      defaultBranch: 'main',
      htmlUrl: REPO_URL,
      branchName: 'forgepilot/proj-fresh-v1',
      lastCommitSha: 'old-branch-commit',
      lastPrNumber: 7,
      pushedPaths: [],
    },
    project: { id: 'proj-fresh', name: 'Fresh', checkpointVersion: 1 },
    files: [
      {
        path: 'src/index.ts',
        content: 'new',
        blobSha: gitBlobSha('new'),
      },
    ],
    openPullRequest: true,
    freshBranch: true,
    fetchImpl,
  });

  assert.equal(outcome.pushed, true);
  assert.equal(outcome.branch, 'forgepilot/proj-fresh-v1-2');
  assert.equal(outcome.prNumber, 8);
  assert.equal(outcome.prCreated, true);
  assert.equal(outcome.previousBranch, undefined);
  const commitCall = calls.find(
    (call) => call.method === 'POST' && call.url.endsWith('/git/commits')
  );
  assert.deepEqual(commitCall?.body?.parents, ['base-commit']);
  const refCall = calls.find(
    (call) => call.method === 'POST' && call.url.endsWith('/git/refs')
  );
  assert.equal(refCall?.body?.ref, 'refs/heads/forgepilot/proj-fresh-v1-2');
  assert.equal(
    calls.some((call) => call.method === 'PATCH' && call.url.includes('/git/refs/heads/')),
    false
  );
  const prCall = calls.find(
    (call) => call.method === 'POST' && call.url.endsWith('/pulls')
  );
  assert.equal(prCall?.body?.head, 'forgepilot/proj-fresh-v1-2');
  assert.equal(prCall?.body?.base, 'main');
});

test('push reports the old branch without creating a branch after a merged pull request has no changes', async () => {
  const branchRefs = new Map<string, string>([
    ['forgepilot/proj-finished-v1', 'old-branch-commit'],
  ]);
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      throw new Error(`A no-change push must not call ${method} ${url}`);
    }
    if (url === 'https://api.github.com/repos/octo-tester/demo-app') {
      return jsonResponse(repoDetail);
    }
    if (url.endsWith('/git/ref/heads/main')) {
      return jsonResponse({ object: { sha: 'base-commit' } });
    }
    if (url.endsWith('/pulls/7')) {
      return jsonResponse({ state: 'closed', merged: true });
    }
    if (url.includes('/git/ref/heads/')) {
      const branch = url.split('/git/ref/heads/')[1] ?? '';
      const sha = branchRefs.get(branch);
      return sha
        ? jsonResponse({ object: { sha } })
        : jsonResponse({ message: 'Not Found' }, 404);
    }
    if (url.endsWith('/git/commits/base-commit')) {
      return jsonResponse({ tree: { sha: 'base-tree' } });
    }
    if (url.includes('/git/trees/base-tree?recursive=1')) {
      return jsonResponse({
        tree: [
          {
            path: 'src/index.ts',
            type: 'blob',
            sha: gitBlobSha('same'),
            mode: '100644',
          },
        ],
        truncated: false,
      });
    }
    throw new Error(`Unexpected GitHub call: GET ${url}`);
  }) as typeof fetch;

  const outcome = await pushProjectToGithub({
    token: 'token',
    link: {
      owner: 'octo-tester',
      name: 'demo-app',
      defaultBranch: 'main',
      htmlUrl: REPO_URL,
      branchName: 'forgepilot/proj-finished-v1',
      lastCommitSha: 'old-branch-commit',
      lastPrNumber: 7,
      pushedPaths: ['src/index.ts'],
    },
    project: { id: 'proj-finished', name: 'Finished', checkpointVersion: 1 },
    files: [
      {
        path: 'src/index.ts',
        content: 'same',
        blobSha: gitBlobSha('same'),
      },
    ],
    openPullRequest: true,
    fetchImpl,
  });

  assert.equal(outcome.pushed, false);
  assert.equal(outcome.noChanges, true);
  assert.equal(outcome.branch, 'main');
  assert.equal(outcome.previousBranch, 'forgepilot/proj-finished-v1');
  assert.equal(outcome.previousPrNumber, 7);
  assert.equal(outcome.previousPrState, 'merged');
  assert.equal(outcome.prNumber, undefined);
});

test('deleting a project removes its repository link', async () => {
  await saveGithubRepoLink({
    workspaceId,
    projectId: PROJECT_ID,
    repoId: '9001',
    owner: 'octo-tester',
    name: 'demo-app',
    defaultBranch: 'main',
    htmlUrl: REPO_URL,
    privateRepo: false,
    linkedBy: userId,
  });
  assert.ok(await getGithubRepoLink(workspaceId, PROJECT_ID));
  await writePlatformState(workspaceId, {
    agents: INITIAL_AGENTS,
    projects: [],
    concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
    retentionDays: 90,
    removedProjectIds: [PROJECT_ID],
  });
  assert.equal(await getGithubRepoLink(workspaceId, PROJECT_ID), null);
});

test('unlink removes the repository link for the project', async () => {
  const response = await unlinkRepo(
    authRequest(`https://app.example.test/api/projects/${PROJECT_ID}/github`, {
      method: 'DELETE',
    }),
    params(PROJECT_ID)
  );
  assert.equal(response.status, 200);
  assert.equal(await getGithubRepoLink(workspaceId, PROJECT_ID), null);
});

test('disconnect revokes best effort and removes the stored encrypted token', async () => {
  let revoked = false;
  const response = await withFetch(
    async (input, init) => {
      const url = String(input);
      if (url.includes('/applications/test-github-client/token')) {
        assert.equal(init?.method, 'DELETE');
        revoked = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    () =>
      githubDisconnect(
        authRequest('https://app.example.test/api/github/disconnect', { method: 'POST' })
      )
  );
  assert.equal(response.status, 200);
  assert.equal(revoked, true);
  assert.equal(await getGithubConnection(workspaceId, userId, 'github-oauth-client-secret:test-github-client-secret'), null);
  const rows = await all<{ n: number }>(
    'SELECT COUNT(*) AS n FROM github_connections WHERE workspace_id = ? AND user_id = ?',
    [workspaceId, userId]
  );
  assert.equal(Number(rows[0]?.n ?? 0), 0);

  const status = await githubStatus(authRequest('https://app.example.test/api/github/status'));
  const body = (await status.json()) as { connected: boolean };
  assert.equal(body.connected, false);
  const audit = await listAudit(workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'github.disconnected'));
});

test('disconnect removes a local connection even when GitHub revoke fails', async () => {
  await saveGithubConnection({
    workspaceId,
    userId,
    githubUserId: '4242',
    githubLogin: 'octo-tester',
    accessToken: TOKEN_VALUE,
    scopes: ['repo'],
    encryptionSecret: 'github-oauth-client-secret:test-github-client-secret',
  });
  const response = await withFetch(
    async () => new Response('server error', { status: 500 }),
    () =>
      githubDisconnect(
        authRequest('https://app.example.test/api/github/disconnect', { method: 'POST' })
      )
  );
  assert.equal(response.status, 200);
  assert.equal(await getGithubConnection(workspaceId, userId, 'github-oauth-client-secret:test-github-client-secret'), null);
});

const CONNECTION_SECRET = 'github-oauth-client-secret:test-github-client-secret';

function testOAuthConfig() {
  const config = resolveGithubOAuthConfig({
    GITHUB_CLIENT_ID: 'test-github-client',
    GITHUB_CLIENT_SECRET: 'test-github-client-secret',
  });
  assert.ok(config);
  return config;
}

test('expiring GitHub tokens refresh and save the new encrypted token', async () => {
  await saveGithubConnection({
    workspaceId,
    userId,
    githubUserId: '4242',
    githubLogin: 'octo-tester',
    accessToken: 'gho_expiring',
    refreshToken: 'ghr_old',
    tokenExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    scopes: ['repo'],
    encryptionSecret: CONNECTION_SECRET,
  });

  const seenBodies: string[] = [];
  const refreshed = await withFetch(
    async (input, init) => {
      assert.equal(String(input), 'https://github.com/login/oauth/access_token');
      assert.equal(init?.method, 'POST');
      seenBodies.push(String(init?.body ?? ''));
      return jsonResponse({
        access_token: 'gho_fresh',
        refresh_token: 'ghr_new',
        expires_in: 28800,
        scope: 'repo read:user',
      });
    },
    () => getGithubConnectionForUser(workspaceId, userId, testOAuthConfig())
  );
  assert.equal(refreshed?.accessToken, 'gho_fresh');
  assert.equal(refreshed?.refreshToken, 'ghr_new');
  assert.deepEqual(refreshed?.scopes, ['repo', 'read:user']);
  assert.match(seenBodies[0] ?? '', /grant_type=refresh_token/);
  assert.match(seenBodies[0] ?? '', /refresh_token=ghr_old/);

  const stored = await getGithubConnection(workspaceId, userId, CONNECTION_SECRET);
  assert.equal(stored?.accessToken, 'gho_fresh');
  assert.equal(stored?.refreshToken, 'ghr_new');
  assert.ok(stored?.tokenExpiresAt);

  const rows = await all<{ token_encrypted: string; refresh_encrypted: string }>(
    'SELECT token_encrypted, refresh_encrypted FROM github_connections WHERE workspace_id = ? AND user_id = ?',
    [workspaceId, userId]
  );
  assert.equal(rows[0].token_encrypted.includes('gho_fresh'), false);
  assert.equal(rows[0].refresh_encrypted.includes('ghr_new'), false);

  let called = false;
  const fresh = await withFetch(
    async () => {
      called = true;
      throw new Error('A fresh token must not refresh');
    },
    () => getGithubConnectionForUser(workspaceId, userId, testOAuthConfig())
  );
  assert.equal(called, false);
  assert.equal(fresh?.accessToken, 'gho_fresh');
});

test('a failed GitHub token refresh keeps the old connection so the user can reconnect', async () => {
  await saveGithubConnection({
    workspaceId,
    userId,
    githubUserId: '4242',
    githubLogin: 'octo-tester',
    accessToken: 'gho_stale',
    refreshToken: 'ghr_bad',
    tokenExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    scopes: ['repo'],
    encryptionSecret: CONNECTION_SECRET,
  });

  const fallback = await withFetch(
    async (input) => {
      assert.equal(String(input), 'https://github.com/login/oauth/access_token');
      return jsonResponse({
        error: 'bad_refresh_token',
        error_description: 'The refresh token passed is incorrect or expired.',
      });
    },
    () => getGithubConnectionForUser(workspaceId, userId, testOAuthConfig())
  );
  assert.equal(fallback?.accessToken, 'gho_stale');
  const stored = await getGithubConnection(workspaceId, userId, CONNECTION_SECRET);
  assert.equal(stored?.accessToken, 'gho_stale');
  assert.equal(stored?.refreshToken, 'ghr_bad');
});
