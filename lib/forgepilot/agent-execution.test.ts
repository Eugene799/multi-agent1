import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyAgentTimeouts,
  buildAgentTaskPrompt,
  dispatchAutoRoutedTeamWithModel,
  executeTargetedAgentTaskWithModel,
  parseAgentExecutionPlan,
  resolveAgentExecutionTimeoutMs,
  type AgentModelChatFn,
} from './agent-execution';
import { resolveAgentSettings } from './agent-settings';
import { INITIAL_AGENTS, PLATFORM_CONFIG } from './config';
import {
  calculateAgentSessionStats,
  createBuildProject,
  evaluatePreviewGate,
  resolveRosterAgentId,
  routeJobWithAutoRouter,
} from './engine';
import { sandboxCheckRows, withSandboxVerification } from './sandbox-verify';
import type { OllamaCloudChatOutput } from './ollama-client';

function modelReply(
  reply: string,
  overrides: Partial<OllamaCloudChatOutput> = {}
): OllamaCloudChatOutput {
  return {
    connected: true,
    configured: true,
    host: 'https://ollama.com',
    model: 'glm-5.3-flash',
    statusCode: 200,
    latencyMs: 42,
    reply,
    usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 },
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function testProject() {
  return createBuildProject({
    id: 'proj-agent-execution-test',
    name: 'Agent Execution Test App',
    prompt: 'Build a small full-stack reading list app.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 4,
    agentsCatalog: INITIAL_AGENTS,
  });
}

function freshSandboxRows() {
  return sandboxCheckRows({
    install: { ok: true, durationMs: 10, output: "added 10 packages" },
    tsc: { ok: true, durationMs: 20, output: "" },
    build: { ok: true, durationMs: 30, output: "Compiled successfully" },
    tests: { ok: true, durationMs: 40, output: "tests 3 pass 3 fail 0" },
    fullStack: {
      migrations: { ok: true, durationMs: 25, output: "1 migration applied." },
      api: { ok: true, durationMs: 50, output: "GET /api/health 200" },
    },
  });
}

test('resolveAgentSettings applies saved models and prompts for Auto Router and rejects bad maps', () => {
  const resolved = resolveAgentSettings(
    INITIAL_AGENTS,
    { "frontend-engineer": "kimi-k2.7-code" },
    { "frontend-engineer": "Saved Auto Router prompt." }
  );
  assert.ok(resolved);
  const frontend = resolved.find((agent) => agent.id === "frontend-engineer");
  assert.equal(frontend?.assignedModel, "kimi-k2.7-code");
  assert.equal(frontend?.systemPrompt, "Saved Auto Router prompt.");
  assert.equal(
    resolved.find((agent) => agent.id === "backend-engineer")?.systemPrompt,
    INITIAL_AGENTS.find((agent) => agent.id === "backend-engineer")?.systemPrompt
  );
  assert.equal(resolveAgentSettings(INITIAL_AGENTS, undefined, { "gone-agent": "x" }), null);
  assert.equal(resolveAgentSettings(INITIAL_AGENTS, { "frontend-engineer": "" }, undefined), null);
});

test('executeTargetedAgentTaskWithModel sends the agent prompt and project files to the model, applies the file change, and records a model-backed task', async () => {
  const project = testProject();
  const agent = INITIAL_AGENTS.find((candidate) => candidate.id === 'frontend-engineer')!;
  const calls: Parameters<AgentModelChatFn>[0][] = [];
  const timeouts: Array<number | undefined> = [];
  const chat: AgentModelChatFn = async (input, options) => {
    calls.push(input);
    timeouts.push(options?.timeoutMs);
    return modelReply(
      JSON.stringify({
        summary: 'Replaced the landing page heading with a verified status message.',
        files: [
          {
            path: 'src/app/page.tsx',
            content:
              'export default function Page() { return <main>Verified landing page</main>; }\n',
            summary: 'Updated the landing page content.',
          },
        ],
      })
    );
  };

  const outcome = await executeTargetedAgentTaskWithModel(
    project,
    agent,
    'Verify and improve the landing page heading',
    { chat }
  );

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(calls.length, 1);
  assert.match(calls[0].systemPrompt ?? '', /Frontend Engineer/i);
  assert.match(calls[0].prompt, /src\/app\/page\.tsx/);
  assert.match(calls[0].prompt, /Verify and improve the landing page heading/);
  assert.equal(outcome.model, 'glm-5.3-flash');
  assert.equal(outcome.totalTokens, 50);
  assert.deepEqual(outcome.changedPaths, ['src/app/page.tsx']);

  const page = outcome.project.files.find((file) => file.path === 'src/app/page.tsx');
  assert.equal(
    page?.content,
    'export default function Page() { return <main>Verified landing page</main>; }\n'
  );
  const task = outcome.project.tasks.at(-1);
  assert.equal(task?.agentId, 'frontend-engineer');
  assert.equal(task?.providerSource, 'ollama-cloud');
  assert.equal(task?.assignedModel, 'glm-5.3-flash');
  assert.equal('acceptancePassed' in (task ?? {}), false);
  assert.equal(timeouts[0], agent.timeoutMs, 'the agent timeout setting reaches the model call');
  assert.equal(calculateAgentSessionStats(outcome.project, INITIAL_AGENTS)['frontend-engineer'].tasksProcessed > 0, true);

  const log = outcome.project.logs.at(-1);
  assert.match(log?.message ?? '', /glm-5\.3-flash/);
  assert.match(log?.message ?? '', /50 tokens/);
});

test('a Review & Repair targeted run records a repair attempt and stops at the attempt limit', async () => {
  const base = testProject();
  const project = {
    ...base,
    status: 'failed' as const,
    checks: base.checks.map((check) =>
      check.id === 'typescript-validation'
        ? {
            ...check,
            status: 'failed' as const,
            details: 'Controlled fault in src/app/page.tsx.',
            diagnostics: 'unexpected token',
          }
        : check
    ),
  };
  const agent = INITIAL_AGENTS.find((candidate) => candidate.id === 'review-repair-agent')!;
  let calls = 0;
  const chat: AgentModelChatFn = async () => {
    calls += 1;
    return modelReply(
      JSON.stringify({
        summary: 'Fixed the failing page syntax.',
        files: [
          {
            path: 'src/app/page.tsx',
            content: 'export default function Page() { return <main>Fixed page</main>; }\n',
            summary: 'Fixed page syntax.',
          },
        ],
      })
    );
  };

  const outcome = await executeTargetedAgentTaskWithModel(
    project,
    agent,
    'Repair the failing verification checks in this build',
    { chat }
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.project.repairs.length, 1);
  const repair = outcome.project.repairs[0];
  assert.equal(repair?.attemptNumber, 1);
  assert.equal(repair?.checkId, 'typescript-validation');
  assert.equal(repair?.resolved, true);
  assert.equal(repair?.targetFile, 'src/app/page.tsx');
  assert.match(repair?.patchSummary ?? '', /Model repair via glm-5\.3-flash/);
  assert.equal(
    outcome.project.checks.find((c) => c.id === 'typescript-validation')?.status,
    'passed'
  );

  const exhausted = {
    ...project,
    repairs: Array.from(
      { length: PLATFORM_CONFIG.maxRepairAttempts },
      (_, index) => ({
        ...repair!,
        id: `repair-existing-${index}`,
        attemptNumber: index + 1,
      })
    ),
  };
  const beforeCalls = calls;
  const limited = await executeTargetedAgentTaskWithModel(
    exhausted,
    agent,
    'Repair again',
    { chat }
  );
  assert.equal(limited.ok, false);
  if (limited.ok) return;
  assert.match(limited.errorReason, /Repair limit reached/);
  assert.equal(calls, beforeCalls, 'the model is not called after the repair limit');
});

test('all 50 catalog agents execute through the model-backed targeted task path', async () => {
  let project = testProject();
  const seenAgents: string[] = [];
  const chat: AgentModelChatFn = async (input) => {
    seenAgents.push(input.systemPrompt ?? '');
    return modelReply(JSON.stringify({ summary: 'Agent check completed.', files: [] }));
  };

  for (const agent of INITIAL_AGENTS) {
    const outcome = await executeTargetedAgentTaskWithModel(
      project,
      agent,
      `Run a catalog check for ${agent.name}`,
      { chat }
    );
    assert.equal(outcome.ok, true, `${agent.id} should execute successfully`);
    if (!outcome.ok) return;
    assert.equal(outcome.agentId, agent.id);
    assert.equal(outcome.project.tasks.at(-1)?.providerSource, 'ollama-cloud');
    project = outcome.project;
  }

  assert.equal(seenAgents.length, 50);
  assert.equal(project.tasks.length, testProject().tasks.length + 50);
});

test('agent timeouts are passed to the model call and clamped to a safe range', async () => {
  const project = testProject();
  const base = INITIAL_AGENTS.find((candidate) => candidate.id === 'frontend-engineer')!;
  const seen: Array<number | undefined> = [];
  const chat: AgentModelChatFn = async (_input, options) => {
    seen.push(options?.timeoutMs);
    return modelReply(JSON.stringify({ summary: 'No change needed.', files: [] }));
  };

  const results = [
    await executeTargetedAgentTaskWithModel(project, { ...base, timeoutMs: 5000 }, 'Check timeout', { chat }),
    await executeTargetedAgentTaskWithModel(project, { ...base, timeoutMs: 999_999 }, 'Check timeout', { chat }),
    await executeTargetedAgentTaskWithModel(project, { ...base, timeoutMs: 1 }, 'Check timeout', { chat }),
    await executeTargetedAgentTaskWithModel(project, base, 'Check timeout', { chat, timeoutMs: 250_000 }),
  ];
  assert.ok(results.every((result) => result.ok));
  assert.deepEqual(seen, [5000, 120_000, 1_000, 120_000]);

  assert.equal(resolveAgentExecutionTimeoutMs(undefined), 120_000);
  assert.equal(resolveAgentExecutionTimeoutMs(-5), 120_000);
  const timed = applyAgentTimeouts(INITIAL_AGENTS, {
    'frontend-engineer': 500,
    'backend-engineer': 500_000,
  });
  assert.equal(timed.find((agent) => agent.id === 'frontend-engineer')?.timeoutMs, 1_000);
  assert.equal(timed.find((agent) => agent.id === 'backend-engineer')?.timeoutMs, 120_000);
  assert.equal(
    timed.find((agent) => agent.id === 'testing-agent')?.timeoutMs,
    base.id === 'testing-agent'
      ? base.timeoutMs
      : INITIAL_AGENTS.find((agent) => agent.id === 'testing-agent')?.timeoutMs
  );
});

test('executeTargetedAgentTaskWithModel surfaces missing credentials and does not fabricate a completed task', async () => {
  const project = testProject();
  const agent = INITIAL_AGENTS.find((candidate) => candidate.id === 'ui-ux-designer')!;
  const chat: AgentModelChatFn = async () =>
    modelReply('', {
      connected: false,
      configured: false,
      statusCode: 401,
      errorReason: 'OLLAMA_API_KEY is missing or invalid (Unauthorized).',
    });

  const outcome = await executeTargetedAgentTaskWithModel(project, agent, 'Audit the UI', { chat });

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.statusCode, 502);
  assert.match(outcome.errorReason, /OLLAMA_API_KEY is missing or invalid/);
  assert.equal(project.tasks.length, testProject().tasks.length);
});

