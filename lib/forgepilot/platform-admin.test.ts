import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
// Keep admin access deterministic for this file.
delete process.env.FORGEPILOT_ADMIN_EMAILS;

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, resolveSession } = await import('./auth');
const {
  isPlatformAdminEmail,
  platformAdminEmails,
  isWorkspacePlatformAdmin,
} = await import('./platform-admin');
const {
  getEffectivePlan,
  previewLimitForWorkspace,
  billingStatus,
} = await import('./billing');
const { PLANS } = await import('./plans');

let dbDir = '';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-platform-admin-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('the platform owner allowlist is normalized and accepts extra operators', () => {
  assert.equal(isPlatformAdminEmail('eugenemcmillian26@gmail.com', {}), true);
  assert.equal(isPlatformAdminEmail('  EugeneMcMillian26@Gmail.com ', {}), true);
  assert.equal(isPlatformAdminEmail('member@example.com', {}), false);
  assert.equal(isPlatformAdminEmail('', {}), false);
  assert.equal(isPlatformAdminEmail(null, {}), false);
  assert.equal(
    isPlatformAdminEmail('ops@example.com', {
      FORGEPILOT_ADMIN_EMAILS: 'ops@example.com, not-an-email, second@example.com',
    }),
    true
  );
  assert.equal(
    isPlatformAdminEmail('second@example.com', {
      FORGEPILOT_ADMIN_EMAILS: 'ops@example.com, not-an-email, second@example.com',
    }),
    true
  );
  assert.equal(isPlatformAdminEmail('not-an-email', { FORGEPILOT_ADMIN_EMAILS: 'not-an-email' }), false);
  assert.deepEqual([...platformAdminEmails({})], ['eugenemcmillian26@gmail.com']);
});

test('the owner workspace gets complimentary Pro access and live previews', async () => {
  const owner = await createAccount({
    email: 'eugenemcmillian26@gmail.com',
    password: 'correct-horse-battery-staple',
    name: 'Platform Owner',
  });
  const member = await createAccount({
    email: 'member@example.com',
    password: 'correct-horse-battery-staple',
    name: 'Normal Member',
  });

  assert.equal(owner.isAdmin, true);
  assert.equal(member.isAdmin, false);
  const token = await createSession(owner.id);
  assert.equal((await resolveSession(token))?.isAdmin, true);

  assert.equal(await isWorkspacePlatformAdmin(owner.workspaceId), true);
  assert.equal(await isWorkspacePlatformAdmin(member.workspaceId), false);

  // Complimentary access still works when a live site uses a Stripe test key.
  assert.equal(await getEffectivePlan(owner.workspaceId, { testModeBlocked: true }), 'pro');
  assert.equal(await getEffectivePlan(member.workspaceId, { testModeBlocked: true }), 'free');
  assert.equal(
    await previewLimitForWorkspace(owner.workspaceId, {}, { testModeBlocked: true }),
    PLANS.pro.livePreviews
  );
  assert.equal(
    await previewLimitForWorkspace(member.workspaceId, {}, { testModeBlocked: true }),
    0
  );

  const ownerStatus = await billingStatus(
    owner.workspaceId,
    { missing: [] },
    { complimentary: true, testModeBlocked: true }
  );
  assert.equal(ownerStatus.plan, 'pro');
  assert.equal(ownerStatus.complimentary, true);
  assert.equal(ownerStatus.credits.totalCredits, PLANS.pro.creditsPerMonth);

  const memberStatus = await billingStatus(member.workspaceId, { missing: [] }, {});
  assert.equal(memberStatus.plan, 'free');
  assert.equal(memberStatus.complimentary, false);
  assert.equal(memberStatus.credits.totalCredits, 0);
});
