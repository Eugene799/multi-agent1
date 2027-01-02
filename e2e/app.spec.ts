import { expect, test, type Locator, type Page } from '@playwright/test';
import type { BuildProject, VerificationCheckResult } from '../lib/forgepilot/types';
import type { WorkspaceRole } from '../lib/forgepilot/store';
import {
  AGENT_TASK_TIMEOUT_MAX_MS,
  AGENT_TASK_TIMEOUT_MIN_MS,
  PLATFORM_CONFIG,
} from '../lib/forgepilot/config';
import {
  BUILD_REQUIRED_CHECK_IDS,
  BUILD_REQUIRED_CHECK_NAMES,
  FULL_STACK_CHECK_IDS,
  FULL_STACK_CHECK_NAMES,
} from '../lib/forgepilot/build-gates';
import { evaluateVerificationGate } from '../lib/forgepilot/engine';
import { filesFingerprint } from '../lib/forgepilot/sandbox-verify';
import { TEST_PROJECT_NAME, buildPlannedTestProject, buildTestProject } from './fixtures';

const AGENT_ERROR_MESSAGE = 'Simulated agent outage.';

type AgentExecuteRequest = {
  mode?: string;
  agentId?: string;
  directive?: string;
  jobDescription?: string;
  agentTimeouts?: Record<string, number>;
  agentModels?: Record<string, string>;
  agentPrompts?: Record<string, string>;
  project?: { id?: string };
};

const user = {
  id: 'browser-test-user',
  email: 'browser@example.test',
  name: 'Browser Test',
  workspaceId: 'browser-test-workspace',
  workspaceName: 'Browser Test Workspace',
  role: 'owner' as WorkspaceRole,
};

