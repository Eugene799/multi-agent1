import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-auth-'));
process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');

const {
  resetStoreForTests,
  readPlatformState,
  writePlatformState,
  listAudit,
  recordAudit,
  recordDeployment,
  listDeploymentHistory,
  listProjectCheckpoints,
  restoreProjectCheckpoint,
} = await import('./store');
const { INITIAL_AGENTS } = await import('./config');
const { createBuildProject } = await import('./engine');
const {
  authenticate,
  canWrite,
  createAccount,
  createSession,
  destroySession,
  resolveSession,
  sessionCookieOptions,
} = await import('./auth');

before(async () => {
  await resetStoreForTests();
});

after(async () => {
  await resetStoreForTests();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

describe('workspace isolation', () => {
  test('a second account cannot read the first account state', async () => {
    await resetStoreForTests();

    const alice = await createAccount({
      email: 'alice@team.dev',
      password: 'correct horse battery',
    });
    const bob = await createAccount({ email: 'bob@team.dev', password: 'correct horse battery' });

    assert.notEqual(alice.workspaceId, bob.workspaceId);

    const aliceState = await readPlatformState(alice.workspaceId);
    assert.ok(aliceState.projects.length > 0);

    const renamed = {
      ...aliceState,
      projects: aliceState.projects.map((project, index) =>
        index === 0 ? { ...project, name: 'Alice Private Build' } : project
      ),
    };
    await writePlatformState(alice.workspaceId, renamed);
    await recordAudit(alice.workspaceId, alice.id, 'state.saved', 'isolation test');

    const bobState = await readPlatformState(bob.workspaceId);
    assert.equal(
      bobState.projects.some((project) => project.name === 'Alice Private Build'),
      false
    );

    const rereadAlice = await readPlatformState(alice.workspaceId);
    assert.equal(rereadAlice.projects[0].name, 'Alice Private Build');

    const bobAudit = await listAudit(bob.workspaceId);
    assert.equal(
      bobAudit.some((entry) => entry.action === 'state.saved'),
      false
    );
    assert.deepEqual(
      bobAudit.map((entry) => entry.action),
      ['account.created']
    );

    const aliceAudit = await listAudit(alice.workspaceId);
    assert.equal(aliceAudit.filter((entry) => entry.action === 'state.saved').length, 1);
  });

  test('deployment history is scoped to its workspace and project', async () => {
    await resetStoreForTests();
    const alice = await createAccount({ email: 'deploy-alice@team.dev', password: 'correct horse battery' });
    const bob = await createAccount({ email: 'deploy-bob@team.dev', password: 'correct horse battery' });
    const record = {
      id: 'deployment-test-1',
      environment: 'production' as const,
      provider: 'Cloudflare Workers' as const,
      status: 'failed' as const,
      timestamp: new Date().toISOString(),
      userAuthorized: false,
      credentialsConfigured: false,
      notes: 'Verification checks blocked deployment.',
    };

    await recordDeployment(alice.workspaceId, alice.id, 'alice-project', record);

    assert.equal((await listDeploymentHistory(alice.workspaceId, 'alice-project')).length, 1);
    assert.equal((await listDeploymentHistory(alice.workspaceId, 'other-project')).length, 0);
    assert.equal((await listDeploymentHistory(bob.workspaceId, 'alice-project')).length, 0);
  });

  test('checkpoint restore creates a new version while retaining saved history', async () => {
    await resetStoreForTests();
    const user = await createAccount({ email: 'restore@team.dev', password: 'correct horse battery' });
    const state = await readPlatformState(user.workspaceId);
    const project = createBuildProject({
      id: 'restore-project',
      name: 'Checkpoint version one',
      prompt: 'A project used to verify checkpoint restore.',
      projectType: 'fullstack-web-app',
      profile: 'quick',
      concurrencyLimit: state.concurrencyLimit,
      agentsCatalog: state.agents.length ? state.agents : INITIAL_AGENTS,
    });
    await writePlatformState(user.workspaceId, { ...state, projects: [project] });

    await writePlatformState(user.workspaceId, {
      ...state,
      projects: [{ ...project, name: 'Checkpoint version two', checkpointVersion: project.checkpointVersion + 1 }],
    });
    const savedVersion = project.checkpointVersion + 1;
    await writePlatformState(user.workspaceId, {
      ...state,
      projects: [{ ...project, name: 'Current project', checkpointVersion: savedVersion }],
    });

    const restored = await restoreProjectCheckpoint(user.workspaceId, project.id, savedVersion);
    assert.equal(restored?.name, 'Checkpoint version two');
    assert.equal(restored?.checkpointVersion, savedVersion + 1);
    assert.deepEqual(
      (await listProjectCheckpoints(user.workspaceId, project.id)).map((item) => item.checkpointVersion),
      [savedVersion + 1, savedVersion, project.checkpointVersion]
    );
  });

  test('the same email cannot be registered twice', async () => {
    await createAccount({ email: 'dup@team.dev', password: 'correct horse battery' });
    await assert.rejects(
      createAccount({ email: 'dup@team.dev', password: 'correct horse battery' })
    );
  });

  test('roles decide who may write', () => {
    assert.equal(canWrite('owner'), true);
    assert.equal(canWrite('admin'), true);
    assert.equal(canWrite('member'), true);
    assert.equal(canWrite('viewer'), false);
  });
});

describe('sessions', () => {
  test('password, session and sign-out behave', async () => {
    const user = await createAccount({
      email: 'session@team.dev',
      password: 'correct horse battery',
    });

    assert.equal(await authenticate('session@team.dev', 'wrong password'), null);
    const signedIn = await authenticate('session@team.dev', 'correct horse battery');
    assert.equal(signedIn?.id, user.id);

    const token = await createSession(user.id);
    const resolved = await resolveSession(token);
    assert.equal(resolved?.workspaceId, user.workspaceId);

    await destroySession(token);
    assert.equal(await resolveSession(token), null);
  });
});

describe('session cookie', () => {
  test('is not Secure when the browser is on http behind an https proxy', () => {
    const request = new Request('http://preview-check.vercel.run:3000/api/auth/login', {
      method: 'POST',
      headers: {
        origin: 'http://preview-check.vercel.run:3000',
        'x-forwarded-proto': 'https',
      },
    });

    assert.equal(sessionCookieOptions(request).secure, false);
  });

  test('is Secure when the browser is on https', () => {
    const request = new Request('https://forgepilot.app/api/auth/login', {
      method: 'POST',
      headers: {
        origin: 'https://forgepilot.app',
        'x-forwarded-proto': 'https',
      },
    });

    assert.equal(sessionCookieOptions(request).secure, true);
  });

  test('falls back to the forwarded protocol without an Origin header', () => {
    const forwarded = new Request('http://internal:3000/api/auth/login', {
      method: 'POST',
      headers: { 'x-forwarded-proto': 'https' },
    });
    const plain = new Request('http://internal:3000/api/auth/login', { method: 'POST' });

    assert.equal(sessionCookieOptions(forwarded).secure, true);
    assert.equal(sessionCookieOptions(plain).secure, false);
  });
});
