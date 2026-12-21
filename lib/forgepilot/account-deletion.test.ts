import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.OLLAMA_API_KEY;
delete process.env.ERROR_REPORT_URL;

const { POST: deleteAccountRoute } = await import('@/app/api/account/delete/route');
const {
  createAccount,
  createPasswordResetToken,
  createSession,
  sessionCookieName,
} = await import('./auth');
const { createTeamInvite } = await import('./team');
const { recordAudit } = await import('./store');
const { all, run } = await import('./db');
const { encryptGithubSecret } = await import('./github-oauth');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

const STRIPE_SECRET = 'sk_test_account_deletion_secret';
const ENV_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'FORGEPILOT_TOKEN_KEY',
  'CLOUDFLARE_API_TOKEN',
  'CF_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'COMPOSIO_API_KEY',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const PASSWORD = 'correct horse battery staple';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-account-deletion-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.STRIPE_SECRET_KEY = STRIPE_SECRET;
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  fs.rmSync(dbDir, { recursive: true, force: true });
});

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface StripeCall {
  method: string;
  url: string;
  headers: Record<string, string>;
}

async function withStripeFetch(
  handler: (call: StripeCall) => Response | Promise<Response>,
  fn: () => Promise<void>
): Promise<StripeCall[]> {
  const savedFetch = globalThis.fetch;
  const calls: StripeCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) new Headers(init.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const call: StripeCall = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url,
      headers,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = savedFetch;
  }
  return calls;
}

function deletionRequest(body: unknown, cookie: string, ip: string): Request {
  return new Request('https://forgepilot.example/api/account/delete', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie,
      'cf-connecting-ip': ip,
    },
    body: JSON.stringify(body),
  });
}

