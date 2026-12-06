import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { resetStoreForTests, readPlatformState, writePlatformState, listAudit, recordAudit } =
  await import('./store');
const { createInitialProjects } = await import('./engine');
const { cleanUpTestRun, dropTestSchema, testEmail } = await import('./test-run');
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
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-auth-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

describe('workspace isolation', () => {
  test('a second account cannot read the first account state', async () => {
    await resetStoreForTests();

    const alice = await createAccount({
      email: testEmail('alice@team.dev'),
      password: 'correct horse battery',
    });
    const bob = await createAccount({
      email: testEmail('bob@team.dev'),
      password: 'correct horse battery',
    });

    assert.notEqual(alice.workspaceId, bob.workspaceId);

    const aliceState = await readPlatformState(alice.workspaceId);
    // Another test file can create the first account before this one, and only
    // the first account joins the workspace seeded with the starter projects.
    // The isolation check needs one build, so it adds one when alice has none.
    const aliceProjects = aliceState.projects.length
      ? aliceState.projects
      : [{ ...createInitialProjects()[0], id: 'proj-alice-private' }];

    const renamed = {
      ...aliceState,
      projects: aliceProjects.map((project, index) =>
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

  test('the same email cannot be registered twice', async () => {
    const email = testEmail('dup@team.dev');
    await createAccount({ email, password: 'correct horse battery' });
    await assert.rejects(createAccount({ email, password: 'correct horse battery' }));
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
    const email = testEmail('session@team.dev');
    const user = await createAccount({
      email,
      password: 'correct horse battery',
    });

    assert.equal(await authenticate(email, 'wrong password'), null);
    const signedIn = await authenticate(email, 'correct horse battery');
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
