import { expect, test, type Page } from '@playwright/test';
import type { BuildProject } from '../lib/forgepilot/types';
import {
  AGENT_TASK_TIMEOUT_MAX_MS,
  AGENT_TASK_TIMEOUT_MIN_MS,
} from '../lib/forgepilot/config';
import { TEST_PROJECT_NAME, buildPlannedTestProject, buildTestProject } from './fixtures';

const AGENT_ERROR_MESSAGE = 'Simulated agent outage.';

type AgentExecuteRequest = {
  mode?: string;
  agentId?: string;
  directive?: string;
  jobDescription?: string;
  agentTimeouts?: Record<string, number>;
  project?: { id?: string };
};

const user = {
  id: 'browser-test-user',
  email: 'browser@example.test',
  name: 'Browser Test',
  workspaceId: 'browser-test-workspace',
  workspaceName: 'Browser Test Workspace',
  role: 'owner' as const,
};

async function stubWorkspaceApis(
  page: Page,
  options: { composioConnected?: boolean; projects?: BuildProject[] } = {}
) {
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
  await page.route('**/api/auth/login', async (route) => {
    const body = route.request().postDataJSON() as { email?: string };
    if (body.email === 'wrong@example.test') {
      await route.fulfill({ status: 401, json: { error: 'Email or password is incorrect.' } });
      return;
    }
    await route.fulfill({ status: 200, json: { user } });
  });
  const projects = options.projects ?? [];
  await page.route('**/api/projects', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 200, json: { ok: true, updatedAt: new Date().toISOString() } });
      return;
    }
    await route.fulfill({ status: 200, json: { projects } });
  });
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

async function stubAgentExecutionFailure(page: Page): Promise<AgentExecuteRequest[]> {
  const requests: AgentExecuteRequest[] = [];
  await page.route('**/api/agents/execute', async (route) => {
    requests.push(route.request().postDataJSON() as AgentExecuteRequest);
    await route.fulfill({ status: 503, json: { error: { message: AGENT_ERROR_MESSAGE } } });
  });
  return requests;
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

async function pastePrompt(page: Page, prompt: string) {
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

  await pastePrompt(page, 'Build a multi-tenant SaaS platform with PostgreSQL, billing, and audit logs.');

  await expect(page.getByLabel('Project name')).toHaveValue('Multi-Tenant SaaS Platform');
  await expect(page.getByRole('button', { name: /Multi-Tenant SaaS Starter/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: /Advanced Build/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel(/Concurrent agent slots/)).toHaveValue('12');
  await expect(
    page.getByText('Saved on the build plan only. The current build makes one model request; agents do not run in parallel.')
  ).toBeVisible();
});

test('pasting an operations prompt selects the operations template and standard profile', async ({ page }) => {
  await stubWorkspaceApis(page);
  await signIn(page);
  await page.getByRole('button', { name: 'Build studio' }).click();

  await pastePrompt(page, 'Create a procurement dashboard with a PostgreSQL database and vendor records.');

  await expect(page.getByLabel('Project name')).toHaveValue('Procurement Dashboard');
  await expect(page.getByRole('button', { name: /Business Operations System/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: /Multi-Tenant SaaS Starter/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: /Standard Build/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel(/Concurrent agent slots/)).toHaveValue('8');
});

test('Agents error notices show mocked failures only in the matching form and send correct modes', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  const executeRequests = await stubAgentExecutionFailure(page);
  await signIn(page);

  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Agent Control Center/ })).toBeVisible();
  await expect(page.getByText(TEST_PROJECT_NAME, { exact: true }).first()).toBeVisible();

  const autoForm = page.locator('form').filter({
    has: page.getByRole('button', { name: 'Dispatch Auto-Routed Team' }),
  });
  const targetedForm = page.locator('form').filter({
    has: page.getByRole('button', { name: /^Execute Task with / }),
  });
  await expect(autoForm).toHaveCount(1);
  await expect(targetedForm).toHaveCount(1);
  const notice = `Error: ${AGENT_ERROR_MESSAGE}`;

  await targetedForm.getByRole('button', { name: /^Execute Task with / }).click();
  await expect(targetedForm.getByText(notice, { exact: true })).toBeVisible();
  await expect(autoForm.getByText(notice, { exact: true })).toHaveCount(0);
  await expect(page.getByText(notice, { exact: true })).toHaveCount(1);

  await autoForm.getByRole('button', { name: 'Dispatch Auto-Routed Team' }).click();
  await expect(autoForm.getByText(notice, { exact: true })).toBeVisible();
  await expect(targetedForm.getByText(notice, { exact: true })).toBeVisible();
  await expect(page.getByText(notice, { exact: true })).toHaveCount(2);

  await expect.poll(() => executeRequests.length).toBe(2);
  expect(executeRequests[0]?.mode).toBe('targeted');
  expect(executeRequests[0]?.agentId).toBe('fullstack');
  expect(executeRequests[0]?.directive?.length).toBeGreaterThan(0);
  expect(executeRequests[0]?.project?.id).toBe(project.id);
  expect(executeRequests[1]?.mode).toBe('auto');
  expect(executeRequests[1]?.agentId).toBeUndefined();
  expect(executeRequests[1]?.jobDescription?.length).toBeGreaterThan(0);
  expect(executeRequests[1]?.project?.id).toBe(project.id);
  const fullstackTimeout = executeRequests[0]?.agentTimeouts?.['fullstack'];
  expect(typeof fullstackTimeout).toBe('number');
  expect(fullstackTimeout).toBeGreaterThanOrEqual(AGENT_TASK_TIMEOUT_MIN_MS);
  expect(fullstackTimeout).toBeLessThanOrEqual(AGENT_TASK_TIMEOUT_MAX_MS);
});

