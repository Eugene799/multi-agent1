import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdminBillingRow,
  AdminCreditPurchaseRow,
  AdminDisputeRow,
  AdminOverview,
} from './admin-overview';
import type { BillingConfig } from './billing';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
delete process.env.FORGEPILOT_ADMIN_EMAILS;

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { summarizeRevenue } = await import('./admin-overview');
const { PLANS, CREDIT_PACKS } = await import('./plans');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { GET: adminOverviewRoute } = await import('@/app/api/admin/overview/route');

let dbDir = '';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-admin-overview-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const LIVE_CONFIG: Pick<BillingConfig, 'secretKey'> = { secretKey: 'sk_live_admin_test' };
const TEST_CONFIG: Pick<BillingConfig, 'secretKey'> = { secretKey: 'sk_test_admin_test' };

const billingRows: AdminBillingRow[] = [
  { workspace_id: 'ws_pro', plan: 'pro', status: 'active', stripe_livemode: 1 },
  { workspace_id: 'ws_basic', plan: 'basic', status: 'active', stripe_livemode: true },
  { workspace_id: 'ws_starter', plan: 'starter', status: 'active', stripe_livemode: 1 },
  { workspace_id: 'ws_canceled', plan: 'plus', status: 'canceled', stripe_livemode: 1 },
  { workspace_id: 'ws_test_plus', plan: 'plus', status: 'active', stripe_livemode: 0 },
];

const purchases: AdminCreditPurchaseRow[] = [
  {
    session_id: 'cs_live_1',
    workspace_id: 'ws_pro',
    pack_id: 'credits_150',
    credits: 150,
    stripe_livemode: 1,
    created_at: '2026-12-01T10:00:00.000Z',
    amount_paid_cents: 15000,
    refunded_amount: 5000,
    revoked_credits: 20,
  },
  {
    session_id: 'cs_live_2',
    workspace_id: 'ws_basic',
    pack_id: 'credits_10',
    credits: '10',
    stripe_livemode: true,
    created_at: '2026-12-10T10:00:00.000Z',
    amount_paid_cents: null,
    refunded_amount: null,
    revoked_credits: null,
  },
  {
    session_id: 'cs_live_3',
    workspace_id: 'ws_starter',
    pack_id: 'credits_50',
    credits: 50,
    stripe_livemode: 1,
    created_at: '2026-11-20T10:00:00.000Z',
    amount_paid_cents: 5000,
    refunded_amount: 0,
    revoked_credits: 0,
  },
  {
    session_id: 'cs_test_1',
    workspace_id: 'ws_test_plus',
    pack_id: 'credits_150',
    credits: 150,
    stripe_livemode: 0,
    created_at: '2026-12-11T10:00:00.000Z',
    amount_paid_cents: 15000,
    refunded_amount: 0,
    revoked_credits: 0,
  },
];

const disputes: AdminDisputeRow[] = [
  { dispute_id: 'dp_live_open', session_id: 'cs_live_1', amount: 5000, held: 1, closed: 0 },
  { dispute_id: 'dp_live_closed', session_id: 'cs_live_2', amount: 1000, held: 1, closed: 1 },
  { dispute_id: 'dp_test_open', session_id: 'cs_test_1', amount: 15000, held: 1, closed: 0 },
  { dispute_id: 'dp_unknown', session_id: 'cs_missing', amount: 999, held: 1, closed: 0 },
];

test('live revenue counts active live subscriptions, net credit sales and open disputes only', () => {
  const summary = summarizeRevenue({
    billingRows,
    purchases,
    disputes,
    config: LIVE_CONFIG,
    workspaceNames: new Map([['ws_basic', 'Studio']]),
  });

  const proCents = PLANS.pro.priceMonthlyUsd * 100;
  const basicCents = PLANS.basic.priceMonthlyUsd * 100;
  const starterCents = PLANS.starter.priceMonthlyUsd * 100;
  const expectedMrr = proCents + basicCents + starterCents;

  assert.equal(summary.stripeMode, 'live');
  assert.equal(summary.payingWorkspaces, 3);
  assert.equal(summary.mrrCents, expectedMrr);
  assert.equal(summary.arrCents, expectedMrr * 12);
  assert.deepEqual(
    summary.planBreakdown.map((row) => [row.plan, row.workspaces, row.mrrCents]),
    [
      ['basic', 1, basicCents],
      ['plus', 0, 0],
      ['starter', 1, starterCents],
      ['pro', 1, proCents],
    ]
  );
  assert.deepEqual(summary.subscriptionStatus, [{ status: 'active', count: 3 }]);

  const expectedGross = 15000 + CREDIT_PACKS.credits_10.priceUsd * 100 + 5000;
  assert.equal(summary.creditSales.purchases, 3);
  assert.equal(summary.creditSales.grossCents, expectedGross);
  assert.equal(summary.creditSales.refundedCents, 5000);
  assert.equal(summary.creditSales.netCents, expectedGross - 5000);
  assert.equal(summary.creditSales.refundedPurchases, 1);
  assert.equal(summary.creditSales.creditsSold, 210);
  assert.equal(summary.creditSales.revokedCredits, 20);
  assert.equal(summary.creditSales.openDisputes, 1);
  assert.equal(summary.creditSales.openDisputeAmountCents, 5000);
  assert.equal(summary.mrrPlusNetCreditSalesCents, expectedMrr + expectedGross - 5000);

  assert.deepEqual(
    summary.recentPurchases.map((row) => row.sessionId),
    ['cs_live_2', 'cs_live_1', 'cs_live_3']
  );
  assert.equal(summary.recentPurchases[0].workspaceName, 'Studio');
  assert.equal(summary.recentPurchases[0].packName, CREDIT_PACKS.credits_10.name);
  assert.equal(summary.recentPurchases[0].amountCents, CREDIT_PACKS.credits_10.priceUsd * 100);
  assert.equal(summary.recentPurchases[0].mode, 'live');
});