test('executeTargetedAgentTaskWithModel rejects invalid JSON without changing the project', async () => {
  const project = testProject();
  const agent = INITIAL_AGENTS.find((candidate) => candidate.id === 'security-agent')!;
  const outcome = await executeTargetedAgentTaskWithModel(project, agent, 'Audit security', {
    chat: async () => modelReply('I have completed the security audit successfully.'),
  });

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.match(outcome.errorReason, /valid JSON|JSON object/);
});

test('parseAgentExecutionPlan rejects traversal paths, duplicate files, and missing summaries', () => {
  const traversal = parseAgentExecutionPlan(
    JSON.stringify({
      summary: 'Bad path',
      files: [{ path: '../secrets.txt', content: 'nope', summary: 'bad' }],
    })
  );
  assert.equal(traversal.ok, false);

  const duplicate = parseAgentExecutionPlan(
    JSON.stringify({
      summary: 'Duplicate path',
      files: [
        { path: 'app/page.tsx', content: 'one', summary: 'first' },
        { path: 'app/page.tsx', content: 'two', summary: 'second' },
      ],
    })
  );
  assert.equal(duplicate.ok, false);

  const noSummary = parseAgentExecutionPlan(
    JSON.stringify({ files: [] })
  );
  assert.equal(noSummary.ok, false);

  const ok = parseAgentExecutionPlan(
    '```json\n{"summary":"No change needed.","files":[]}\n```'
  );
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.files.length, 0);
});