test('model, prompt and concurrency controls state their scope and unmeasured builds show not measured', async ({ page }) => {
  const project = buildPlannedTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  await signIn(page);

  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  const meanTimeCard = page.getByTestId('summary-average-build-duration');
  await expect(meanTimeCard).toContainText('Mean build time');
  await expect(meanTimeCard).toContainText('not measured');
  await expect(meanTimeCard).toContainText('0 of 0 measured within');

  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByText('What these settings affect:')).toBeVisible();
  await expect(page.getByText(/live builds and current agent runs use the server model/i)).toBeVisible();
  await expect(page.getByText(/Session Tasks Processed:\s*0\s*·\s*0\/50 active/)).toBeVisible();
  await expect(page.getByText(/Recorded Slots:/)).toBeVisible();
  await expect(page.getByText('Model Preference (planned tasks)')).toBeVisible();
  await expect(
    page.getByText('Saved on the build plan only. The build makes one model request; agents do not run in parallel.')
  ).toBeVisible();
  const plannerRow = page
    .locator('tr')
    .filter({ has: page.getByTestId('agent-usage-product-planner') });
  await expect(plannerRow).toContainText('0 tasks');
  await expect(plannerRow).toContainText('duration not measured');
  const frontendRow = page
    .locator('tr')
    .filter({ has: page.getByTestId('agent-usage-frontend-engineer') });
  await expect(frontendRow).toContainText('0 tasks');
  await expect(frontendRow).toContainText('0 patch');
  await expect(frontendRow).toContainText('duration not measured');
  const reviewRow = page
    .locator('tr')
    .filter({ has: page.getByTestId('agent-usage-review-repair-agent') });
  await expect(reviewRow).toContainText('0 tasks');
  await expect(reviewRow).toContainText('1 check');
  const timeoutInput = page.getByLabel('Task Timeout (ms, on-demand tasks)');
  await expect(timeoutInput).toBeVisible();
  await expect(timeoutInput).toHaveAttribute('min', String(AGENT_TASK_TIMEOUT_MIN_MS));
  await expect(timeoutInput).toHaveAttribute('max', String(AGENT_TASK_TIMEOUT_MAX_MS));
  await expect(page.getByText(/The server clamps it to 1000–120000 ms/)).toBeVisible();

  await page.getByRole('button', { name: 'Models', exact: true }).click();
  await expect(page.getByText(/saved preferences shown on planned tasks/i)).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Per-Agent Model Preferences (saved for planned tasks)' })
  ).toBeVisible();

  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await expect(page.getByText(/Elapsed:/).first()).toContainText('not measured');
  await expect(page.getByText('Recorded model & slot settings')).toBeVisible();
  await expect(page.getByText(/agents do not run in parallel during a build/i)).toBeVisible();
  await expect(page.getByText(/system prompts apply only to on-demand agent tasks/i)).toBeVisible();
  await expect(page.getByText(/per-agent model choices are saved preferences shown on planned tasks/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: '5-Wave Planned Task Schedule' })).toBeVisible();
  await expect(page.getByText('2 planned tasks across up to 5 waves')).toBeVisible();
  await expect(page.getByText('Product Scope & Acceptance Decomposition').first()).toBeVisible();
  await expect(page.getByText('Plan the product scope before any agent runs.').first()).toBeVisible();
  await expect(page.getByText('planned · not measured', { exact: true })).toHaveCount(2);
  await expect(page.getByText('Model preference: glm-5.3-flash').first()).toBeVisible();
  await expect(page.getByText('Model preference: kimi-k2.7-code').first()).toBeVisible();
});

