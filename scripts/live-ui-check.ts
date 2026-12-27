/**
 * Optional live UI check for https://network-x-ai.win.
 *
 * It opens the site in Playwright with a browser-only fake sign-in and one
 * fake test project. The browser answers the API calls it needs (sign-in,
 * workspace data, the simulated agent failure), and every other write request
 * and WebSocket connection is blocked before it can reach production. It
 * checks:
 *   - Build studio prompt autofill,
 *   - the Agents error notices when /api/agents/execute fails,
 *   - Advanced labs with the fake test project.
 *
 * Usage:
 *   bun run live-ui:check
 *   bun scripts/live-ui-check.ts [base-url] [--headed]
 *
 * The base URL defaults to https://network-x-ai.win. Needs Playwright Chromium
 * and its system libraries (`bunx playwright install chromium` and
 * `bunx playwright install-deps chromium`). It is not part of CI or deploy.
 */
import {
  chromium,
  expect as baseExpect,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import {
  LIVE_UI_AGENT_ERROR_MESSAGE,
  LIVE_UI_AUTOFILL,
  LIVE_UI_CENSUS,
  LIVE_UI_PROJECT_NAME,
  LIVE_UI_PROMPT,
  LIVE_UI_TABLE_NAME,
  LIVE_UI_USER,
  formatLiveUiReport,
  liveUiCheckResult,
  parseLiveUiArgs,
  type LiveUiCheckId,
  type LiveUiCheckResult,
} from '../lib/forgepilot/live-ui-check';
import {
  decideLiveUiRoute,
  evaluateLiveUiSafety,
  type LiveUiNetworkAudit,
} from '../lib/forgepilot/live-ui-safety';

const TIMEOUT_MS = 25_000;
const SIGN_IN_PASSWORD = 'browser-only-fake-password';
const CHECKS: LiveUiCheckId[] = [
  'build-studio-autofill',
  'agents-error-notice',
  'advanced-labs',
];
const expect = baseExpect.configure({ timeout: TIMEOUT_MS });

function createAudit(): LiveUiNetworkAudit {
  return {
    mockedWrites: 0,
    agentExecuteMocks: 0,
    blockedReads: [],
    blockedWrites: [],
    droppedTelemetry: [],
    blockedWebSockets: [],
  };
}

function errorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const missingLibrary = /error while loading shared libraries: ([^:\n]+):/.exec(message);
  if (missingLibrary) {
    return `Playwright Chromium could not start: missing system library ${missingLibrary[1]}. Install Playwright system libraries (for example, bunx playwright install-deps chromium).`;
  }
  if (/Executable doesn't exist/i.test(message)) {
    return 'Playwright Chromium is not installed. Run "bunx playwright install chromium" and install its system libraries.';
  }
  const firstLine = message.split('\n').find((line) => line.trim()) ?? message;
  return firstLine.trim().slice(0, 300);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function installBrowserOnlyMocks(
  context: BrowserContext,
  baseOrigin: string,
  audit: LiveUiNetworkAudit
): Promise<void> {
  await context.routeWebSocket(
    () => true,
    async (ws) => {
      audit.blockedWebSockets.push(ws.url());
      await ws.close({ code: 1008, reason: 'Blocked by live UI check' });
    }
  );
  await context.route('**/*', async (route) => {
    const request = route.request();
    const decision = decideLiveUiRoute(request.method(), new URL(request.url()), baseOrigin);
    if (decision.kind === 'allow') {
      await route.continue();
      return;
    }
    if (decision.kind === 'mock') {
      if (decision.write) audit.mockedWrites += 1;
      if (decision.label === 'POST /api/agents/execute') audit.agentExecuteMocks += 1;
      await route.fulfill({
        status: decision.status,
        contentType: 'application/json',
        headers: { 'cache-control': 'no-store' },
        body: JSON.stringify(decision.body),
      });
      return;
    }
    if (decision.kind === 'drop') {
      audit.droppedTelemetry.push(decision.reason);
      await route.fulfill({ status: decision.status });
      return;
    }
    if (decision.write) audit.blockedWrites.push(decision.reason);
    else audit.blockedReads.push(decision.reason);
    await route.fulfill({
      status: decision.status,
      contentType: 'application/json',
      headers: { 'cache-control': 'no-store' },
      body: JSON.stringify({ error: `Blocked by live UI check: ${decision.reason}` }),
    });
  });
}

async function fakeSignIn(page: Page, baseUrl: string): Promise<void> {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('button[aria-pressed]').filter({ hasText: /^Sign in$/ }).click();
  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
  await page.getByLabel('Email', { exact: true }).fill(LIVE_UI_USER.email);
  await page.getByLabel('Password', { exact: true }).fill(SIGN_IN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in to workspace' }).click();
  await expect(page.getByRole('button', { name: 'Build studio' })).toBeVisible();
  await expect(page.getByText(LIVE_UI_USER.email, { exact: true }).first()).toBeVisible();
}

async function checkBuildStudioAutofill(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Build studio' }).click();
  await expect(page.getByRole('heading', { name: 'Describe what to ship' })).toBeVisible();
  const promptField = page.getByLabel('Architecture prompt');
  await promptField.evaluate((element, text) => {
    const textarea = element as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, textarea.value.length);
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', text);
    textarea.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      })
    );
  }, LIVE_UI_PROMPT);

  await expect(promptField).toHaveValue(LIVE_UI_PROMPT);
  await expect(page.getByLabel('Project name')).toHaveValue(LIVE_UI_AUTOFILL.name);
  await expect(
    page.getByRole('button', { name: new RegExp(escapeRegExp(LIVE_UI_AUTOFILL.templateLabel)) })
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByRole('button', { name: new RegExp(escapeRegExp(LIVE_UI_AUTOFILL.profileLabel)) })
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel(/Concurrent agent slots/)).toHaveValue(
    String(LIVE_UI_AUTOFILL.concurrency)
  );
  return `Prompt paste filled "${LIVE_UI_AUTOFILL.name}", ${LIVE_UI_AUTOFILL.templateLabel}, ${LIVE_UI_AUTOFILL.profileLabel}, and ${LIVE_UI_AUTOFILL.concurrency} agent slots.`;
}

