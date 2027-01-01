import { expect, test, type Page } from '@playwright/test';
import { evaluateVerificationGate } from '../lib/forgepilot/engine';
import { buildTestProject } from './fixtures';

const user = {
  id: 'production-smoke-user',
  email: 'production-smoke@example.test',
  name: 'Production Smoke',
  workspaceId: 'production-smoke-workspace',
  workspaceName: 'Production Smoke Workspace',
  role: 'owner' as const,
  isAdmin: false,
};

async function signIn(page: Page) {
  await page.goto('/');
  await page.locator('button[aria-pressed]').filter({ hasText: /^Sign in$/ }).click();
  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill('test-password');
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
  await expect(page.getByRole('button', { name: 'Build studio' })).toBeVisible();
}

test('production build serves sign-in, Dashboard and the Deployment gate', async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  const healthResponse = await request.get('/api/health');
  expect(healthResponse.ok()).toBe(true);
  const health = (await healthResponse.json()) as { status?: string; database?: string };
  expect(health.status).toBe('ok');
  expect(health.database).toBe('sqlite');

  const project = buildTestProject();
  const verificationGate = evaluateVerificationGate(project.checks, {
    files: project.files,
    sandbox: project.sandboxVerification,
  });
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
  await page.route('**/api/auth/login', (route) => route.fulfill({ status: 200, json: { user } }));
  await page.route('**/api/composio', (route) =>
    route.fulfill({
      status: 200,
      json: { configured: false, aiConfigured: false, accounts: [], toolkits: [] },
    })
  );
  await page.route('**/api/projects', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 200, json: { ok: true, updatedAt: new Date().toISOString() } });
      return;
    }
    await route.fulfill({
      status: 200,
      json: { projects: [project], concurrencyLimit: 6, retentionDays: 30 },
    });
  });
  await page.route('**/api/deploy', (route) =>
    route.fulfill({
      status: 200,
      json: {
        provider: 'Cloudflare Workers',
        cloudflareConfigured: false,
        cloudflareAccountId: '',
        workerName: 'multi-agent1',
        ollamaConfigured: true,
        maxConcurrency: 16,
        fastBuildTargetSeconds: 180,
        composio: {
          configured: false,
          cloudflareAuthConfigured: false,
          connected: false,
          connectionId: null,
          accounts: [],
          detail: 'Composio is not connected.',
        },
      },
    })
  );
  await page.route('**/api/deploy/previews', (route) =>
    route.fulfill({ status: 200, json: { workers: [] } })
  );
  await page.route('**/api/deploy/verify/rebuild', (route) =>
    route.fulfill({ status: 200, json: { damaged: [] } })
  );
  await page.route('**/api/deploy/releases*', (route) =>
    route.fulfill({
      status: 200,
      json: {
        releases: [],
        activeRelease: null,
        productionWorkerName: 'multi-agent1-production',
        currentBuild: {
          checkpointVersion: project.checkpointVersion,
          buildKey: 'production-smoke-build',
          isActive: false,
        },
        gates: {
          verification: {
            open: verificationGate.open,
            reason: verificationGate.reason,
            blockingChecks: verificationGate.blockingChecks,
          },
          clientApproved: false,
        },
        canWrite: true,
      },
    })
  );
  await page.route('**/api/deploy/domains', (route) =>
    route.fulfill({ status: 200, json: { domains: [] } })
  );
  await page.route('**/api/deploy/app-settings', (route) =>
    route.fulfill({ status: 200, json: { settings: [], secretKeys: [] } })
  );

  await signIn(page);
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Fleet summary' })).toContainText(
    'Builds tracked'
  );
  await expect(page.getByRole('region', { name: 'Recent builds' })).toContainText(
    'Playwright Test Project'
  );

  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('button', { name: 'Deployment', exact: true })
    .click();
  await expect(page.getByTestId('preview-verification-summary')).toHaveText(
    'No verification checks ran · Preview is staged, not verified'
  );
  await expect(page.getByTestId('deploy-gate-notice')).toContainText(
    'Fix these checks before publishing a preview'
  );
  await expect(page.getByTestId('release-verification-gate')).toContainText(
    'Production checks are not ready'
  );
  await expect(page.getByTestId('create-production-release')).toBeDisabled();
  expect(pageErrors).toEqual([]);
});