test('buildAgentTaskPrompt prioritizes the agent\'s owned paths and includes project context', () => {
  const project = testProject();
  const agent = INITIAL_AGENTS.find((candidate) => candidate.id === 'frontend-engineer')!;
  const prompt = buildAgentTaskPrompt({
    project,
    agent,
    directive: 'Improve accessibility of the main page',
  });

  assert.match(prompt, /Return ONLY a JSON object/);
  assert.match(prompt, /Improve accessibility of the main page/);
  assert.match(prompt, /--- FILE: src\/app\/page\.tsx ---/);
  assert.match(prompt, /Primary owned paths:/);
});

test('dispatchAutoRoutedTeamWithModel executes every routed agent in order through the model', async () => {
  const project = withSandboxVerification(testProject(), freshSandboxRows());
  const job =
    'Build a Solidity smart contract vault with Foundry invariant tests and a wallet-connected dashboard screen';
  const decision = routeJobWithAutoRouter(job);
  const expectedIds = decision.order
    .map((id) => resolveRosterAgentId(id))
    .filter((id, index, ids) => ids.indexOf(id) === index)
    .slice(0, 4);
  const savedCatalog = resolveAgentSettings(
    INITIAL_AGENTS,
    undefined,
    { [expectedIds[0]]: 'Saved Auto Router prompt marker.' }
  )!;
  const seenSystemPrompts: string[] = [];
  const chat: AgentModelChatFn = async (input) => {
    seenSystemPrompts.push(input.systemPrompt ?? '');
    return modelReply(
      JSON.stringify({
        summary: `Completed routed work for: ${(input.systemPrompt ?? '').split('\n')[0]}`,
        files: [],
      })
    );
  };

  const outcome = await dispatchAutoRoutedTeamWithModel(
    project,
    decision,
    job,
    savedCatalog,
    { chat }
  );

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.match(seenSystemPrompts[0], /Saved Auto Router prompt marker/);
  assert.equal(outcome.project.sandboxVerification, undefined);
  assert.equal(
    evaluatePreviewGate(outcome.project.checks, {
      files: outcome.project.files,
      sandbox: outcome.project.sandboxVerification,
    }).open,
    false,
    'an Auto Router success invalidates the old sandbox result'
  );
  assert.deepEqual(
    outcome.executions.map((execution) => execution.agentId),
    expectedIds
  );
  assert.equal(seenSystemPrompts.length, expectedIds.length);
  const modelTasks = outcome.project.tasks.slice(-expectedIds.length);
  assert.deepEqual(
    modelTasks.map((task) => task.agentId),
    expectedIds
  );
  assert.ok(modelTasks.every((task) => task.providerSource === 'ollama-cloud'));
  const stats = calculateAgentSessionStats(outcome.project, INITIAL_AGENTS);
  for (const id of expectedIds) {
    assert.ok(stats[id].tasksProcessed >= 1);
  }
});

