import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
const savedDbPath = process.env.FORGEPILOT_DB_PATH;
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.ERROR_REPORT_URL;

const {
  createAccount,
  createEmailVerificationToken,
  createPasswordResetToken,
  createSession,
} = await import('./auth');
const { readPlatformState, recordAudit, writePlatformState } = await import('./store');
const { all, run, isPostgres, LEGACY_WORKSPACE_ID } = await import('./db');
const {
  runUnverifiedAccountCleanup,
  UNVERIFIED_ACCOUNT_CLEANUP_LIMIT,
  UNVERIFIED_ACCOUNT_TTL_MS,
} = await import('./unverified-account-cleanup');
const { readUnverifiedAccountCleanupStatus } = await import(
  './unverified-account-cleanup-status'
);
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

const PASSWORD = 'correct horse battery staple';
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const OLD = new Date(NOW - 8 * DAY_MS).toISOString();
const RECENT = new Date(NOW - 6 * DAY_MS).toISOString();

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-unverified-cleanup-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  if (savedDbPath === undefined) delete process.env.FORGEPILOT_DB_PATH;
  else process.env.FORGEPILOT_DB_PATH = savedDbPath;
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function countRows(table: string, where = '1=1', params: unknown[] = []): Promise<number> {
  const rows = await all<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`,
    params
  );
  return Number(rows[0]?.count ?? 0);
}

async function setCreatedAt(userId: string, createdAt: string): Promise<void> {
  await run('UPDATE users SET created_at = ? WHERE id = ?', [createdAt, userId]);
}

test('an old unverified account in the legacy workspace is removed and stored projects stay', async () => {
  const legacy = await createAccount({
    email: 'legacy-unverified@example.test',
    password: PASSWORD,
  });
  assert.equal(legacy.workspaceId, LEGACY_WORKSPACE_ID);
  const legacyState = await readPlatformState(LEGACY_WORKSPACE_ID);
  assert.equal(
    legacyState.projects.length,
    0,
    'a fresh legacy workspace does not seed demo projects'
  );
  const { createBuildProject } = await import('./engine');
  const { INITIAL_AGENTS } = await import('./config');
  const storedProject = createBuildProject({
    id: 'proj-stored-legacy',
    name: 'Stored Legacy Build',
    prompt: 'Build a stored project that existed before this cleanup.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  await writePlatformState(LEGACY_WORKSPACE_ID, {
    ...legacyState,
    projects: [storedProject],
  });
  await setCreatedAt(legacy.id, OLD);
  await createPasswordResetToken(legacy.email);
  assert.ok(await createEmailVerificationToken(legacy.email));

  const result = await runUnverifiedAccountCleanup({ now: NOW });

  assert.equal(result.examined, 1);
  assert.equal(result.deletedAccounts, 1);
  assert.equal(result.deletedWorkspaces, 0);
  assert.equal(result.keptPersonalWorkspaces, 1);
  assert.equal(result.failed, 0);
  const status = await readUnverifiedAccountCleanupStatus();
  assert.equal(status?.outcome, 'ok');
  assert.equal(status?.examined, 1);
  assert.equal(status?.deletedAccounts, 1);
  assert.equal(status?.failed, 0);
  assert.equal(await countRows('users', 'id = ?', [legacy.id]), 0);
  assert.equal(await countRows('workspaces', 'id = ?', [LEGACY_WORKSPACE_ID]), 1);
  assert.equal(await countRows('memberships', 'user_id = ?', [legacy.id]), 0);
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [LEGACY_WORKSPACE_ID]),
    1,
    'the existing stored legacy project stays and no demo projects were seeded'
  );
  assert.equal(await countRows('password_reset_tokens', 'user_id = ?', [legacy.id]), 0);
  assert.equal(await countRows('email_verification_tokens', 'user_id = ?', [legacy.id]), 0);

  const audits = await all<{ user_id: string; detail: string }>(
    `SELECT user_id, detail FROM audit_log
      WHERE workspace_id = ? AND action = 'account.created'`,
    [LEGACY_WORKSPACE_ID]
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.user_id, 'deleted-account');
  assert.doesNotMatch(audits[0]?.detail ?? '', /legacy-unverified@example\.test/i);
  assert.match(audits[0]?.detail ?? '', /\[deleted\]/);
});

test('old verified and recent unverified accounts stay while an old unverified account is removed', async () => {
  const verifiedLegacy = await createAccount(
    { email: 'verified-old@example.test', password: PASSWORD },
    { emailVerified: true }
  );
  assert.equal(verifiedLegacy.workspaceId, LEGACY_WORKSPACE_ID);
  const verifiedPersonal = await createAccount(
    { email: 'verified-personal@example.test', password: PASSWORD },
    { emailVerified: true }
  );
  const recentUnverified = await createAccount({
    email: 'recent-unverified@example.test',
    password: PASSWORD,
  });
  const oldUnverified = await createAccount({
    email: 'old-unverified@example.test',
    password: PASSWORD,
  });
  await setCreatedAt(verifiedLegacy.id, OLD);
  await setCreatedAt(verifiedPersonal.id, OLD);
  await setCreatedAt(recentUnverified.id, RECENT);
  await setCreatedAt(oldUnverified.id, OLD);

  const result = await runUnverifiedAccountCleanup({ now: NOW });

  assert.equal(result.examined, 1);
  assert.equal(result.deletedAccounts, 1);
  assert.equal(result.deletedWorkspaces, 1);
  assert.equal(result.failed, 0);
  assert.equal(await countRows('users', 'id = ?', [oldUnverified.id]), 0);
  assert.equal(await countRows('workspaces', 'id = ?', [oldUnverified.workspaceId]), 0);
  assert.equal(await countRows('users', 'id = ?', [verifiedLegacy.id]), 1);
  assert.equal(await countRows('users', 'id = ?', [verifiedPersonal.id]), 1);
  assert.equal(await countRows('workspaces', 'id = ?', [verifiedPersonal.workspaceId]), 1);
  assert.equal(await countRows('users', 'id = ?', [recentUnverified.id]), 1);
  assert.equal(await countRows('workspaces', 'id = ?', [recentUnverified.workspaceId]), 1);

  const again = await runUnverifiedAccountCleanup({ now: NOW });
  assert.equal(again.examined, 0);
  assert.equal(again.deletedAccounts, 0);
  assert.equal(await countRows('users', 'id = ?', [oldUnverified.id]), 0);
});

test('cleanup removes one bounded batch of the oldest accounts per run', async () => {
  assert.equal(UNVERIFIED_ACCOUNT_TTL_MS, 7 * DAY_MS);
  assert.equal(UNVERIFIED_ACCOUNT_CLEANUP_LIMIT, 100);

  const first = await createAccount({ email: 'batch-first@example.test', password: PASSWORD });
  const second = await createAccount({ email: 'batch-second@example.test', password: PASSWORD });
  const third = await createAccount({ email: 'batch-third@example.test', password: PASSWORD });
  await setCreatedAt(first.id, new Date(NOW - 10 * DAY_MS).toISOString());
  await setCreatedAt(second.id, new Date(NOW - 9 * DAY_MS).toISOString());
  await setCreatedAt(third.id, new Date(NOW - 8 * DAY_MS).toISOString());

  const firstRun = await runUnverifiedAccountCleanup({ now: NOW, limit: 2 });
  assert.equal(firstRun.examined, 2);
  assert.equal(firstRun.deletedAccounts, 2);
  assert.equal(firstRun.deletedWorkspaces, 2);
  assert.equal(await countRows('users', 'id = ?', [first.id]), 0);
  assert.equal(await countRows('users', 'id = ?', [second.id]), 0);
  assert.equal(await countRows('users', 'id = ?', [third.id]), 1);
  assert.equal(await countRows('workspaces', 'id = ?', [third.workspaceId]), 1);

  const secondRun = await runUnverifiedAccountCleanup({ now: NOW, limit: 2 });
  assert.equal(secondRun.examined, 1);
  assert.equal(secondRun.deletedAccounts, 1);
  assert.equal(secondRun.deletedWorkspaces, 1);
  assert.equal(await countRows('users', 'id = ?', [third.id]), 0);
});

test('a backlog drains across batches within one run', async () => {
  const accounts = [];
  for (let index = 0; index < 27; index += 1) {
    const account = await createAccount({
      email: `backlog-${index}@example.test`,
      password: PASSWORD,
    });
    await setCreatedAt(account.id, OLD);
    accounts.push(account);
  }

  const result = await runUnverifiedAccountCleanup({ now: NOW });

  assert.equal(result.examined, 27);
  assert.equal(result.deletedAccounts, 27);
  assert.equal(result.deletedWorkspaces, 27);
  assert.equal(result.failed, 0);
  for (const account of accounts) {
    assert.equal(await countRows('users', 'id = ?', [account.id]), 0);
    assert.equal(await countRows('workspaces', 'id = ?', [account.workspaceId]), 0);
  }
});

test('a non-empty personal workspace stays after its old unverified account is removed', async () => {
  const owner = await createAccount({
    email: 'nonempty-owner@example.test',
    password: PASSWORD,
  });
  await setCreatedAt(owner.id, OLD);
  const stamp = new Date(NOW - 8 * DAY_MS).toISOString();
  await run(
    `INSERT INTO projects (id, workspace_id, name, status, profile, updated_at, data)
     VALUES (?, ?, ?, 'completed', 'quick', ?, ?)`,
    ['proj-kept-unverified', owner.workspaceId, 'Kept build', stamp, '{}']
  );

  const result = await runUnverifiedAccountCleanup({ now: NOW });

  assert.equal(result.examined, 1);
  assert.equal(result.deletedAccounts, 1);
  assert.equal(result.deletedWorkspaces, 0);
  assert.equal(result.keptPersonalWorkspaces, 1);
  assert.equal(await countRows('users', 'id = ?', [owner.id]), 0);
  assert.equal(await countRows('workspaces', 'id = ?', [owner.workspaceId]), 1);
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [owner.workspaceId]),
    1,
    'the project stays in the kept workspace'
  );
  assert.ok(
    (await countRows('agents', 'workspace_id = ?', [owner.workspaceId])) > 0,
    'default agents stay with the kept workspace'
  );
  assert.equal(
    await countRows('memberships', 'workspace_id = ?', [owner.workspaceId]),
    0
  );

  const audits = await all<{ user_id: string; detail: string }>(
    `SELECT user_id, detail FROM audit_log
      WHERE workspace_id = ? AND action = 'account.created'`,
    [owner.workspaceId]
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.user_id, 'deleted-account');
  assert.doesNotMatch(audits[0]?.detail ?? '', /nonempty-owner@example\.test/i);
});

test('a shared workspace stays and ownership moves when its old unverified owner is removed', async () => {
  const owner = await createAccount({
    email: 'shared-unverified-owner@example.test',
    password: PASSWORD,
  });
  await setCreatedAt(owner.id, OLD);
  const stayer = await createAccount(
    { email: 'shared-verified-stayer@example.test', password: PASSWORD },
    { emailVerified: true }
  );
  await run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [
    owner.workspaceId,
    stayer.id,
    'member',
  ]);
  await run('UPDATE users SET active_workspace_id = ? WHERE id = ?', [
    owner.workspaceId,
    stayer.id,
  ]);
  await recordAudit(owner.workspaceId, stayer.id, 'team.saved', 'Member kept working');

  const result = await runUnverifiedAccountCleanup({ now: NOW });

  assert.equal(result.examined, 1);
  assert.equal(result.deletedAccounts, 1);
  assert.equal(result.deletedWorkspaces, 0);
  assert.equal(result.keptPersonalWorkspaces, 0);
  assert.equal(result.transferredWorkspaces, 1);
  assert.equal(await countRows('users', 'id = ?', [owner.id]), 0);
  assert.equal(await countRows('workspaces', 'id = ?', [owner.workspaceId]), 1);
  assert.equal(
    await countRows('memberships', 'workspace_id = ? AND user_id = ?', [
      owner.workspaceId,
      owner.id,
    ]),
    0
  );
  const roles = await all<{ role: string }>(
    'SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?',
    [owner.workspaceId, stayer.id]
  );
  assert.equal(roles[0]?.role, 'owner', 'the remaining member becomes owner');

  const audits = await all<{ user_id: string; detail: string }>(
    'SELECT user_id, detail FROM audit_log WHERE workspace_id = ? ORDER BY id ASC',
    [owner.workspaceId]
  );
  assert.equal(audits.length, 2);
  assert.equal(audits[0]?.user_id, 'deleted-account');
  assert.doesNotMatch(audits[0]?.detail ?? '', /shared-unverified-owner@example\.test/i);
  assert.match(audits[0]?.detail ?? '', /\[deleted\]/);
  assert.equal(audits[1]?.user_id, stayer.id);
  assert.equal(audits[1]?.detail, 'Member kept working');
});

test('old unverified cleanup removes tokens, limits, mail rows and invites addressed to the account', async () => {
  const inviter = await createAccount(
    { email: 'scrub-inviter@example.test', password: PASSWORD },
    { emailVerified: true }
  );
  const target = await createAccount({
    email: 'scrub-target@example.test',
    password: PASSWORD,
  });
  await setCreatedAt(target.id, OLD);
  const otherEmail = 'scrub-bystander@example.test';
  const stamp = new Date(NOW - 2 * DAY_MS).toISOString();

  await createPasswordResetToken(target.email);
  assert.ok(await createEmailVerificationToken(target.email));
  await createSession(target.id);
  await run(
    'INSERT INTO two_factor_recovery_codes (code_hash, user_id, created_at) VALUES (?, ?, ?)',
    ['recovery-scrub', target.id, stamp]
  );
  await run(
    `INSERT INTO two_factor_challenges
       (token_hash, user_id, expires_at, attempts, created_at)
     VALUES (?, ?, ?, 0, ?)`,
    ['challenge-scrub', target.id, NOW + 60000, stamp]
  );

  await run(
    `INSERT INTO email_delivery_events (event_id, event_type, recipient, received_at, payload)
     VALUES (?, 'email.delivered', ?, ?, '{}')`,
    ['evt-scrub-target', target.email, stamp]
  );
  await run(
    `INSERT INTO email_delivery_events (event_id, event_type, recipient, received_at, payload)
     VALUES (?, 'email.delivered', ?, ?, '{}')`,
    ['evt-scrub-other', otherEmail, stamp]
  );
  await run('INSERT INTO email_suppressions (email, reason, created_at) VALUES (?, ?, ?)', [
    target.email,
    'bounced',
    stamp,
  ]);
  await run('INSERT INTO email_suppressions (email, reason, created_at) VALUES (?, ?, ?)', [
    otherEmail,
    'bounced',
    stamp,
  ]);

  const removedKeys: Array<['account_email_limits' | 'login_rate_limits', string]> = [
    ['account_email_limits', `email:${sha(target.email)}`],
    ['account_email_limits', `mail:hourly:to:${sha(target.email)}`],
    ['login_rate_limits', `signin:password:email:${sha(target.email)}`],
    ['login_rate_limits', `signin:two_factor:account:${sha(target.id)}`],
  ];
  const keptKeys: Array<['account_email_limits' | 'login_rate_limits', string]> = [
    ['account_email_limits', 'mail:hourly:global'],
    ['account_email_limits', `email:${sha(otherEmail)}`],
    ['login_rate_limits', `signin:password:ip:${sha('203.0.113.9')}`],
  ];
  for (const [table, key] of [...removedKeys, ...keptKeys]) {
    await run(
      `INSERT INTO ${table} (key, window_started_at, window_count, last_request_at)
       VALUES (?, ?, 1, ?)`,
      [key, NOW, NOW]
    );
  }

  await run(
    `INSERT INTO team_invites
       (id, workspace_id, email, role, token_hash, invited_by, expires_at, created_at)
     VALUES (?, ?, ?, 'viewer', ?, ?, ?, ?)`,
    [
      'invite-to-scrub-target',
      inviter.workspaceId,
      target.email,
      'invite-token-scrub-target',
      inviter.id,
      NOW + DAY_MS,
      stamp,
    ]
  );
  await recordAudit(
    inviter.workspaceId,
    inviter.id,
    'team.invite_created',
    `Invited ${target.email} as viewer`
  );

  const result = await runUnverifiedAccountCleanup({ now: NOW });

  assert.equal(result.examined, 1);
  assert.equal(result.deletedAccounts, 1);
  assert.equal(result.deletedWorkspaces, 1);
  assert.equal(await countRows('users', 'id = ?', [target.id]), 0);
  assert.equal(await countRows('users', 'id = ?', [inviter.id]), 1);
  assert.equal(await countRows('workspaces', 'id = ?', [target.workspaceId]), 0);
  assert.equal(await countRows('password_reset_tokens', 'user_id = ?', [target.id]), 0);
  assert.equal(await countRows('email_verification_tokens', 'user_id = ?', [target.id]), 0);
  assert.equal(await countRows('sessions', 'user_id = ?', [target.id]), 0);
  assert.equal(
    await countRows('two_factor_recovery_codes', 'user_id = ?', [target.id]),
    0
  );
  assert.equal(await countRows('two_factor_challenges', 'user_id = ?', [target.id]), 0);

  assert.equal(
    await countRows('email_delivery_events', 'recipient = ?', [target.email]),
    0
  );
  assert.equal(
    await countRows('email_delivery_events', 'recipient = ?', [otherEmail]),
    1
  );
  assert.equal(await countRows('email_suppressions', 'email = ?', [target.email]), 0);
  assert.equal(await countRows('email_suppressions', 'email = ?', [otherEmail]), 1);

  for (const [table, key] of removedKeys) {
    assert.equal(await countRows(table, 'key = ?', [key]), 0, `${table} key is removed`);
  }
  for (const [table, key] of keptKeys) {
    assert.equal(await countRows(table, 'key = ?', [key]), 1, `${table} key is kept`);
  }

  assert.equal(
    await countRows('team_invites', 'id = ?', ['invite-to-scrub-target']),
    0
  );
  const inviteAudit = await all<{ user_id: string; detail: string }>(
    `SELECT user_id, detail FROM audit_log
      WHERE workspace_id = ? AND action = 'team.invite_created'`,
    [inviter.workspaceId]
  );
  assert.equal(inviteAudit[0]?.user_id, inviter.id);
  assert.equal(inviteAudit[0]?.detail, 'Invited [deleted] as viewer');
});

test('an old unverified owner of a shared workspace with active billing is left for review', async () => {
  const owner = await createAccount({
    email: 'billing-unverified-owner@example.test',
    password: PASSWORD,
  });
  await setCreatedAt(owner.id, OLD);
  const stayer = await createAccount(
    { email: 'billing-verified-stayer@example.test', password: PASSWORD },
    { emailVerified: true }
  );
  await run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [
    owner.workspaceId,
    stayer.id,
    'member',
  ]);
  const stamp = new Date(NOW).toISOString();
  await run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, stripe_customer_id, stripe_subscription_id,
        stripe_price_id, current_period_end, cancel_at_period_end, updated_at, stripe_livemode)
     VALUES (?, 'plus', 'active', 'cus_unverified_billing', 'sub_unverified_billing',
             'price_plus', ?, 0, ?, 0)`,
    [owner.workspaceId, stamp, stamp]
  );
  await run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, 0, 15, 0, ?, ?)`,
    [owner.workspaceId, stamp, stamp]
  );

  const savedConsoleError = console.error;
  console.error = () => undefined;
  let result;
  try {
    result = await runUnverifiedAccountCleanup({ now: NOW });
  } finally {
    console.error = savedConsoleError;
  }

  assert.equal(result.examined, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.deletedAccounts, 0);
  assert.equal(result.transferredWorkspaces, 0);
  const status = await readUnverifiedAccountCleanupStatus();
  assert.equal(status?.outcome, 'failed');
  assert.equal(status?.failed, 1);
  assert.match(status?.reason ?? '', /1 account could not be cleaned\./);
  assert.equal(await countRows('users', 'id = ?', [owner.id]), 1);
  assert.equal(await countRows('workspaces', 'id = ?', [owner.workspaceId]), 1);
  const roles = await all<{ role: string }>(
    'SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?',
    [owner.workspaceId, stayer.id]
  );
  assert.equal(roles[0]?.role, 'member');
  const billing = await all<{
    plan: string;
    status: string;
    stripe_subscription_id: string | null;
  }>(
    `SELECT plan, status, stripe_subscription_id FROM workspace_billing
      WHERE workspace_id = ?`,
    [owner.workspaceId]
  );
  assert.equal(billing[0]?.plan, 'plus');
  assert.equal(billing[0]?.status, 'active');
  assert.equal(billing[0]?.stripe_subscription_id, 'sub_unverified_billing');
});

test('a cleanup run that throws records a failed status that health reports', async () => {
  const missingUsersTable = (await isPostgres())
    ? /relation "users" does not exist/i
    : /no such table: users/i;
  await run('ALTER TABLE users RENAME TO users_cleanup_failure');
  const savedConsoleError = console.error;
  console.error = () => undefined;
  try {
    await assert.rejects(runUnverifiedAccountCleanup({ now: NOW }), missingUsersTable);
  } finally {
    console.error = savedConsoleError;
    await run('ALTER TABLE users_cleanup_failure RENAME TO users');
  }

  const status = await readUnverifiedAccountCleanupStatus();
  assert.equal(status?.outcome, 'failed');
  assert.equal(status?.failed, 0);
  assert.match(status?.reason ?? '', missingUsersTable);

  const { GET } = await import('@/app/api/health/route');
  const response = await GET();
  const body = await response.json();
  assert.equal(body.unverifiedAccountCleanup.outcome, 'failed');
  assert.match(
    body.warnings.join(' '),
    new RegExp(`The unverified-account cleanup failed: ${missingUsersTable.source}`, 'i')
  );
});