test('test-mode revenue never mixes live rows and unconfigured billing reports zero', () => {
  const testSummary = summarizeRevenue({
    billingRows,
    purchases,
    disputes,
    config: TEST_CONFIG,
  });
  assert.equal(testSummary.stripeMode, 'test');
  assert.equal(testSummary.payingWorkspaces, 1);
  assert.equal(testSummary.mrrCents, PLANS.plus.priceMonthlyUsd * 100);
  assert.equal(testSummary.creditSales.purchases, 1);
  assert.equal(testSummary.creditSales.grossCents, 15000);
  assert.equal(testSummary.creditSales.netCents, 15000);
  assert.equal(testSummary.creditSales.openDisputes, 1);
  assert.equal(testSummary.creditSales.openDisputeAmountCents, 15000);
  assert.deepEqual(
    testSummary.recentPurchases.map((row) => [row.sessionId, row.mode]),
    [['cs_test_1', 'test']]
  );

  const unconfigured = summarizeRevenue({
    billingRows,
    purchases,
    disputes,
    config: { secretKey: undefined },
  });
  assert.equal(unconfigured.stripeMode, 'unconfigured');
  assert.equal(unconfigured.mrrCents, 0);
  assert.equal(unconfigured.payingWorkspaces, 0);
  assert.equal(unconfigured.creditSales.purchases, 0);
  assert.equal(unconfigured.creditSales.grossCents, 0);
  assert.equal(unconfigured.creditSales.openDisputes, 0);
  assert.deepEqual(unconfigured.recentPurchases, []);
});

test('GET /api/admin/overview serves the platform owner and refuses other accounts', async () => {
  const owner = await createAccount({
    email: 'eugenemcmillian26@gmail.com',
    password: 'correct-horse-battery-staple',
    name: 'Platform Owner',
  });
  const member = await createAccount({
    email: 'admin-dashboard-member@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Member Account',
  });
  const ownerCookie = `${sessionCookieName()}=${await createSession(owner.id)}`;
  const memberCookie = `${sessionCookieName()}=${await createSession(member.id)}`;

  const anonymous = await adminOverviewRoute(
    new Request('http://localhost/api/admin/overview')
  );
  assert.equal(anonymous.status, 401);

  const forbidden = await adminOverviewRoute(
    new Request('http://localhost/api/admin/overview', {
      headers: { cookie: memberCookie },
    })
  );
  assert.equal(forbidden.status, 403);
  const forbiddenBody = (await forbidden.json()) as { code?: string };
  assert.equal(forbiddenBody.code, 'forbidden');

  const response = await adminOverviewRoute(
    new Request('http://localhost/api/admin/overview', {
      headers: { cookie: ownerCookie },
    })
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const overview = (await response.json()) as AdminOverview;
  assert.equal(overview.adminEmail, 'eugenemcmillian26@gmail.com');
  assert.equal(overview.users.total, 2);
  assert.equal(
    overview.users.recent.some((user) => user.email === 'eugenemcmillian26@gmail.com'),
    true
  );
  assert.equal(overview.workspaces.total >= 2, true);
  assert.equal(
    overview.audit.some((entry) => entry.action === 'account.created'),
    true
  );
  assert.equal(
    overview.config.adminEmails.includes('eugenemcmillian26@gmail.com'),
    true
  );
  assert.equal(typeof overview.revenue.mrrCents, 'number');
  assert.equal(typeof overview.releases.total, 'number');
  assert.equal(typeof overview.domains.total, 'number');
  assert.equal(JSON.stringify(overview).includes('sk_live_'), false);
  assert.equal(JSON.stringify(overview).includes('sk_test_'), false);
});