async function countRows(table: string, where = '1=1', params: unknown[] = []): Promise<number> {
  const rows = await all<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`,
    params
  );
  return Number(rows[0]?.count ?? 0);
}

async function createUser(prefix: string) {
  const user = await createAccount({ email: `${prefix}@example.test`, password: PASSWORD });
  const token = await createSession(user.id);
  return { user, cookie: `${sessionCookieName()}=${token}` };
}

async function addMember(workspaceId: string, userId: string, role: string): Promise<void> {
  await run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [
    workspaceId,
    userId,
    role,
  ]);
  await run('UPDATE users SET active_workspace_id = ? WHERE id = ?', [workspaceId, userId]);
}

async function seedStripeBilling(workspaceId: string, ids: { subscription: string; customer: string }) {
  const now = new Date().toISOString();
  await run(
    `INSERT INTO workspace_billing
       (workspace_id, plan, status, stripe_customer_id, stripe_subscription_id, stripe_price_id,
        current_period_end, cancel_at_period_end, updated_at, stripe_livemode)
     VALUES (?, 'plus', 'active', ?, ?, 'price_plus', ?, 0, ?, 0)`,
    [workspaceId, ids.customer, ids.subscription, '2027-01-21T00:00:00.000Z', now]
  );
  await run(
    `INSERT INTO workspace_credits
       (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
     VALUES (?, 0, 15, 5, ?, ?)`,
    [workspaceId, '2027-01-21T00:00:00.000Z', now]
  );
  await run(
    `INSERT INTO credit_purchases
       (session_id, workspace_id, pack_id, credits, stripe_livemode, created_at)
     VALUES (?, ?, 'credits_10', 10, 0, ?)`,
    [`cs_${workspaceId}`, workspaceId, now]
  );
  await run(
    `INSERT INTO credit_pack_disputes (dispute_id, session_id, amount, held, closed, updated_at)
     VALUES (?, ?, 0, 1, 0, ?)`,
    [`dp_${workspaceId}`, `cs_${workspaceId}`, now]
  );
}

async function seedWorkspaceContent(workspaceId: string, userId: string, projectId: string) {
  const now = new Date().toISOString();
  await run(
    `INSERT INTO projects (id, workspace_id, name, status, profile, updated_at, data)
     VALUES (?, ?, ?, 'completed', 'quick', ?, ?)`,
    [projectId, workspaceId, 'Deletion test project', now, '{}']
  );
  await run('INSERT INTO agents (workspace_id, id, data) VALUES (?, ?, ?)', [
    workspaceId,
    'agent-test',
    '{}',
  ]);
  await run('INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)', [
    workspaceId,
    'test-key',
    'test-value',
  ]);
  await run(
    `INSERT INTO preview_checks
       (workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
     VALUES (?, ?, ?, ?, 1, 'ok', ?)`,
    [workspaceId, projectId, 'dep-test', now, now]
  );
  await run(
    `INSERT INTO checkpoint_snapshots (workspace_id, project_id, checkpoint_version, saved_at, data)
     VALUES (?, ?, 1, ?, '{}')`,
    [workspaceId, projectId, now]
  );
  await run(
    `INSERT INTO project_review_links
       (id, workspace_id, project_id, token_hash, checkpoint_version, build_key,
        snapshot_data, created_by, created_at)
     VALUES (?, ?, ?, ?, 1, 'build-key', '{}', ?, ?)`,
    [`crl-${workspaceId}`, workspaceId, projectId, `hash-${workspaceId}`, userId, now]
  );
  await run(
    `INSERT INTO project_review_comments (id, link_id, author_name, body, created_at)
     VALUES (?, ?, 'Client', 'Ready to publish.', ?)`,
    [`crc-${workspaceId}`, `crl-${workspaceId}`, now]
  );
  await run(
    `INSERT INTO github_connections
       (workspace_id, user_id, github_user_id, github_login, token_encrypted, scopes,
        connected_at, updated_at)
     VALUES (?, ?, 'gh-1', 'octocat', 'encrypted-token', 'repo', ?, ?)`,
    [workspaceId, userId, now, now]
  );
  await run(
    `INSERT INTO github_repo_links
       (workspace_id, project_id, repo_id, owner, name, default_branch, html_url, linked_by, linked_at)
     VALUES (?, ?, 'repo-1', 'octocat', 'demo', 'main', 'https://github.com/octocat/demo', ?, ?)`,
    [workspaceId, projectId, userId, now]
  );
}

async function seedPersonalEmailAndLimits(
  userId: string,
  email: string,
  otherEmail: string
): Promise<void> {
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  await run(
    `INSERT INTO email_delivery_events (event_id, event_type, recipient, received_at, payload)
     VALUES (?, 'email.delivered', ?, ?, '{}')`,
    [`evt-user-${userId}`, email, stamp]
  );
  await run(
    `INSERT INTO email_delivery_events (event_id, event_type, recipient, received_at, payload)
     VALUES (?, 'email.delivered', ?, ?, '{}')`,
    [`evt-other-${userId}`, otherEmail, stamp]
  );
  await run(
    'INSERT INTO email_suppressions (email, reason, created_at) VALUES (?, ?, ?)',
    [email, 'bounced', stamp]
  );
  await run(
    'INSERT INTO email_suppressions (email, reason, created_at) VALUES (?, ?, ?)',
    [otherEmail, 'bounced', stamp]
  );
  const limitKeys = [
    `email:${sha(email)}`,
    `signin:password:email:${sha(email)}`,
    `signin:two_factor:account:${sha(userId)}`,
    `signin:password:ip:${sha(`203.0.113.9:${userId}`)}`,
    `email:${sha(otherEmail)}`,
  ];
  for (const key of limitKeys) {
    if (key.startsWith('email:')) {
      await run(
        `INSERT INTO account_email_limits (key, window_started_at, window_count, last_request_at)
         VALUES (?, ?, 1, ?)`,
        [key, now, now]
      );
    } else {
      await run(
        `INSERT INTO login_rate_limits (key, window_started_at, window_count, last_request_at)
         VALUES (?, ?, 1, ?)`,
        [key, now, now]
      );
    }
  }
  await createPasswordResetToken(email);
}

test('solo account deletion cancels Stripe billing, deletes the customer and removes workspace data', async () => {
  const owner = await createUser('solo-delete');
  const other = await createUser('solo-bystander');
  await seedStripeBilling(owner.user.workspaceId, {
    subscription: 'sub_solo_delete',
    customer: 'cus_solo_delete',
  });
  await seedWorkspaceContent(owner.user.workspaceId, owner.user.id, 'proj-solo-delete');
  await recordAudit(
    owner.user.workspaceId,
    owner.user.id,
    'account.created',
    `Signed up as ${owner.user.email}`
  );
  await seedPersonalEmailAndLimits(owner.user.id, owner.user.email, other.user.email);

  let responseStatus = 0;
  let responseBody: Record<string, unknown> = {};
  let setCookie = '';
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/subscriptions/sub_solo_delete')) {
        return jsonResponse({ id: 'sub_solo_delete', object: 'subscription', status: 'active' });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/subscriptions/sub_solo_delete')) {
        return jsonResponse({ id: 'sub_solo_delete', object: 'subscription', status: 'canceled' });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/customers/cus_solo_delete')) {
        return jsonResponse({ id: 'cus_solo_delete', object: 'customer', deleted: true });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.11'
        )
      );
      responseStatus = response.status;
      responseBody = (await response.json()) as Record<string, unknown>;
      setCookie = response.headers.get('set-cookie') ?? '';
    }
  );

  assert.equal(responseStatus, 200);
  assert.equal(responseBody.ok, true);
  assert.equal(responseBody.canceledSubscriptions, 1);
  assert.equal(responseBody.deletedCustomers, 1);
  assert.equal(responseBody.deletedWorkspaces, 1);
  assert.match(setCookie, /fp_session=;/);
  assert.match(setCookie, /Max-Age=0/i);
  assert.deepEqual(
    calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
    [
      'GET /v1/subscriptions/sub_solo_delete',
      'DELETE /v1/subscriptions/sub_solo_delete',
      'DELETE /v1/customers/cus_solo_delete',
    ]
  );
  assert.equal(calls[0]?.headers.authorization, `Bearer ${STRIPE_SECRET}`);

  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 0);
  assert.equal(await countRows('workspaces', 'id = ?', [owner.user.workspaceId]), 0);
  assert.equal(await countRows('memberships', 'user_id = ?', [owner.user.id]), 0);
  assert.equal(await countRows('sessions', 'user_id = ?', [owner.user.id]), 0);
  assert.equal(
    await countRows('password_reset_tokens', 'user_id = ?', [owner.user.id]),
    0
  );
  for (const table of [
    'projects',
    'agents',
    'settings',
    'preview_checks',
    'checkpoint_snapshots',
    'project_review_links',
    'github_connections',
    'github_repo_links',
    'audit_log',
    'workspace_billing',
    'workspace_credits',
    'credit_purchases',
  ]) {
    assert.equal(
      await countRows(table, 'workspace_id = ?', [owner.user.workspaceId]),
      0,
      `${table} rows for the deleted workspace are gone`
    );
  }
  assert.equal(
    await countRows('project_review_comments', 'link_id = ?', [
      `crl-${owner.user.workspaceId}`,
    ]),
    0,
    'review comments for the deleted workspace are gone'
  );
  assert.equal(await countRows('credit_pack_disputes'), 0);
  assert.equal(
    await countRows('email_delivery_events', 'recipient = ?', [owner.user.email]),
    0
  );
  assert.equal(
    await countRows('email_delivery_events', 'recipient = ?', [other.user.email]),
    1,
    'another account email delivery row is kept'
  );
  assert.equal(await countRows('email_suppressions', 'email = ?', [owner.user.email]), 0);
  assert.equal(await countRows('email_suppressions', 'email = ?', [other.user.email]), 1);
  assert.equal(
    await countRows('account_email_limits', 'key = ?', [`email:${sha(owner.user.email)}`]),
    0
  );
  assert.equal(
    await countRows('login_rate_limits', 'key = ?', [
      `signin:password:email:${sha(owner.user.email)}`,
    ]),
    0
  );
  assert.equal(
    await countRows('login_rate_limits', 'key = ?', [
      `signin:two_factor:account:${sha(owner.user.id)}`,
    ]),
    0
  );
  assert.equal(
    await countRows('login_rate_limits', 'key = ?', [
      `signin:password:ip:${sha(`203.0.113.9:${owner.user.id}`)}`,
    ]),
    1,
    'an IP rate-limit key expires on its own'
  );
  assert.equal(
    await countRows('account_email_limits', 'key = ?', [`email:${sha(other.user.email)}`]),
    1
  );

  // The session is gone, so the same cookie cannot delete or read again.
  const replay = await deleteAccountRoute(
    deletionRequest({ password: PASSWORD, confirm: 'DELETE' }, owner.cookie, '198.51.100.12')
  );
  assert.equal(replay.status, 401);
});

test('shared workspace keeps data, transfers ownership, anonymizes audit and cancels sole-owner billing', async () => {
  const owner = await createUser('shared-owner-delete');
  const member = await createUser('shared-member-stays');
  const workspaceId = owner.user.workspaceId;
  await addMember(workspaceId, member.user.id, 'member');
  await seedStripeBilling(workspaceId, {
    subscription: 'sub_shared_delete',
    customer: 'cus_shared_delete',
  });
  await seedWorkspaceContent(workspaceId, owner.user.id, 'proj-shared-delete');
  await recordAudit(workspaceId, member.user.id, 'team.saved', 'Member kept working');
  await recordAudit(
    member.user.workspaceId,
    member.user.id,
    'team.invite_created',
    `Invited ${owner.user.email} as viewer`
  );
  const inviteFromOwner = await createTeamInvite({
    workspaceId,
    invitedBy: owner.user.id,
    email: 'outsider@example.test',
    role: 'viewer',
  });
  const inviteToOwner = await createTeamInvite({
    workspaceId: member.user.workspaceId,
    invitedBy: member.user.id,
    email: owner.user.email,
    role: 'viewer',
  });
  assert.ok(inviteFromOwner.invite.id && inviteToOwner.invite.id);
  await seedPersonalEmailAndLimits(owner.user.id, owner.user.email, member.user.email);

  let responseStatus = 0;
  let responseBody: Record<string, unknown> = {};
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/subscriptions/sub_shared_delete')) {
        return jsonResponse({ id: 'sub_shared_delete', object: 'subscription', status: 'active' });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/subscriptions/sub_shared_delete')) {
        return jsonResponse({
          id: 'sub_shared_delete',
          object: 'subscription',
          status: 'canceled',
        });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/customers/cus_shared_delete')) {
        return jsonResponse({ id: 'cus_shared_delete', object: 'customer', deleted: true });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.21'
        )
      );
      responseStatus = response.status;
      responseBody = (await response.json()) as Record<string, unknown>;
    }
  );

  assert.equal(responseStatus, 200);
  assert.equal(responseBody.deletedWorkspaces, 0);
  assert.equal(responseBody.transferredWorkspaces, 1);
  assert.equal(calls.length, 3);

  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 0);
  assert.equal(await countRows('users', 'id = ?', [member.user.id]), 1);
  assert.equal(await countRows('workspaces', 'id = ?', [workspaceId]), 1);
  assert.equal(
    await countRows('memberships', 'workspace_id = ? AND user_id = ?', [workspaceId, owner.user.id]),
    0
  );
  const ownerRows = await all<{ role: string }>(
    'SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?',
    [workspaceId, member.user.id]
  );
  assert.equal(ownerRows[0]?.role, 'owner', 'the remaining member becomes owner');

  const billingRows = await all<{
    plan: string;
    status: string;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    stripe_livemode: number | null;
  }>(
    `SELECT plan, status, stripe_customer_id, stripe_subscription_id, stripe_livemode
       FROM workspace_billing WHERE workspace_id = ?`,
    [workspaceId]
  );
  assert.equal(billingRows[0]?.plan, 'free');
  assert.equal(billingRows[0]?.status, 'canceled');
  assert.equal(billingRows[0]?.stripe_customer_id, null);
  assert.equal(billingRows[0]?.stripe_subscription_id, null);
  assert.equal(billingRows[0]?.stripe_livemode, null);

  const creditRows = await all<{ plan_credits: number; pack_credits: number }>(
    'SELECT plan_credits, pack_credits FROM workspace_credits WHERE workspace_id = ?',
    [workspaceId]
  );
  assert.equal(creditRows[0]?.plan_credits, 0, 'monthly plan credits end with the plan');
  assert.equal(creditRows[0]?.pack_credits, 5, 'pack credits stay with the shared workspace');
  assert.equal(
    await countRows('credit_purchases', 'workspace_id = ?', [workspaceId]),
    1,
    'purchase records for refunds stay with the shared workspace'
  );
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [workspaceId]),
    1,
    'workspace content stays for remaining members'
  );
  assert.equal(
    await countRows('github_connections', 'workspace_id = ?', [workspaceId]),
    0,
    'the deleted user GitHub connection is removed'
  );
  const repoLinks = await all<{ linked_by: string }>(
    'SELECT linked_by FROM github_repo_links WHERE workspace_id = ?',
    [workspaceId]
  );
  assert.equal(repoLinks[0]?.linked_by, 'deleted-account');
  const reviewLinks = await all<{ created_by: string }>(
    'SELECT created_by FROM project_review_links WHERE workspace_id = ?',
    [workspaceId]
  );
  assert.equal(reviewLinks[0]?.created_by, 'deleted-account');

  const auditRows = await all<{ user_id: string; detail: string }>(
    'SELECT user_id, detail FROM audit_log WHERE workspace_id = ? ORDER BY id ASC',
    [workspaceId]
  );
  assert.equal(auditRows.length, 2);
  assert.equal(auditRows[0]?.user_id, 'deleted-account');
  assert.doesNotMatch(auditRows[0]?.detail ?? '', new RegExp(owner.user.email, 'i'));
  assert.match(auditRows[0]?.detail ?? '', /\[deleted\]/);
  assert.equal(auditRows[1]?.user_id, member.user.id);
  assert.equal(auditRows[1]?.detail, 'Member kept working');
  assert.equal(
    await countRows('audit_log', 'detail LIKE ?', [`%${owner.user.email}%`]),
    0,
    'no remaining audit row contains the deleted email'
  );

  const invites = await all<{ id: string; workspace_id: string; email: string; invited_by: string }>(
    'SELECT id, workspace_id, email, invited_by FROM team_invites'
  );
  assert.equal(invites.length, 1);
  assert.equal(invites[0]?.id, inviteFromOwner.invite.id);
  assert.equal(invites[0]?.invited_by, 'deleted-account');
  assert.equal(
    invites.some((invite) => invite.id === inviteToOwner.invite.id),
    false,
    'an invite addressed to the deleted email is removed'
  );

  assert.equal(await countRows('email_delivery_events', 'recipient = ?', [owner.user.email]), 0);
  assert.equal(await countRows('email_delivery_events', 'recipient = ?', [member.user.email]), 1);
  const memberInviteAudit = await all<{ detail: string }>(
    "SELECT detail FROM audit_log WHERE workspace_id = ? AND action = 'team.invite_created'",
    [member.user.workspaceId]
  );
  assert.equal(memberInviteAudit[0]?.detail, 'Invited [deleted] as viewer');
});

test('deleting a non-owner member leaves another owner billing untouched and makes no Stripe calls', async () => {
  const owner = await createUser('member-stays-owner');
  const member = await createUser('member-leaves');
  await addMember(owner.user.workspaceId, member.user.id, 'member');
  await seedStripeBilling(owner.user.workspaceId, {
    subscription: 'sub_keep_active',
    customer: 'cus_keep_active',
  });
  await seedWorkspaceContent(owner.user.workspaceId, owner.user.id, 'proj-keep-active');

  let responseStatus = 0;
  const calls = await withStripeFetch(
    (call) => {
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          member.cookie,
          '198.51.100.31'
        )
      );
      responseStatus = response.status;
    }
  );

  assert.equal(responseStatus, 200);
  assert.equal(calls.length, 0, 'a non-owner deletion does not touch Stripe');
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 1);
  assert.equal(await countRows('users', 'id = ?', [member.user.id]), 0);
  assert.equal(
    await countRows('memberships', 'workspace_id = ? AND user_id = ?', [
      owner.user.workspaceId,
      member.user.id,
    ]),
    0
  );
  const billing = await all<{ plan: string; status: string; stripe_subscription_id: string | null }>(
    'SELECT plan, status, stripe_subscription_id FROM workspace_billing WHERE workspace_id = ?',
    [owner.user.workspaceId]
  );
  assert.equal(billing[0]?.plan, 'plus');
  assert.equal(billing[0]?.status, 'active');
  assert.equal(billing[0]?.stripe_subscription_id, 'sub_keep_active');
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [owner.user.workspaceId]),
    1
  );
});

test('wrong confirmation or password changes nothing and makes no Stripe calls', async () => {
  const owner = await createUser('bad-confirm');
  await seedStripeBilling(owner.user.workspaceId, {
    subscription: 'sub_never_stop',
    customer: 'cus_never_stop',
  });
  await seedWorkspaceContent(owner.user.workspaceId, owner.user.id, 'proj-bad-confirm');

  let confirmStatus = 0;
  let confirmCode = '';
  let passwordStatus = 0;
  let passwordCode = '';
  const calls = await withStripeFetch(
    (call) => {
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const wrongConfirm = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'delete' },
          owner.cookie,
          '198.51.100.41'
        )
      );
      confirmStatus = wrongConfirm.status;
      confirmCode = String(((await wrongConfirm.json()) as { code?: string }).code ?? '');

      const wrongPassword = await deleteAccountRoute(
        deletionRequest(
          { password: 'not the password', confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.42'
        )
      );
      passwordStatus = wrongPassword.status;
      passwordCode = String(((await wrongPassword.json()) as { code?: string }).code ?? '');
    }
  );

  assert.equal(calls.length, 0);
  assert.equal(confirmStatus, 400);
  assert.equal(confirmCode, 'confirmation_required');
  assert.equal(passwordStatus, 400);
  assert.equal(passwordCode, 'invalid_password');
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 1);
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [owner.user.workspaceId]),
    1
  );
  assert.equal(
    await countRows('workspace_billing', 'workspace_id = ?', [owner.user.workspaceId]),
    1
  );
});

test('an active subscription with an unknown Stripe mode blocks deletion', async () => {
  const owner = await createUser('legacy-mode');
  await seedStripeBilling(owner.user.workspaceId, {
    subscription: 'sub_legacy_mode',
    customer: 'cus_legacy_mode',
  });
  await run('UPDATE workspace_billing SET stripe_livemode = NULL WHERE workspace_id = ?', [
    owner.user.workspaceId,
  ]);

  let status = 0;
  let code = '';
  const calls = await withStripeFetch(
    (call) => {
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.61'
        )
      );
      status = response.status;
      code = String(((await response.json()) as { code?: string }).code ?? '');
    }
  );

  assert.equal(status, 503);
  assert.equal(code, 'billing_unavailable');
  assert.equal(calls.length, 0, 'an unknown mode is never sent to a Stripe key');
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 1);
  assert.equal(
    await countRows('workspace_billing', 'workspace_id = ?', [owner.user.workspaceId]),
    1
  );
});

test('a co-owner deletion keeps the workspace and active billing for the other owner', async () => {
  const owner = await createUser('coowner-leaves');
  const coowner = await createUser('coowner-stays');
  await addMember(owner.user.workspaceId, coowner.user.id, 'owner');
  await seedStripeBilling(owner.user.workspaceId, {
    subscription: 'sub_coowner_stays',
    customer: 'cus_coowner_stays',
  });
  await seedWorkspaceContent(owner.user.workspaceId, owner.user.id, 'proj-coowner-stays');

  let status = 0;
  const calls = await withStripeFetch(
    (call) => {
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.71'
        )
      );
      status = response.status;
    }
  );

  assert.equal(status, 200);
  assert.equal(calls.length, 0, 'another owner keeps paying for the workspace');
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 0);
  assert.equal(await countRows('workspaces', 'id = ?', [owner.user.workspaceId]), 1);
  const roles = await all<{ role: string }>(
    'SELECT role FROM memberships WHERE workspace_id = ?',
    [owner.user.workspaceId]
  );
  assert.deepEqual(roles.map((row) => row.role), ['owner']);
  const billing = await all<{ plan: string; status: string; stripe_subscription_id: string | null }>(
    'SELECT plan, status, stripe_subscription_id FROM workspace_billing WHERE workspace_id = ?',
    [owner.user.workspaceId]
  );
  assert.equal(billing[0]?.plan, 'plus');
  assert.equal(billing[0]?.status, 'active');
  assert.equal(billing[0]?.stripe_subscription_id, 'sub_coowner_stays');
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [owner.user.workspaceId]),
    1
  );
});

test('deleting an account revokes stored GitHub tokens after removing local rows', async () => {
  const owner = await createUser('github-revoke-delete');
  const now = new Date().toISOString();
  await run(
    `INSERT INTO github_connections
       (workspace_id, user_id, github_user_id, github_login, token_encrypted, scopes,
        connected_at, updated_at)
     VALUES (?, ?, 'gh-77', 'octocat', ?, 'repo', ?, ?)`,
    [
      owner.user.workspaceId,
      owner.user.id,
      encryptGithubSecret('gho_delete_me', 'github-oauth-client-secret:client-secret'),
      now,
      now,
    ]
  );

  process.env.GITHUB_OAUTH_CLIENT_ID = 'client-id';
  process.env.GITHUB_OAUTH_CLIENT_SECRET = 'client-secret';
  delete process.env.FORGEPILOT_TOKEN_KEY;
  let status = 0;
  let calls: StripeCall[] = [];
  try {
    calls = await withStripeFetch(
      (call) => {
        if (call.method === 'DELETE' && call.url.endsWith('/applications/client-id/token')) {
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
      async () => {
        const response = await deleteAccountRoute(
          deletionRequest(
            { password: PASSWORD, confirm: 'DELETE' },
            owner.cookie,
            '198.51.100.81'
          )
        );
        status = response.status;
      }
    );
  } finally {
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
  }

  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'DELETE');
  assert.match(calls[0]?.url ?? '', /\/applications\/client-id\/token$/);
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 0);
  assert.equal(
    await countRows('github_connections', 'user_id = ?', [owner.user.id]),
    0
  );
});

test('a Stripe cancellation failure aborts deletion and a retry can finish', async () => {
  const owner = await createUser('retry-delete');
  await seedStripeBilling(owner.user.workspaceId, {
    subscription: 'sub_retry_delete',
    customer: 'cus_retry_delete',
  });
  await seedWorkspaceContent(owner.user.workspaceId, owner.user.id, 'proj-retry-delete');

  let failedStatus = 0;
  let failedCode = '';
  await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/subscriptions/sub_retry_delete')) {
        return jsonResponse({ id: 'sub_retry_delete', object: 'subscription', status: 'active' });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/subscriptions/sub_retry_delete')) {
        return jsonResponse({ error: { message: 'Stripe is temporarily down.' } }, 500);
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.51'
        )
      );
      failedStatus = response.status;
      failedCode = String(((await response.json()) as { code?: string }).code ?? '');
    }
  );

  assert.equal(failedStatus, 502);
  assert.equal(failedCode, 'billing_cancel_failed');
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 1, 'the account still exists');
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [owner.user.workspaceId]),
    1,
    'workspace data was not deleted'
  );
  assert.equal(
    await countRows('workspace_billing', 'workspace_id = ?', [owner.user.workspaceId]),
    1,
    'the billing record remains so a retry can find it'
  );

  let retryStatus = 0;
  const calls = await withStripeFetch(
    (call) => {
      if (call.method === 'GET' && call.url.endsWith('/subscriptions/sub_retry_delete')) {
        return jsonResponse({ id: 'sub_retry_delete', object: 'subscription', status: 'active' });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/subscriptions/sub_retry_delete')) {
        return jsonResponse({ id: 'sub_retry_delete', object: 'subscription', status: 'canceled' });
      }
      if (call.method === 'DELETE' && call.url.endsWith('/customers/cus_retry_delete')) {
        return jsonResponse({ id: 'cus_retry_delete', object: 'customer', deleted: true });
      }
      throw new Error(`unexpected Stripe call ${call.method} ${call.url}`);
    },
    async () => {
      const response = await deleteAccountRoute(
        deletionRequest(
          { password: PASSWORD, confirm: 'DELETE' },
          owner.cookie,
          '198.51.100.52'
        )
      );
      retryStatus = response.status;
    }
  );

  assert.equal(retryStatus, 200);
  assert.equal(calls.length, 3);
  assert.equal(await countRows('users', 'id = ?', [owner.user.id]), 0);
  assert.equal(
    await countRows('projects', 'workspace_id = ?', [owner.user.workspaceId]),
    0
  );
});