test('unmeasured builds show not measured across dashboard, history, analytics, software factory and the DAG', async ({ page }) => {
  const project = buildPlannedTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  await signIn(page);

  const fleet = page.getByRole('region', { name: 'Fleet summary' });
  await expect(fleet).toContainText('Mean efficiency');
  await expect(fleet.getByText('not measured')).toHaveCount(2);
  await expect(page.getByRole('region', { name: 'Active build' })).toContainText('Build time not measured');
  const recentBuilds = page.getByRole('region', { name: 'Recent builds' });
  await expect(recentBuilds).toContainText(TEST_PROJECT_NAME);
  await expect(recentBuilds).toContainText('not measured');

  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Build history', exact: true }).click();
  await expect(page.getByText(TEST_PROJECT_NAME).first()).toBeVisible();
  await expect(page.getByText('Build Duration').locator('..')).toContainText('not measured');

  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('Saved per-agent model preferences')).toBeVisible();
  await expect(page.getByText(/used on planned tasks/)).toBeVisible();

  await nav.getByRole('button', { name: 'Analytics', exact: true }).click();
  const analyticsSummary = page.getByRole('region', { name: 'Build analytics summary' });
  await expect(analyticsSummary).toContainText('Average efficiency');
  await expect(analyticsSummary).toContainText('not measured');
  await expect(page.getByTestId('performance-metrics-table')).toContainText('not measured');

  await nav.getByRole('button', { name: 'Software factory', exact: true }).click();
  const factorySummary = page.getByTestId('factory-command-center-summary');
  await expect(factorySummary).toContainText('not measured');
  await expect(factorySummary).toContainText('0/1 projects measured');
  const qualityBreakdown = page
    .locator('section')
    .filter({ has: page.getByText('60. Build Quality Score Breakdown') });
  await expect(
    qualityBreakdown.getByText('Performance', { exact: true }).locator('..')
  ).toContainText('not measured');

  await nav.getByRole('button', { name: 'Workspace', exact: true }).click();
  const dag = page.getByTestId('dag-force-container');
  await expect(dag).toContainText(/Critical Path:\s*not measured/);
  await expect(dag).toContainText(/Parallel Speedup:\s*not measured/);
});

