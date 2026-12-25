import { expect, test, type Page } from '@playwright/test';

const user = {
  id: 'browser-test-user',
  email: 'browser@example.test',
  name: 'Browser Test',
  workspaceId: 'browser-test-workspace',
  workspaceName: 'Browser Test Workspace',
  role: 'owner' as const,
};

async function stubWorkspaceApis(page: Page) {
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
  await page.route('**/api/composio', (route) =>
    route.fulfill({
      status: 200,
      json: {
        configured: false,
        aiConfigured: false,
        accounts: [],
        toolkits: [
          { id: 'github', label: 'GitHub', configured: false },
          { id: 'vercel', label: 'Vercel', configured: false },
          { id: 'netlify', label: 'Netlify', configured: false },
          { id: 'render', label: 'Render', configured: false },
          { id: 'slack', label: 'Slack', configured: false },
          { id: 'linear', label: 'Linear', configured: false },
          { id: 'googledrive', label: 'Google Drive', configured: false },
        ],
      },
    })
  );
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Work email').fill(user.email);
  await page.getByLabel('Password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
  await expect(page.getByRole('button', { name: 'Build studio' })).toBeVisible();
}

test('sign-in displays server errors and opens the authenticated workspace', async ({ page }) => {
  await stubWorkspaceApis(page);
  await page.goto('/');

  await page.getByLabel('Work email').fill('wrong@example.test');
  await page.getByLabel('Password').fill('bad-password');
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
  await expect(page.getByRole('alert')).toHaveText('Email or password is incorrect.');

  await page.getByLabel('Work email').fill(user.email);
  await page.getByLabel('Password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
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
  await page.setViewportSize({ width: 390, height: 844 });
  await stubWorkspaceApis(page);
  await signIn(page);

  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('button', { name: 'Open navigation' })).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Integrations', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open navigation' })).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible();
});

test('Composio authorization callback returns to Integrations and checks account status', async ({ page }) => {
  await stubWorkspaceApis(page);
  await page.goto('/?tab=integrations&composio=connected&toolkit=github');
  await page.getByLabel('Work email').fill(user.email);
  await page.getByLabel('Password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();

  await expect(page.getByRole('heading', { name: 'Integrations', exact: true })).toBeVisible();
  await expect(page.getByText(/Authorization returned to ForgePilot/)).toBeVisible();
});
