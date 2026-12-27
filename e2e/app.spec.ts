import { expect, test, type Page } from '@playwright/test';

const user = {
  id: 'browser-test-user',
  email: 'browser@example.test',
  name: 'Browser Test',
  workspaceId: 'browser-test-workspace',
  workspaceName: 'Browser Test Workspace',
  role: 'owner' as const,
};

async function stubWorkspaceApis(page: Page, options: { composioConnected?: boolean } = {}) {
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
  await page.route('**/api/auth/login', async (route) => {
    const body = route.request().postDataJSON() as { email?: string };
    if (body.email === 'wrong@example.test') {
      await route.fulfill({ status: 401, json: { error: 'Email or password is incorrect.' } });
      return;
    }
    await route.fulfill({ status: 200, json: { user } });
  });
  await page.route('**/api/projects', (route) =>
    route.fulfill({ status: 200, json: { projects: [] } })
  );
  const composioConnected = options.composioConnected === true;
  await page.route('**/api/composio', (route) =>
    route.fulfill({
      status: 200,
      json: {
        configured: composioConnected,
        aiConfigured: false,
        accounts: composioConnected
          ? [{ id: 'ca_github_1', toolkit: 'github', status: 'ACTIVE', displayName: 'octo-demo' }]
          : [],
        toolkits: [
          { id: 'github', label: 'GitHub', configured: composioConnected },
          { id: 'vercel', label: 'Vercel', configured: composioConnected },
          { id: 'netlify', label: 'Netlify', configured: composioConnected },
          { id: 'render', label: 'Render', configured: composioConnected },
          { id: 'slack', label: 'Slack', configured: composioConnected },
          { id: 'linear', label: 'Linear', configured: composioConnected },
          { id: 'googledrive', label: 'Google Drive', configured: composioConnected },
        ],
      },
    })
  );
}

async function openSignIn(page: Page) {
  await page.locator('button[aria-pressed]').filter({ hasText: /^Sign in$/ }).click();
  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
}

async function fillAndSubmitSignIn(page: Page, email: string, password: string) {
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
}

async function signIn(page: Page) {
  await page.goto('/');
  await openSignIn(page);
  await fillAndSubmitSignIn(page, user.email, 'test-password');
  await expect(page.getByRole('button', { name: 'Build studio' })).toBeVisible();
}

test('sign-in displays server errors and opens the authenticated workspace', async ({ page }) => {
  await stubWorkspaceApis(page);
  await page.goto('/');
  await openSignIn(page);

  await fillAndSubmitSignIn(page, 'wrong@example.test', 'bad-password');
  // Scope to the auth form: Next.js also renders an empty route announcer with role="alert".
  await expect(page.locator('main').getByRole('alert')).toHaveText('Email or password is incorrect.');

  await fillAndSubmitSignIn(page, user.email, 'test-password');
  await expect(page.getByRole('button', { name: 'Build studio' })).toBeVisible();
});

test('pasting a build prompt fills the project name, template, profile, and agent slots', async ({ page }) => {
  await stubWorkspaceApis(page);
  await signIn(page);
  await page.getByRole('button', { name: 'Build studio' }).click();

  const prompt = 'Build a multi-tenant SaaS platform with PostgreSQL, billing, and audit logs.';
  const promptField = page.getByLabel('Architecture prompt');
  await promptField.evaluate((element, text) => {
    const textarea = element as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, textarea.value.length);
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', text);
    textarea.dispatchEvent(new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: clipboard,
    }));
  }, prompt);

  await expect(promptField).toHaveValue(prompt);
  await expect(page.getByLabel('Project name')).toHaveValue('Multi-Tenant SaaS Platform');
  await expect(page.getByRole('button', { name: /Multi-Tenant SaaS Starter/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: /Advanced Build/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel(/Concurrent agent slots/)).toHaveValue('12');
});

test('mobile navigation opens the drawer and navigates to integrations', async ({ page }) => {
  await stubWorkspaceApis(page);
  await signIn(page);
  // The navigation rail is hidden at phone width, so switch to mobile after sign-in.
  await page.setViewportSize({ width: 390, height: 844 });

  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('button', { name: 'Open navigation' })).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open navigation' })).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible();
});

test('Composio authorization callback returns to Integrations and checks account status', async ({ page }) => {
  await stubWorkspaceApis(page, { composioConnected: true });
  await page.goto('/?tab=integrations&composio=connected&toolkit=github');
  await openSignIn(page);
  await fillAndSubmitSignIn(page, user.email, 'test-password');

  await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible();
  await expect(page.getByText('Composio is not configured on the server.')).toHaveCount(0);
  await expect(page.getByLabel('Connected service')).toHaveValue('github');
  await expect(page.getByText('GitHub · octo-demo', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconnect account' })).toBeVisible();
});