test('Dynamic Agent Swarm shows measured Running, Done, and Failed durations and starts once on double-click', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  const executeRequests: AgentExecuteRequest[] = [];
  const delaysByAgent: Record<string, number> = {
    'database-engineer': 900,
    'backend-engineer': 400,
    'accessibility': 400,
    'review-repair-agent': 400,
  };
  await page.route('**/api/agents/execute', async (route) => {
    const body = route.request().postDataJSON() as AgentExecuteRequest;
    executeRequests.push(body);
    const agentId = body.agentId ?? '';
    await new Promise((resolve) => setTimeout(resolve, delaysByAgent[agentId] ?? 100));
    if (agentId === 'backend-engineer' || agentId === 'review-repair-agent') {
      await route.fulfill({
        status: 503,
        json: { error: { message: `Simulated swarm failure for ${agentId}` } },
      });
      return;
    }
    await route.fulfill({
      status: 200,
      json: {
        project,
        execution: {
          agentId,
          model: 'test-model',
          latencyMs: 50,
          totalTokens: 10,
          changedPaths: ['src/app/page.tsx'],
        },
      },
    });
  });
  await signIn(page);
  await page.getByRole('button', { name: 'Software factory' }).click();
  const swarm = page.locator('section[aria-labelledby="swarm-heading"]');
  await expect(swarm.getByRole('heading', { name: '1. Dynamic Agent Swarm' })).toBeVisible();
  const spawnButton = swarm.locator('button');
  const statuses = swarm.locator('span.tabular-nums');

  await expect(spawnButton).toHaveText('Spawn Ephemeral Swarm');
  await spawnButton.dblclick();
  await expect(spawnButton).toHaveText('Swarm Running...');
  await expect
    .poll(async () =>
      (await statuses.allInnerTexts()).some((text) => /^Running · [1-9]\d*ms$/.test(text))
    )
    .toBe(true);

  await expect(spawnButton).toHaveText('Spawn Ephemeral Swarm');
  await expect(statuses).toHaveCount(4);
  const finalStatuses = await statuses.allInnerTexts();
  expect(finalStatuses).toEqual([
    expect.stringMatching(/^Done · \d{3,}ms$/),
    expect.stringMatching(/^Failed · \d{3,}ms$/),
    expect.stringMatching(/^Done · \d{3,}ms$/),
    expect.stringMatching(/^Failed · \d{3,}ms$/),
  ]);
  const durationOf = (status: string) => Number.parseInt(status.split(' · ')[1] ?? '', 10);
  expect(durationOf(finalStatuses[0])).toBeGreaterThanOrEqual(700);
  for (const status of finalStatuses.slice(1)) {
    expect(durationOf(status)).toBeGreaterThanOrEqual(200);
  }

  await page.waitForTimeout(250);
  expect(executeRequests.map((request) => request.agentId)).toEqual([
    'database-engineer',
    'backend-engineer',
    'accessibility',
    'review-repair-agent',
  ]);
});

test('Software factory catalog labels real operations and model instructions truthfully', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  const executeRequests: AgentExecuteRequest[] = [];
  await page.route('**/api/agents/execute', async (route) => {
    const body = route.request().postDataJSON() as AgentExecuteRequest;
    executeRequests.push(body);
    await route.fulfill({
      status: 200,
      json: {
        project,
        execution: {
          agentId: body.agentId,
          model: 'test-model',
          latencyMs: 50,
          totalTokens: 10,
          changedPaths: [],
        },
      },
    });
  });
  await signIn(page);
  await page.getByRole('button', { name: 'Software factory' }).click();

  const catalog = page.getByTestId('sixty-features-catalog-table');
  await expect(catalog.getByRole('columnheader', { name: 'Action', exact: true })).toBeVisible();
  await expect(
    page.locator('p').filter({ hasText: 'Wired operation buttons run an existing action or open an existing view/tool' })
  ).toBeVisible();
  const rows = catalog.locator('tbody tr');
  await expect(rows).toHaveCount(60);

  const feature2 = rows.filter({ hasText: 'Visual Workflow Builder' });
  await expect(feature2).toHaveCount(1);
  await expect(feature2).toContainText('Model instruction only');
  await expect(feature2.getByRole('button', { name: 'Send model instruction' })).toBeVisible();

  const feature3 = rows.filter({ hasText: 'Live Code Editor' });
  await expect(feature3).toHaveCount(1);
  await expect(feature3).toContainText('Wired operation');
  await expect(feature3.getByRole('button', { name: 'Open Live Code Editor' })).toBeVisible();

  await feature2.getByRole('button', { name: /Send model instruction for Feature #2/ }).click();
  await expect.poll(() => executeRequests.length).toBe(1);
  expect(executeRequests[0]?.mode).toBe('targeted');
  expect(executeRequests[0]?.directive).toContain('Feature #2 (Visual Workflow Builder)');
  await expect(page.getByText(/Model instruction completed/)).toBeVisible();

  await feature3.getByRole('button', { name: 'Open Live Code Editor' }).click();
  await expect(
    page.getByRole('heading', { name: 'Generated Project File Tree & Ownership Ledger' })
  ).toBeVisible();
  expect(executeRequests).toHaveLength(1);
});

test('Software factory catalog runs wired actions once and reports factory failures honestly', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  const labRequests: Array<{ action?: string; instruction?: string }> = [];
  await page.route('**/api/labs', async (route) => {
    labRequests.push(route.request().postDataJSON() as { action?: string; instruction?: string });
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      status: 200,
      json: {
        results: [
          {
            model: 'test-model-a',
            connected: true,
            latencyMs: 120,
            totalTokens: 42,
            responsePreview: 'Model A response preview',
            score: 8,
            isWinner: false,
          },
        ],
      },
    });
  });
  const buildRequests: Array<{ name?: string }> = [];
  await page.route('**/api/build', async (route) => {
    buildRequests.push(route.request().postDataJSON() as { name?: string });
    await route.fulfill({
      status: 500,
      json: { error: { message: 'Simulated build failure.' } },
    });
  });
  await signIn(page);
  await page.getByRole('button', { name: 'Software factory' }).click();
  const catalog = page.getByTestId('sixty-features-catalog-table');

  // Wired local operation: two rapid clicks fire one real /api/labs request.
  const competitionButton = catalog.getByRole('button', { name: 'Run Model Competition' });
  await competitionButton.evaluate((button) => {
    const element = button as HTMLButtonElement;
    element.click();
    element.click();
  });
  await expect(page.getByText('test-model-a', { exact: true })).toBeVisible();
  await expect(competitionButton).toHaveText('Run Model Competition');
  expect(labRequests).toHaveLength(1);
  expect(labRequests[0]?.action).toBe('competition');

  // A failed factory build must not write a false "Provisioned" ledger entry.
  const factoryButton = catalog.getByRole('button', { name: 'Launch App Factory' });
  await factoryButton.click();
  await expect.poll(() => buildRequests.length).toBe(1);
  expect(buildRequests[0]?.name).toBe('PulseOps Multi-Tenant SaaS & API Suite');
  await expect(page.getByText('Factory launch failed: Simulated build failure.')).toBeVisible();
  await expect(page.getByText(/Provisioned "PulseOps/)).toHaveCount(0);
});

