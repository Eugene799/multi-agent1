import { expect, test, type Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import {
  BUILD_REQUIRED_CHECK_IDS,
  BUILD_REQUIRED_CHECK_NAMES,
  FULL_STACK_CHECK_IDS,
  FULL_STACK_CHECK_NAMES,
} from '../lib/forgepilot/build-gates';
import { INITIAL_AGENTS } from '../lib/forgepilot/config';
import type { BuildProject } from '../lib/forgepilot/types';
import { buildTestProject } from './fixtures';
import { E2E_VERIFY_TOKEN } from './test-server';

test.describe.configure({ mode: 'serial' });

const NOT_RUN_SUFFIX = ' (not run on the current files)';

function fastBlockerLabels(): string[] {
  return BUILD_REQUIRED_CHECK_IDS.map(
    (id) => `${BUILD_REQUIRED_CHECK_NAMES[id]}${NOT_RUN_SUFFIX}`
  );
}

function allBlockerLabels(): string[] {
  return [
    ...fastBlockerLabels(),
    ...FULL_STACK_CHECK_IDS.map(
      (id) => `${FULL_STACK_CHECK_NAMES[id]}${NOT_RUN_SUFFIX}`
    ),
  ];
}

function projectWithWeb3Task(id: string, name: string): BuildProject {
  const project = buildTestProject();
  project.id = id;
  project.name = name;
  project.tasks = [
    {
      id: 'task-web3-real-api',
      title: 'Web3 real API check',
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

async function signUpAndSignIn(page: Page, email: string, password: string) {
  const dbPath = process.env.FORGEPILOT_DB_PATH;
  expect(dbPath, 'Playwright config must provide a scratch database path').toBeTruthy();
  await page.goto('/');
  await page.locator('button[aria-pressed]').filter({ hasText: /^Create account$/ }).click();
  await page.getByLabel(/^Name/).fill('Real API Tester');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.locator('form').getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  // Mail is not configured in tests, so no link is sent. Mark the account as
  // verified the same way opening the emailed link would.
  const db = new DatabaseSync(dbPath!);
  try {
    const result = db
      .prepare('UPDATE users SET email_verified_at = ? WHERE email = ?')
      .run(new Date().toISOString(), email);
    expect(result.changes).toBe(1);
  } finally {
    db.close();
  }

  await page.getByRole('button', { name: 'Sign in instead' }).click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
  await expect(page.getByRole('button', { name: 'Build studio' })).toBeVisible();
}

async function saveProjectThroughRealApi(page: Page, project: BuildProject) {
  const stateResponse = await page.request.get('/api/projects');
  expect(stateResponse.ok()).toBe(true);
  const state = (await stateResponse.json()) as {
    agents: unknown[];
    projects: Array<{ id: string }>;
    concurrencyLimit: number;
    retentionDays: number;
  };
  const saveResponse = await page.request.post('/api/projects', {
    data: {
      agents: state.agents.length > 0 ? state.agents : INITIAL_AGENTS,
      projects: [project],
      concurrencyLimit: state.concurrencyLimit,
      retentionDays: state.retentionDays,
      removedProjectIds: state.projects.map((entry) => entry.id),
    },
  });
  expect(saveResponse.ok()).toBe(true);
  const saved = (await saveResponse.json()) as { ok?: boolean; verifyRequested?: boolean };
  expect(saved.ok).toBe(true);
  // Tests blank GITHUB_ACTIONS_TOKEN, so a save never asks GitHub to run.
  expect(saved.verifyRequested).toBe(false);
  await page.reload();
  await expect(page.getByText(project.name, { exact: true }).first()).toBeVisible();
}

async function openDeployment(page: Page) {
  const nav = page.getByRole('navigation', { name: 'Primary' });
  await nav.getByRole('button', { name: 'Deployment', exact: true }).click();
  await expect(page.getByTestId('preview-verification-summary')).toBeVisible();
}

test('real signup, saved build, Deployment gate and release panel, then a sandbox result opens the gate', async ({ page }) => {
  const password = 'real-api-password-1';
  await signUpAndSignIn(page, 'real-api-gate@example.test', password);

  const project = projectWithWeb3Task('proj-e2e-real-gate', 'Real API Gate Build');
  await saveProjectThroughRealApi(page, project);
  await openDeployment(page);

  // Real APIs: the saved build has no sandbox result and no check rows.
  await expect(page.getByTestId('preview-verification-summary')).toHaveText(
    'No verification checks ran · Preview is staged, not verified'
  );
  const deployNotice = page.getByTestId('deploy-gate-notice');
  await expect(deployNotice).toContainText('Fix these checks before publishing a preview');
  await expect(deployNotice).toContainText(
    'Preview blocked: no verification checks have been recorded for this build. Run the checks first.'
  );
  await expect(deployNotice.getByRole('listitem')).toHaveText(fastBlockerLabels());
  const releaseGate = page.getByTestId('release-verification-gate');
  // The first real request to the releases route compiles it in dev mode.
  await expect(releaseGate).toContainText('Production checks are not ready', { timeout: 30_000 });
  await expect(releaseGate).toContainText(
    'Promotion blocked: no verification checks have been recorded for this build. Run the checks first.'
  );
  await expect(releaseGate.getByRole('listitem')).toHaveText(allBlockerLabels());
  await expect(releaseGate).not.toContainText('(not-run)');
  const releaseButton = page.getByTestId('create-production-release');
  await expect(releaseButton).toBeDisabled();
  await expect(releaseButton).toHaveText('Verification gate not ready');

  // A local fake runner uses the same authenticated verify API as the workflow.
  const meResponse = await page.request.get('/api/auth/me');
  expect(meResponse.ok()).toBe(true);
  const me = (await meResponse.json()) as { user: { workspaceId: string } };
  const headers = {
    Authorization: `Bearer ${E2E_VERIFY_TOKEN}`,
    'x-forgepilot-workspace': me.user.workspaceId,
  };
  const queueResponse = await page.request.get('/api/verify?limit=10', { headers });
  expect(queueResponse.ok()).toBe(true);
  const queued = (await queueResponse.json()) as { pending: Array<{ id: string }> };
  expect(queued.pending.map((entry) => entry.id)).toContain(project.id);

  const buildResponse = await page.request.get(`/api/verify/${project.id}`, { headers });
  expect(buildResponse.ok()).toBe(true);
  const queuedBuild = (await buildResponse.json()) as {
    project: { files: unknown[] };
  };
  expect(queuedBuild.project.files).toHaveLength(project.files.length);

  const resultResponse = await page.request.post(`/api/verify/${project.id}`, {
    headers,
    data: {
      install: { ok: true, durationMs: 1200, output: 'npm install finished' },
      tsc: { ok: true, durationMs: 2400, output: 'tsc --noEmit finished with 0 errors' },
      build: { ok: true, durationMs: 3600, output: 'next build finished' },
      tests: { ok: true, durationMs: 1400, output: 'npm test finished' },
      fullStack: {
        migrations: { ok: true, durationMs: 320, output: 'migrations applied' },
        api: { ok: true, durationMs: 460, output: 'GET /api/health -> 200' },
      },
    },
  });
  expect(resultResponse.ok()).toBe(true);
  const result = (await resultResponse.json()) as {
    saved?: boolean;
    status?: string;
    rows?: Array<{ id: string; status: string }>;
  };
  expect(result.saved).toBe(true);
  expect(result.status).toBe('completed');
  expect(result.rows).toHaveLength(6);
  expect(result.rows?.every((row) => row.status === 'passed')).toBe(true);

  const queueAfter = await page.request.get('/api/verify?limit=10', { headers });
  const queuedAfter = (await queueAfter.json()) as { pending: Array<{ id: string }> };
  expect(queuedAfter.pending.map((entry) => entry.id)).not.toContain(project.id);

  // The browser reloads the saved result and the gate is open.
  await page.reload();
  await openDeployment(page);
  await expect(page.getByTestId('preview-verification-summary')).toHaveText(
    '6/6 checks that ran passed · Preview checks passing · promotion checks passing'
  );
  await expect(page.getByTestId('deploy-gate-notice')).toContainText('Ready to publish');
  await expect(page.getByTestId('deploy-gate-notice')).toContainText(
    'Promotion gate open: 6/6 verification checks that ran passed, including the real full-stack check on the current files.'
  );
  await expect(page.getByTestId('promotion-gate-notice')).toHaveCount(0);
  await expect(page.getByTestId('release-verification-gate')).toContainText('Production checks passed');
  const openReleaseButton = page.getByTestId('create-production-release');
  await expect(openReleaseButton).toBeDisabled();
  await expect(openReleaseButton).toHaveText('Waiting for client approval');
  await expect(openReleaseButton).toHaveAttribute('aria-describedby', 'release-client-approval-gate');
});

test('real execute route rejects an over-long custom model and a too-long saved prompt', async ({ page }) => {
  await signUpAndSignIn(page, 'real-api-validation@example.test', 'real-api-password-2');
  const project = projectWithWeb3Task('proj-e2e-real-validation', 'Real API Validation Build');
  await saveProjectThroughRealApi(page, project);
  const nav = page.getByRole('navigation', { name: 'Primary' });

  const readWeb3 = async () => {
    const response = await page.request.get('/api/projects');
    const state = (await response.json()) as {
      agents: Array<{ id: string; assignedModel: string; systemPrompt: string }>;
      projects: Array<{ id: string; tasks: unknown[] }>;
    };
    const web3 = state.agents.find((agent) => agent.id === 'web3');
    const savedProject = state.projects.find((entry) => entry.id === project.id);
    return { web3, tasks: savedProject?.tasks.length ?? -1 };
  };
  const initialTaskCount = (await readWeb3()).tasks;

  // A 201-character model ID passes the client format check, but the server limit is 200.
  const longModel = 'm'.repeat(201);
  await nav.getByRole('button', { name: 'Models', exact: true }).click();
  await page.locator('#add-custom-model-input').fill(longModel);
  await page.getByRole('button', { name: 'Add Model ID' }).click();
  await expect(
    page.getByText('Enter a valid Ollama model identifier', { exact: false })
  ).toHaveCount(0);
  await page.getByLabel('Saved model for Web3').selectOption(longModel);
  await expect.poll(async () => (await readWeb3()).web3?.assignedModel).toBe(longModel);

  await nav.getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: /Active in Session \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.locator('tr').filter({ hasText: '(web3)' }).click();
  const autoForm = page.locator('form').filter({
    has: page.getByRole('button', { name: 'Dispatch Auto-Routed Team' }),
  });
  const validationMessage =
    'Error: "agentModels" must map known agent ids to model names of at most 200 characters, and "agentPrompts" to prompts of at most 12000 characters.';
  const [badModelResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes('/api/agents/execute') &&
        response.request().method() === 'POST'
    ),
    autoForm.getByRole('button', { name: 'Dispatch Auto-Routed Team' }).click(),
  ]);
  expect(badModelResponse.status()).toBe(400);
  await expect(autoForm).toContainText(validationMessage);
  expect((await readWeb3()).tasks).toBe(initialTaskCount);

  // Put a valid model back, then save a prompt longer than the 12000-character limit.
  const validModel =
    INITIAL_AGENTS.find((agent) => agent.id === 'web3')?.assignedModel ?? 'glm-5.3-flash';
  await nav.getByRole('button', { name: 'Models', exact: true }).click();
  await page.getByLabel('Saved model for Web3').selectOption(validModel);
  await expect.poll(async () => (await readWeb3()).web3?.assignedModel).toBe(validModel);

  const longPrompt = 'p'.repeat(12_001);
  await nav.getByRole('button', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: /Active in Session \(1\)/ }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.locator('tr').filter({ hasText: '(web3)' }).click();
  const promptField = page.locator('#agent-system-prompt');
  await promptField.fill(longPrompt);
  await page.getByRole('button', { name: 'Save Agent Configuration' }).click();
  await expect.poll(async () => (await readWeb3()).web3?.systemPrompt).toBe(longPrompt);

  const [longPromptResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes('/api/agents/execute') &&
        response.request().method() === 'POST'
    ),
    autoForm.getByRole('button', { name: 'Dispatch Auto-Routed Team' }).click(),
  ]);
  expect(longPromptResponse.status()).toBe(400);
  await expect(autoForm).toContainText(validationMessage);
  expect((await readWeb3()).tasks).toBe(initialTaskCount);
});
