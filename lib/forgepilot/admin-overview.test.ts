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
const { POST: freeFoundingClaimRoute } = await import('@/app/api/admin/founding/claims/route');
const { reserveFoundingClaim, completeFoundingClaim, listFoundingClaims } = await import(
  './founding-claims'
);
const { FOUNDING_APPS } = await import('./founding-hundred');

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

test('admin overview lists Founding 100 claims and lets an operator free a building claim', async () => {
  const adminEmail = 'founding-admin@example.com';
  const previousAdminEmails = process.env.FORGEPILOT_ADMIN_EMAILS;
  process.env.FORGEPILOT_ADMIN_EMAILS = adminEmail;
  try {
    const admin = await createAccount({
      email: adminEmail,
      password: 'correct-horse-battery-staple',
      name: 'Founding Operator',
    });
    const builder = await createAccount({
      email: 'founding-builder@example.com',
      password: 'correct-horse-battery-staple',
      name: 'Building Subscriber',
    });
    const delivered = await createAccount({
      email: 'founding-delivered@example.com',
      password: 'correct-horse-battery-staple',
      name: 'Delivered Subscriber',
    });
    const adminCookie = `${sessionCookieName()}=${await createSession(admin.id)}`;
    const builderCookie = `${sessionCookieName()}=${await createSession(builder.id)}`;

    const buildingApp = FOUNDING_APPS[0];
    const readyApp = FOUNDING_APPS[1];
    const reserved = await reserveFoundingClaim({
      userId: builder.id,
      workspaceId: builder.workspaceId,
      appId: buildingApp.id,
      limit: 100,
    });
    assert.equal(reserved.ok, true, 'the first claimant reserves a building slot');
    if (!reserved.ok) return;
    const readyReserved = await reserveFoundingClaim({
      userId: delivered.id,
      workspaceId: delivered.workspaceId,
      appId: readyApp.id,
      limit: 100,
    });
    assert.equal(readyReserved.ok, true, 'the second claimant reserves a building slot');
    if (!readyReserved.ok) return;
    assert.equal(await completeFoundingClaim(delivered.id, 'proj-founding-ready'), true);

    const readOverview = async (): Promise<AdminOverview> => {
      const response = await adminOverviewRoute(
        new Request('http://localhost/api/admin/overview', { headers: { cookie: adminCookie } })
      );
      assert.equal(response.status, 200);
      return (await response.json()) as AdminOverview;
    };

    const overview = await readOverview();
    assert.equal(overview.founding.limit, 100);
    assert.equal(overview.founding.claimed, 2);
    assert.equal(overview.founding.remaining, 98);
    assert.equal(overview.founding.building, 1);
    assert.equal(overview.founding.ready, 1);
    assert.deepEqual(
      overview.founding.claims.map((claim) => ({
        slot: claim.slot,
        appId: claim.appId,
        appName: claim.appName,
        userId: claim.userId,
        workspaceId: claim.workspaceId,
        workspaceName: claim.workspaceName,
        status: claim.status,
      })),
      [
        {
          slot: reserved.claim.slot,
          appId: buildingApp.id,
          appName: buildingApp.name,
          userId: builder.id,
          workspaceId: builder.workspaceId,
          workspaceName: builder.workspaceName,
          status: 'building',
        },
        {
          slot: readyReserved.claim.slot,
          appId: readyApp.id,
          appName: readyApp.name,
          userId: delivered.id,
          workspaceId: delivered.workspaceId,
          workspaceName: delivered.workspaceName,
          status: 'ready',
        },
      ]
    );
    const listedBuilding = overview.founding.claims[0];
    const listedReady = overview.founding.claims[1];
    assert.ok(Number.isFinite(Date.parse(listedBuilding.claimedAt)));
    assert.equal(listedBuilding.completedAt, null);
    assert.ok(listedReady.completedAt && Number.isFinite(Date.parse(listedReady.completedAt)));

    const freeRequest = (body: unknown, cookie?: string): Request =>
      new Request('http://localhost/api/admin/founding/claims', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });

    const anonymous = await freeFoundingClaimRoute(freeRequest({ slot: reserved.claim.slot }));
    assert.equal(anonymous.status, 401);
    const forbidden = await freeFoundingClaimRoute(
      freeRequest({ slot: reserved.claim.slot }, builderCookie)
    );
    assert.equal(forbidden.status, 403);
    assert.equal(((await forbidden.json()) as { code?: string }).code, 'forbidden');

    const badJson = await freeFoundingClaimRoute(
      new Request('http://localhost/api/admin/founding/claims', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: '{',
      })
    );
    assert.equal(badJson.status, 400);
    assert.equal(((await badJson.json()) as { code?: string }).code, 'invalid_json');
    const badSlot = await freeFoundingClaimRoute(
      freeRequest(
        { slot: 0, userId: builder.id, claimedAt: reserved.claim.claimedAt },
        adminCookie
      )
    );
    assert.equal(badSlot.status, 400);
    assert.equal(((await badSlot.json()) as { code?: string }).code, 'invalid_slot');
    const missingIdentity = await freeFoundingClaimRoute(
      freeRequest({ slot: reserved.claim.slot }, adminCookie)
    );
    assert.equal(missingIdentity.status, 400);
    assert.equal(((await missingIdentity.json()) as { code?: string }).code, 'invalid_claim');
    const missing = await freeFoundingClaimRoute(
      freeRequest({ slot: 99, userId: builder.id, claimedAt: reserved.claim.claimedAt }, adminCookie)
    );
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code?: string }).code, 'claim_not_found');
    const readyFree = await freeFoundingClaimRoute(
      freeRequest(
        {
          slot: readyReserved.claim.slot,
          userId: delivered.id,
          claimedAt: readyReserved.claim.claimedAt,
        },
        adminCookie
      )
    );
    assert.equal(readyFree.status, 409);
    assert.equal(((await readyFree.json()) as { code?: string }).code, 'claim_not_building');
    assert.equal(
      (await listFoundingClaims()).some(
        (claim) => claim.slot === readyReserved.claim.slot && claim.status === 'ready'
      ),
      true,
      'a ready claim is never removed'
    );

    // The building claim was just made, so freeing it now succeeds before the
    // 15-minute stale-claim expiry would release it.
    const freed = await freeFoundingClaimRoute(
      freeRequest(
        {
          slot: reserved.claim.slot,
          userId: builder.id,
          claimedAt: reserved.claim.claimedAt,
        },
        adminCookie
      )
    );
    assert.equal(freed.status, 200);
    assert.equal(freed.headers.get('cache-control'), 'no-store');
    const freedBody = (await freed.json()) as {
      ok?: boolean;
      freed?: { slot?: number; appId?: string; appName?: string; workspaceId?: string };
    };
    assert.equal(freedBody.ok, true);
    assert.equal(freedBody.freed?.slot, reserved.claim.slot);
    assert.equal(freedBody.freed?.appId, buildingApp.id);
    assert.equal(freedBody.freed?.appName, buildingApp.name);
    assert.equal(freedBody.freed?.workspaceId, builder.workspaceId);
    const remainingClaims = await listFoundingClaims();
    assert.equal(remainingClaims.some((claim) => claim.slot === reserved.claim.slot), false);
    assert.equal(remainingClaims.length, 1);

    const freedAgain = await freeFoundingClaimRoute(
      freeRequest(
        {
          slot: reserved.claim.slot,
          userId: builder.id,
          claimedAt: reserved.claim.claimedAt,
        },
        adminCookie
      )
    );
    assert.equal(freedAgain.status, 404);
    assert.equal(((await freedAgain.json()) as { code?: string }).code, 'claim_not_found');

    const overviewAfter = await readOverview();
    assert.equal(overviewAfter.founding.claimed, 1);
    assert.equal(overviewAfter.founding.remaining, 99);
    assert.equal(overviewAfter.founding.building, 0);
    assert.equal(overviewAfter.founding.ready, 1);
    assert.deepEqual(
      overviewAfter.founding.claims.map((claim) => claim.slot),
      [readyReserved.claim.slot]
    );
    const freedAudit = overviewAfter.audit.find(
      (entry) => entry.action === 'admin.founding_claim_freed'
    );
    assert.ok(freedAudit, 'freeing a building claim is audited');
    assert.match(freedAudit.detail, new RegExp(`Founding 100 slot ${reserved.claim.slot}`));
    assert.match(freedAudit.detail, new RegExp(buildingApp.name));
    assert.equal(freedAudit.userEmail, builder.email);
    assert.equal(freedAudit.workspaceName, builder.workspaceName);

    // The freed app and slot can be claimed again at once. A stale free request
    // from the operator's old view must not remove the newer claim in that slot.
    const reclaimer = await createAccount({
      email: 'founding-reclaimer@example.com',
      password: 'correct-horse-battery-staple',
      name: 'Reclaim Subscriber',
    });
    const reclaimed = await reserveFoundingClaim({
      userId: reclaimer.id,
      workspaceId: reclaimer.workspaceId,
      appId: buildingApp.id,
      limit: 100,
    });
    assert.equal(reclaimed.ok, true);
    if (!reclaimed.ok) return;
    assert.equal(reclaimed.claim.slot, reserved.claim.slot);

    const staleFree = await freeFoundingClaimRoute(
      freeRequest(
        {
          slot: reserved.claim.slot,
          userId: builder.id,
          claimedAt: reserved.claim.claimedAt,
        },
        adminCookie
      )
    );
    assert.equal(staleFree.status, 409);
    assert.equal(((await staleFree.json()) as { code?: string }).code, 'claim_changed');
    const claimsAfterStale = await listFoundingClaims();
    assert.equal(
      claimsAfterStale.some(
        (claim) =>
          claim.slot === reserved.claim.slot &&
          claim.userId === reclaimer.id &&
          claim.status === 'building'
      ),
      true,
      'a stale free request never removes a newer claim in the same slot'
    );
    const overviewAfterStale = await readOverview();
    assert.equal(overviewAfterStale.founding.claimed, 2);
    assert.equal(overviewAfterStale.founding.remaining, 98);
    assert.equal(
      overviewAfterStale.audit.filter((entry) => entry.action === 'admin.founding_claim_freed')
        .length,
      1,
      'a refused stale free is not audited as a freed claim'
    );
  } finally {
    if (previousAdminEmails === undefined) delete process.env.FORGEPILOT_ADMIN_EMAILS;
    else process.env.FORGEPILOT_ADMIN_EMAILS = previousAdminEmails;
  }
});