async function checkAgentsErrorNotice(page: Page, audit: LiveUiNetworkAudit): Promise<string> {
  const before = audit.agentExecuteMocks;
  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Agent Control Center/ })).toBeVisible();
  await expect(page.getByText(LIVE_UI_PROJECT_NAME, { exact: true }).first()).toBeVisible();

  const autoForm = page.locator('form').filter({
    has: page.getByRole('button', { name: 'Dispatch Auto-Routed Team' }),
  });
  const targetedForm = page.locator('form').filter({
    has: page.getByRole('button', { name: /^Execute Task with / }),
  });
  await expect(autoForm).toHaveCount(1);
  await expect(targetedForm).toHaveCount(1);
  const notice = `Error: ${LIVE_UI_AGENT_ERROR_MESSAGE}`;
  const notices = page.getByText(notice, { exact: true });

  await targetedForm.getByRole('button', { name: /^Execute Task with / }).click();
  await expect(targetedForm.getByText(notice, { exact: true })).toBeVisible();
  await expect(autoForm.getByText(notice, { exact: true })).toHaveCount(0);
  await expect(notices).toHaveCount(1);

  await autoForm.getByRole('button', { name: 'Dispatch Auto-Routed Team' }).click();
  await expect(autoForm.getByText(notice, { exact: true })).toBeVisible();
  await expect(targetedForm.getByText(notice, { exact: true })).toBeVisible();
  await expect(notices).toHaveCount(2);

  if (audit.agentExecuteMocks - before < 2) {
    throw new Error('The Agents view did not call the mocked /api/agents/execute route for both error notices.');
  }
  return `Mocked agent outage shows "Error: ${LIVE_UI_AGENT_ERROR_MESSAGE}" in the targeted task and Auto Router notices.`;
}

