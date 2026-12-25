import { after, before, test } from 'node:test';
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

const { GET: getTeam } = await import('@/app/api/team/route');
const { POST: createInvite } = await import('@/app/api/team/invites/route');
const { POST: revokeInvite } = await import('@/app/api/team/invites/revoke/route');
const { GET: lookupInvite } = await import('@/app/api/team/invites/lookup/route');
const { POST: acceptInvite } = await import('@/app/api/team/invites/accept/route');
const { POST: switchWorkspace } = await import('@/app/api/team/workspace/route');
const { GET: me } = await import('@/app/api/auth/me/route');
const { POST: signup } = await import('@/app/api/auth/signup/route');
const { createAccount, createSession } = await import('./auth');
const { all, run } = await import('./db');
const { listAudit } = await import('./store');
const {
  TEAM_INVITE_TTL_MS,
  TeamError,
  acceptTeamInvite,
  createTeamInvite,
  lookupTeamInvite,
} = await import('./team');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-team-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function jsonRequest(url: string, body: unknown, cookie?: string): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function getRequest(url: string, cookie?: string): Request {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

function cookieFor(token: string): string {
  return `fp_session=${token}`;
}

async function withMailStub(
  runTest: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>,
  status = 200
): Promise<void> {
  const savedFetch = globalThis.fetch;
  const saved = {
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    ALERT_EMAIL_FROM: process.env.ALERT_EMAIL_FROM,
    APP_URL: process.env.APP_URL,
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ id: `mail-team-${calls.length}` }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  process.env.RESEND_API_KEY = 're_test_key';
  process.env.ALERT_EMAIL_FROM = 'noreply@example.test';
  process.env.APP_URL = 'https://app.example.test';

  try {
    await runTest(calls);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withoutMailKey(runTest: () => Promise<void>): Promise<void> {
  const saved = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    await runTest();
  } finally {
    if (saved !== undefined) process.env.RESEND_API_KEY = saved;
  }
}

function inviteTokenFromUrl(url: string): string {
  const match = /[?&]invite_token=([a-f0-9]{32,128})/.exec(url);
  assert.ok(match, 'the invite URL carries a token');
  return match[1];
}

test('an owner invites a member, the member accepts, and workspaces switch', async () => {
  const password = 'correct horse battery';
  const owner = await createAccount(
    { email: 'team-owner@team.dev', password, name: 'Team Owner' },
    { emailVerified: true }
  );
  const bob = await createAccount(
    { email: 'bob@team.dev', password, name: 'Bob' },
    { emailVerified: true }
  );
  assert.notEqual(owner.workspaceId, bob.workspaceId);
  const ownerCookie = cookieFor(await createSession(owner.id));
  const bobCookie = cookieFor(await createSession(bob.id));

  const ownerTeam = await getTeam(
    getRequest('https://forgepilot.example/api/team', ownerCookie)
  );
  assert.equal(ownerTeam.status, 200);
  const ownerTeamBody = (await ownerTeam.json()) as {
    workspace: { id: string; name: string };
    canManage: boolean;
    members: Array<{ email: string; role: string; isYou: boolean }>;
    invites: unknown[];
  };
  assert.equal(ownerTeamBody.workspace.id, owner.workspaceId);
  assert.equal(ownerTeamBody.canManage, true);
  assert.equal(ownerTeamBody.members.length, 1);
  assert.equal(ownerTeamBody.members[0].email, 'team-owner@team.dev');
  assert.equal(ownerTeamBody.members[0].role, 'owner');
  assert.equal(ownerTeamBody.members[0].isYou, true);

  await withMailStub(async (calls) => {
    const invited = await createInvite(
      jsonRequest(
        'https://forgepilot.example/api/team/invites',
        { email: 'BOB@team.dev', role: 'member' },
        ownerCookie
      )
    );
    assert.equal(invited.status, 201);
    const body = (await invited.json()) as {
      ok?: boolean;
      invite?: { id: string; email: string; role: string; expiresAt: number };
      inviteUrl?: string;
      mail?: { outcome?: string };
      message?: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.invite?.email, 'bob@team.dev');
    assert.equal(body.invite?.role, 'member');
    assert.equal(body.mail?.outcome, 'sent');
    assert.ok(body.inviteUrl);
    const token = inviteTokenFromUrl(body.inviteUrl);
    assert.match(body.inviteUrl, /^https:\/\/app\.example\.test\/\?invite_token=/);

    assert.equal(calls.length, 1, 'one invite email is sent');
    const mail = JSON.parse(String(calls[0]?.init?.body)) as {
      from: string;
      to: string[];
      subject: string;
      text: string;
    };
    assert.equal(mail.from, 'noreply@example.test');
    assert.deepEqual(mail.to, ['bob@team.dev']);
    assert.match(mail.subject, /Join .* on ForgePilot/);
    assert.ok(mail.text.includes(body.inviteUrl!));
    assert.match(mail.text, /Team Owner/);
    assert.match(mail.text, /member/);

    // Only the hash is stored; the plain token is nowhere in the database.
    const rawRows = await all<{ token_hash: string }>(
      'SELECT token_hash FROM team_invites WHERE token_hash = ?',
      [token]
    );
    assert.equal(rawRows.length, 0, 'the raw invite token is not stored');
    const storedRows = await all<{ token_hash: string; email: string }>(
      'SELECT token_hash, email FROM team_invites WHERE id = ?',
      [body.invite!.id]
    );
    assert.equal(storedRows.length, 1);
    assert.notEqual(storedRows[0].token_hash, token);
    assert.ok(body.invite!.expiresAt > Date.now() + TEAM_INVITE_TTL_MS - 60_000);
  });

  const auditAfterCreate = await listAudit(owner.workspaceId);
  assert.ok(
    auditAfterCreate.some(
      (entry) => entry.action === 'team.invite_created' && /bob@team\.dev/.test(entry.detail)
    )
  );

  const inviteRow = await all<{ id: string; token_hash: string }>(
    'SELECT id, token_hash FROM team_invites WHERE email = ?',
    ['bob@team.dev']
  );
  assert.equal(inviteRow.length, 1);
  const token = await (async () => {
    // Read the plain token from a fresh invite reply so the test can use it.
    await withoutMailKey(async () => {
      await run('DELETE FROM account_email_limits');
    });
    let freshToken = '';
    await withoutMailKey(async () => {
      const again = await createInvite(
        jsonRequest(
          'https://forgepilot.example/api/team/invites',
          { email: 'bob@team.dev', role: 'member' },
          ownerCookie
        )
      );
      assert.equal(again.status, 201);
      const againBody = (await again.json()) as { inviteUrl?: string };
      freshToken = inviteTokenFromUrl(againBody.inviteUrl ?? '');
    });
    return freshToken;
  })();

  const lookedUp = await lookupInvite(
    getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${token}`)
  );
  assert.equal(lookedUp.status, 200);
  const lookedUpBody = (await lookedUp.json()) as {
    invite?: { email: string; role: string; workspaceName: string };
  };
  assert.equal(lookedUpBody.invite?.email, 'bob@team.dev');
  assert.equal(lookedUpBody.invite?.role, 'member');
  assert.equal(lookedUpBody.invite?.workspaceName, owner.workspaceName);

  const wrongUser = await acceptInvite(
    jsonRequest('https://forgepilot.example/api/team/invites/accept', { token }, ownerCookie)
  );
  assert.equal(wrongUser.status, 403);
  assert.equal(((await wrongUser.json()) as { code?: string }).code, 'invite_email_mismatch');

  const stillThere = await lookupInvite(
    getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${token}`)
  );
  assert.equal(stillThere.status, 200, 'a wrong-email attempt does not consume the invite');

  const bobBefore = await getTeam(getRequest('https://forgepilot.example/api/team', bobCookie));
  const bobBeforeBody = (await bobBefore.json()) as {
    workspace: { id: string };
    workspaces: Array<{ id: string }>;
  };
  assert.equal(bobBeforeBody.workspace.id, bob.workspaceId);
  assert.deepEqual(
    bobBeforeBody.workspaces.map((workspace) => workspace.id),
    [bob.workspaceId]
  );

  const accepted = await acceptInvite(
    jsonRequest('https://forgepilot.example/api/team/invites/accept', { token }, bobCookie)
  );
  assert.equal(accepted.status, 200);
  const acceptedBody = (await accepted.json()) as {
    ok?: boolean;
    user?: { workspaceId: string; workspaceName: string; role: string };
    workspace?: { id: string; name: string; role: string };
  };
  assert.equal(acceptedBody.ok, true);
  assert.equal(acceptedBody.user?.workspaceId, owner.workspaceId);
  assert.equal(acceptedBody.user?.workspaceName, owner.workspaceName);
  assert.equal(acceptedBody.user?.role, 'member');
  assert.equal(acceptedBody.workspace?.role, 'member');

  const bobMe = await me(getRequest('https://forgepilot.example/api/auth/me', bobCookie));
  const bobMeBody = (await bobMe.json()) as { user?: { workspaceId: string; role: string } };
  assert.equal(bobMeBody.user?.workspaceId, owner.workspaceId);
  assert.equal(bobMeBody.user?.role, 'member');

  const reused = await acceptInvite(
    jsonRequest('https://forgepilot.example/api/team/invites/accept', { token }, bobCookie)
  );
  assert.equal(reused.status, 400);
  assert.equal(((await reused.json()) as { code?: string }).code, 'invalid_invite');

  const bobTeam = await getTeam(getRequest('https://forgepilot.example/api/team', bobCookie));
  const bobTeamBody = (await bobTeam.json()) as {
    workspace: { id: string };
    canManage: boolean;
    members: Array<{ email: string; role: string }>;
    invites: unknown[];
    workspaces: Array<{ id: string; role: string }>;
  };
  assert.equal(bobTeamBody.workspace.id, owner.workspaceId);
  assert.equal(bobTeamBody.canManage, false);
  assert.equal(bobTeamBody.members.length, 2);
  assert.deepEqual(
    bobTeamBody.members.map((member) => [member.email, member.role]),
    [
      ['team-owner@team.dev', 'owner'],
      ['bob@team.dev', 'member'],
    ]
  );
  assert.deepEqual(bobTeamBody.invites, []);
  assert.deepEqual(
    bobTeamBody.workspaces.map((workspace) => workspace.id),
    [owner.workspaceId, bob.workspaceId]
  );

  const ownerAfter = await getTeam(getRequest('https://forgepilot.example/api/team', ownerCookie));
  const ownerAfterBody = (await ownerAfter.json()) as { members: unknown[]; invites: unknown[] };
  assert.equal(ownerAfterBody.members.length, 2);
  assert.deepEqual(ownerAfterBody.invites, []);

  const acceptAudit = await listAudit(owner.workspaceId);
  assert.ok(acceptAudit.some((entry) => entry.action === 'team.invite_accepted'));

  // A member cannot invite or revoke.
  const forbiddenInvite = await createInvite(
    jsonRequest(
      'https://forgepilot.example/api/team/invites',
      { email: 'carol@team.dev', role: 'viewer' },
      bobCookie
    )
  );
  assert.equal(forbiddenInvite.status, 403);
  assert.equal(((await forbiddenInvite.json()) as { code?: string }).code, 'forbidden');
  const forbiddenRevoke = await revokeInvite(
    jsonRequest('https://forgepilot.example/api/team/invites/revoke', { id: 'inv_any' }, bobCookie)
  );
  assert.equal(forbiddenRevoke.status, 403);

  // Bob switches back to his own workspace, then to the team workspace again.
  const back = await switchWorkspace(
    jsonRequest('https://forgepilot.example/api/team/workspace', { workspaceId: bob.workspaceId }, bobCookie)
  );
  assert.equal(back.status, 200);
  assert.equal(((await back.json()) as { user?: { workspaceId?: string } }).user?.workspaceId, bob.workspaceId);
  const bobMeOwn = await me(getRequest('https://forgepilot.example/api/auth/me', bobCookie));
  assert.equal(((await bobMeOwn.json()) as { user?: { workspaceId?: string } }).user?.workspaceId, bob.workspaceId);

  const toTeam = await switchWorkspace(
    jsonRequest('https://forgepilot.example/api/team/workspace', { workspaceId: owner.workspaceId }, bobCookie)
  );
  assert.equal(toTeam.status, 200);
  assert.equal(((await toTeam.json()) as { user?: { workspaceId?: string } }).user?.workspaceId, owner.workspaceId);

  const stranger = await switchWorkspace(
    jsonRequest('https://forgepilot.example/api/team/workspace', { workspaceId: 'ws_nope' }, bobCookie)
  );
  assert.equal(stranger.status, 404);
  assert.equal(((await stranger.json()) as { code?: string }).code, 'not_a_member');

  // An admin can invite too.
  await run('UPDATE memberships SET role = ? WHERE workspace_id = ? AND user_id = ?', [
    'admin',
    owner.workspaceId,
    bob.id,
  ]);
  await withoutMailKey(async () => {
    await run('DELETE FROM account_email_limits');
    const adminInvite = await createInvite(
      jsonRequest(
        'https://forgepilot.example/api/team/invites',
        { email: 'carol@team.dev', role: 'viewer' },
        bobCookie
      )
    );
    assert.equal(adminInvite.status, 201);
    const adminBody = (await adminInvite.json()) as {
      invite?: { role: string };
      inviteUrl?: string;
      mail?: { outcome?: string };
    };
    assert.equal(adminBody.invite?.role, 'viewer');
    assert.equal(adminBody.mail?.outcome, 'skipped');
    const carolToken = inviteTokenFromUrl(adminBody.inviteUrl ?? '');
    const carolLookup = await lookupInvite(
      getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${carolToken}`)
    );
    assert.equal(carolLookup.status, 200);
    assert.equal(
      ((await carolLookup.json()) as { invite?: { role?: string } }).invite?.role,
      'viewer'
    );
  });
});

test('invite validation, replacement, revoke, expiry and mail failures', async () => {
  const owner = await createAccount(
    {
      email: 'team-owner-2@team.dev',
      password: 'correct horse battery',
      name: 'Second Owner',
    },
    { emailVerified: true }
  );
  const ownerCookie = cookieFor(await createSession(owner.id));

  const badEmail = await createInvite(
    jsonRequest('https://forgepilot.example/api/team/invites', { email: 'not-an-email', role: 'member' }, ownerCookie)
  );
  assert.equal(badEmail.status, 400);
  assert.equal(((await badEmail.json()) as { code?: string }).code, 'invalid_email');

  const badRole = await createInvite(
    jsonRequest('https://forgepilot.example/api/team/invites', { email: 'dana@team.dev', role: 'owner' }, ownerCookie)
  );
  assert.equal(badRole.status, 400);
  assert.equal(((await badRole.json()) as { code?: string }).code, 'invalid_role');

  const alreadyMember = await createInvite(
    jsonRequest(
      'https://forgepilot.example/api/team/invites',
      { email: 'team-owner-2@team.dev', role: 'member' },
      ownerCookie
    )
  );
  assert.equal(alreadyMember.status, 409);
  assert.equal(((await alreadyMember.json()) as { code?: string }).code, 'already_member');

  let firstToken = '';
  let firstId = '';
  await withoutMailKey(async () => {
    await run('DELETE FROM account_email_limits');
    const created = await createInvite(
      jsonRequest('https://forgepilot.example/api/team/invites', { email: 'dana@team.dev', role: 'viewer' }, ownerCookie)
    );
    assert.equal(created.status, 201);
    const body = (await created.json()) as {
      invite?: { id: string; email: string; role: string };
      inviteUrl?: string;
      mail?: { outcome?: string };
      message?: string;
    };
    assert.equal(body.mail?.outcome, 'skipped');
    assert.match(body.message ?? '', /share the invite link/i);
    firstToken = inviteTokenFromUrl(body.inviteUrl ?? '');
    firstId = body.invite?.id ?? '';
  });

  // The address cooldown blocks an immediate repeat for the same email.
  const limited = await createInvite(
    jsonRequest('https://forgepilot.example/api/team/invites', { email: 'dana@team.dev', role: 'admin' }, ownerCookie)
  );
  assert.equal(limited.status, 429);
  const limitedBody = (await limited.json()) as { code?: string; retryAfterSeconds?: number };
  assert.equal(limitedBody.code, 'rate_limited');
  assert.ok((limitedBody.retryAfterSeconds ?? 0) >= 1);
  assert.ok(limited.headers.get('retry-after'));

  // After the limit is cleared, a new invite replaces the pending one.
  await run('DELETE FROM account_email_limits');
  let secondToken = '';
  let secondId = '';
  await withoutMailKey(async () => {
    const replaced = await createInvite(
      jsonRequest('https://forgepilot.example/api/team/invites', { email: 'dana@team.dev', role: 'admin' }, ownerCookie)
    );
    assert.equal(replaced.status, 201);
    const body = (await replaced.json()) as { invite?: { id: string; role: string }; inviteUrl?: string };
    assert.notEqual(body.invite?.id, firstId);
    assert.equal(body.invite?.role, 'admin');
    secondToken = inviteTokenFromUrl(body.inviteUrl ?? '');
    secondId = body.invite?.id ?? '';
  });

  const oldLookup = await lookupInvite(
    getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${firstToken}`)
  );
  assert.equal(oldLookup.status, 404, 'the replaced invite no longer works');
  const newLookup = await lookupInvite(
    getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${secondToken}`)
  );
  assert.equal(newLookup.status, 200);
  assert.equal(((await newLookup.json()) as { invite?: { role?: string } }).invite?.role, 'admin');

  const rows = await all<{ id: string }>('SELECT id FROM team_invites WHERE email = ?', ['dana@team.dev']);
  assert.equal(rows.length, 1, 'only one pending invite per address');

  const teamBeforeRevoke = await getTeam(getRequest('https://forgepilot.example/api/team', ownerCookie));
  const teamBeforeBody = (await teamBeforeRevoke.json()) as {
    invites: Array<{ id: string; email: string; role: string }>;
  };
  assert.deepEqual(
    teamBeforeBody.invites.map((invite) => [invite.email, invite.role]),
    [['dana@team.dev', 'admin']]
  );

  const revoked = await revokeInvite(
    jsonRequest('https://forgepilot.example/api/team/invites/revoke', { id: secondId }, ownerCookie)
  );
  assert.equal(revoked.status, 200);
  const revokedLookup = await lookupInvite(
    getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${secondToken}`)
  );
  assert.equal(revokedLookup.status, 404);
  const revokedAgain = await revokeInvite(
    jsonRequest('https://forgepilot.example/api/team/invites/revoke', { id: secondId }, ownerCookie)
  );
  assert.equal(revokedAgain.status, 404);
  assert.equal(((await revokedAgain.json()) as { code?: string }).code, 'invite_not_found');

  const noInvites = await getTeam(getRequest('https://forgepilot.example/api/team', ownerCookie));
  assert.deepEqual(((await noInvites.json()) as { invites: unknown[] }).invites, []);

  const audit = await listAudit(owner.workspaceId);
  assert.ok(audit.some((entry) => entry.action === 'team.invite_revoked'));

  // Expired invites look invalid and cannot be accepted.
  const expired = await createTeamInvite({
    workspaceId: owner.workspaceId,
    invitedBy: owner.id,
    email: 'expired@team.dev',
    role: 'member',
    now: Date.now() - TEAM_INVITE_TTL_MS - 60_000,
  });
  assert.equal(await lookupTeamInvite(expired.token), null);
  const expiredInvite = await createTeamInvite({
    workspaceId: owner.workspaceId,
    invitedBy: owner.id,
    email: 'expired2@team.dev',
    role: 'member',
    now: Date.now() - TEAM_INVITE_TTL_MS - 60_000,
  });
  await assert.rejects(
    acceptTeamInvite({
      token: expiredInvite.token,
      userId: owner.id,
      userEmail: 'expired2@team.dev',
    }),
    (error: unknown) => error instanceof TeamError && error.code === 'invalid_invite'
  );

  const unknownLookup = await lookupInvite(
    getRequest('https://forgepilot.example/api/team/invites/lookup?token=deadbeef')
  );
  assert.equal(unknownLookup.status, 404);

  // Two parallel invites for one address leave a single pending invite.
  await Promise.all([
    createTeamInvite({
      workspaceId: owner.workspaceId,
      invitedBy: owner.id,
      email: 'race@team.dev',
      role: 'member',
    }),
    createTeamInvite({
      workspaceId: owner.workspaceId,
      invitedBy: owner.id,
      email: 'race@team.dev',
      role: 'viewer',
    }),
  ]);
  const raceRows = await all<{ id: string }>('SELECT id FROM team_invites WHERE email = ?', [
    'race@team.dev',
  ]);
  assert.equal(raceRows.length, 1, 'parallel invites replace each other instead of duplicating');

  // A mail sender error still leaves the invite usable through its link.
  await run('DELETE FROM account_email_limits');
  await withMailStub(async (calls) => {
    const failedMail = await createInvite(
      jsonRequest(
        'https://forgepilot.example/api/team/invites',
        { email: 'mailfail@team.dev', role: 'member' },
        ownerCookie
      )
    );
    assert.equal(failedMail.status, 201);
    const body = (await failedMail.json()) as {
      inviteUrl?: string;
      mail?: { outcome?: string };
      message?: string;
    };
    assert.equal(body.mail?.outcome, 'failed');
    assert.match(body.message ?? '', /could not be sent/i);
    assert.ok(body.inviteUrl);
    assert.equal(calls.length, 1);
    const token = inviteTokenFromUrl(body.inviteUrl ?? '');
    const lookedUp = await lookupInvite(
      getRequest(`https://forgepilot.example/api/team/invites/lookup?token=${token}`)
    );
    assert.equal(lookedUp.status, 200);
  }, 500);
});

test('signup from an invite keeps the invite token in the verification link', async () => {
  const owner = await createAccount(
    { email: 'team-owner-3@team.dev', password: 'correct horse battery', name: 'Third Owner' },
    { emailVerified: true }
  );
  const ownerCookie = cookieFor(await createSession(owner.id));
  await run('DELETE FROM account_email_limits');

  let token = '';
  await withoutMailKey(async () => {
    const created = await createInvite(
      jsonRequest(
        'https://forgepilot.example/api/team/invites',
        { email: 'newbie@team.dev', role: 'member' },
        ownerCookie
      )
    );
    assert.equal(created.status, 201);
    token = inviteTokenFromUrl(((await created.json()) as { inviteUrl?: string }).inviteUrl ?? '');
  });

  // Signup shares the address cooldown with invites; clear it to continue.
  await run('DELETE FROM account_email_limits');
  await withMailStub(async (calls) => {
    const response = await signup(
      jsonRequest('https://forgepilot.example/api/auth/signup', {
        email: 'newbie@team.dev',
        password: 'correct horse battery',
        inviteToken: token,
      })
    );
    assert.equal(response.status, 201);
    const responseBody = (await response.json()) as { verificationRequired?: boolean };
    assert.equal(responseBody.verificationRequired, true);
    assert.equal(calls.length, 1);
    const mail = JSON.parse(String(calls[0]?.init?.body)) as { text: string };
    assert.match(mail.text, /verify_email_token=[a-f0-9]+/);
    assert.ok(
      mail.text.includes(`invite_token=${token}`),
      'the verification link brings the new user back to the invite'
    );
  });
});
