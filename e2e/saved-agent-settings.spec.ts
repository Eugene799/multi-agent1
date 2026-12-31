import { expect, test, type Page } from '@playwright/test';
import { INITIAL_AGENTS, PLATFORM_CONFIG } from '../lib/forgepilot/config';
import { buildTestProject } from './fixtures';

// The full 50-agent table is large, and tracing its DOM updates makes this
// saved-settings flow take too long. Keep tracing off for this file only.
test.use({ trace: 'off' });

type AgentExecuteRequest = {
  mode?: string;
  agentId?: string;
  jobDescription?: string;
  agentModels?: Record<string, string>;
  agentPrompts?: Record<string, string>;
  project?: { id?: string; concurrencyLimit?: number };
};

const user = {
  id: 'browser-test-user',
  email: 'browser@example.test',
  name: 'Browser Test',
  workspaceId: 'browser-test-workspace',
  workspaceName: 'Browser Test Workspace',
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

test('saved per-agent prompts and models are sent on Auto Router runs and load back after reload', async ({ page }) => {
  const project = buildTestProject();
  // One completed Web3 task makes the Active in Session filter list only Web3,
  // which keeps the agents page small.
  project.tasks = [
    {
      id: 'task-web3-saved',
      title: 'Web3 saved prompt check',
      description: 'Completed Web3 task.',
      agentId: 'web3',
      dependencies: [],
      wave: 1,
      priority: 'high',
      status: 'completed',
      assignedModel: 'deepseek-r1:32b',
      durationMs: 10,
      retryCount: 0,
      targetFiles: [],
    },
  ];
  let savedAgents:
    | Array<{ id: string; systemPrompt: string; assignedModel: string }>
    | undefined;
  const projectSaveBodies: Array<{
    agents?: Array<{ id: string; systemPrompt: string; assignedModel: string }>;
  }> = [];
  const executeRequests: AgentExecuteRequest[] = [];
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
      const body = route.request().postDataJSON() as {
        agents?: Array<{ id: string; systemPrompt: string; assignedModel: string }>;
      };
      projectSaveBodies.push(body);
      if (Array.isArray(body.agents)) savedAgents = body.agents;
      await route.fulfill({ status: 200, json: { ok: true, updatedAt: new Date().toISOString() } });
      return;
    }
    await route.fulfill({
      status: 200,
      json: {
        projects: [project],
        ...(savedAgents ? { agents: savedAgents } : {}),
        concurrencyLimit: PLATFORM_CONFIG.defaultConcurrency,
        retentionDays: 30,
      },
    });
  });
  await page.route('**/api/agents/execute', async (route) => {
    const body = route.request().postDataJSON() as AgentExecuteRequest;
    executeRequests.push(body);
    await route.fulfill({
      status: 200,
      json: {
        project,
        decision: {
          lead: 'web3',
          supporting: ['security', 'frontend'],
          reason: 'Test route.',
          order: ['frontend', 'web3', 'security'],
        },
        executions: ['frontend-engineer', 'web3', 'security-agent'].map((agentId) => ({
          agentId,
          model: 'kimi-k2.7-code',
          latencyMs: 50,
          promptTokens: 6,
          completionTokens: 4,
          totalTokens: 10,
          changedPaths: [],
        })),
      },
    });
  });
  await signIn(page);

  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(
    page.getByText(/using each routed agent's saved model and prompt/i)
  ).toBeVisible();
  await page.getByRole('button', { name: /Active in Session \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.locator('tr').filter({ hasText: '(web3)' }).click();
  const promptField = page.locator('#agent-system-prompt');
  await expect(promptField.locator('..')).toContainText(
    'Used when you dispatch this agent directly or through Auto Router. New builds use the Software Architect system prompt; improvements use the Review & Repair system prompt.'
  );
  await promptField.fill('Saved Web3 prompt for Auto Router checks.');
  const modelSelect = page.getByLabel('Saved model for Web3');
  await modelSelect.selectOption({ index: 1 });
  const selectedModel = await modelSelect.inputValue();
  await page.getByRole('button', { name: 'Save Agent Configuration' }).click();
  await expect(page.getByText('Saved specification for Web3.')).toBeVisible();
  await expect.poll(() => projectSaveBodies.length).toBeGreaterThan(0);
  const postedWeb3 = projectSaveBodies
    .at(-1)
    ?.agents?.find((agent) => agent.id === 'web3');
  expect(postedWeb3?.systemPrompt).toBe('Saved Web3 prompt for Auto Router checks.');
  expect(postedWeb3?.assignedModel).toBe(selectedModel);

  const autoForm = page.locator('form').filter({
    has: page.getByRole('button', { name: 'Dispatch Auto-Routed Team' }),
  });
  await expect(autoForm).toContainText('Execution Order: frontend → web3 → security');
  await autoForm.getByRole('button', { name: 'Dispatch Auto-Routed Team' }).click();
  await expect.poll(() => executeRequests.length).toBe(1);
  expect(executeRequests[0]?.mode).toBe('auto');
  expect(executeRequests[0]?.agentPrompts?.['web3']).toBe('Saved Web3 prompt for Auto Router checks.');
  expect(executeRequests[0]?.agentModels?.['web3']).toBe(selectedModel);
  expect(executeRequests[0]?.agentPrompts?.['frontend-engineer']?.length).toBeGreaterThan(0);
  await expect(
    page.getByText(/Auto Router ran frontend-engineer, web3, security-agent in parallel/)
  ).toBeVisible();

  await signIn(page);
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: /Active in Session \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.locator('tr').filter({ hasText: '(web3)' }).click();
  await expect(page.locator('#agent-system-prompt')).toHaveValue('Saved Web3 prompt for Auto Router checks.');
  await expect(page.getByLabel('Saved model for Web3')).toHaveValue(selectedModel);
});

type SavedAgentRecord = {
  id: string;
  systemPrompt: string;
  assignedModel: string;
  timeoutMs?: number;
};

type SavedProjectRecord = {
  id?: string;
  concurrencyLimit?: number;
};

type PlatformSaveBody = {
  agents?: SavedAgentRecord[];
  projects?: SavedProjectRecord[];
  concurrencyLimit?: number;
};

const DEFAULT_WEB3 = INITIAL_AGENTS.find((agent) => agent.id === 'web3')!;

function web3TaskProject() {
  const project = buildTestProject();
  project.tasks = [
    {
      id: 'task-web3-saved',
      title: 'Web3 saved prompt check',
      description: 'Completed Web3 task.',
      agentId: 'web3',
      dependencies: [],
      wave: 1,
      priority: 'high',
      status: 'completed',
      assignedModel: 'deepseek-r1:32b',
      durationMs: 10,
      retryCount: 0,
      targetFiles: [],
    },
  ];
  return project;
}

/**
 * Serves one saved project and agent catalog through routed APIs, and keeps
 * the latest POSTed state so reloads see what the UI saved.
 */
async function openAgentSettings(page: Page) {
  const project = web3TaskProject();
  let savedAgents: SavedAgentRecord[] | undefined;
  let savedProjects: SavedProjectRecord[] = [project];
  let savedConcurrency = PLATFORM_CONFIG.defaultConcurrency;
  const saveBodies: PlatformSaveBody[] = [];
  const executeRequests: AgentExecuteRequest[] = [];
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
      const body = route.request().postDataJSON() as PlatformSaveBody;
      saveBodies.push(body);
      if (Array.isArray(body.agents)) savedAgents = body.agents;
      if (Array.isArray(body.projects)) savedProjects = body.projects;
      if (typeof body.concurrencyLimit === 'number') savedConcurrency = body.concurrencyLimit;
      await route.fulfill({ status: 200, json: { ok: true, updatedAt: new Date().toISOString() } });
      return;
    }
    await route.fulfill({
      status: 200,
      json: {
        projects: savedProjects,
        ...(savedAgents ? { agents: savedAgents } : {}),
        concurrencyLimit: savedConcurrency,
        retentionDays: 30,
      },
    });
  });
  await page.route('**/api/agents/execute', async (route) => {
    const body = route.request().postDataJSON() as AgentExecuteRequest;
    executeRequests.push(body);
    await route.fulfill({
      status: 200,
      json: {
        project,
        decision: {
          lead: 'web3',
          supporting: ['security', 'frontend'],
          reason: 'Test route.',
          order: ['frontend', 'web3', 'security'],
        },
        executions: ['frontend-engineer', 'web3', 'security-agent'].map((agentId) => ({
          agentId,
          model: body.agentModels?.[agentId] ?? 'kimi-k2.7-code',
          latencyMs: 50,
          promptTokens: 6,
          completionTokens: 4,
          totalTokens: 10,
          changedPaths: [],
        })),
      },
    });
  });
  await signIn(page);
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: /Active in Session \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  return {
    project,
    saveBodies,
    executeRequests,
    savedAgents: () => savedAgents,
    savedProjects: () => savedProjects,
    savedConcurrency: () => savedConcurrency,
  };
}

