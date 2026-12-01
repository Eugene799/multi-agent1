import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-auth-'));
process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');

const { resetStoreForTests, readPlatformState, writePlatformState, listAudit, recordAudit } =
  await import('./store');
const { authenticate, canWrite, createAccount, createSession, destroySession, resolveSession } =
  await import('./auth');

before(() => {
  resetStoreForTests();
});

after(() => {
  resetStoreForTests();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

describe('workspace isolation', () => {
  test('a second account cannot read the first account state', () => {
    resetStoreForTests();

    const alice = createAccount({ email: 'alice@team.dev', password: 'correct horse battery' });
    const bob = createAccount({ email: 'bob@team.dev', password: 'correct horse battery' });

    assert.notEqual(alice.workspaceId, bob.workspaceId);

    const aliceState = readPlatformState(alice.workspaceId);
    assert.ok(aliceState.projects.length > 0);

    const renamed = {
      ...aliceState,
      projects: aliceState.projects.map((project, index) =>
        index === 0 ? { ...project, name: 'Alice Private Build' } : project
      ),
    };
    writePlatformState(alice.workspaceId, renamed);
    recordAudit(alice.workspaceId, alice.id, 'state.saved', 'isolation test');

    const bobState = readPlatformState(bob.workspaceId);
    assert.equal(
      bobState.projects.some((project) => project.name === 'Alice Private Build'),
      false
    );

    const rereadAlice = readPlatformState(alice.workspaceId);
    assert.equal(rereadAlice.projects[0].name, 'Alice Private Build');

    const bobAudit = listAudit(bob.workspaceId);
    assert.equal(
      bobAudit.some((entry) => entry.action === 'state.saved'),
      false
    );
    assert.deepEqual(
      bobAudit.map((entry) => entry.action),
      ['account.created']
    );

    const aliceAudit = listAudit(alice.workspaceId);
    assert.equal(aliceAudit.filter((entry) => entry.action === 'state.saved').length, 1);
  });

  test('the same email cannot be registered twice', () => {
    createAccount({ email: 'dup@team.dev', password: 'correct horse battery' });
    assert.throws(() => createAccount({ email: 'dup@team.dev', password: 'correct horse battery' }));
  });

  test('roles decide who may write', () => {
    assert.equal(canWrite('owner'), true);
    assert.equal(canWrite('admin'), true);
    assert.equal(canWrite('member'), true);
    assert.equal(canWrite('viewer'), false);
  });
});

describe('sessions', () => {
  test('password, session and sign-out behave', () => {
    const user = createAccount({ email: 'session@team.dev', password: 'correct horse battery' });

    assert.equal(authenticate('session@team.dev', 'wrong password'), null);
    const signedIn = authenticate('session@team.dev', 'correct horse battery');
    assert.equal(signedIn?.id, user.id);

    const token = createSession(user.id);
    const resolved = resolveSession(token);
    assert.equal(resolved?.workspaceId, user.workspaceId);

    destroySession(token);
    assert.equal(resolveSession(token), null);
  });
});