test('a successful targeted edit clears the old sandbox result and blocks preview until a new run', async () => {
  const project = withSandboxVerification(testProject(), freshSandboxRows());
  assert.equal(
    evaluatePreviewGate(project.checks, {
      files: project.files,
      sandbox: project.sandboxVerification,
    }).open,
    true
  );
  const agent = INITIAL_AGENTS.find((candidate) => candidate.id === 'frontend-engineer')!;
  const chat: AgentModelChatFn = async () =>
    modelReply(
      JSON.stringify({
        summary: "Updated the landing page.",
        files: [
          {
            path: "src/app/page.tsx",
            content: "export default function Page() { return <main>After edit</main>; }\n",
            summary: "Updated page.",
          },
        ],
      })
    );
  const outcome = await executeTargetedAgentTaskWithModel(
    project,
    agent,
    "Change the landing page heading",
    { chat }
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.project.sandboxVerification, undefined);
  const required = ["dependency-install", "production-build", "unit-tests"];
  for (const id of required) {
    assert.equal(
      outcome.project.checks.find((check) => check.id === id)?.status,
      "not-run",
      `old passed row ${id} must be cleared after an edit`
    );
  }
  assert.equal(outcome.project.status, "running");
  assert.equal(
    evaluatePreviewGate(outcome.project.checks, {
      files: outcome.project.files,
      sandbox: outcome.project.sandboxVerification,
    }).open,
    false
  );
});