async function checkAdvancedLabs(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Advanced labs', exact: true }).click();
  const labs = page.getByTestId('advanced-engineering-labs-view');
  await expect(labs).toBeVisible();
  await expect(
    labs.getByRole('heading', {
      name: 'Real security, resilience, consensus, schema and model tools',
    })
  ).toBeVisible();
  const census = page.getByTestId('platform-agent-census-grid');
  await expect(census).toBeVisible();
  const censusCounts: Array<[string, number]> = [
    ['Named agents', LIVE_UI_CENSUS.namedPersistentRosterTotal],
    ['Auto router', LIVE_UI_CENSUS.metaRouterCount],
    ['Swarm capacity', LIVE_UI_CENSUS.ephemeralSwarmCapacity],
    ['Total roster', LIVE_UI_CENSUS.grandTotalPlatformAgents],
  ];
  for (const [label, count] of censusCounts) {
    await expect(census).toContainText(new RegExp(`${label}\\s*${count}`));
  }
  for (const heading of [
    'Static security scan',
    'Static resilience audit',
    'Live multi-model consensus',
    'Model routing planner (heuristic)',
    'ER schema workbench',
    'OpenAPI / repository ingest',
    'Live model self-heal',
    'A/B challenger generation',
  ]) {
    await expect(
      labs.getByRole('heading', { name: new RegExp(escapeRegExp(heading)) })
    ).toBeVisible();
  }
  await expect(labs.getByText(LIVE_UI_TABLE_NAME, { exact: true })).toBeVisible();
  return `Rendered the labs for "${LIVE_UI_PROJECT_NAME}" with ${LIVE_UI_CENSUS.grandTotalPlatformAgents} agents and table "${LIVE_UI_TABLE_NAME}".`;
}

async function runCheck(
  id: LiveUiCheckId,
  fn: () => Promise<string>
): Promise<LiveUiCheckResult> {
  try {
    return liveUiCheckResult(id, true, await fn());
  } catch (error) {
    return liveUiCheckResult(id, false, errorDetail(error));
  }
}

async function main(): Promise<void> {
  const parsed = parseLiveUiArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`Live UI check: ${parsed.error}`);
    process.exitCode = 1;
    return;
  }
  const { baseUrl, headed } = parsed.args;
  const baseOrigin = new URL(baseUrl).origin;
  const audit = createAudit();
  const results = new Map<LiveUiCheckId, LiveUiCheckResult>();
  const pageErrors: string[] = [];
  let browser: Browser | undefined;

  try {
    browser = await chromium.launch({ headless: !headed });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      serviceWorkers: 'block',
    });
    context.setDefaultTimeout(TIMEOUT_MS);
    context.setDefaultNavigationTimeout(TIMEOUT_MS);
    await installBrowserOnlyMocks(context, baseOrigin, audit);
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(error.message));

    try {
      await fakeSignIn(page, baseUrl);
    } catch (error) {
      const reason = `Fake sign-in failed: ${errorDetail(error)}`;
      for (const id of CHECKS) results.set(id, liveUiCheckResult(id, false, reason));
    }
    if (results.size === 0) {
      results.set(
        'build-studio-autofill',
        await runCheck('build-studio-autofill', () => checkBuildStudioAutofill(page))
      );
      results.set(
        'agents-error-notice',
        await runCheck('agents-error-notice', () => checkAgentsErrorNotice(page, audit))
      );
      results.set(
        'advanced-labs',
        await runCheck('advanced-labs', () => checkAdvancedLabs(page))
      );
    }
  } catch (error) {
    const reason = `Browser check could not run: ${errorDetail(error)}`;
    for (const id of CHECKS) {
      if (!results.has(id)) results.set(id, liveUiCheckResult(id, false, reason));
    }
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }

  const verdict = evaluateLiveUiSafety(audit);
  results.set(
    'no-production-writes',
    liveUiCheckResult('no-production-writes', verdict.ok, verdict.detail)
  );

  const allIds: LiveUiCheckId[] = [...CHECKS, 'no-production-writes'];
  const checks = allIds.map(
    (id) => results.get(id) ?? liveUiCheckResult(id, false, 'Check did not run.')
  );
  console.log(formatLiveUiReport(checks));
  if (!checks.every((check) => check.ok)) {
    if (pageErrors.length > 0) {
      console.error(`Browser page errors:\n${pageErrors.slice(0, 5).join('\n')}`);
    }
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`Live UI check failed: ${errorDetail(error)}`);
  process.exitCode = 1;
});