test('Clearing a Web3 prompt is rejected with a clear message and Reset Defaults restores the catalog settings', async ({ page }) => {
  const harness = await openAgentSettings(page);
  await page.locator('tr').filter({ hasText: '(web3)' }).click();
  const promptField = page.locator('#agent-system-prompt');
  await promptField.fill('Temporary Web3 prompt to clear.');
  const modelSelect = page.getByLabel('Saved model for Web3');
  const optionValues = await modelSelect
    .locator('option')
    .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
  const customModel = optionValues.find((value) => value !== DEFAULT_WEB3.assignedModel)!;
  expect(customModel).toBeTruthy();
  await modelSelect.selectOption(customModel);
  await page.getByRole('button', { name: 'Save Agent Configuration' }).click();
  await expect
    .poll(() => harness.savedAgents()?.find((agent) => agent.id === 'web3')?.systemPrompt)
    .toBe('Temporary Web3 prompt to clear.');
  await expect
    .poll(() => harness.savedAgents()?.find((agent) => agent.id === 'web3')?.assignedModel)
    .toBe(customModel);

  // An empty prompt is rejected on save instead of becoming a saved value
  // that makes every later Auto Router request fail.
  const savesBeforeClear = harness.saveBodies.length;
  await promptField.fill('   ');
  await page.getByRole('button', { name: 'Save Agent Configuration' }).click();
  await expect(
    page.getByRole('alert').filter({
      hasText:
        'Enter a system prompt before saving, or select Reset Defaults to restore the catalog prompt.',
    })
  ).toBeVisible();
  expect(harness.saveBodies).toHaveLength(savesBeforeClear);
  expect(harness.savedAgents()?.find((agent) => agent.id === 'web3')?.systemPrompt).toBe(
    'Temporary Web3 prompt to clear.'
  );

  await page.getByRole('button', { name: 'Reset Defaults' }).click();
  await expect
    .poll(() => harness.savedAgents()?.find((agent) => agent.id === 'web3')?.systemPrompt)
    .toBe(DEFAULT_WEB3.systemPrompt);
  await expect
    .poll(() => harness.savedAgents()?.find((agent) => agent.id === 'web3')?.assignedModel)
    .toBe(DEFAULT_WEB3.assignedModel);

  await signIn(page);
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: /Active in Session \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.locator('tr').filter({ hasText: '(web3)' }).click();
  await expect(page.locator('#agent-system-prompt')).toHaveValue(DEFAULT_WEB3.systemPrompt);
  await expect(page.getByLabel('Saved model for Web3')).toHaveValue(DEFAULT_WEB3.assignedModel);
});