test('dispatchAutoRoutedTeamWithModel runs agents in parallel, stops launching on failure and returns failed task telemetry', async () => {
  const project = { ...testProject(), concurrencyLimit: 2 };
  const job =
    'Build a Solidity smart contract vault with Foundry invariant tests and a wallet-connected dashboard screen';
  const decision = routeJobWithAutoRouter(job);
  const expectedFirst = resolveRosterAgentId(decision.order[0]);
  let callCount = 0;
  let activeCalls = 0;
  let maxActiveCalls = 0;
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const chat: AgentModelChatFn = async () => {
    callCount += 1;
    const call = callCount;
    activeCalls += 1;
    maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
    try {
      if (call === 1) {
        await firstGate;
        return modelReply(JSON.stringify({ summary: 'First agent finished.', files: [] }));
      }
      return modelReply('', {
        connected: false,
        statusCode: 429,
        errorReason: 'HTTP 429 Too Many Requests from https://ollama.com',
      });
    } finally {
      activeCalls -= 1;
    }
  };

  const pending = dispatchAutoRoutedTeamWithModel(
    project,
    decision,
    job,
    INITIAL_AGENTS,
    { chat }
  );
  while (callCount < 2) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  releaseFirst?.();
  const outcome = await pending;

  assert.equal(maxActiveCalls, 2, 'routed agents run in parallel up to concurrencyLimit');
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.agentId, resolveRosterAgentId(decision.order[1]));
  assert.deepEqual(outcome.completedAgentIds, [expectedFirst]);
  assert.match(outcome.errorReason, /429/);
  assert.equal(callCount, 2, 'a failed agent stops the worker from launching another agent');
  assert.equal(project.tasks.length, testProject().tasks.length, 'the input project is not mutated');
  const failedTask = outcome.project?.tasks.at(-1);
  assert.equal(failedTask?.status, 'failed');
  assert.equal(failedTask?.agentId, resolveRosterAgentId(decision.order[1]));
  assert.match(failedTask?.failureReason ?? '', /429/);
  assert.match(failedTask?.outputSummary ?? '', /^Failed:/);
  assert.equal(failedTask?.providerSource, 'ollama-cloud');
});