test('Advanced labs static scans show security findings and resilience results for the active project', async ({ page }) => {
  await stubWorkspaceApis(page, { projects: [buildTestProject()] });
  await signIn(page);

  await page.getByRole('button', { name: 'Advanced labs', exact: true }).click();
  const labs = page.getByTestId('advanced-engineering-labs-view');
  await expect(labs).toBeVisible();
  await expect(
    labs.getByRole('heading', { name: 'Real security, resilience, consensus, schema and model tools' })
  ).toBeVisible();

  const securityCard = labs.locator('div.surface').filter({ hasText: 'Static security scan' });
  const resilienceCard = labs.locator('div.surface').filter({ hasText: 'Static resilience audit' });
  await expect(securityCard).toHaveCount(1);
  await expect(resilienceCard).toHaveCount(1);

  // Static security scan: the fixture has one deliberate unsafe HTML sink.
  await expect(securityCard.getByRole('heading', { name: 'Static security scan' })).toBeVisible();
  await expect(securityCard.getByText('83/100 · 5/6 clean')).toBeVisible();
  await expect(securityCard.getByText(/Scans 4 file\(s\) for concrete patterns/)).toBeVisible();
  await expect(securityCard.getByText('Unsafe HTML injection sink', { exact: true })).toBeVisible();
  await expect(
    securityCard.getByText('Found raw HTML sink. Escape untrusted values or avoid dangerouslySetInnerHTML/innerHTML.', {
      exact: true,
    })
  ).toBeVisible();
  await expect(securityCard.getByText(/src\/app\/page\.tsx: <div dangerouslySetInnerHTML/)).toBeVisible();
  await expect(securityCard.getByText('No eval or new Function usage found.', { exact: true })).toBeVisible();

  // Static resilience audit: four checks found, two missing.
  await expect(resilienceCard.getByRole('heading', { name: 'Static resilience audit' })).toBeVisible();
  await expect(resilienceCard.getByText('Grade C · 4/6')).toBeVisible();
  await expect(resilienceCard.getByText('found', { exact: true })).toHaveCount(4);
  await expect(resilienceCard.getByText('missing', { exact: true })).toHaveCount(2);
  await expect(resilienceCard.getByText('Health endpoint', { exact: true })).toBeVisible();
  await expect(resilienceCard.getByText('Rate-limit handling (429)', { exact: true })).toBeVisible();
  await expect(resilienceCard.getByText('src/app/page.tsx', { exact: true })).toHaveCount(2);
  await expect(resilienceCard.getByText('src/app/api/health/route.ts', { exact: true })).toHaveCount(1);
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