async function stubWorkspaceApis(
  page: Page,
  options: {
    composioConnected?: boolean;
    projects?: BuildProject[];
    role?: WorkspaceRole;
    isAdmin?: boolean;
  } = {}
) {
  await page.route('**/api/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
  await page.route('**/api/auth/login', async (route) => {
    const body = route.request().postDataJSON() as { email?: string };
    if (body.email === 'wrong@example.test') {
      await route.fulfill({ status: 401, json: { error: 'Email or password is incorrect.' } });
      return;
    }
    await route.fulfill({
      status: 200,
      json: {
        user: {
          ...user,
          role: options.role ?? user.role,
          isAdmin: options.isAdmin === true,
        },
      },
    });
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

async function openBuildHistoryCheckpoints(page: Page): Promise<Locator> {
  await signIn(page);
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('button', { name: 'Build history', exact: true })
    .click();
  await page.getByRole('button', { name: 'Checkpoints', exact: true }).click();
  return page.getByTestId('checkpoint-panel');
}

type CheckpointRequest = {
  method: string;
  path: string;
  checkpointVersion?: number;
};

async function stubCheckpointRoute(
  page: Page,
  respond: (request: CheckpointRequest & { getCount: number }) => {
    status?: number;
    json: unknown;
  }
): Promise<CheckpointRequest[]> {
  const requests: CheckpointRequest[] = [];
  await page.route('**/api/projects/*/checkpoints', async (route) => {
    const request = route.request();
    const method = request.method();
    const entry: CheckpointRequest = {
      method,
      path: new URL(request.url()).pathname,
    };
    if (method === 'POST') {
      const body = request.postDataJSON() as { checkpointVersion?: number };
      entry.checkpointVersion = Number(body.checkpointVersion);
    }
    requests.push(entry);
    const getCount = requests.filter((item) => item.method === 'GET').length;
    const response = respond({ ...entry, getCount });
    await route.fulfill({
      status: response.status ?? 200,
      json: response.json,
    });
  });
  return requests;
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
    page.getByText(
      'Saved on the workspace. Auto Router runs up to 12 routed agents at the same time; a build makes one generation request.'
    )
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
  const formula = page.getByTestId('efficiency-formula');
  await expect(formula).toContainText('65% check pass rate');
  await expect(formula).toContainText('minimum sample for an average: 3');

  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByText('What these settings affect:')).toBeVisible();
  await expect(
    page.getByText(/saved per-agent models and system prompts now apply to live work/i)
  ).toBeVisible();
  await expect(page.getByText(/Build generation uses the Software Architect model and prompt/i)).toBeVisible();
  await expect(page.getByText(/incremental improvements use the Review & Repair model and prompt/i)).toBeVisible();
  await expect(
    page.getByText(
      new RegExp(
        `Auto Router runs its routed agents in parallel up to ${PLATFORM_CONFIG.defaultConcurrency} saved slots`,
        'i'
      )
    )
  ).toBeVisible();
  await expect(page.getByText(/Session Tasks Processed:\s*0\s*·\s*0\/50 active/)).toBeVisible();
  await expect(page.getByText(/Recorded Slots:/)).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Saved Agent Model' })).toBeVisible();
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
  await expect(
    page.getByText(/Saved per-agent model choices and bulk routing now apply to live builds/i)
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Per-Agent Model Settings (saved for builds and agent runs)' })
  ).toBeVisible();

  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await expect(page.getByText(/Elapsed:/).first()).toContainText('not measured');
  await expect(page.getByText('Saved model & slot settings')).toBeVisible();
  await expect(page.getByText(/Auto Router runs routed agents in parallel up to \d+ saved slots/i)).toBeVisible();
  await expect(page.getByText(/Improvements use the saved Review & Repair agent model and system prompt/i)).toBeVisible();
  await expect(page.getByText(/new builds use the saved Software Architect model and system prompt/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: '5-Wave Task Schedule' })).toBeVisible();
  await expect(page.getByText('2 tasks across up to 5 waves (planned and real runs)')).toBeVisible();
  await expect(page.getByText('Product Scope & Acceptance Decomposition').first()).toBeVisible();
  await expect(page.getByText('Plan the product scope before any agent runs.').first()).toBeVisible();
  await expect(page.getByText('planned · not measured', { exact: true })).toHaveCount(2);
  await expect(page.getByText('Saved model: glm-5.3-flash').first()).toBeVisible();
  await expect(page.getByText('Saved model: kimi-k2.7-code').first()).toBeVisible();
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
  await expect(page.getByText('Saved per-agent model and prompt settings')).toBeVisible();
  await expect(page.getByText(/used by builds and agent runs/)).toBeVisible();

  await nav.getByRole('button', { name: 'Analytics', exact: true }).click();
  const analyticsSummary = page.getByRole('region', { name: 'Build analytics summary' });
  await expect(analyticsSummary).toContainText('Average efficiency');
  await expect(analyticsSummary).toContainText('not measured');
  const analyticsFormula = page.getByTestId('analytics-efficiency-formula');
  await expect(analyticsFormula).toContainText('65% check pass rate');
  await expect(analyticsFormula).toContainText('minimum average sample: 3');
  await expect(page.getByTestId('performance-metrics-table')).toContainText('not measured');

  await nav.getByRole('button', { name: 'Software factory', exact: true }).click();
  const factorySummary = page.getByTestId('factory-command-center-summary');
  await expect(factorySummary).toContainText('not measured');
  await expect(factorySummary).toContainText('0/1 projects measured');
  const qualityBreakdown = page
    .locator('section')
    .filter({ has: page.getByText('60. Build Quality Score Breakdown') });
  for (const pillar of ['Completeness', 'Functionality', 'Testing', 'Security', 'Accessibility']) {
    await expect(qualityBreakdown.getByText(pillar, { exact: true })).toBeVisible();
  }
  await expect(qualityBreakdown.getByText('Performance', { exact: true })).toHaveCount(0);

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

const CHECK_NAMES: Record<string, string> = {
  ...BUILD_REQUIRED_CHECK_NAMES,
  ...FULL_STACK_CHECK_NAMES,
};

function checkRow(
  id: VerificationCheckResult['id'],
  status: VerificationCheckResult['status']
): VerificationCheckResult {
  return {
    id,
    name: CHECK_NAMES[id] ?? id,
    category: 'Build',
    agentId: 'review-repair-agent',
    status,
    durationMs: status === 'not-run' ? 0 : 5,
    details:
      status === 'passed'
        ? 'Real check passed.'
        : status === 'repaired'
          ? 'Real check passed after repair.'
          : status === 'failed'
            ? 'Real check failed.'
            : 'Not run in this fixture.',
  };
}

function scoredProject(id: string, name: string, elapsedSeconds: number): BuildProject {
  const base = buildTestProject();
  return {
    ...base,
    id,
    name,
    elapsedSeconds,
    status: 'completed',
    checks: [checkRow('typescript-validation', 'passed')],
  };
}

type RequiredCheckId =
  | (typeof BUILD_REQUIRED_CHECK_IDS)[number]
  | (typeof FULL_STACK_CHECK_IDS)[number];

function gateProject(
  id: string,
  name: string,
  options: {
    fastPassed: boolean;
    fullStackPassed: boolean;
    sandbox: 'fresh' | 'stale' | 'missing';
    /** Marks one required check as failed by a real run, as the sandbox does. */
    failedCheckId?: RequiredCheckId;
    /** Marks one required check as repaired by a real run. */
    repairedCheckId?: RequiredCheckId;
  }
): BuildProject {
  const base = buildTestProject();
  const statusFor = (
    checkId: RequiredCheckId,
    passed: boolean
  ): VerificationCheckResult['status'] =>
    checkId === options.failedCheckId
      ? 'failed'
      : checkId === options.repairedCheckId
        ? 'repaired'
        : passed
          ? 'passed'
          : 'not-run';
  const checks: VerificationCheckResult[] = [
    ...BUILD_REQUIRED_CHECK_IDS.map((checkId) =>
      checkRow(checkId, statusFor(checkId, options.fastPassed))
    ),
    ...FULL_STACK_CHECK_IDS.map((checkId) =>
      checkRow(checkId, statusFor(checkId, options.fullStackPassed))
    ),
  ];
  const project: BuildProject = { ...base, id, name, checks, status: 'completed', elapsedSeconds: 42 };
  if (options.sandbox === 'fresh') {
    project.sandboxVerification = {
      ranAt: '2026-01-01T00:00:00.000Z',
      fingerprint: filesFingerprint(project.files),
      rows: checks,
    };
  } else if (options.sandbox === 'stale') {
    const olderFiles = project.files.map((file, index) =>
      index === 0 ? { ...file, content: `${file.content}\n// older file` } : file
    );
    project.sandboxVerification = {
      ranAt: '2026-01-01T00:00:00.000Z',
      fingerprint: filesFingerprint(olderFiles),
      rows: checks,
    };
  }
  return project;
}

function previewPublishButton(page: Page) {
  return page.locator('form').filter({ hasText: 'Publish a preview' }).locator('button[type="submit"]');
}

async function stubDeploymentApis(page: Page, project?: BuildProject) {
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
  // The release panel asks for the current gate state, so the stub evaluates
  // the same project the workspace shows instead of returning a fixed gate.
  const verificationGate = project
    ? evaluateVerificationGate(project.checks, {
        files: project.files,
        sandbox: project.sandboxVerification,
      })
    : null;
  const releaseState = {
    releases: [],
    activeRelease: null,
    productionWorkerName: 'multi-agent1-production',
    currentBuild: {
      checkpointVersion: project?.checkpointVersion ?? 1,
      buildKey: 'browser-test-build',
      isActive: false,
    },
    gates: {
      verification: verificationGate
        ? {
            open: verificationGate.open,
            reason: verificationGate.reason,
            blockingChecks: verificationGate.blockingChecks,
          }
        : {
            open: true,
            reason: 'Promotion gate open: all verification checks that ran passed.',
            blockingChecks: [],
          },
      clientApproved: false,
    },
    canWrite: true,
  };
  await page.route('**/api/deploy/releases*', (route) =>
    route.fulfill({ status: 200, json: releaseState })
  );
  await page.route('**/api/deploy/domains', (route) =>
    route.fulfill({ status: 200, json: { domains: [] } })
  );
  await page.route('**/api/deploy/app-settings', (route) =>
    route.fulfill({ status: 200, json: { settings: [], secretKeys: [] } })
  );
}

async function openDeployment(page: Page) {
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Deployment', exact: true }).click();
  await expect(page.getByTestId('preview-verification-summary')).toBeVisible();
}

test('Dashboard and Analytics explain small-sample averages with counts and the three-build minimum', async ({ page }) => {
  await stubWorkspaceApis(page, {
    projects: [
      scoredProject('proj-small-a', 'Small Sample Alpha', 42),
      scoredProject('proj-small-b', 'Small Sample Beta', 100),
    ],
  });
  await signIn(page);

  const fleet = page.getByRole('region', { name: 'Fleet summary' });
  const meanTime = page.getByTestId('summary-average-build-duration');
  await expect(meanTime).toContainText('needs 3 builds');
  await expect(meanTime).not.toContainText('not measured');
  await expect(meanTime).toContainText('2 of 2 measured within the 180s target');
  await expect(meanTime).toContainText('mean shown at 3 measured builds');
  await expect(fleet).toContainText('2 scored · 2 measured with time');
  await expect(fleet).toContainText('average shown at 3 scored builds');
  await expect(page.getByTestId('efficiency-formula')).toContainText(
    'Measured builds: 2 · scored builds: 2 · minimum sample for an average: 3. Mean build time hides below 3 measured builds; mean efficiency hides below 3 scored builds.'
  );

  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Analytics', exact: true }).click();
  const averageCard = page.getByTestId('analytics-average-efficiency');
  await expect(averageCard).toContainText('needs 3 builds');
  await expect(averageCard).not.toContainText('not measured');
  await expect(averageCard).toContainText('2 scored · 2 measured · average shown at 3+ scored builds');
  await expect(page.getByTestId('analytics-efficiency-formula')).toContainText(
    'Scored builds: 2 · measured builds: 2 · minimum average sample: 3.'
  );
  const section = page.getByTestId('performance-metrics-section');
  await expect(section).toContainText(
    'The workspace efficiency average appears at 3+ scored builds; individual build scores stay visible.'
  );
  await expect(section).not.toContainText('Mean build time hides');
});

test('Dashboard and Analytics show averages once three builds are scored', async ({ page }) => {
  await stubWorkspaceApis(page, {
    projects: [
      scoredProject('proj-three-a', 'Three Build Alpha', 42),
      scoredProject('proj-three-b', 'Three Build Beta', 100),
      scoredProject('proj-three-c', 'Three Build Gamma', 180),
    ],
  });
  await signIn(page);

  const meanTime = page.getByTestId('summary-average-build-duration');
  await expect(meanTime).toContainText('107');
  await expect(meanTime).not.toContainText('mean shown at');
  const fleet = page.getByRole('region', { name: 'Fleet summary' });
  await expect(fleet.getByText('not measured')).toHaveCount(0);
  await expect(fleet).not.toContainText('average shown at');
  await expect(page.getByTestId('efficiency-formula')).toContainText(
    'Measured builds: 3 · scored builds: 3 · minimum sample for an average: 3.'
  );

  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Analytics', exact: true }).click();
  const averageCard = page.getByTestId('analytics-average-efficiency');
  await expect(averageCard).not.toContainText('not measured');
  await expect(averageCard).toContainText('/100');
  await expect(averageCard).toContainText('3 scored · 3 measured · average shown at 3+ scored builds');
});

const NOT_RUN_SUFFIX = ' (not run on the current files)';

function fastCheckBlockerLabels(): string[] {
  return BUILD_REQUIRED_CHECK_IDS.map(
    (id) => `${BUILD_REQUIRED_CHECK_NAMES[id]}${NOT_RUN_SUFFIX}`
  );
}

test('Deployment names a missing sandbox result as the preview blocker', async ({ page }) => {
  const project = gateProject('proj-e2e-no-sandbox', 'No Sandbox Preview', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'missing',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '6/6 checks that ran passed · Preview blocked: no real sandbox result is recorded for the current files. Run the sandbox checks (install, tsc, build and tests) before publishing a preview.'
  );
  await expect(page.getByText('Preview blocked', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Fix these checks before publishing a preview');
  await expect(notice).toContainText('Preview blocked: no real sandbox result is recorded for the current files.');
  await expect(notice.getByRole('listitem')).toHaveText(fastCheckBlockerLabels());
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(previewPublishButton(page)).toBeDisabled();
});

test('Deployment names a stale sandbox result as the preview blocker', async ({ page }) => {
  const project = gateProject('proj-e2e-stale-sandbox', 'Stale Sandbox Preview', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'stale',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '6/6 checks that ran passed · Preview blocked: the real sandbox check ran on older files. Run the sandbox checks again before publishing a preview.'
  );
  await expect(page.getByText('Preview blocked', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Fix these checks before publishing a preview');
  await expect(notice).toContainText('Preview blocked: the real sandbox check ran on older files.');
  await expect(notice.getByRole('listitem')).toHaveText(fastCheckBlockerLabels());
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(previewPublishButton(page)).toBeDisabled();
});

test('Deployment keeps preview readiness separate from the promotion full-stack check', async ({ page }) => {
  const project = gateProject('proj-e2e-preview-open', 'Preview Open Build', {
    fastPassed: true,
    fullStackPassed: false,
    sandbox: 'fresh',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '4/4 checks that ran passed · 2 did not run in this environment · Preview checks passing · promotion needs the real full-stack check'
  );
  await expect(page.getByText('Preview checks passing', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Ready to publish a preview');
  await expect(notice).toContainText(
    'Preview gate open: 4/4 verification checks that ran passed. The full-stack check is only required before the build is ready to deploy. 2 check(s) did not run in this environment and are not counted.'
  );
  await expect(notice).not.toContainText('Fix these checks before publishing');
  const promotionNotice = page.getByTestId('promotion-gate-notice');
  await expect(promotionNotice).toContainText('Production release still needs the real full-stack check');
  await expect(promotionNotice).toContainText('Promotion blocked: the real full-stack check has not passed.');
  await expect(promotionNotice).toContainText(
    '7. API Endpoint Contract & Error Sanitization (not run on the current files)'
  );
  await expect(promotionNotice).toContainText(
    '8. PostgreSQL Schema & Migration Integrity (not run on the current files)'
  );

  // The production release panel uses the same wording for checks that did not run.
  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toContainText('Production checks are not ready');
  await expect(releaseGate.getByRole('listitem')).toHaveText([
    `${FULL_STACK_CHECK_NAMES['api-endpoint-checks']}${NOT_RUN_SUFFIX}`,
    `${FULL_STACK_CHECK_NAMES['database-schema-checks']}${NOT_RUN_SUFFIX}`,
  ]);
  await expect(releaseGate).not.toContainText('(not-run)');
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveText('Verification gate not ready');
  await expect(releaseButton).toHaveAttribute(
    'aria-describedby',
    'release-verification-gate release-client-approval-gate'
  );
});

test('Deployment names a failed fast check as the preview blocker', async ({ page }) => {
  const project = gateProject('proj-e2e-failed-fast-check', 'Failed Fast Check Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
    failedCheckId: 'unit-tests',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  const failedName = BUILD_REQUIRED_CHECK_NAMES['unit-tests'];
  const reason =
    `Preview blocked: 1 required verification check(s) are not passing. Failing checks: ${failedName}. Repair the build before publishing a preview.`;
  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    `5/6 checks that ran passed · ${reason}`
  );
  await expect(page.getByText('Preview blocked', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Fix these checks before publishing a preview');
  await expect(notice).toContainText(reason);
  await expect(notice.getByRole('listitem')).toHaveText([`${failedName} (failed)`]);
  await expect(notice).not.toContainText('not run on the current files');
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(previewPublishButton(page)).toBeDisabled();
});

test('Deployment names a failed full-stack check as the promotion blocker', async ({ page }) => {
  const project = gateProject('proj-e2e-failed-full-stack', 'Failed Full-Stack Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
    failedCheckId: 'api-endpoint-checks',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '5/6 checks that ran passed · Preview checks passing · promotion needs the real full-stack check'
  );
  await expect(page.getByText('Preview checks passing', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Ready to publish a preview');
  await expect(notice).toContainText(
    'Preview gate open: 5/6 verification checks that ran passed. The full-stack check is only required before the build is ready to deploy.'
  );
  await expect(notice).not.toContainText('Fix these checks before publishing');
  const failedRow = '7. API Endpoint Contract & Error Sanitization (failed)';
  const promotionNotice = page.getByTestId('promotion-gate-notice');
  await expect(promotionNotice).toContainText('Production release still needs the real full-stack check');
  await expect(promotionNotice).toContainText(
    'Promotion blocked: the real full-stack check has not passed. It must run the app, apply its SQL migrations to Postgres, and call its API against Postgres before this build is ready to deploy.'
  );
  await expect(promotionNotice.getByRole('listitem')).toHaveText([failedRow]);
  await expect(promotionNotice).not.toContainText('not run on the current files');

  // The production release control reads the promotion gate too, so a failed
  // full-stack check must also block the release button itself.
  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toHaveAttribute('role', 'status');
  await expect(releaseGate).toHaveAttribute('aria-live', 'polite');
  await expect(releaseGate).toContainText('Production checks are not ready');
  await expect(releaseGate).toContainText(
    'Promotion blocked: the real full-stack check has not passed. It must run the app, apply its SQL migrations to Postgres, and call its API against Postgres before this build is ready to deploy.'
  );
  await expect(releaseGate.getByRole('listitem')).toHaveText([failedRow]);
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveText('Verification gate not ready');
  await expect(releaseButton).toHaveAttribute(
    'aria-describedby',
    'release-verification-gate release-client-approval-gate'
  );
});

test('Deployment shows the open gate when sandbox and full-stack checks pass', async ({ page }) => {
  const project = gateProject('proj-e2e-all-passed', 'All Checks Fresh Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '6/6 checks that ran passed · Preview checks passing · promotion checks passing'
  );
  await expect(page.getByText('Preview checks passing', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Ready to publish');
  await expect(notice).toContainText(
    'Promotion gate open: 6/6 verification checks that ran passed, including the real full-stack check on the current files.'
  );
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);

  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toContainText('Production checks passed');
  await expect(releaseGate).toHaveAttribute('role', 'status');
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveText('Waiting for client approval');
  await expect(releaseButton).toHaveAttribute('aria-describedby', 'release-client-approval-gate');
});

test('Deployment treats a repaired check as passing and opens both gates', async ({ page }) => {
  const project = gateProject('proj-e2e-repaired-check', 'Repaired Check Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
    repairedCheckId: 'typescript-validation',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '6/6 checks that ran passed · Preview checks passing · promotion checks passing'
  );
  await expect(page.getByText('Preview checks passing', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Ready to publish');
  await expect(notice).toContainText(
    'Promotion gate open: 6/6 verification checks that ran passed, including the real full-stack check on the current files.'
  );
  await expect(notice).not.toContainText('(repaired)');
  await expect(notice).not.toContainText('not run on the current files');
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(page.getByTestId('release-verification-gate')).toContainText('Production checks passed');
  await expect(page.getByTestId('create-production-release')).toHaveText('Waiting for client approval');
});

test('Deployment names a failed database schema check as the promotion blocker', async ({ page }) => {
  const project = gateProject('proj-e2e-failed-schema-check', 'Failed Schema Check Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
    failedCheckId: 'database-schema-checks',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  const failedRow = `${FULL_STACK_CHECK_NAMES['database-schema-checks']} (failed)`;
  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    '5/6 checks that ran passed · Preview checks passing · promotion needs the real full-stack check'
  );
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Ready to publish a preview');
  await expect(notice).toContainText(
    'Preview gate open: 5/6 verification checks that ran passed. The full-stack check is only required before the build is ready to deploy.'
  );
  const promotionNotice = page.getByTestId('promotion-gate-notice');
  await expect(promotionNotice).toHaveAttribute('role', 'status');
  await expect(promotionNotice).toHaveAttribute('aria-live', 'polite');
  await expect(promotionNotice).toContainText(
    'Promotion blocked: the real full-stack check has not passed. It must run the app, apply its SQL migrations to Postgres, and call its API against Postgres before this build is ready to deploy.'
  );
  await expect(promotionNotice.getByRole('listitem')).toHaveText([failedRow]);
  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toContainText('Production checks are not ready');
  await expect(releaseGate.getByRole('listitem')).toHaveText([failedRow]);
  await expect(page.getByTestId('create-production-release')).toHaveText('Verification gate not ready');
});

test('Deployment blocks preview on a stale sandbox even when the full-stack row also failed', async ({ page }) => {
  const project = gateProject('proj-e2e-stale-failed-full-stack', 'Stale Failed Full-Stack Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'stale',
    failedCheckId: 'api-endpoint-checks',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  const failedRow = `${FULL_STACK_CHECK_NAMES['api-endpoint-checks']} (failed)`;
  const notRunRow = `${FULL_STACK_CHECK_NAMES['database-schema-checks']}${NOT_RUN_SUFFIX}`;
  const stalePreview =
    'Preview blocked: the real sandbox check ran on older files. Run the sandbox checks again before publishing a preview.';
  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    `5/6 checks that ran passed · ${stalePreview}`
  );
  await expect(page.getByText('Preview blocked', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Fix these checks before publishing a preview');
  await expect(notice).toContainText(stalePreview);
  await expect(notice.getByRole('listitem')).toHaveText(fastCheckBlockerLabels());
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(previewPublishButton(page)).toBeDisabled();

  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toContainText('Production checks are not ready');
  await expect(releaseGate).toContainText(
    'Promotion blocked: the real full-stack check ran on older files. Run the app, apply its SQL migrations to Postgres, and call its API against Postgres again before this build is ready to deploy.'
  );
  await expect(releaseGate.getByRole('listitem')).toHaveText([failedRow, notRunRow]);
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveText('Verification gate not ready');
});

test('Deployment says no verification checks ran when a build has no check rows', async ({ page }) => {
  const project = gateProject('proj-e2e-no-checks', 'No Check Rows Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'missing',
  });
  project.checks = [];
  project.sandboxVerification = undefined;
  project.status = 'running';
  project.elapsedSeconds = null;
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('preview-verification-summary')).toContainText(
    'No verification checks ran · Preview is staged, not verified'
  );
  await expect(page.getByText('Preview blocked', { exact: true })).toBeVisible();
  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Fix these checks before publishing a preview');
  await expect(notice).toContainText(
    'Preview blocked: no verification checks have been recorded for this build. Run the checks first.'
  );
  await expect(notice.getByRole('listitem')).toHaveText(fastCheckBlockerLabels());
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(previewPublishButton(page)).toBeDisabled();

  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toContainText('Production checks are not ready');
  await expect(releaseGate).toContainText(
    'Promotion blocked: no verification checks have been recorded for this build. Run the checks first.'
  );
  await expect(releaseGate.getByRole('listitem')).toHaveText([
    ...fastCheckBlockerLabels(),
    `${FULL_STACK_CHECK_NAMES['api-endpoint-checks']}${NOT_RUN_SUFFIX}`,
    `${FULL_STACK_CHECK_NAMES['database-schema-checks']}${NOT_RUN_SUFFIX}`,
  ]);
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveText('Verification gate not ready');
});

async function expectNoticeFitsPhone(page: Page, notice: Locator) {
  const metrics = await notice.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    let widestOverflow = 0;
    for (const node of [element, ...Array.from(element.querySelectorAll('*'))]) {
      widestOverflow = Math.max(widestOverflow, node.scrollWidth - node.clientWidth);
    }
    return {
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      widestOverflow,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(metrics.left).toBeGreaterThanOrEqual(0);
  expect(metrics.right).toBeLessThanOrEqual(metrics.viewport + 1);
  expect(metrics.widestOverflow).toBeLessThanOrEqual(1);
  expect(metrics.pageOverflow).toBeLessThanOrEqual(1);
}

test('Deployment gate notices fit phone width and link disabled buttons to their notices', async ({ page }) => {
  const project = gateProject('proj-e2e-phone-gate', 'Phone Gate Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
    failedCheckId: 'unit-tests',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);
  await page.setViewportSize({ width: 390, height: 844 });

  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute('role', 'status');
  await expect(notice).toHaveAttribute('aria-live', 'polite');
  const publishButton = previewPublishButton(page);
  await expect(publishButton).toBeDisabled();
  await expect(publishButton).toHaveAttribute('aria-describedby', 'deploy-gate-notice');
  await expectNoticeFitsPhone(page, notice);

  const releaseGate = page.getByTestId('release-verification-gate');
  await expect(releaseGate).toBeVisible();
  await expect(releaseGate).toHaveAttribute('role', 'status');
  await expect(releaseGate).toHaveAttribute('aria-live', 'polite');
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveAttribute(
    'aria-describedby',
    'release-verification-gate release-client-approval-gate'
  );
  await expectNoticeFitsPhone(page, releaseGate);
  await expectNoticeFitsPhone(page, page.getByTestId('release-client-approval-gate'));
});

test('Deployment promotion notice fits phone width when the full-stack checks did not run', async ({ page }) => {
  const project = gateProject('proj-e2e-phone-promotion', 'Phone Promotion Build', {
    fastPassed: true,
    fullStackPassed: false,
    sandbox: 'fresh',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);
  await page.setViewportSize({ width: 390, height: 844 });

  const notice = page.getByTestId('deploy-gate-notice');
  await expect(notice).toContainText('Ready to publish a preview');
  await expect(notice).toHaveAttribute('role', 'status');
  await expect(notice).toHaveAttribute('aria-live', 'polite');
  await expectNoticeFitsPhone(page, notice);

  const promotionNotice = page.getByTestId('promotion-gate-notice');
  await expect(promotionNotice).toBeVisible();
  await expect(promotionNotice).toHaveAttribute('role', 'status');
  await expect(promotionNotice).toHaveAttribute('aria-live', 'polite');
  await expect(promotionNotice.getByRole('listitem')).toHaveText([
    `${FULL_STACK_CHECK_NAMES['api-endpoint-checks']}${NOT_RUN_SUFFIX}`,
    `${FULL_STACK_CHECK_NAMES['database-schema-checks']}${NOT_RUN_SUFFIX}`,
  ]);
  await expectNoticeFitsPhone(page, promotionNotice);

  const publishButton = previewPublishButton(page);
  await expect(publishButton).toBeDisabled();
  await expect(publishButton).toHaveAttribute('aria-describedby', 'client-review-gate');
  await expectNoticeFitsPhone(page, page.getByTestId('release-verification-gate'));
});

test('Test results repairs a controlled fault locally without calling a model', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  const requests: AgentExecuteRequest[] = [];
  await page.route('**/api/agents/execute', async (route) => {
    requests.push(route.request().postDataJSON() as AgentExecuteRequest);
    await route.fulfill({ status: 500, json: { error: { message: 'Unexpected model call.' } } });
  });
  await signIn(page);
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Test results', exact: true }).click();

  await page.getByRole('button', { name: 'Inject Controlled Build Error' }).click();
  await page.getByRole('button', { name: 'Run Review & Repair Agent' }).click();
  await expect(page.getByTestId('repair-notice')).toContainText(
    'Local controlled-fault repair patched 1 file(s). Every check that ran passes.'
  );
  expect(requests).toHaveLength(0);
  await expect(
    page.getByText(
      'Replaced the controlled fault literal in src/app/page.tsx and re-ran the verification pipeline.'
    )
  ).toBeVisible();
  await expect(page.getByText(/RESOLVED & RE-VERIFIED/)).toBeVisible();
});

test('Review and Repair sends other failed checks to the saved Review & Repair agent model', async ({ page }) => {
  const base = buildTestProject();
  const failedCheck = checkRow('typescript-validation', 'failed');
  const project: BuildProject = {
    ...base,
    id: 'proj-e2e-model-repair',
    name: 'Model Repair Build',
    status: 'failed',
    checks: [failedCheck],
  };
  const repairedProject: BuildProject = {
    ...project,
    status: 'running',
    checks: [checkRow('typescript-validation', 'repaired')],
    repairs: [
      {
        id: 'repair-model-1',
        attemptNumber: 1,
        timestamp: '2026-01-01T00:00:00.000Z',
        checkId: 'typescript-validation',
        failureSymptom: 'TypeScript Type Checker failed',
        rootCause: 'Syntax error in the page component.',
        targetFile: 'src/app/page.tsx',
        patchSummary:
          'Model repair via glm-5.3-flash updated 1 file(s): Fixed the page syntax.',
        resolved: true,
        durationMs: 1200,
      },
    ],
    checkpointVersion: project.checkpointVersion + 1,
  };
  await stubWorkspaceApis(page, { projects: [project] });
  const requests: AgentExecuteRequest[] = [];
  await page.route('**/api/agents/execute', async (route) => {
    requests.push(route.request().postDataJSON() as AgentExecuteRequest);
    await route.fulfill({
      status: 200,
      json: {
        project: repairedProject,
        execution: {
          agentId: 'review-repair-agent',
          model: 'glm-5.3-flash',
          latencyMs: 1200,
          promptTokens: 10,
          completionTokens: 20,
          totalTokens: 30,
          changedPaths: ['src/app/page.tsx'],
        },
      },
    });
  });
  await signIn(page);
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Test results', exact: true }).click();
  await page.getByRole('button', { name: 'Run Review & Repair Agent' }).click();

  await expect(page.getByTestId('repair-notice')).toContainText(
    'review-repair-agent completed with glm-5.3-flash'
  );
  await expect(page.getByText('Repair Attempts Used: 1 / 3 Max')).toBeVisible();
  await expect(
    page.getByText(/Model repair via glm-5\.3-flash updated 1 file\(s\)/)
  ).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.mode).toBe('targeted');
  expect(requests[0]?.agentId).toBe('review-repair-agent');
  expect(requests[0]?.directive).toContain('TypeScript Type Checker');
});

test('Build history lists saved checkpoints and restores the selected version', async ({ page }) => {
  const project = buildTestProject();
  const restoredProject: BuildProject = {
    ...project,
    name: 'Restored Snapshot Build',
    checkpointVersion: 3,
  };
  await stubWorkspaceApis(page, { projects: [project] });
  const requests = await stubCheckpointRoute(page, ({ method }) => {
    if (method === 'GET') {
      return {
        json: {
          checkpoints: [
            {
              projectId: project.id,
              checkpointVersion: 2,
              savedAt: '2026-01-02T00:00:00.000Z',
            },
            {
              projectId: project.id,
              checkpointVersion: 1,
              savedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      };
    }
    return { json: { project: restoredProject } };
  });

  const panel = await openBuildHistoryCheckpoints(page);
  await expect(panel).toContainText('v2');
  await expect(panel).toContainText('v1');
  await expect(panel).toContainText('2026-01-02 00:00:00 UTC');
  await panel.getByRole('button', { name: 'Restore checkpoint v2' }).click();

  await expect(page.getByTestId('checkpoint-notice')).toContainText(
    'Restored checkpoint v2'
  );
  expect(requests.filter((entry) => entry.method === 'POST')).toEqual([
    {
      method: 'POST',
      path: `/api/projects/${project.id}/checkpoints`,
      checkpointVersion: 2,
    },
  ]);
  await expect(
    page.getByRole('heading', { name: 'Restored Snapshot Build' })
  ).toBeVisible();
});

test('Build history checkpoint panel shows the empty state when no checkpoints exist', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  const requests = await stubCheckpointRoute(page, ({ method }) =>
    method === 'GET'
      ? { json: { checkpoints: [] } }
      : { status: 405, json: { error: 'Unexpected checkpoint write.' } }
  );

  const panel = await openBuildHistoryCheckpoints(page);

  await expect(panel).toContainText('Current v1');
  await expect(panel).toContainText('No checkpoints saved for this build yet.');
  await expect(panel).toContainText('Click Save Checkpoint (+1) to create one.');
  await expect(panel.getByRole('button', { name: /Restore checkpoint/ })).toHaveCount(0);
  expect(requests.length).toBeGreaterThan(0);
  expect(
    requests.every(
      (entry) =>
        entry.method === 'GET' &&
        entry.path === `/api/projects/${project.id}/checkpoints`
    )
  ).toBe(true);
});

test('Build history checkpoint panel shows an error and reloads from Try again', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  let failRequests = true;
  const requests = await stubCheckpointRoute(page, ({ method }) => {
    if (method !== 'GET') {
      return { status: 405, json: { error: 'Unexpected checkpoint write.' } };
    }
    if (failRequests) {
      return { status: 503, json: { error: 'Checkpoint store is unavailable.' } };
    }
    return {
      json: {
        checkpoints: [
          {
            projectId: project.id,
            checkpointVersion: 1,
            savedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    };
  });

  const panel = await openBuildHistoryCheckpoints(page);

  await expect(panel.getByRole('alert')).toContainText('Checkpoint store is unavailable.');
  await expect(panel.getByRole('button', { name: 'Restore checkpoint v1' })).toHaveCount(0);
  const requestsBeforeRetry = requests.length;

  failRequests = false;
  await panel.getByRole('button', { name: 'Try again' }).click();

  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel).toContainText('2026-01-01 00:00:00 UTC');
  await expect(panel.getByRole('button', { name: 'Restore checkpoint v1' })).toBeEnabled();
  expect(requests.length).toBeGreaterThan(requestsBeforeRetry);
  expect(requests.every((entry) => entry.method === 'GET')).toBe(true);
});

test('Build history checkpoint panel lets viewers see checkpoints but not restore them', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project], role: 'viewer' });
  const requests = await stubCheckpointRoute(page, ({ method }) =>
    method === 'GET'
      ? {
          json: {
            checkpoints: [
              {
                projectId: project.id,
                checkpointVersion: 1,
                savedAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        }
      : { status: 403, json: { error: 'Viewers cannot restore checkpoints.' } }
  );

  const panel = await openBuildHistoryCheckpoints(page);

  await expect(panel).toContainText('Current v1');
  await expect(panel).toContainText('2026-01-01 00:00:00 UTC');
  await expect(panel).toContainText('Read-only access cannot restore checkpoints.');
  await expect(
    panel.getByRole('button', { name: 'Restore checkpoint v1' })
  ).toBeDisabled();
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((entry) => entry.method === 'GET')).toBe(true);
});

test('Deployment shows an empty state when a build has no env template', async ({ page }) => {
  const project = buildTestProject();
  await stubWorkspaceApis(page, { projects: [project] });
  await stubDeploymentApis(page, project);
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('env-template-empty')).toContainText(
    'No .env.example file exists in this build'
  );
  await expect(page.getByText('OLLAMA_API_KEY=""')).toHaveCount(0);
  await expect(
    page.getByText('OLLAMA_BASE_URL="https://ollama.com/v1"')
  ).toHaveCount(0);
});

test('Test results shows Not Verified when no checks ran', async ({ page }) => {
  const project = gateProject('proj-e2e-unverified', 'No Checks Ran Build', {
    fastPassed: false,
    fullStackPassed: false,
    sandbox: 'missing',
  });
  await stubWorkspaceApis(page, { projects: [project] });
  await signIn(page);
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('button', { name: 'Test results', exact: true })
    .click();

  const banner = page.getByTestId('verification-banner');
  await expect(banner).toContainText('Not Verified: No Pipeline Checks Have Run');
  await expect(banner).toContainText('No verification checks have run yet.');
  await expect(banner).not.toContainText('Build Verified');
});

test('Build history disables retention, checkpoint and delete controls for viewers', async ({ page }) => {
  const first = {
    ...buildTestProject(),
    id: 'proj-e2e-viewer-one',
    name: 'Viewer Build One',
  };
  const second = {
    ...buildTestProject(),
    id: 'proj-e2e-viewer-two',
    name: 'Viewer Build Two',
  };
  await stubWorkspaceApis(page, { projects: [first, second], role: 'viewer' });
  const checkpointRequests = await stubCheckpointRoute(page, () => ({
    json: { checkpoints: [] },
  }));
  await signIn(page);
  await page
    .getByRole('navigation', { name: 'Primary' })
    .getByRole('button', { name: 'Build history', exact: true })
    .click();

  await expect(page.locator('#retention-select')).toBeDisabled();
  await expect(
    page.getByText('Read-only access cannot change retention.')
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Save Checkpoint (+1)' }).first()
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: `Delete project ${first.name}` })
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Checkpoints', exact: true }).first()
  ).toBeEnabled();
  await expect(page.getByText('Not verified', { exact: true })).toHaveCount(2);

  await page
    .getByRole('button', { name: 'Checkpoints', exact: true })
    .first()
    .click();
  const panel = page.getByTestId('checkpoint-panel');
  await expect(panel).toContainText('Read-only access cannot create checkpoints.');
  await expect(panel).toContainText('Read-only access cannot restore checkpoints.');
  expect(checkpointRequests.length).toBeGreaterThan(0);
  expect(checkpointRequests.every((entry) => entry.method === 'GET')).toBe(true);
});

test('Deployment blocks publish until the authorization box is checked', async ({ page }) => {
  const project = gateProject(
    'proj-e2e-authorization-gate',
    'Authorization Gate Build',
    { fastPassed: true, fullStackPassed: true, sandbox: 'fresh' }
  );
  await stubWorkspaceApis(page, { projects: [project], isAdmin: true });
  await stubDeploymentApis(page, project);
  await page.route(`**/api/projects/${project.id}/review-links`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        checkpointVersion: project.checkpointVersion,
        currentBuildKey: 'browser-test-build',
        approved: true,
        link: null,
        linkIsCurrent: false,
      },
    })
  );
  const deployRequests: Array<{
    userAuthorized?: boolean;
    project?: { id?: string };
  }> = [];
  await page.route('**/api/deploy', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    deployRequests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      json: { deployed: true, message: 'Preview published to Cloudflare Workers.' },
    });
  });
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('client-review-gate')).toContainText(
    'Client approval received'
  );
  const form = page.locator('form').filter({ hasText: 'Publish a preview' });
  const checkbox = form.getByRole('checkbox');
  const publishButton = previewPublishButton(page);
  const authorizationGate = page.getByTestId('deploy-authorization-gate');

  await expect(checkbox).not.toBeChecked();
  await expect(publishButton).toBeDisabled();
  await expect(publishButton).toHaveText('Check authorization to deploy');
  await expect(publishButton).toHaveAttribute(
    'aria-describedby',
    'deploy-authorization-gate'
  );
  await expect(authorizationGate).toContainText(
    'Publishing stays blocked until you check the authorization box.'
  );

  // A scripted submit must stop before any deploy request is sent.
  await form.evaluate((element) => (element as HTMLFormElement).requestSubmit());
  await expect(page.getByTestId('deploy-status-banner')).toContainText(
    'Production deployment blocked: You must check the explicit user authorization confirmation gate first.'
  );
  expect(deployRequests).toHaveLength(0);

  await checkbox.check();
  await expect(authorizationGate).toContainText(
    'Authorization is recorded for this build.'
  );
  await expect(publishButton).toBeEnabled();
  await expect(publishButton).toHaveText(
    'Deploy Checkpoint v1 via Cloudflare Workers'
  );
  await expect(publishButton).not.toHaveAttribute(
    'aria-describedby',
    'deploy-authorization-gate'
  );

  await publishButton.click();
  await expect.poll(() => deployRequests.length).toBe(1);
  expect(deployRequests[0]?.project?.id).toBe(project.id);
  expect(deployRequests[0]?.userAuthorized).toBe(true);
  await expect(page.getByTestId('deploy-status-banner')).toContainText(
    'Preview published to Cloudflare Workers.'
  );
});

test('Deployment blocks read-only viewers from publishing', async ({ page }) => {
  const project = gateProject('proj-e2e-viewer-deploy', 'Viewer Deploy Build', {
    fastPassed: true,
    fullStackPassed: true,
    sandbox: 'fresh',
  });
  await stubWorkspaceApis(page, { projects: [project], role: 'viewer' });
  await stubDeploymentApis(page, project);
  await page.route(`**/api/projects/${project.id}/review-links`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        checkpointVersion: project.checkpointVersion,
        currentBuildKey: 'browser-test-build',
        approved: true,
        link: null,
        linkIsCurrent: false,
      },
    })
  );
  const deployRequests: unknown[] = [];
  await page.route('**/api/deploy', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    deployRequests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 403,
      json: { error: 'Forbidden' },
    });
  });
  await signIn(page);
  await openDeployment(page);

  const form = page.locator('form').filter({ hasText: 'Publish a preview' });
  const checkbox = form.getByRole('checkbox');
  const publishButton = previewPublishButton(page);
  await expect(page.getByTestId('deploy-viewer-gate')).toContainText(
    'Read-only access cannot publish this build.'
  );
  await expect(checkbox).toBeDisabled();
  await expect(publishButton).toBeDisabled();
  await expect(publishButton).toHaveText('Read-only access cannot deploy');
  await expect(publishButton).toHaveAttribute(
    'aria-describedby',
    'deploy-viewer-gate'
  );
  await expect(page.getByTestId('deploy-authorization-gate')).toContainText(
    'Read-only access cannot authorize a publish.'
  );

  await form.evaluate((element) => (element as HTMLFormElement).requestSubmit());
  await expect(page.getByTestId('deploy-status-banner')).toContainText(
    'Read-only access cannot publish this build.'
  );
  expect(deployRequests).toHaveLength(0);
});

test('Deployment clears authorization when the build changes while open', async ({ page }) => {
  const project = gateProject(
    'proj-e2e-authorization-reset',
    'Authorization Reset Build',
    { fastPassed: true, fullStackPassed: true, sandbox: 'fresh' }
  );
  const updatedFiles = project.files.map((file, index) =>
    index === 0
      ? { ...file, content: `${file.content}\n// rebuilt with feedback` }
      : file
  );
  const updatedProject: BuildProject = {
    ...project,
    files: updatedFiles,
    sandboxVerification: project.sandboxVerification
      ? {
          ...project.sandboxVerification,
          fingerprint: filesFingerprint(updatedFiles),
          rows: project.checks,
        }
      : undefined,
  };
  await stubWorkspaceApis(page, { projects: [project], isAdmin: true });
  await stubDeploymentApis(page, project);
  await page.route(`**/api/projects/${project.id}/review-links`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        checkpointVersion: project.checkpointVersion,
        currentBuildKey: 'browser-test-build',
        approved: true,
        link: null,
        linkIsCurrent: false,
      },
    })
  );
  await page.route('**/api/github/status', (route) =>
    route.fulfill({
      status: 200,
      json: {
        configured: true,
        connected: true,
        login: 'octo-demo',
        scopes: [],
      },
    })
  );
  await page.route(`**/api/projects/${project.id}/github`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        link: {
          owner: 'octo-demo',
          name: 'review-app',
          defaultBranch: 'main',
          htmlUrl: 'https://github.com/octo-demo/review-app',
          privateRepo: false,
          branchName: 'feature/feedback',
          lastPrNumber: 1,
        },
      },
    })
  );
  await page.route(`**/api/projects/${project.id}/github/pr`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        state: 'open',
        feedback: {
          prompt: 'Fix the failing check before merge.',
          reviewComments: [],
          failedChecks: [],
        },
      },
    })
  );
  const buildRequests: Array<{ feedback?: string }> = [];
  await page.route('**/api/build', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    buildRequests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 200,
      json: { project: updatedProject, improved: true },
    });
  });
  await signIn(page);
  await openDeployment(page);

  await expect(page.getByTestId('client-review-gate')).toContainText(
    'Client approval received'
  );
  const form = page.locator('form').filter({ hasText: 'Publish a preview' });
  const checkbox = form.getByRole('checkbox');
  const publishButton = previewPublishButton(page);
  await expect(publishButton).toBeDisabled();
  await checkbox.check();
  await expect(checkbox).toBeChecked();
  await expect(publishButton).toBeEnabled();
  await expect(publishButton).toHaveText(
    'Deploy Checkpoint v1 via Cloudflare Workers'
  );

  const fixButton = page.getByRole('button', { name: 'Fix feedback in next build' });
  await expect(fixButton).toBeVisible();
  await fixButton.click();
  await expect.poll(() => buildRequests.length).toBe(1);
  expect(buildRequests[0]?.feedback).toBe('Fix the failing check before merge.');

  await expect(checkbox).not.toBeChecked();
  await expect(page.getByTestId('client-review-gate')).toContainText(
    'Client approval received'
  );
  await expect(publishButton).toBeDisabled();
  await expect(publishButton).toHaveText('Check authorization to deploy');
  await expect(publishButton).toHaveAttribute(
    'aria-describedby',
    'deploy-authorization-gate'
  );
  await expect(page.getByTestId('deploy-authorization-gate')).toContainText(
    'Publishing stays blocked until you check the authorization box.'
  );
});