test('Auto Router sends every routed agent and the saved slot limit when slots are fewer than routed agents', async ({ page }) => {
  const harness = await openAgentSettings(page);
  const slider = page.locator('#agent-concurrency-range');
  await slider.evaluate((element) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, '1');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(page.getByText(/Auto Router runs up to 1 routed agents at the same time\./)).toBeVisible();
  await expect.poll(() => harness.savedConcurrency()).toBe(1);
  await expect.poll(() => harness.savedProjects()[0]?.concurrencyLimit).toBe(1);

  const autoForm = page.locator('form').filter({
    has: page.getByRole('button', { name: 'Dispatch Auto-Routed Team' }),
  });
  await expect(autoForm).toContainText('Execution Order: frontend → web3 → security');
  await autoForm.getByRole('button', { name: 'Dispatch Auto-Routed Team' }).click();
  await expect.poll(() => harness.executeRequests.length).toBe(1);
  const request = harness.executeRequests[0]!;
  expect(request.project?.concurrencyLimit).toBe(1);
  for (const agentId of ['frontend-engineer', 'web3', 'security-agent']) {
    expect(request.agentPrompts?.[agentId]?.length).toBeGreaterThan(0);
    expect(request.agentModels?.[agentId]?.length).toBeGreaterThan(0);
  }
  await expect(
    page.getByText(/Auto Router ran frontend-engineer, web3, security-agent in parallel/)
  ).toBeVisible();
});

test('Models tab rejects an invalid custom model identifier before saving it', async ({ page }) => {
  const harness = await openAgentSettings(page);
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Models', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Per-Agent Model Settings (saved for builds and agent runs)' })
  ).toBeVisible();
  await page.locator('#add-custom-model-input').fill('bad model!');
  await page.getByRole('button', { name: 'Add Model ID' }).click();
  await expect(
    page.getByText(
      'Enter a valid Ollama model identifier (e.g. glm-5.3-flash or qwen2.5-coder:32b).',
      { exact: true }
    )
  ).toBeVisible();
  const options = await page
    .getByLabel('Saved model for Web3')
    .locator('option')
    .evaluateAll((items) => items.map((item) => (item as HTMLOptionElement).value));
  expect(options).not.toContain('bad model!');
  expect(harness.saveBodies).toHaveLength(0);
});
