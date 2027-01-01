import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_ROUTER_CONFIG,
  BUILD_PROFILES,
  PLATFORM_CONFIG,
  DEDUPLICATED_EXISTING_ROSTER_MAP,
  INITIAL_AGENTS,
} from './config';
import type { VerificationCheckResult } from './types';
import { validatePlatformState } from './state-validation';
import { emptyWorkspaceContent } from './view-selection';
import {
  buildCloudflareTokenVerifyUrl,
  CLOUDFLARE_WORKER_NAME,
  resolveCloudflareCredentials,
  resolveProviderCredentials,
  verifyCloudflareToken,
} from './deploy-credentials';
import {
  applyControlledFilePatch,
  auditAllProjectsBatch,
  buildDagForceGraphData,
  buildTaskGraph,
  calculateAgentSessionStats,
  computeFileDiffSummary,
  containsHardcodedSecret,
  createBuildProject,
  deriveBuildStatusFromChecks,
  executeAutomaticRepair,
  evaluateVerificationGate,
  generateProjectFileTree,
  materializeProjectFiles,
  repairModelBuildFiles,
  resolveRosterAgentId,
  routeJobWithAutoRouter,
  runAllPendingBuildsBatch,
  runFastBuildBenchmarkSuite,
  SPECIALIST_BUILD_KEYWORDS,
  runVerificationPipeline,
  selectAgentGroupForBuild,
} from './engine';
import {
  dispatchAutoRoutedTeamWithModel,
  executeTargetedAgentTaskWithModel,
} from './agent-execution';
import {
  createBuildProjectWithModel,
  improveBuildProjectWithModel,
} from './model-build';
import { errorSummary, logError, logWarn } from './logger';

async function fakeTaskChat(input: { model?: string }) {
  return {
    connected: true,
    configured: true,
    host: 'https://ollama.com',
    model: input.model ?? 'glm-5.3-flash',
    statusCode: 200,
    latencyMs: 17,
    reply: JSON.stringify({
      summary: 'Verified the requested scope against the supplied project context.',
      files: [],
    }),
    usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
    timestamp: new Date().toISOString(),
  };
}

// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
import {
  DATABASE_NOT_CONFIGURED_MESSAGE,
  DatabaseNotConfiguredError,
  databaseKind,
  isDatabaseNotConfigured,
  isWorkersRuntime,
  resolvePostgresConnection,
  resolvePostgresSsl,
} from './db';
import { cleanUpTestRun, dropTestSchema } from './test-run';

// This file creates an account through the build route, so it runs the same
// cleanup as the route files: before to start in a fresh schema, and after to
// drop the schema its run used.
let dbDir = '';

before(async () => {
  // One bun process runs every file, so each file points the store at its own
  // database before it opens one.
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-engine-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('Phase 3: selectAgentGroupForBuild selects lean agent subset for Quick Build and core 16 for Advanced Build', () => {
  const quickAgents = selectAgentGroupForBuild(
    'marketing-website',
    'quick',
    'Create a fast marketing site with SEO'
  );
  assert.ok(quickAgents.length >= 6 && quickAgents.length <= 10);
  assert.ok(quickAgents.includes('product-planner'));
  assert.ok(quickAgents.includes('frontend-engineer'));
  assert.ok(quickAgents.includes('testing-agent'));

  const advancedAgents = selectAgentGroupForBuild(
    'saas-starter',
    'advanced',
    'Enterprise multi-tenant SaaS'
  );
  assert.equal(advancedAgents.length, 16);
});

test('all 50 catalog agents are selectable, routed, and present in the build task graph', () => {
  const catalogAgents = INITIAL_AGENTS;
  assert.equal(catalogAgents.length, 50);

  for (const agent of catalogAgents) {
    const prompt = SPECIALIST_BUILD_KEYWORDS[agent.id]?.[0] ?? agent.name;
    const selected = selectAgentGroupForBuild('fullstack-web-app', 'advanced', prompt);
    assert.ok(selected.includes(agent.id), `${agent.id} should be selected for "${prompt}"`);

    const tasks = buildTaskGraph(
      'Catalog Audit',
      INITIAL_AGENTS,
      selected
    );
    const task = tasks.find((item) => item.agentId === agent.id);
    assert.ok(task, `${agent.id} should receive a build task`);
    if (agent.id !== 'product-planner' && agent.id !== 'research-agent') {
      assert.ok(task.dependencies.length > 0, `${agent.id} task should have dependencies`);
    }
    assert.equal(task.status, 'planned');
    assert.equal(task.durationMs, 0);
    assert.equal(task.outputSummary, undefined);
    assert.equal('acceptancePassed' in task, false);

    if (SPECIALIST_BUILD_KEYWORDS[agent.id]) {
      const decision = routeJobWithAutoRouter(prompt);
      assert.equal(
        decision.lead,
        agent.id,
        `${agent.id} should lead its matching Auto Router prompt`
      );
    }
  }

  for (const profile of ['quick', 'standard', 'advanced'] as const) {
    const selected = selectAgentGroupForBuild(
      'fullstack-web-app',
      profile,
      'fullstack vertical slice'
    );
    assert.ok(selected.length <= BUILD_PROFILES[profile].maxAgents);
    assert.equal(new Set(selected).size, selected.length);
  }
});

test('Auto Router matches keywords at word boundaries and does not misroute substrings', () => {
  assert.equal(routeJobWithAutoRouter('QA flaky e2e test pyramid').lead, 'qa');
  assert.equal(routeJobWithAutoRouter('Create a quick script').lead, 'backend');
  assert.equal(
    routeJobWithAutoRouter('Design an ER diagram schema migration workbench').lead,
    'schema-architect-agent'
  );
  assert.equal(
    routeJobWithAutoRouter('Reverse engineer a legacy repository and produce an OpenAPI blueprint').lead,
    'reverse-engineer-agent'
  );
  assert.equal(
    routeJobWithAutoRouter('Run a multi-model consensus judge quorum').lead,
    'consensus-judge-agent'
  );
});

test('Phase 3: buildTaskGraph constructs valid DAG waves where dependent tasks wait for prerequisites', () => {
  const selected = selectAgentGroupForBuild(
    'fullstack-web-app',
    'quick',
    'Build a fullstack app with database and auth'
  );
  const tasks = buildTaskGraph(
    'Test Fullstack App',
    INITIAL_AGENTS,
    selected
  );

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const archTask = taskById.get('task-software-architect');
  const frontendTask = taskById.get('task-frontend-engineer');
  const reviewTask = taskById.get('task-review-repair-agent');

  assert.ok(archTask, 'Architect task should exist');
  assert.ok(frontendTask, 'Frontend task should exist');
  assert.ok(reviewTask, 'Review & repair task should exist');

  assert.ok(
    archTask.dependencies.includes('task-product-planner'),
    'Architect must wait for Product Planner'
  );
  assert.ok(
    frontendTask.dependencies.includes('task-software-architect'),
    'Frontend Engineer must wait for Software Architect'
  );
  assert.equal(reviewTask.wave, 5, 'Review & Repair Agent runs in final wave 5');
});

test('Phase 4: generateProjectFileTree produces complete file tree with zero hardcoded secrets and valid ownership', () => {
  const files = generateProjectFileTree(
    'OrderFlow Portal',
    'Build an order management portal',
    'fullstack-web-app'
  );
  assert.ok(files.length >= 10);
  assert.ok(files.some((f) => f.path === 'package.json'));
  assert.ok(files.some((f) => f.path === '.env.example'));
  assert.ok(files.some((f) => f.path === 'src/db/schema.ts'));
  assert.ok(files.some((f) => f.path === 'src/app/page.tsx'));
  assert.ok(files.every((f) => f.secretScanClean === true));
});

test('the deterministic fallback template seeds preview records and loads them from Postgres', () => {
  const files = generateProjectFileTree(
    'SLA Portal',
    'Track SLA compliance for platform operations',
    'fullstack-web-app'
  );
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const migration = byPath.get('drizzle/0001_initial.sql') ?? '';
  const route = byPath.get('src/app/api/items/route.ts') ?? '';
  const page = byPath.get('src/app/page.tsx') ?? '';
  const envExample = byPath.get('.env.example') ?? '';
  const pkg = byPath.get('package.json') ?? '';

  assert.match(migration, /CREATE TABLE IF NOT EXISTS "workspace_items"/);
  assert.match(migration, /INSERT INTO "workspace_items"/);
  assert.match(migration, /ON CONFLICT \("external_id"\) DO NOTHING/);
  assert.match(route, /from 'pg'/);
  assert.match(route, /process\.env\.DATABASE_URL/);
  assert.match(route, /FROM workspace_items/);
  assert.match(route, /INSERT INTO workspace_items/);
  assert.doesNotMatch(route, /IN_MEMORY_ITEMS/);
  assert.match(page, /fetch\('\/api\/items'/);
  assert.match(page, /method: 'POST'/);
  assert.match(page, /useState<WorkspaceItem\[]>\(SAMPLE_ITEMS\)/);
  assert.match(page, /Primary SLA Compliance Queue/);
  assert.match(envExample, /DATABASE_URL=""/);
  assert.doesNotMatch(envExample, /SQL_PASSWORD/);
  assert.match(pkg, /"@types\/pg"/);
});

test('Phase 4: applyControlledFilePatch detects non-owner edits and applies controlled merge resolution', () => {
  const files = generateProjectFileTree(
    'MergeTest App',
    'Test controlled file merging',
    'fullstack-web-app'
  );
  const ownerResult = applyControlledFilePatch(
    files,
    'src/app/page.tsx',
    'frontend-engineer',
    '// Updated by owner',
    'Owner update'
  );
  assert.equal(ownerResult.conflictDetected, false);
  assert.equal(ownerResult.resolutionStrategy, 'owner-priority');

  const nonOwnerResult = applyControlledFilePatch(
    ownerResult.updatedFiles,
    'src/app/page.tsx',
    'seo-agent',
    '// Patched by SEO agent',
    'Cross-agent SEO metadata patch'
  );
  assert.equal(nonOwnerResult.conflictDetected, true);
  assert.equal(nonOwnerResult.resolutionStrategy, 'ast-clean-merge');
});

test('Phase 5: runFastBuildBenchmarkSuite reports only measured runs and leaves unmeasured durations out', async () => {
  const { createInitialProjects } = await import('./demo-fixtures');
  const projects = createInitialProjects(INITIAL_AGENTS);
  assert.deepEqual(runFastBuildBenchmarkSuite(INITIAL_AGENTS), []);
  const runs = runFastBuildBenchmarkSuite(INITIAL_AGENTS, projects);
  assert.equal(runs.length, projects.length);
  for (const [idx, run] of runs.entries()) {
    const project = projects[idx];
    assert.equal(run.title, project.name);
    assert.equal(run.projectType, project.projectType);
    assert.equal(run.profile, project.profile);
    assert.equal(run.durationSeconds, project.elapsedSeconds);
    assert.equal(run.durationSeconds, null, 'no fabricated timing when no build measured it');
    assert.equal(run.withinTarget, null, 'no SLA claim without a measurement');
    assert.equal(run.buildSuccess, project.status === 'completed');
  }
});

test('createBuildProject measures real elapsed time only when a build start time exists', () => {
  const params = {
    id: 'proj-elapsed-measured',
    name: 'Elapsed Measurement App',
    prompt: 'Build an app to verify measured elapsed time.',
    projectType: 'fullstack-web-app' as const,
    profile: 'quick' as const,
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  };
  const unmeasured = createBuildProject(params);
  assert.equal(unmeasured.elapsedSeconds, null);
  assert.equal(unmeasured.metFastBuildTarget, null);
  assert.equal(
    validatePlatformState({
      agents: INITIAL_AGENTS,
      projects: [unmeasured],
      concurrencyLimit: 6,
      retentionDays: 30,
    }).ok,
    true,
    'an unmeasured build passes state validation'
  );
  assert.match(unmeasured.logs.at(-1)?.message ?? '', /not measured/);
  assert.equal(
    unmeasured.logs.some((log) => /within 180s fast-build target/.test(log.message)),
    false,
    'an unmeasured build makes no fast-build SLA claim'
  );

  const measured = createBuildProject({
    ...params,
    id: 'proj-elapsed-measured-live',
    buildStartedAtMs: Date.now() - 4200,
  });
  assert.ok(
    measured.elapsedSeconds !== null &&
      measured.elapsedSeconds >= 4.2 &&
      measured.elapsedSeconds < 30,
    'elapsed time comes from the measured build path'
  );
  assert.equal(
    measured.metFastBuildTarget,
    measured.elapsedSeconds <= measured.targetSeconds
  );
  assert.match(measured.logs.at(-1)?.message ?? '', /Build measured/);
});

test('createBuildProject records no preview.forgepilot.internal deployment', () => {
  const project = createBuildProject({
    id: 'proj-deployment-record-test',
    name: 'Deployment Record Test App',
    prompt: 'Build an app to check deployment records.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  assert.equal(
    project.deployments.some((deployment) => deployment.environment === 'preview'),
    false
  );
  assert.equal(
    project.deployments.some((deployment) =>
      (deployment.url ?? '').includes('preview.forgepilot.internal')
    ),
    false
  );
  assert.equal(project.deployments.length, 1);
  assert.equal(project.deployments[0].environment, 'production');
  assert.equal(project.deployments[0].status, 'awaiting-authorization');
});

test('buildTaskGraph plans tasks without completed status, canned summaries, acceptance flags, or durations', () => {
  const project = createBuildProject({
    id: 'proj-planned-tasks-test',
    name: 'Planned Task Test App',
    prompt: 'Build an app to check planned task records.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  assert.ok(project.tasks.length > 0);
  for (const task of project.tasks) {
    assert.equal(task.status, 'planned');
    assert.equal(task.durationMs, 0);
    assert.equal(task.outputSummary, undefined);
    assert.equal('acceptancePassed' in task, false);
  }
});

test('build status needs every required real check, and a failed check is never completed', () => {
  const required = (
    status: 'passed' | 'repaired' | 'failed' | 'running' | 'pending' | 'not-run'
  ) =>
    [
      'dependency-install',
      'typescript-validation',
      'production-build',
      'unit-tests',
    ].map((id) => ({ id: id as VerificationCheckResult['id'], status }));

  assert.equal(deriveBuildStatusFromChecks([]), 'running');
  assert.equal(deriveBuildStatusFromChecks(required('not-run')), 'running');
  assert.equal(deriveBuildStatusFromChecks(required('pending')), 'running');
  assert.equal(
    deriveBuildStatusFromChecks([
      ...required('passed').slice(0, 3),
      { id: 'unit-tests' as const, status: 'running' as const },
    ]),
    'running'
  );
  assert.equal(
    deriveBuildStatusFromChecks([
      ...required('passed').slice(0, 3),
      { id: 'unit-tests' as const, status: 'failed' as const },
    ]),
    'failed'
  );
  assert.equal(
    deriveBuildStatusFromChecks([
      ...required('passed').slice(0, 3),
      { id: 'unit-tests' as const, status: 'pending' as const },
    ]),
    'running'
  );
  assert.equal(deriveBuildStatusFromChecks(required('passed')), 'completed');
  assert.equal(deriveBuildStatusFromChecks(required('repaired')), 'completed');
  assert.equal(
    deriveBuildStatusFromChecks([
      { id: 'dependency-install', status: 'passed' },
    ]),
    'running',
    'one passed static row is not a complete real build'
  );

  const params = {
    id: 'proj-check-status-base',
    name: 'Check Status App',
    prompt: 'Build an app to check derived build status.',
    projectType: 'fullstack-web-app' as const,
    profile: 'quick' as const,
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  };
  const base = createBuildProject(params);
  assert.equal(
    base.status,
    'running',
    'in-process checks alone leave the required real sandbox checks unrun'
  );
  const leakedFiles = base.files.map((file) =>
    file.path === 'src/app/page.tsx'
      ? {
          ...file,
          content: `${file.content}\nconst leaked = 'HARDCODED_SECRET_TOKEN_LEAK';\n`,
          secretScanClean: false,
        }
      : file
  );
  const failed = createBuildProject({
    ...params,
    id: 'proj-check-status-failed',
    generatedFiles: leakedFiles,
  });
  assert.equal(failed.checks.some((check) => check.status === 'failed'), true);
  assert.equal(failed.status, 'failed', 'a build with a failed check is not completed');

  const batch = runAllPendingBuildsBatch([failed], 0);
  assert.equal(batch.updatedProjects[0].status, 'failed');
  const audit = auditAllProjectsBatch([failed]);
  assert.equal(audit.updatedProjects[0].status, 'failed');
});

test('model, prompt and concurrency controls state what they affect', () => {
  const read = (file: string) =>
    fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  const agentsView = read('components/forgepilot/AgentsAndModelsView.tsx');
  assert.match(agentsView, /What these settings affect:/);
  assert.match(agentsView, /Build generation uses the Software Architect model and prompt/i);
  assert.match(agentsView, /incremental improvements use the Review &amp; Repair model and prompt/i);
  assert.match(agentsView, /Auto Router runs its routed agents in parallel up to \{concurrencyLimit\} saved slots/i);
  assert.match(agentsView, /AGENT_TASK_TIMEOUT_MIN_MS\}–\{AGENT_TASK_TIMEOUT_MAX_MS\} ms/);
  assert.match(agentsView, /Saved Agent Model/);
  assert.match(agentsView, /Per-Agent Model Settings \(saved for builds and agent runs\)/);
  assert.doesNotMatch(agentsView, /System prompts apply only to targeted on-demand agent tasks/i);
  assert.doesNotMatch(agentsView, /Model Preference \(planned tasks\)/);

  const workspaceView = read('components/forgepilot/BuildWorkspaceView.tsx');
  assert.match(workspaceView, /Saved model &amp; slot settings/);
  assert.match(workspaceView, /Auto Router runs routed agents in parallel up to \{project\.concurrencyLimit\} saved slots/i);
  assert.match(workspaceView, /Improvements use the saved Review &amp; Repair agent model and system prompt/i);
  assert.match(workspaceView, /new builds use the saved Software Architect model and system prompt/i);

  const newProjectView = read('components/forgepilot/DashboardAndNewProjectView.tsx');
  assert.match(newProjectView, /Concurrent agent slots \(Auto Router limit\)/);
  assert.match(newProjectView, /Auto Router runs up to \{concurrency\} routed agents at the same time; a build makes one generation request\./);
  assert.match(newProjectView, /Saved agent models and prompts apply to live builds, improvements, targeted agent tasks and Auto Router runs\./);
});

test('Phase 6: runVerificationPipeline and executeAutomaticRepair detect controlled error and repair it traceably', () => {
  const files = generateProjectFileTree(
    'RepairTest App',
    'Verify automatic repair pipeline',
    'fullstack-web-app'
  );

  const pageFile = files.find((f) => f.path === 'src/app/page.tsx');
  assert.ok(pageFile, 'the generated tree has the page the fault is injected into');

  const brokenPatch = applyControlledFilePatch(
    files,
    'src/app/page.tsx',
    'frontend-engineer',
    pageFile.content + '\nconst fault = "__CONTROLLED_SYNTAX_ERROR__";',
    'Inject controlled syntax error'
  );

  const initialChecks = runVerificationPipeline(brokenPatch.updatedFiles, true);
  const failedChecks = initialChecks.filter((c) => c.status === 'failed');
  assert.ok(failedChecks.length >= 1, 'Should fail the TypeScript parse check');
  assert.equal(
    failedChecks.some((c) => c.id === 'typescript-validation'),
    true,
    'The parse check is the one that fails'
  );

  const repairResult = executeAutomaticRepair(
    brokenPatch.updatedFiles,
    initialChecks,
    [],
    3
  );
  assert.equal(repairResult.allResolved, true);
  assert.equal(repairResult.appliedCount, 1);
  assert.ok(repairResult.newRepairs.length >= 1);
  assert.equal(repairResult.newRepairs[0]?.resolved, true);
  assert.match(
    repairResult.newRepairs[0]?.patchSummary ?? '',
    /controlled fault literal/i,
    'the repair ledger says it replaced the controlled fault literal'
  );
  assert.ok(
    repairResult.updatedChecks.some((c) => c.status === 'repaired'),
    'Previously failed checks are marked as repaired'
  );
  assert.equal(
    containsHardcodedSecret('const key = "HARDCODED_SECRET_TOKEN_LEAK";'),
    true
  );
});

test('executeAutomaticRepair replaces the controlled secret literal and marks the secret scan repaired', () => {
  const files = generateProjectFileTree(
    'RepairSecret App',
    'Verify secret repair pipeline',
    'fullstack-web-app'
  );
  const pageFile = files.find((f) => f.path === 'src/app/page.tsx');
  assert.ok(pageFile, 'the generated tree has the page the fault is injected into');
  const secretPatch = applyControlledFilePatch(
    files,
    'src/app/page.tsx',
    'frontend-engineer',
    pageFile.content + '\nconst leakedToken = "HARDCODED_SECRET_TOKEN_LEAK";',
    'Inject controlled secret token'
  );
  const initialChecks = runVerificationPipeline(secretPatch.updatedFiles);
  assert.equal(
    initialChecks.find((c) => c.id === 'secret-scanning')?.status,
    'failed',
    'the secret scanner flags the controlled token'
  );

  const result = executeAutomaticRepair(secretPatch.updatedFiles, initialChecks, [], 3);
  assert.equal(result.appliedCount, 1);
  assert.equal(result.allResolved, true, 'a clean rescan resolves the secret fault');
  assert.equal(result.newRepairs[0]?.checkId, 'secret-scanning');
  assert.equal(result.newRepairs[0]?.resolved, true);
  assert.equal(
    result.updatedChecks.find((c) => c.id === 'secret-scanning')?.status,
    'repaired'
  );
  const repairedPage = result.repairedFiles.find((f) => f.path === 'src/app/page.tsx');
  assert.match(repairedPage?.content ?? '', /process\.env\.OLLAMA_API_KEY/);
  assert.equal(repairedPage?.content.includes('HARDCODED_SECRET_TOKEN_LEAK'), false);
});

test('executeAutomaticRepair leaves failures outside the two controlled faults for the model repair path', () => {
  const files = generateProjectFileTree(
    'RepairNoop App',
    'Check unrelated failures',
    'saas-starter'
  );
  const failedCheck: VerificationCheckResult = {
    id: 'production-build',
    name: '4. Production Bundle Compilation',
    category: 'Build',
    agentId: 'devops-agent',
    status: 'failed',
    durationMs: 12,
    details: 'next build failed with an unrelated module error.',
    diagnostics: 'Module not found: ./missing',
  };
  const checks = [failedCheck];
  const result = executeAutomaticRepair(files, checks, [], 3);
  assert.equal(result.appliedCount, 0);
  assert.equal(result.allResolved, false);
  assert.equal(result.newRepairs.length, 0, 'it does not record a repair it did not make');
  assert.equal(result.repairedFiles, files, 'it does not rewrite files without a controlled fault');
  assert.equal(result.updatedChecks, checks, 'it keeps the failed checks unchanged');
  assert.equal(result.updatedChecks[0]?.status, 'failed');
});

test('Session Telemetry & Follow-Up Features: calculateAgentSessionStats and executeTargetedAgentTaskWithModel increment agent task counts', async () => {
  const project = createBuildProject({
    id: 'proj-telemetry-test',
    name: 'Telemetry Verification App',
    prompt: 'Full-stack portal with database and auth',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });

  const initialStats = calculateAgentSessionStats(project, INITIAL_AGENTS);
  const beforeCount = initialStats['frontend-engineer'].tasksProcessed;
  const plannerStats = initialStats['product-planner'];
  assert.ok(plannerStats.dagTasksCount > 0);
  assert.equal(beforeCount, 0, 'a fresh build counts no processed agent tasks');
  assert.equal(
    initialStats['frontend-engineer'].patchCount,
    0,
    'initial file ownership patches are not counted as agent patches'
  );
  assert.equal(plannerStats.tasksProcessed, 0);
  assert.equal(plannerStats.isActiveInSession, false);
  assert.equal(initialStats['review-repair-agent'].tasksProcessed, 0);
  assert.equal(initialStats['review-repair-agent'].isActiveInSession, false);
  assert.equal(
    Object.values(initialStats).filter((stat) => stat.isActiveInSession).length,
    0,
    'an agent that never ran is not active in the session'
  );

  const frontendAgent = INITIAL_AGENTS.find((a) => a.id === 'frontend-engineer')!;
  const outcome = await executeTargetedAgentTaskWithModel(
    project,
    frontendAgent,
    'Add keyboard shortcut accessibility handler',
    { chat: fakeTaskChat }
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const afterRunProject = outcome.project;
  const afterStats = calculateAgentSessionStats(afterRunProject, INITIAL_AGENTS);
  assert.equal(
    afterStats['frontend-engineer'].tasksProcessed,
    beforeCount + 1,
    'Running targeted agent task increments session task usage counter by 1'
  );

  const diff = computeFileDiffSummary('line1\nline2_modified', 'line1\nline2');
  assert.equal(diff.hasChangesFromBaseline, true);
  assert.equal(diff.addedLines, 1);
  assert.equal(diff.removedLines, 1);
});

test('Specialist Roster Deduplication & Auto Router: adds only the 24 agents not already present and routes jobs with Auto rules', async () => {
  assert.equal(INITIAL_AGENTS.length, 50, '16 core + 24 domain specialists + 10 advanced autonomous lab agents = 50 total named agents');
  const newlyAdded = INITIAL_AGENTS.filter((a) => a.isNewlyAddedSpecialist);
  assert.equal(newlyAdded.length, 24, 'Exactly 24 net-new domain specialist agents added');
  const advancedLabAgents = INITIAL_AGENTS.filter((a) => a.isAdvancedLabSpecialist);
  assert.equal(advancedLabAgents.length, 10, 'Exactly 10 advanced autonomous lab specialist agents added');

  // Verify the 6 already-existing overlapping roles were deduplicated rather than added as duplicate IDs
  const deduplicatedAliases = Object.keys(DEDUPLICATED_EXISTING_ROSTER_MAP);
  assert.deepEqual(deduplicatedAliases.sort(), [
    'backend',
    'database',
    'devops',
    'frontend',
    'performance',
    'security',
  ]);
  for (const alias of deduplicatedAliases) {
    assert.equal(
      INITIAL_AGENTS.some((a) => (a.id as string) === alias),
      false,
      `Duplicate ID "${alias}" should not exist separately from ${DEDUPLICATED_EXISTING_ROSTER_MAP[alias]}`
    );
    assert.equal(
      resolveRosterAgentId(alias),
      DEDUPLICATED_EXISTING_ROSTER_MAP[alias]
    );
  }

  // Verify every newly added specialist has responsibilities, standards, handoffs, and systemPrompt
  for (const agent of newlyAdded) {
    assert.ok(agent.responsibilities && agent.responsibilities.length >= 3);
    assert.ok(agent.standards && agent.standards.length >= 3);
    assert.ok(agent.handoffs && agent.handoffs.length >= 1);
    assert.ok(agent.systemPrompt.includes('Working rules (all engineers):'));
  }

  // Verify Auto Router config and screen-first rule
  assert.equal(AUTO_ROUTER_CONFIG.id, 'auto');
  const web3Decision = routeJobWithAutoRouter(
    'Build a Solidity smart contract vault with Foundry and a wallet-connected dashboard screen'
  );
  assert.equal(web3Decision.lead, 'web3');
  assert.equal(web3Decision.hasScreen, true);
  assert.equal(
    web3Decision.order[0],
    'frontend',
    'Frontend leads design first in order when job involves a screen'
  );
  assert.ok(web3Decision.supporting.length <= 3);

  const project = createBuildProject({
    id: 'proj-auto-router-test',
    name: 'Auto Router Dispatch App',
    prompt: 'Test Auto Router team dispatch',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  const autoOutcome = await dispatchAutoRoutedTeamWithModel(
    project,
    web3Decision,
    'Build Solidity vault with wallet screen',
    INITIAL_AGENTS,
    { chat: fakeTaskChat }
  );
  assert.equal(autoOutcome.ok, true);
  if (!autoOutcome.ok) return;
  const stats = calculateAgentSessionStats(autoOutcome.project, INITIAL_AGENTS);
  assert.equal(stats['web3'].tasksProcessed, 1, 'Web3 specialist counter incremented after Auto dispatch');
});

test('D3 Force-Directed DAG Graph Builder: buildDagForceGraphData computes nodes and directed edges, and leaves the critical path unmeasured for planned tasks', async () => {
  const project = createBuildProject({
    id: 'proj-dag-test',
    name: 'DAG Force Graph Verification',
    prompt: 'Build a full-stack application with database, auth, and AI routing',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });

  const graph = buildDagForceGraphData(project.tasks, INITIAL_AGENTS);
  assert.equal(graph.nodes.length, project.tasks.length);
  assert.ok(graph.links.length > 0, 'DAG should contain directed dependency links between waves');
  assert.equal(graph.totalTaskDurationMs, 0, 'planned tasks have no measured duration');
  assert.equal(graph.criticalPathDurationMs, 0);
  assert.deepEqual(graph.criticalPathTaskIds, []);
  assert.equal(graph.parallelismFactor, 0);
  assert.equal(
    graph.links.some((l) => l.isCriticalEdge),
    false,
    'no critical path is claimed without measured durations'
  );
  assert.ok(graph.nodes.every((node) => node.status === 'planned'));

  // A stored preset duration on a task with no recorded start and end stays hidden.
  const legacyPresetTasks = project.tasks.map((task, index) =>
    index === 0
      ? { ...task, status: 'completed' as const, durationMs: 4200 }
      : task
  );
  const legacyGraph = buildDagForceGraphData(legacyPresetTasks, INITIAL_AGENTS);
  assert.equal(legacyGraph.totalTaskDurationMs, 0);
  assert.equal(legacyGraph.criticalPathDurationMs, 0);
  assert.equal(
    legacyGraph.nodes.find((node) => node.id === project.tasks[0].id)?.durationMs,
    0,
    'a stored duration without timestamps is not shown as measured'
  );

  // A recorded start and end win over a stale saved duration.
  const timedTasks = project.tasks.map((task, index) =>
    index === 0
      ? {
          ...task,
          status: 'completed' as const,
          startedAt: '2026-12-31T00:00:00.000Z',
          completedAt: '2026-12-31T00:00:02.000Z',
          durationMs: 4200,
        }
      : task
  );
  const timedGraph = buildDagForceGraphData(timedTasks, INITIAL_AGENTS);
  assert.equal(timedGraph.totalTaskDurationMs, 2000);

  // Verify on-demand dispatched task links cleanly into the DAG
  const web3Agent = INITIAL_AGENTS.find((a) => a.id === 'web3')!;
  const dispatchOutcome = await executeTargetedAgentTaskWithModel(
    project,
    web3Agent,
    'Audit smart contract escrow invariants',
    { chat: fakeTaskChat }
  );
  assert.equal(dispatchOutcome.ok, true);
  if (!dispatchOutcome.ok) return;
  const expandedGraph = buildDagForceGraphData(dispatchOutcome.project.tasks, INITIAL_AGENTS);
  assert.equal(expandedGraph.nodes.length, project.tasks.length + 1);
  const web3Node = expandedGraph.nodes.find((n) => n.agentId === 'web3');
  assert.ok(web3Node, 'Newly dispatched specialist task appears as a node in the DAG');
  assert.ok(web3Node.inDegree >= 1, 'Newly dispatched task is linked to an upstream DAG anchor');
  assert.ok(expandedGraph.totalTaskDurationMs > 0, 'a real agent run supplies a measured task duration');
  assert.ok(expandedGraph.criticalPathTaskIds.length > 0);
  assert.ok(expandedGraph.links.some((l) => l.isCriticalEdge));
});

test('Ollama Cloud SDK Client: configures https://ollama.com host, glm-5.3-flash default model, and multi-model suite', async () => {
  const {
    createOllamaCloudClient,
    DEFAULT_MULTI_MODEL_TEST_SUITE,
    DEFAULT_OLLAMA_CLOUD_MODEL,
    OLLAMA_CLOUD_HOST,
  } = await import('./ollama-client');

  assert.equal(OLLAMA_CLOUD_HOST, 'https://ollama.com');
  assert.equal(DEFAULT_OLLAMA_CLOUD_MODEL, 'glm-5.3-flash');
  assert.ok(DEFAULT_MULTI_MODEL_TEST_SUITE.length >= 6);
  assert.ok(DEFAULT_MULTI_MODEL_TEST_SUITE.includes('glm-5.3-flash'));
  assert.ok(DEFAULT_MULTI_MODEL_TEST_SUITE.includes('kimi-k2.7-code'));
  assert.ok(DEFAULT_MULTI_MODEL_TEST_SUITE.includes('deepseek-v4.1-flash'));
  assert.ok(DEFAULT_MULTI_MODEL_TEST_SUITE.includes('gemma4:31b'));
  const client = createOllamaCloudClient('test_placeholder_key');
  assert.ok(client, 'Official Ollama SDK client instance created');
});

test('Ollama Cloud failure mapping: a past-due 403 is reported as billing, not as a generic proxy error', async () => {
  const { describeOllamaFailure } = await import('./ollama-client');

  const pastDue = describeOllamaFailure({
    statusCode: 403,
    message:
      'your subscription payment is past due. update your payment method: https://ollama.com/settings/billing (ref: 1234)',
    model: 'glm-5.3-flash',
    configured: true,
  });
  assert.equal(pastDue.statusCode, 403);
  assert.match(pastDue.reason, /HTTP 403/);
  assert.match(pastDue.reason, /past due/);
  assert.match(pastDue.reason, /https:\/\/ollama\.com\/settings\/billing/);

  const messageOnly = describeOllamaFailure({
    message:
      'your subscription payment is past due. update your payment method: https://ollama.com/settings/billing',
    model: 'glm-5.3-flash',
    configured: true,
  });
  assert.equal(messageOnly.statusCode, 403, '403 inferred from message without status_code');

  const forbidden = describeOllamaFailure({
    statusCode: 403,
    message: 'forbidden',
    model: 'glm-5.3-flash',
    configured: true,
  });
  assert.doesNotMatch(forbidden.reason, /past due/);

  const unconfigured = describeOllamaFailure({
    message: 'connect ECONNREFUSED',
    model: 'glm-5.3-flash',
    configured: false,
  });
  assert.equal(unconfigured.statusCode, 401);
});

test('AI Software Factory: 60 features, 8 product modules, P0-P3 priority tiers, Build Quality Score (#60), and real swarm/competition behavior', async () => {
  const {
    calculateBuildQualityScore,
    evaluateModelCompetitionArena,
    IMPLEMENTATION_PRIORITIES,
    PRODUCT_FACTORY_BLUEPRINTS,
    SIXTY_SOFTWARE_FACTORY_FEATURES,
    SOFTWARE_FACTORY_MODULES,
    spawnDynamicAgentSwarm,
  } = await import('./software-factory');

  // 1. Verify all 60 numbered features 1..60 exist with no gaps or duplicates
  assert.equal(SIXTY_SOFTWARE_FACTORY_FEATURES.length, 60);
  const numbers = SIXTY_SOFTWARE_FACTORY_FEATURES.map((f) => f.number).sort(
    (a, b) => a - b
  );
  assert.equal(numbers[0], 1);
  assert.equal(numbers[59], 60);

  // 1b. Verify catalog labels are truthful: wired rows name an operation, prompt-only rows do not
  const wiredFeatures = SIXTY_SOFTWARE_FACTORY_FEATURES.filter(
    (f) => f.status === 'wired'
  );
  const instructionFeatures = SIXTY_SOFTWARE_FACTORY_FEATURES.filter(
    (f) => f.status === 'model-instruction'
  );
  assert.equal(wiredFeatures.length, 29);
  assert.equal(instructionFeatures.length, 31);
  assert.ok(wiredFeatures.every((f) => Boolean(f.operation)));
  assert.ok(instructionFeatures.every((f) => f.operation === undefined));
  assert.ok(
    instructionFeatures.every((f) => !/^(Open|Run|Launch)\b/.test(f.actionLabel)),
    'Prompt-only labels must describe a model request, not an existing tool command'
  );
  assert.ok(
    IMPLEMENTATION_PRIORITIES.every((p) => !/Complete|Ready/.test(p.releaseStatus)),
    'Priority labels must not claim completion or customer readiness'
  );
  const featureByNumber = new Map(
    SIXTY_SOFTWARE_FACTORY_FEATURES.map((f) => [f.number, f])
  );
  assert.equal(featureByNumber.get(1)?.status, 'wired');
  assert.equal(featureByNumber.get(1)?.operation, 'dynamic-swarm');
  assert.equal(featureByNumber.get(2)?.status, 'model-instruction');
  assert.equal(featureByNumber.get(17)?.status, 'model-instruction');
  assert.equal(featureByNumber.get(59)?.status, 'model-instruction');
  assert.equal(featureByNumber.get(60)?.operation, 'quality-score');

  // 2. Verify 8 major product modules (01..08) cover all 60 features
  assert.equal(SOFTWARE_FACTORY_MODULES.length, 8);
  const moduleFeatureSum = SOFTWARE_FACTORY_MODULES.reduce(
    (acc, m) => acc + m.featureNumbers.length,
    0
  );
  assert.equal(moduleFeatureSum, 60);

  // 3. Verify P0-P3 priority tiers cover all 60 features accurately
  assert.equal(IMPLEMENTATION_PRIORITIES.length, 4);
  const priorityFeatureSum = IMPLEMENTATION_PRIORITIES.reduce(
    (acc, p) => acc + p.featureNumbers.length,
    0
  );
  assert.equal(priorityFeatureSum, 60);

  // 4. Verify 8 domain Product & Business Creation Factories (#6-#13)
  assert.equal(PRODUCT_FACTORY_BLUEPRINTS.length, 8);
  assert.deepEqual(
    PRODUCT_FACTORY_BLUEPRINTS.map((b) => b.featureNumber),
    [6, 7, 8, 9, 10, 11, 12, 13]
  );

  // 5. Verify honest model competition (no fabricated winner) and real swarm catalog selection
  const project = createBuildProject({
    id: 'proj-factory-quality-test',
    name: 'Factory Quality Test',
    prompt: 'Build an appointment booking app with auth and PostgreSQL',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  const score = calculateBuildQualityScore(project);
  assert.ok(score.completeness >= 0 && score.completeness <= 100);
  assert.ok(score.security >= 0 && score.security <= 100);
  const uncheckedScore = calculateBuildQualityScore({
    ...project,
    checks: [],
    elapsedSeconds: null,
    metFastBuildTarget: null,
  });
  assert.equal(
    'performance' in uncheckedScore,
    false,
    'there is no formula-based performance pillar'
  );
  const measuredFastScore = calculateBuildQualityScore({
    ...project,
    elapsedSeconds: 12,
    metFastBuildTarget: true,
  });
  assert.equal(
    measuredFastScore.overallScore,
    score.overallScore,
    'measured build time does not feed a formula score into the quality score'
  );
  assert.match(
    uncheckedScore.summary,
    /no verification checks that ran/,
    'a build with no ran check does not report a 0/1 check count'
  );
  assert.doesNotMatch(uncheckedScore.summary, /0\/1/);
  const swarm = spawnDynamicAgentSwarm('Test ephemeral swarm', INITIAL_AGENTS);
  assert.equal(swarm.length, 4);
  assert.ok(swarm.every((s) => INITIAL_AGENTS.some((a) => a.id === s.parentSpecialistId)));
  const arena = evaluateModelCompetitionArena('Test model competition');
  assert.deepEqual(arena, [], 'No winner is invented without a live model competition');
});

test('01 Command Center Summary Card: unmeasured builds stay out of averages, SLA, and efficiency', async () => {
  const {
    buildLastTenExecutionTrends,
    calculateCommandCenterSummary,
    calculateProjectPerformanceMetrics,
    summarizeVerificationChecks,
  } = await import('./engine');
  const { createInitialProjects } = await import('./demo-fixtures');
  const initialProjects = createInitialProjects(INITIAL_AGENTS);
  const unmeasuredSummary = calculateCommandCenterSummary(initialProjects);

  assert.equal(unmeasuredSummary.totalProjects, 4);
  assert.equal(unmeasuredSummary.measuredProjectsCount, 0);
  assert.equal(unmeasuredSummary.totalActiveBuildTimeSeconds, 0);
  assert.equal(unmeasuredSummary.totalActiveBuildTimeFormatted, 'not measured');
  assert.equal(unmeasuredSummary.averageBuildDurationSeconds, null);
  assert.equal(unmeasuredSummary.withinSlaCount, 0);
  assert.equal(
    unmeasuredSummary.successfulProjectsCount,
    0,
    'builds without the required real checks are not counted as successful'
  );
  assert.equal(unmeasuredSummary.failedProjectsCount, 0);
  assert.equal(unmeasuredSummary.successRatePercentage, 0);
  assert.ok(initialProjects.every((project) => project.status === 'running'));

  const emptySummary = calculateCommandCenterSummary([]);
  assert.equal(emptySummary.totalProjects, 0);
  assert.equal(
    emptySummary.successRatePercentage,
    null,
    'an empty workspace has no success rate to show'
  );
  assert.equal(emptySummary.totalActiveBuildTimeFormatted, 'not measured');
  assert.deepEqual(
    summarizeVerificationChecks([
      { ...initialProjects[0].checks[0], status: 'passed' },
      { ...initialProjects[0].checks[1], status: 'repaired' },
      { ...initialProjects[0].checks[2], status: 'failed' },
      { ...initialProjects[0].checks[3], status: 'not-run' },
    ]),
    { ran: 3, passed: 2 },
    'checks that did not run stay out of the ran and passed counts'
  );

  const measuredProjects = [
    { ...initialProjects[0], status: 'completed' as const, elapsedSeconds: 114, metFastBuildTarget: true },
    { ...initialProjects[1], status: 'completed' as const, elapsedSeconds: 128, metFastBuildTarget: true },
    { ...initialProjects[2], status: 'completed' as const, elapsedSeconds: 68, metFastBuildTarget: true },
    { ...initialProjects[3], status: 'completed' as const, elapsedSeconds: 212, metFastBuildTarget: false },
  ];
  const summary = calculateCommandCenterSummary(measuredProjects);
  // 114 + 128 + 68 + 212 = 522 seconds total measured build time
  assert.equal(summary.totalActiveBuildTimeSeconds, 522);
  assert.equal(summary.totalActiveBuildTimeFormatted, '8m 42s (522s)');
  // Math.round(522 / 4) = 131s average build duration across measured projects
  assert.equal(summary.averageBuildDurationSeconds, 131);
  assert.equal(summary.withinSlaCount, 3);
  assert.equal(summary.measuredProjectsCount, 4);

  const mixed = [
    measuredProjects[0],
    { ...initialProjects[1], elapsedSeconds: null, metFastBuildTarget: null },
    measuredProjects[3],
    initialProjects[2],
  ];
  const mixedSummary = calculateCommandCenterSummary(mixed);
  assert.equal(mixedSummary.measuredProjectsCount, 2);
  assert.equal(mixedSummary.totalActiveBuildTimeSeconds, 326);
  assert.equal(
    mixedSummary.averageBuildDurationSeconds,
    null,
    'two measured builds are below the minimum sample of three'
  );
  assert.equal(mixedSummary.withinSlaCount, 1);

  const perf = calculateProjectPerformanceMetrics(initialProjects);
  assert.equal(perf.rows.length, 4);
  assert.equal(
    perf.rows.every((row) => row.elapsedSeconds === null && row.efficiencyScore === null),
    true
  );
  assert.equal(perf.averageEfficiencyScore, null);
  assert.equal(perf.totalComputeHours, 0);

  const measuredPerf = calculateProjectPerformanceMetrics(measuredProjects);
  const scored = measuredPerf.rows.filter((row) => row.efficiencyScore !== null);
  assert.equal(scored.length, 4);

  const noCheckMeasured = {
    ...initialProjects[0],
    checks: [],
    elapsedSeconds: 20,
    metFastBuildTarget: true,
  };
  const noCheckPerf = calculateProjectPerformanceMetrics([noCheckMeasured]);
  assert.equal(
    noCheckPerf.rows[0].checkPassPercentage,
    null,
    'with no ran check the pass rate is not measured, not 0/1'
  );
  assert.equal(noCheckPerf.rows[0].efficiencyScore, null);
  assert.equal(noCheckPerf.averageEfficiencyScore, null);
  const noCheckTrends = buildLastTenExecutionTrends([noCheckMeasured]);
  assert.equal(noCheckTrends[0].verificationScore, null);
  assert.equal(noCheckTrends[0].efficiencyScore, null);
  assert.equal(
    measuredPerf.averageEfficiencyScore,
    Math.round(
      scored.reduce((sum, row) => sum + (row.efficiencyScore ?? 0), 0) / scored.length
    )
  );
  assert.ok(measuredPerf.totalComputeHours > 0);

  const taskMeasuredProject = {
    ...initialProjects[0],
    elapsedSeconds: null,
    tasks: [
      {
        ...initialProjects[0].tasks[0],
        status: 'completed' as const,
        startedAt: '2026-12-31T00:00:00.000Z',
        completedAt: '2026-12-31T00:00:36.000Z',
        durationMs: 5000,
      },
    ],
  };
  const taskMeasuredPerf = calculateProjectPerformanceMetrics([taskMeasuredProject]);
  assert.equal(
    taskMeasuredPerf.rows[0]?.computeHoursConsumed,
    0.01,
    'compute uses the measured task timestamps, not the saved duration'
  );
  assert.equal(taskMeasuredPerf.rows[0]?.computeAgentMinutes, 0.6);

  const legacyTaskProject = {
    ...initialProjects[0],
    elapsedSeconds: null,
    tasks: [
      {
        ...initialProjects[0].tasks[0],
        status: 'completed' as const,
        startedAt: undefined,
        completedAt: undefined,
        durationMs: 4200,
      },
    ],
  };
  const legacyTaskPerf = calculateProjectPerformanceMetrics([legacyTaskProject]);
  assert.equal(
    legacyTaskPerf.rows[0]?.computeHoursConsumed,
    0,
    'a saved task duration without start and end timestamps is not counted in compute'
  );

  const mixedPerf = calculateProjectPerformanceMetrics(mixed);
  const mixedScored = mixedPerf.rows.filter((row) => row.efficiencyScore !== null);
  assert.equal(mixedScored.length, 2, 'unmeasured projects are left out of the efficiency average');
  assert.equal(
    mixedPerf.averageEfficiencyScore,
    null,
    'two scored builds are below the minimum sample of three'
  );
  assert.equal(mixedPerf.scoredProjectsCount, 2);
  assert.equal(mixedPerf.minimumSampleForAverage, 3);
  assert.match(mixedPerf.efficiencyFormula, /65% check pass rate/);

  const benchmarkRuns = runFastBuildBenchmarkSuite(INITIAL_AGENTS, initialProjects);
  assert.equal(benchmarkRuns.length, initialProjects.length);
  assert.equal(
    benchmarkRuns.every((run) => run.durationSeconds === null && run.withinTarget === null),
    true
  );
  const trends = buildLastTenExecutionTrends(initialProjects);
  assert.equal(trends.length, initialProjects.length, 'Uses only actual project executions');
  assert.equal(trends[0].executionLabel, 'Run #1');
  assert.equal(trends[trends.length - 1].executionLabel, `Run #${initialProjects.length}`);
  assert.equal(
    trends[trends.length - 1].rollingSuccessRate,
    0,
    'builds still waiting for required real checks are not successful runs'
  );
  assert.equal(trends.every((trend) => trend.durationSeconds === null && trend.efficiencyScore === null), true);
  const measuredTrends = buildLastTenExecutionTrends(measuredProjects);
  assert.equal(measuredTrends[measuredTrends.length - 1].rollingSuccessRate, 100);
});

test('Dashboard Quick Tasks Batch Operations: runAllPendingBuildsBatch and auditAllProjectsBatch execute pending builds and audit all projects', async () => {
  const {
    auditAllProjectsBatch,
    runAllPendingBuildsBatch,
  } = await import('./engine');
  const { createInitialProjects } = await import('./demo-fixtures');

  const initialProjects = createInitialProjects(INITIAL_AGENTS);
  // Simulate a project with a pending DAG task to verify runAllPendingBuildsBatch completes it
  const projectsWithPending = initialProjects.map((p, idx) =>
    idx === 0
      ? {
          ...p,
          status: 'running' as const,
          tasks: p.tasks.map((t, tIdx) =>
            tIdx === p.tasks.length - 1 ? { ...t, status: 'queued' as const } : t
          ),
        }
      : p
  );

  const buildResult = runAllPendingBuildsBatch(projectsWithPending, 3);
  assert.equal(buildResult.report.actionId, 'run-all-pending-builds');
  assert.equal(buildResult.report.projectsProcessed, 4);
  assert.equal(
    buildResult.report.tasksCompletedCount,
    0,
    'Pending agent tasks are not marked complete without running a model'
  );
  const updatedFirst = buildResult.updatedProjects[0];
  assert.equal(
    updatedFirst.status,
    'running',
    'required real checks have not passed, so pending tasks cannot make the build completed'
  );
  assert.equal(
    updatedFirst.tasks[updatedFirst.tasks.length - 1].status,
    'queued',
    'The pending task remains queued rather than being fabricated as done'
  );
  assert.equal(
    buildResult.updatedProjects.every((p) => p.status === 'running'),
    true
  );

  const auditResult = auditAllProjectsBatch(buildResult.updatedProjects);
  assert.equal(auditResult.report.actionId, 'audit-all-projects');
  assert.equal(auditResult.report.projectsProcessed, 4);
  // Only the checks that run count: 2 per project, not the 9 rows that do not run.
  assert.equal(auditResult.report.checksTotalCount, 8);
  assert.equal(auditResult.report.checksPassedCount, 8);
});

test('Advanced labs expose real census, ER schema, security, resilience, frontier and ingest analysis', async () => {
  const {
    addTableOrColumnToErSchema,
    calculatePlatformAgentCensus,
    parseErSchemaFromProject,
  } = await import('./advanced-labs');
  const {
    buildFrontierPlan,
    parseExternalIngest,
    scanProjectResilience,
    scanProjectSecurity,
  } = await import('./labs-real');

  const census = calculatePlatformAgentCensus(INITIAL_AGENTS);
  assert.equal(census.coreOrchestrationCount, 16);
  assert.equal(census.domainSpecialistCount, 24);
  assert.equal(census.advancedLabSpecialistCount, 10);
  assert.equal(census.namedPersistentRosterTotal, 50);
  assert.equal(census.metaRouterCount, 1);
  assert.equal(census.ephemeralSwarmCapacity, 4);
  assert.equal(census.grandTotalPlatformAgents, 55);

  let project = createBuildProject({
    id: 'proj-adv-labs-test',
    name: 'Advanced Labs Verification Suite',
    prompt: 'Build a multi-tenant SaaS with PostgreSQL, auth, and webhook orchestration',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });

  const security = scanProjectSecurity(project);
  assert.equal(security.filesScanned, project.files.length);
  assert.equal(security.probes.length, 6);
  assert.equal(
    security.securityPostureScore,
    Math.round((security.blockedCount / security.probes.length) * 100)
  );

  project = {
    ...project,
    files: project.files.map((file) =>
      file.path === 'src/app/page.tsx'
        ? { ...file, content: `${file.content}\n<script>eval(userInput)</script>\n` }
        : file
    ),
  };
  const unsafe = scanProjectSecurity(project);
  assert.equal(unsafe.vulnerableCount > 0, true);
  assert.equal(
    unsafe.probes.find((p) => p.id === 'unsafe-eval')?.status,
    'exposed'
  );

  const resilience = scanProjectResilience(project);
  assert.equal(resilience.totalCount, 6);
  assert.equal(
    resilience.score,
    Math.round((resilience.passedCount / resilience.totalCount) * 100)
  );

  const frontier = buildFrontierPlan(INITIAL_AGENTS, 105);
  assert.equal(frontier.allocations.length, INITIAL_AGENTS.length);
  assert.match(frontier.note, /heuristic/i);

  const ingest = parseExternalIngest(
    'openapi: 3.1.0\n/v1/orders/checkout:\n  get:\n    summary: Checkout status',
    'openapi-3.1'
  );
  assert.equal(ingest.entries.length, 1);
  assert.equal(ingest.entries[0].method, 'GET');
  assert.equal(ingest.mappedModules.length, 1);
  assert.equal('readinessScore' in ingest, false, 'no invented ingest readiness score');
  const treeIngest = parseExternalIngest(
    'src/app/page.tsx\nsrc/lib/util.ts',
    'github-repo-tree'
  );
  assert.equal('readinessScore' in treeIngest, false);

  const erGraph = parseErSchemaFromProject(project);
  assert.ok(erGraph.tables.some((t) => t.tableName === 'workspace_items'));
  const erSync = addTableOrColumnToErSchema(project, erGraph, {
    tableName: 'webhook_deliveries',
    columnName: 'payload_signature',
    sqlType: 'VARCHAR(128)',
    referencesTable: 'workspace_items',
  });
  project = erSync.updatedProject;
  assert.ok(erSync.updatedGraph.tables.some((t) => t.tableName === 'webhook_deliveries'));
  assert.ok(
    project.files.some((f) => f.path === 'src/db/migrations/0002_er_workbench.sql')
  );
});


test('API contract: validatePlatformState accepts a well-formed workspace state', () => {
  const result = validatePlatformState({
    agents: INITIAL_AGENTS,
    projects: [],
    concurrencyLimit: 6,
    retentionDays: 30,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.state.agents.length, INITIAL_AGENTS.length);
  assert.equal(result.state.concurrencyLimit, 6);
  assert.equal(result.state.retentionDays, 30);
  assert.equal(result.state.projects.length, 0);
});

test('API contract: validatePlatformState reports every missing top-level field', () => {
  const result = validatePlatformState({});

  assert.equal(result.ok, false);
  if (result.ok) return;
  const paths = result.issues.map((issue) => issue.path);
  for (const path of ['agents', 'projects', 'concurrencyLimit', 'retentionDays']) {
    assert.ok(paths.includes(path), `expected an issue at "${path}", got ${paths.join(', ')}`);
  }
  assert.equal(validatePlatformState('not-an-object').ok, false);
  assert.equal(validatePlatformState(null).ok, false);
});

test('API contract: validatePlatformState rejects out-of-range scalar settings', () => {
  const base = { agents: INITIAL_AGENTS, projects: [] };

  const tooConcurrent = validatePlatformState({ ...base, concurrencyLimit: 99, retentionDays: 30 });
  assert.equal(tooConcurrent.ok, false);
  if (!tooConcurrent.ok) {
    assert.ok(tooConcurrent.issues.some((issue) => issue.path === 'concurrencyLimit'));
  }

  const zeroRetention = validatePlatformState({ ...base, concurrencyLimit: 6, retentionDays: 0 });
  assert.equal(zeroRetention.ok, false);
  if (!zeroRetention.ok) {
    assert.ok(zeroRetention.issues.some((issue) => issue.path === 'retentionDays'));
  }

  const fractional = validatePlatformState({ ...base, concurrencyLimit: 2.5, retentionDays: 30 });
  assert.equal(fractional.ok, false);
});

test('API contract: validatePlatformState rejects an unknown build status', () => {
  const queuedResult = validatePlatformState({
    agents: INITIAL_AGENTS,
    projects: [
      {
        id: 'p-queued',
        name: 'Queued status build',
        status: 'queued',
        profile: 'quick',
        projectType: 'fullstack-web-app',
        selectedAgents: [],
        tasks: [],
        files: [],
        checks: [],
        repairs: [],
        logs: [],
        deployments: [],
      },
    ],
    concurrencyLimit: 6,
    retentionDays: 30,
  });
  assert.equal(queuedResult.ok, false, 'queued is not a valid project status');

  const result = validatePlatformState({
    agents: INITIAL_AGENTS,
    projects: [
      {
        id: 'p1',
        name: 'Contrast audit build',
        status: 'not-a-status',
        profile: 'quick',
        projectType: 'fullstack-web-app',
        selectedAgents: [],
        tasks: [],
        files: [],
        checks: [],
        repairs: [],
        logs: [],
        deployments: [],
      },
    ],
    concurrencyLimit: 6,
    retentionDays: 30,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(
    result.issues.some((issue) => issue.path.startsWith('projects[0]')),
    `expected a project-level issue, got ${result.issues.map((issue) => issue.path).join(', ')}`
  );
});

const CLOUDFLARE_TOKEN_VAR = ['CLOUDFLARE', 'API', 'TOKEN'].join('_');
const CF_API_TOKEN_VAR = ['CF', 'API', 'TOKEN'].join('_');
const FAKE_TOKEN = ['test', 'token', 'value'].join('-');

test('Verification gate: failing checks refuse promotion and name the blockers', () => {
  const passingRequired = new Set([
    'dependency-install',
    'production-build',
    'unit-tests',
    'api-endpoint-checks',
    'database-schema-checks',
  ]);
  const checks = runVerificationPipeline([]).map((check) => {
    if (check.id === 'typescript-validation') {
      return { ...check, status: 'failed' as const, durationMs: 1, details: 'Type check failed.' };
    }
    if (passingRequired.has(check.id)) {
      return { ...check, status: 'passed' as const, durationMs: 1, details: 'Required check passed.' };
    }
    return check;
  });

  const gate = evaluateVerificationGate(checks);

  const passedCount = checks.filter((c) => c.status === 'passed').length;
  assert.equal(gate.open, false);
  assert.equal(gate.passed, passedCount);
  assert.equal(gate.total, checks.length);
  assert.deepEqual(
    gate.blockingChecks.map((check) => check.id),
    ['typescript-validation']
  );
  assert.match(gate.reason, /Promotion blocked: 1 verification check\(s\) are not passing/);
  assert.match(gate.reason, /Repair the build before promoting/);
});

test('Verification gate: no recorded checks is not a green gate', () => {
  const gate = evaluateVerificationGate([]);

  assert.equal(gate.open, false);
  assert.equal(gate.total, 0);
  assert.match(gate.reason, /no verification checks have been recorded/);
});

test('Verification gate: all passing checks open promotion', () => {
  const checks = runVerificationPipeline([]);
  const blocked = evaluateVerificationGate(checks);
  assert.equal(blocked.open, false, 'static checks alone cannot open the deploy gate');
  assert.deepEqual(
    blocked.blockingChecks.map((check) => check.id),
    ['dependency-install', 'production-build', 'unit-tests', 'api-endpoint-checks', 'database-schema-checks']
  );
  assert.match(blocked.reason, /Promotion blocked: 5 verification check\(s\) are not passing/);

  const required = new Set([
    'dependency-install',
    'production-build',
    'unit-tests',
    'api-endpoint-checks',
    'database-schema-checks',
  ]);
  const withRequired = checks.map((check) =>
    required.has(check.id)
      ? { ...check, status: 'passed' as const, durationMs: 1, details: 'Required real check passed.' }
      : check
  );
  const gate = evaluateVerificationGate(withRequired);

  assert.equal(gate.open, true);
  assert.equal(gate.blockingChecks.length, 0);
  assert.match(gate.reason, /Promotion gate open/);
});

test('Cloudflare Workers is the only deployment provider and reads its own token', () => {
  const env: Record<string, string> = { CLOUDFLARE_ACCOUNT_ID: 'acc_123' };
  env[CLOUDFLARE_TOKEN_VAR] = FAKE_TOKEN;

  const cloudflare = resolveCloudflareCredentials(env);
  assert.equal(cloudflare.configured, true);
  assert.equal(cloudflare.token, FAKE_TOKEN);
  assert.equal(cloudflare.accountId, 'acc_123');
  assert.equal(cloudflare.variableName, CLOUDFLARE_TOKEN_VAR);

  const credentials = resolveProviderCredentials('Cloudflare Workers', env);
  assert.equal(credentials.configured, true);
  assert.equal(credentials.token, FAKE_TOKEN);
  assert.equal(credentials.variableName, CLOUDFLARE_TOKEN_VAR);
  assert.equal(credentials.endpoint, 'https://api.cloudflare.com/client/v4');
  assert.equal(credentials.accountId, 'acc_123');

  const both: Record<string, string> = {
    CLOUDFLARE_ACCOUNT_ID: 'acc_123',
  };
  both[CLOUDFLARE_TOKEN_VAR] = FAKE_TOKEN;
  both[CF_API_TOKEN_VAR] = 'other-token';
  const preferred = resolveCloudflareCredentials(both);
  assert.equal(preferred.token, FAKE_TOKEN);
  assert.equal(preferred.variableName, CLOUDFLARE_TOKEN_VAR);
});

test('Cloudflare credential resolution rejects missing and placeholder tokens', () => {
  assert.equal(resolveCloudflareCredentials({}).configured, false);

  const placeholder: Record<string, string> = {};
  placeholder[CLOUDFLARE_TOKEN_VAR] = ['MY', 'CLOUDFLARE', 'API', 'TOKEN'].join('_');
  assert.equal(resolveCloudflareCredentials(placeholder).configured, false);

  const blank: Record<string, string> = {};
  blank[CLOUDFLARE_TOKEN_VAR] = '   ';
  assert.equal(
    resolveProviderCredentials('Cloudflare Workers', blank).configured,
    false
  );

  const fallbackEnv: Record<string, string> = {};
  fallbackEnv[CF_API_TOKEN_VAR] = FAKE_TOKEN;
  const fallback = resolveCloudflareCredentials(fallbackEnv);
  assert.equal(fallback.configured, true);
  assert.equal(fallback.variableName, CF_API_TOKEN_VAR);
  assert.equal(fallback.accountId, '');
  assert.equal(
    resolveProviderCredentials('Cloudflare Workers', fallbackEnv).configured,
    true
  );
});

test('Cloudflare token probe reports verification results honestly', async () => {
  assert.equal(
    buildCloudflareTokenVerifyUrl(),
    'https://api.cloudflare.com/client/v4/user/tokens/verify'
  );
  assert.equal(
    buildCloudflareTokenVerifyUrl('acc_123'),
    'https://api.cloudflare.com/client/v4/accounts/acc_123/tokens/verify'
  );

  const okFetch = (async () =>
    new Response(
      JSON.stringify({ success: true, result: { id: 'tok_1', status: 'active' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as unknown as typeof fetch;

  const ok = await verifyCloudflareToken(FAKE_TOKEN, 'acc_123', okFetch);
  assert.equal(ok.verified, true);
  assert.match(ok.detail, /status: active/);
  assert.match(ok.detail, /acc_123/);

  const noAccount = await verifyCloudflareToken(FAKE_TOKEN, '', okFetch);
  assert.equal(noAccount.verified, true);
  assert.match(noAccount.detail, /user endpoint/);

  const rejectedFetch = (async () =>
    new Response(
      JSON.stringify({
        success: false,
        errors: [{ message: 'Invalid API Token' }],
      }),
      { status: 403 }
    )) as unknown as typeof fetch;

  const rejected = await verifyCloudflareToken(FAKE_TOKEN, '', rejectedFetch);
  assert.equal(rejected.verified, false);
  assert.match(rejected.detail, /Invalid API Token/);

  const inactiveFetch = (async () =>
    new Response(JSON.stringify({ success: true, result: { status: 'disabled' } }), {
      status: 200,
    })) as unknown as typeof fetch;

  const inactive = await verifyCloudflareToken(FAKE_TOKEN, '', inactiveFetch);
  assert.equal(inactive.verified, false);
  assert.match(inactive.detail, /not active/);

  const throwingFetch = (async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;

  const failed = await verifyCloudflareToken(FAKE_TOKEN, '', throwingFetch);
  assert.equal(failed.verified, false);
  assert.match(failed.detail, /network down/);
});

test('API /api/ollama route: requires a session, then reports the cloud contract and returns a typed result', async () => {
  const { createAccount, createSession, sessionCookieName } = await import('./auth');
  const user = await createAccount({
    email: `route-${Date.now()}@team.dev`,
    password: 'correct horse battery',
  });
  const token = await createSession(user.id);
  const cookie = `${sessionCookieName()}=${token}`;

  const route = await import('../../app/api/ollama/route');
  const withSession = async (request: Request) => {
    const headers = new Headers(request.headers);
    headers.set('cookie', cookie);
    const body = request.body ? await request.text() : undefined;
    return new Request(request.url, { method: request.method, headers, body });
  };
  const GET = (request: Request) => route.GET(request);
  const POST = async (request: Request) => route.POST(await withSession(request));

  const anonymousGet = await route.GET(new Request('http://localhost/api/ollama'));
  assert.equal(anonymousGet.status, 401, 'GET refuses a caller with no session');
  const anonymousPost = await route.POST(
    new Request('http://localhost/api/ollama', { method: 'POST', body: '{}' })
  );
  assert.equal(anonymousPost.status, 401, 'POST refuses a caller with no session');

  const getResponse = await route.GET(await withSession(new Request('http://localhost/api/ollama')));
  const getBody = await getResponse.json();
  assert.equal(getResponse.status, 200);
  assert.equal(getBody.endpoint, 'https://ollama.com');
  assert.equal(getBody.defaultModel, 'glm-5.3-flash');
  assert.equal(typeof getBody.configured, 'boolean');
  assert.match(getBody.authScheme, /Authorization: Bearer/);
  assert.ok(Array.isArray(getBody.availableCloudModels));
  assert.ok(getBody.availableCloudModels.length > 0, 'a model list is always exposed');

  const postResponse = await POST(
    new Request('http://localhost/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', prompt: 'Reply with exactly: OK' }),
    })
  );
  const postBody = await postResponse.json();
  assert.equal(postResponse.status, 200);
  assert.equal(postBody.modelTested, 'glm-5.3-flash');
  assert.equal(postBody.endpoint, 'https://ollama.com/api/chat');
  assert.equal(typeof postBody.connected, 'boolean');
  assert.equal(typeof postBody.statusCode, 'number');
  if (postBody.connected) {
    assert.ok(postBody.responsePreview.trim().length > 0, 'a connected call carries the model reply');
  } else {
    assert.ok(postBody.errorReason.trim().length > 0, 'a failed call carries the provider reason');
  }

  const malformed = await POST(
    new Request('http://localhost/api/ollama', { method: 'POST', body: 'not-json' })
  );
  const malformedBody = await malformed.json();
  assert.equal(malformed.status, 400);
  assert.equal(malformedBody.error.code, 'invalid_json');

  const unknownField = await POST(
    new Request('http://localhost/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', apiKey: 'leaked' }),
    })
  );
  const unknownFieldBody = await unknownField.json();
  assert.equal(unknownField.status, 400);
  assert.equal(unknownFieldBody.error.code, 'unknown_field');
  assert.deepEqual(unknownFieldBody.error.details.unknownFields, ['apiKey']);

  const wrongType = await POST(
    new Request('http://localhost/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3-flash', models: 'glm-5.3-flash' }),
    })
  );
  const wrongTypeBody = await wrongType.json();
  assert.equal(wrongType.status, 400);
  assert.equal(wrongTypeBody.error.code, 'invalid_models');

  const emptyModels = await POST(
    new Request('http://localhost/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ models: ['  '] }),
    })
  );
  const emptyModelsBody = await emptyModels.json();
  assert.equal(emptyModels.status, 400);
  assert.equal(emptyModelsBody.error.code, 'invalid_models');

  const defaulted = await POST(
    new Request('http://localhost/api/ollama', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  );
  const defaultedBody = await defaulted.json();
  assert.equal(defaulted.status, 200);
  assert.equal(defaultedBody.modelTested, 'glm-5.3-flash', 'falls back to the default model');
});

test('Error monitor: logError counts events and keeps bounded recent samples for /api/health', () => {
  const before = errorSummary();
  logError('monitor.record_a', new Error('boom'), { workspaceId: 'w1' });
  logError('monitor.record_a', 'string failure');
  const after = errorSummary();

  assert.equal(after.total - before.total, 2);
  assert.equal(
    (after.byEvent['monitor.record_a'] ?? 0) - (before.byEvent['monitor.record_a'] ?? 0),
    2
  );
  const last = after.recent[after.recent.length - 1];
  assert.equal(last.event, 'monitor.record_a');
  assert.equal(last.message, 'string failure', 'non-Error values are normalised to a message');
  assert.equal(after.recent[after.recent.length - 2].fields.workspaceId, 'w1');
});

test('Error monitor: recent samples are capped at 20 so the health payload stays small', () => {
  for (let i = 0; i < 25; i += 1) logError('monitor.cap', new Error(`e${i}`));
  const summary = errorSummary();
  assert.equal(summary.recent.length, 20);
  assert.equal(summary.recent[19].message, 'e24');
});

test('Error monitor: ERROR_REPORT_URL receives warn and error events as JSON', async () => {
  const http = await import('node:http');
  const received: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push(body);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.env.ERROR_REPORT_URL = `http://127.0.0.1:${address.port}/errors`;

  try {
    logWarn('monitor.forward_warn', { route: '/x' });
    logError('monitor.forward_error', new Error('forwarded'), { route: '/y' });

    for (let i = 0; i < 50 && received.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(received.length, 2);
    const warned = JSON.parse(received[0]);
    assert.equal(warned.event, 'monitor.forward_warn');
    assert.equal(warned.level, 'warn');
    assert.equal(warned.route, '/x');
    const errored = JSON.parse(received[1]);
    assert.equal(errored.event, 'monitor.forward_error');
    assert.equal(errored.level, 'error');
  } finally {
    delete process.env.ERROR_REPORT_URL;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Postgres TLS: sslmode=require encrypts without strict CA verification', () => {
  assert.deepEqual(
    resolvePostgresSsl('postgres://u:p@db.example.com:5432/app?sslmode=require'),
    { rejectUnauthorized: false }
  );
  assert.deepEqual(
    resolvePostgresSsl('postgres://u:p@db.example.com:5432/app?sslmode=verify-full'),
    { rejectUnauthorized: true }
  );
  assert.equal(
    resolvePostgresSsl('postgres://u:p@db.example.com:5432/app?sslmode=disable'),
    false
  );
  assert.equal(resolvePostgresSsl('postgres://u:p@db.example.com:5432/app'), undefined);
  assert.equal(resolvePostgresSsl(undefined), undefined);
});

test('Postgres TLS: sslmode is stripped so the explicit ssl option wins', () => {
  const resolved = resolvePostgresConnection(
    'postgres://u:p@db.example.com:5432/app?sslmode=require&pgbouncer=true'
  );
  assert.equal(resolved.connectionString, 'postgres://u:p@db.example.com:5432/app?pgbouncer=true');
  assert.deepEqual(resolved.ssl, { rejectUnauthorized: false });

  const plain = resolvePostgresConnection('postgres://u:p@db.example.com:5432/app');
  assert.equal(plain.connectionString, 'postgres://u:p@db.example.com:5432/app');
  assert.equal(plain.ssl, undefined);
});

test('Empty workspace: the first build stays reachable from the new-build tab', () => {
  assert.equal(emptyWorkspaceContent('new-project'), 'new-project');
  assert.equal(emptyWorkspaceContent('dashboard'), 'empty');
  assert.equal(emptyWorkspaceContent('agents'), 'empty');
});

test('Deploy target: the Worker name in wrangler.jsonc is the one the app reports and the panel shows', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const configPath = path.join(process.cwd(), 'wrangler.jsonc');
  const raw = fs.readFileSync(configPath, 'utf8');
  // wrangler.jsonc allows // comments; strip them before parsing.
  const wrangler = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as {
    name: string;
    services?: Array<{ binding: string; service: string }>;
  };

  assert.equal(wrangler.name, PLATFORM_CONFIG.deployWorkerName);
  assert.equal(wrangler.name, CLOUDFLARE_WORKER_NAME);
  assert.deepEqual(
    wrangler.services?.map((entry) => entry.service),
    [PLATFORM_CONFIG.deployWorkerName],
  );
});

test('Workers runtime detection does not rely on the user agent alone', () => {
  assert.equal(isWorkersRuntime(), false);
  Reflect.set(globalThis, 'WebSocketPair', function WebSocketPair() {});
  try {
    assert.equal(isWorkersRuntime(), true);
  } finally {
    Reflect.deleteProperty(globalThis, 'WebSocketPair');
  }
  assert.equal(isWorkersRuntime(), false);
});

test('Database kind: a Worker without DATABASE_URL is not reported as SQLite', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  Reflect.set(globalThis, 'WebSocketPair', function WebSocketPair() {});
  try {
    assert.equal(await databaseKind(), 'unconfigured');
  } finally {
    Reflect.deleteProperty(globalThis, 'WebSocketPair');
    if (saved !== undefined) process.env.DATABASE_URL = saved;
  }
});

test('Database configuration errors stay recognizable across bundles', () => {
  assert.equal(isDatabaseNotConfigured(new DatabaseNotConfiguredError('missing')), true);
  assert.equal(isDatabaseNotConfigured({ code: 'database_not_configured' }), true);
  assert.equal(isDatabaseNotConfigured(new Error('other failure')), false);
  assert.equal(isDatabaseNotConfigured(null), false);
  assert.match(DATABASE_NOT_CONFIGURED_MESSAGE, /DATABASE_URL/);
});

const MODEL_GENERATED_REPLY = JSON.stringify({
  files: [
    {
      path: 'package.json',
      content: JSON.stringify(
        { name: 'model-generated-portal', private: true, scripts: { dev: 'next dev' } },
        null,
        2
      ),
      summary: 'Model-proposed package manifest',
      ownerAgentId: 'software-architect',
    },
    {
      path: '.env.example',
      content: 'DATABASE_URL=""\nOLLAMA_API_KEY=""\n',
      summary: 'Documented server-side variables only',
      ownerAgentId: 'devops-agent',
    },
    {
      path: 'src/app/page.tsx',
      content:
        'export default function ModelGeneratedPage() {\n  return <main>Model generated page</main>;\n}\n',
      summary: 'Model-proposed primary page',
    },
    {
      path: 'src/app/api/items/route.ts',
      content: 'export async function GET() {\n  return Response.json({ items: [] });\n}\n',
      summary: 'Model-proposed API handler',
    },
    {
      path: 'src/db/schema.ts',
      content: 'export const items = { table: "items" };\n',
      summary: 'Model-proposed schema',
    },
    {
      path: 'README.md',
      content: '# Model Generated Portal\n\nGenerated from the model file plan.\n',
      summary: 'Model-proposed README',
    },
  ],
});

function modelBuildParams(id: string) {
  return {
    id,
    name: 'Model Generated Portal',
    prompt: 'Build a billing portal with an items API and PostgreSQL schema',
    projectType: 'fullstack-web-app' as const,
    profile: 'quick' as const,
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  };
}

test('Model generation: the parser accepts fenced JSON and rejects unsafe paths and files', async () => {
  const { parseModelFilePlan } = await import('./model-generation');

  const accepted = parseModelFilePlan(
    `Here is the plan:\n\`\`\`json\n${MODEL_GENERATED_REPLY}\n\`\`\``
  );
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.files.length, 6);
  assert.equal(accepted.files[1].language, 'env');
  assert.equal(accepted.files[2].ownerAgentId, 'frontend-engineer');
  assert.equal(accepted.files[3].ownerAgentId, 'backend-engineer');

  // A configuration file the label table does not name used to discard the
  // whole plan (observed: next.config.mjs), so these are accepted now.
  const withConfigFiles = parseModelFilePlan(
    JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        { path: 'next.config.mjs', content: 'export default {};' },
        { path: '.gitignore', content: 'node_modules\n' },
      ],
    })
  );
  assert.equal(withConfigFiles.ok, true);
  if (withConfigFiles.ok) {
    assert.equal(withConfigFiles.files[1].language, 'javascript');
    assert.equal(withConfigFiles.files[2].language, 'config');
  }

  for (const unsafePath of [
    '../secrets.ts',
    '/etc/passwd.ts',
    'node_modules/pkg/index.ts',
    '.env.local',
  ]) {
    const rejected = parseModelFilePlan(
      JSON.stringify({
        files: [
          { path: 'package.json', content: '{}' },
          { path: unsafePath, content: 'x' },
          { path: 'README.md', content: '# hi' },
        ],
      })
    );
    assert.equal(rejected.ok, false, `expected "${unsafePath}" to be rejected`);
  }

  // A generated README with its own shell examples used to be read as the
  // reply's wrapper fence, which threw away the JSON around it.
  const fencedContent = parseModelFilePlan(
    JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        { path: 'README.md', content: '# App\n\n```bash\nnpm install\n```\n' },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
      ],
    })
  );
  assert.equal(fencedContent.ok, true);
  if (fencedContent.ok) assert.equal(fencedContent.files.length, 3);

  const notJson = parseModelFilePlan('Sure, here is the code you asked for.');
  assert.equal(notJson.ok, false);
});

test('Model generation: createBuildProjectWithModel measures the build path and ships the model file plan through the checks', async () => {
  const chat = async () => ({
    ok: true,
    text: MODEL_GENERATED_REPLY,
    model: 'test-model',
    latencyMs: 12,
  });

  const project = await createBuildProjectWithModel(
    modelBuildParams('proj-model-generated'),
    { chat }
  );

  assert.equal(project.generationSource, 'model');
  assert.equal(project.generationModel, 'test-model');
  assert.ok(
    project.elapsedSeconds !== null && project.elapsedSeconds >= 0,
    'the model build path records real elapsed time'
  );
  assert.equal(
    project.metFastBuildTarget,
    project.elapsedSeconds <= project.targetSeconds
  );
  // The 6 model files plus the two template scaffold files the model may skip.
  assert.equal(project.files.length, 8);
  const templateLayout = generateProjectFileTree(
    'Template',
    'A project used only to read the template layout.',
    'fullstack-web-app'
  ).find((file) => file.path === 'src/app/layout.tsx');
  const templateTsconfig = generateProjectFileTree(
    'Template',
    'A project used only to read the template tsconfig.',
    'fullstack-web-app'
  ).find((file) => file.path === 'tsconfig.json');
  assert.equal(
    project.files.find((file) => file.path === 'src/app/layout.tsx')?.content,
    templateLayout?.content
  );
  assert.equal(
    project.files.find((file) => file.path === 'tsconfig.json')?.content,
    templateTsconfig?.content
  );
  assert.ok(
    project.files.some(
      (file) =>
        file.path === 'src/app/page.tsx' &&
        file.content.includes('ModelGeneratedPage')
    )
  );
  assert.ok(project.files.some((file) => file.path === 'src/app/api/items/route.ts'));
  // package.json is repaired (the model sent `{}`), every other file is created.
  assert.equal(
    project.files.filter((file) => file.path !== 'package.json').every((file) => file.patches[0].operation === 'create'),
    true
  );
  assert.equal(
    project.files.find((file) => file.path === 'package.json')?.patches[0].operation,
    'repair'
  );
  assert.equal(project.checks.length, 11);
  assert.equal(
    evaluateVerificationGate(project.checks).open,
    false,
    'a new build waits for the real full-stack check before it is ready to deploy'
  );
  assert.ok(project.logs.some((log) => log.message.includes('test-model')));
  assert.deepEqual(
    project.timings?.steps.map((step) => step.id),
    ['model-generation', 'plan-repair', 'verification'],
    'generation, plan repair and verification are timed on the server'
  );
  assert.ok((project.timings?.durationMs ?? -1) >= 0);
  assert.ok(
    project.timings?.steps.every(
      (step) =>
        step.durationMs >= 0 &&
        step.startedAt.length > 0 &&
        step.endedAt.length > 0
    )
  );
});

test('Model settings: saved Software Architect and Review Repair model and prompt reach the build and improvement calls', async () => {
  const catalog = INITIAL_AGENTS.map((agent) => {
    if (agent.id === 'software-architect') {
      return {
        ...agent,
        assignedModel: 'saved-architect-model',
        systemPrompt: 'SAVED SOFTWARE ARCHITECT PROMPT',
      };
    }
    if (agent.id === 'review-repair-agent') {
      return {
        ...agent,
        assignedModel: 'saved-repair-model',
        systemPrompt: 'SAVED REVIEW REPAIR PROMPT',
      };
    }
    return agent;
  });
  const buildRequests: Array<{ model?: string; systemPrompt?: string }> = [];
  const project = await createBuildProjectWithModel(
    { ...modelBuildParams('proj-model-saved-settings'), agentsCatalog: catalog },
    {
      chat: async (request) => {
        buildRequests.push(request);
        return {
          ok: true,
          text: MODEL_GENERATED_REPLY,
          model: request.model ?? 'missing-model',
          latencyMs: 7,
        };
      },
    }
  );

  assert.equal(buildRequests[0]?.model, 'saved-architect-model');
  assert.ok(
    buildRequests[0]?.systemPrompt?.startsWith('SAVED SOFTWARE ARCHITECT PROMPT'),
    'the saved Software Architect prompt leads the generation system prompt'
  );
  assert.equal(project.generationModel, 'saved-architect-model');

  const improvementRequests: Array<{ model?: string; systemPrompt?: string }> = [];
  const { project: improved, improvedFilePaths } = await improveBuildProjectWithModel(
    {
      ...modelBuildParams(project.id),
      agentsCatalog: catalog,
      existingProject: project,
      feedback: 'Tighten the README.',
    },
    {
      chat: async (request) => {
        improvementRequests.push(request);
        return {
          ok: true,
          text: JSON.stringify({
            files: [
              {
                path: 'README.md',
                content: '# Model Generated Portal\n\nImproved by the saved Review Repair model.\n',
                summary: 'Updated the README',
              },
            ],
          }),
          model: request.model ?? 'missing-model',
          latencyMs: 9,
        };
      },
    }
  );

  assert.equal(improvementRequests[0]?.model, 'saved-repair-model');
  assert.ok(
    improvementRequests[0]?.systemPrompt?.startsWith('SAVED REVIEW REPAIR PROMPT'),
    'the saved Review & Repair prompt leads the improvement system prompt'
  );
  assert.deepEqual(improvedFilePaths, ['README.md']);
  assert.equal(improved.generationModel, 'saved-repair-model');
  assert.deepEqual(
    improved.timings?.steps.map((step) => step.id),
    ['model-improvement', 'file-patch', 'verification'],
    'the improvement call, file patch and verification are timed on the server'
  );
  assert.ok(
    improved.timings?.steps.every((step) => step.durationMs >= 0) &&
      (improved.timings?.durationMs ?? -1) >= 0
  );
});

test('Model generation: the template layout keeps the model CSS import', async () => {
  const reply = (cssFile: boolean) =>
    JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/layout.tsx',
          content:
            "import type { ReactNode } from 'react';\nimport './globals.css';\n\nexport default function RootLayout({ children }: { children: ReactNode }) {\n  return (\n    <html lang=\"en\" className=\"dark\">\n      <body>{children}</body>\n    </html>\n  );\n}\n",
        },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
        ...(cssFile ? [{ path: 'src/app/globals.css', content: 'body { margin: 0; }' }] : []),
        { path: 'README.md', content: '# hi\n' },
      ],
    });

  const withCss = await createBuildProjectWithModel(modelBuildParams('proj-model-css'), {
    chat: async () => ({ ok: true, text: reply(true), model: 'test-model', latencyMs: 3 }),
  });
  const keptLayout = withCss.files.find((file) => file.path === 'src/app/layout.tsx');
  assert.ok(keptLayout?.content.startsWith("import type { ReactNode } from 'react';\nimport './globals.css';"));
  // The model's own layout body does not survive; only its CSS import does.
  assert.equal(keptLayout?.content.includes('className="dark"'), false);

  const withoutCss = await createBuildProjectWithModel(modelBuildParams('proj-model-nocss'), {
    chat: async () => ({ ok: true, text: reply(false), model: 'test-model', latencyMs: 3 }),
  });
  const plainLayout = withoutCss.files.find((file) => file.path === 'src/app/layout.tsx');
  assert.equal(plainLayout?.content.includes('globals.css'), false);
});

test('Model generation: a model-proposed secret closes the gate instead of shipping', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 9,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content:
            "const leaked = 'sk-live-abcdefghijklmnop';\nexport default function Page() {\n  return null;\n}\n",
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(
    modelBuildParams('proj-model-secret'),
    { chat }
  );

  assert.equal(project.generationSource, 'model');
  const secretCheck = project.checks.find((check) => check.id === 'secret-scanning');
  assert.equal(secretCheck?.status, 'failed');
  assert.match(secretCheck?.diagnostics ?? '', /src\/app\/page\.tsx/);
  assert.equal(project.status, 'failed', 'a model build with a failed check is not completed');
  assert.equal(evaluateVerificationGate(project.checks).open, false);
});

test('Model generation: failures fall back to the template tree, and a missing key never calls the network', async () => {
  const params = modelBuildParams('proj-model-fallback');
  const expectedTemplateCount = generateProjectFileTree(
    params.name,
    params.prompt,
    params.projectType
  ).length;

  const failingChat = async () => ({
    ok: false,
    text: '',
    model: 'test-model',
    latencyMs: 5,
    failureReason: 'HTTP 429 Too Many Requests',
  });
  const failed = await createBuildProjectWithModel(params, { chat: failingChat });
  assert.equal(failed.generationSource, 'deterministic-fallback');
  assert.equal(failed.files.length, expectedTemplateCount);
  assert.match(failed.generationNote ?? '', /429/);
  assert.equal(
    evaluateVerificationGate(failed.checks).open,
    false,
    'template fallback also waits for the real full-stack check'
  );

  const invalidChat = async () => ({
    ok: true,
    text: 'Here you go: a complete app.',
    model: 'test-model',
    latencyMs: 6,
  });
  const invalid = await createBuildProjectWithModel(params, { chat: invalidChat });
  assert.equal(invalid.generationSource, 'deterministic-fallback');
  assert.match(invalid.generationNote ?? '', /JSON/);

  const savedKey = process.env.OLLAMA_API_KEY;
  delete process.env.OLLAMA_API_KEY;
  try {
    const unconfigured = await createBuildProjectWithModel(params);
    assert.equal(unconfigured.generationSource, 'deterministic-fallback');
    assert.match(unconfigured.generationNote ?? '', /OLLAMA_API_KEY is not configured/);
    assert.equal(unconfigured.files.length, expectedTemplateCount);
  } finally {
    if (savedKey === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = savedKey;
  }
});

test('Model generation: a broken first plan is asked for once more', async () => {
  let calls = 0;
  const chat = async () => {
    calls += 1;
    return calls === 1
      ? { ok: true, text: 'Here is the plan, in prose only.', model: 'test-model', latencyMs: 4 }
      : { ok: true, text: MODEL_GENERATED_REPLY, model: 'test-model', latencyMs: 5 };
  };

  const project = await createBuildProjectWithModel(
    modelBuildParams('proj-model-retry'),
    { chat }
  );

  assert.equal(calls, 2);
  assert.equal(project.generationSource, 'model');
  assert.equal(project.files.length, 8);
});

test('Model generation: as const and satisfies on middleware config are repaired before the gate', () => {
  const files = materializeProjectFiles([
    {
      path: 'package.json',
      content: '{}',
      language: 'json',
      ownerAgentId: 'software-architect',
      summary: 'Manifest',
    },
    {
      path: 'src/middleware.ts',
      content:
        "const ROLES = ['admin'] as const;\n" +
        "export const config = { matcher: ['/api/:path*'] } as const;\n",
      language: 'typescript',
      ownerAgentId: 'authentication-agent',
      summary: 'Auth middleware',
    },
    {
      path: 'middleware.ts',
      content:
        "export const config = { matcher: ['/admin/:path*'] } satisfies Record<string, unknown>;\n",
      language: 'typescript',
      ownerAgentId: 'authentication-agent',
      summary: 'Root middleware',
    },
  ]);

  const repaired = repairModelBuildFiles(files, 'Middleware App');
  const srcMiddleware = repaired.files.find((file) => file.path === 'src/middleware.ts');
  const rootMiddleware = repaired.files.find((file) => file.path === 'middleware.ts');

  assert.ok(srcMiddleware);
  assert.ok(rootMiddleware);
  assert.match(
    srcMiddleware.content,
    /export const config = \{ matcher: \['\/api\/:path\*'\] \};/,
    'the assertion after the config object is removed'
  );
  assert.match(
    srcMiddleware.content,
    /const ROLES = \['admin'\] as const;/,
    'unrelated assertions in the same file are left alone'
  );
  assert.match(
    rootMiddleware.content,
    /export const config = \{ matcher: \['\/admin\/:path\*'\] \};/,
    'satisfies is removed too'
  );
  assert.ok(
    repaired.changes.some((change) => /middleware\.ts/.test(change) && /type assertion/.test(change)),
    'the repair is recorded in the change log'
  );
});

test('Model generation: a package version npm cannot install is repaired before the gate', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 7,
    text: JSON.stringify({
      files: [
        {
          path: 'package.json',
          content: JSON.stringify({
            name: 'model-app',
            dependencies: { next: '15.4.9', react: '^19.0.0' },
            devDependencies: { typescript: '5.7.0' },
          }),
        },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-repair'), { chat });
  const manifest = JSON.parse(
    project.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };

  assert.equal(manifest.devDependencies.typescript, '^5.9.3');
  assert.equal(manifest.devDependencies['@types/react-dom'], '^19');
  assert.equal(manifest.dependencies.next, '^15.4.9');
  assert.equal(manifest.dependencies['react-dom'], '^19.2.1');
  assert.match(project.logs[0].message, /Repaired the model plan/);
});

test('Model generation: an undeclared package and the @/ alias are repaired before the gate', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 7,
    text: JSON.stringify({
      files: [
        {
          path: 'package.json',
          content: JSON.stringify({
            name: 'model-app',
            dependencies: { next: '^15.4.9', react: '^19.2.1', 'react-dom': '^19.2.1' },
          }),
        },
        {
          path: 'src/app/page.tsx',
          content:
            "'use client';\nimport Hero from '@/components/Hero';\nexport default function Page() { return <Hero />; }\n",
        },
        {
          path: 'src/components/Hero.tsx',
          content: "'use client';\nexport default function Hero() { return <h1>hi</h1>; }\n",
        },
        {
          path: 'src/db/client.ts',
          content: "import { Pool } from 'pg';\nexport const pool = new Pool();\n",
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-imports'), { chat });
  const manifest = JSON.parse(
    project.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const tsconfig = JSON.parse(
    project.files.find((file) => file.path === 'tsconfig.json')?.content ?? '{}'
  ) as { compilerOptions: { paths?: Record<string, string[]> } };

  assert.equal(manifest.dependencies.pg, '^8.14.0');
  assert.equal(manifest.devDependencies['@types/pg'], '^8.11.10');
  assert.equal(manifest.dependencies['lucide-react'], undefined);
  assert.deepEqual(tsconfig.compilerOptions.paths?.['@/*'], ['./src/*']);
  assert.match(project.logs[0].message, /Repaired the model plan/);
});

test('Model generation: an old @types/pg version is pinned, and an unreadable package.json is rebuilt', async () => {
  const reply = (packageJson: string) =>
    JSON.stringify({
      files: [
        { path: 'package.json', content: packageJson },
        {
          path: 'src/db/client.ts',
          content: "import { Pool } from 'pg';\nexport const pool = new Pool();\n",
        },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
        { path: 'README.md', content: '# hi\n' },
      ],
    });

  const withTypes = await createBuildProjectWithModel(modelBuildParams('proj-model-pg-types'), {
    chat: async () => ({
      ok: true,
      model: 'test-model',
      latencyMs: 4,
      text: reply(
        JSON.stringify({
          name: 'model-app',
          dependencies: { next: '^15.4.9', react: '^19.2.1', 'react-dom': '^19.2.1', pg: '^8.14.0' },
          devDependencies: { '@types/pg': '^8.0.0' },
        })
      ),
    }),
  });
  const manifest = JSON.parse(
    withTypes.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  // The model declared `pg` itself, so the allowlist did not add it.
  assert.equal(manifest.dependencies.pg, '^8.14.0');
  assert.equal(manifest.devDependencies['@types/pg'], '^8.11.10');

  // A package.json npm cannot parse is rebuilt, so the install still runs on the
  // fixed versions instead of stopping on the bad file.
  const broken = '{\n  "name": "model-app",\n  "scripts": { "db": "psql "$DATABASE_URL"" }\n}\n';
  const rebuilt = await createBuildProjectWithModel(modelBuildParams('proj-model-bad-json'), {
    chat: async () => ({ ok: true, text: reply(broken), model: 'test-model', latencyMs: 4 }),
  });
  const fixed = JSON.parse(
    rebuilt.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { scripts: Record<string, string>; dependencies: Record<string, string>; devDependencies: Record<string, string> };

  assert.equal(rebuilt.generationSource, 'model');
  assert.equal(fixed.scripts.build, 'next build');
  assert.deepEqual(fixed.dependencies, {
    next: '^15.4.9',
    react: '^19.2.1',
    'react-dom': '^19.2.1',
    pg: '^8.14.0',
  });
  assert.deepEqual(fixed.devDependencies, {
    '@types/node': '^20',
    '@types/react': '^19',
    '@types/react-dom': '^19',
    typescript: '^5.9.3',
    '@types/pg': '^8.11.10',
    tailwindcss: '4.1.11',
    '@tailwindcss/postcss': '4.1.11',
  });
  assert.match(rebuilt.logs[0].message, /package\.json rebuilt/);
});

test('Model generation: the rebuilt package.json keeps the project name', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 4,
    text: JSON.stringify({
      files: [
        {
          path: 'package.json',
          // A trailing comma, so the file cannot be parsed.
          content: '{\n  "name": "ledger-watch-3",\n  "dependencies": { "next": "^15.4.9", },\n}\n',
        },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const params = { ...modelBuildParams('proj-model-rebuild-name'), name: 'Ledger Watch 3' };
  const project = await createBuildProjectWithModel(params, { chat });
  const manifest = JSON.parse(
    project.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { name: string };

  assert.equal(manifest.name, 'ledger-watch-3');
  assert.match(project.logs[0].message, /package\.json rebuilt/);
});

test('Model generation: Tailwind 4.0.0 is moved to the build the sandbox can compile', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 6,
    text: JSON.stringify({
      files: [
        {
          path: 'package.json',
          content: JSON.stringify({
            name: 'model-app',
            dependencies: { next: '^15.4.9', react: '^19.2.1', 'react-dom': '^19.2.1' },
            // 4.0.0 fails `next build` with "Missing field `negated` on
            // ScannerOptions.sources".
            devDependencies: { tailwindcss: '4.0.0', '@tailwindcss/postcss': '4.0.0' },
          }),
        },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
        { path: 'src/app/globals.css', content: '@import "tailwindcss";\n' },
        { path: 'postcss.config.mjs', content: 'export default { plugins: { "@tailwindcss/postcss": {} } };\n' },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-tailwind'), { chat });
  const manifest = JSON.parse(
    project.files.find((file) => file.path === 'package.json')?.content ?? '{}'
  ) as { devDependencies: Record<string, string> };

  assert.equal(manifest.devDependencies.tailwindcss, '4.1.11');
  assert.equal(manifest.devDependencies['@tailwindcss/postcss'], '4.1.11');
  assert.match(project.logs[0].message, /tailwindcss 4\.0\.0 -> 4\.1\.11/);
});

test('Model generation: a relative import that misses the plan moves to the @/ alias', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/api/items/route.ts',
          content:
            "import { topics } from '../../lib/data';\nexport function GET() {\n  return Response.json(topics);\n}\n",
        },
        // This one resolves, so it has to stay as it is.
        {
          path: 'src/lib/format.ts',
          content: "import { topics } from './data';\nexport const count = topics.length;\n",
        },
        { path: 'src/lib/data.ts', content: 'export const topics = [];\n' },
        { path: 'src/app/page.tsx', content: 'export default function Page() { return null; }' },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-relative'), { chat });
  const route = project.files.find((file) => file.path === 'src/app/api/items/route.ts')?.content ?? '';
  const format = project.files.find((file) => file.path === 'src/lib/format.ts')?.content ?? '';
  const tsconfig = project.files.find((file) => file.path === 'tsconfig.json')?.content ?? '';

  assert.match(route, /from '@\/lib\/data'/);
  assert.match(format, /from '\.\/data'/);
  // The rewrite needs the alias, even though the model wrote no `@/` import.
  assert.match(tsconfig, /"@\/\*"/);
  assert.match(project.logs[0].message, /src\/app\/api\/items\/route\.ts: '\.\.\/\.\.\/lib\/data' -> '@\/lib\/data'/);
});

test('Model generation: a page fetch to a path the plan has no route for moves to it', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content:
            '"use client";\nexport default function Page() {\n  void fetch("/api/items");\n  return null;\n}\n',
        },
        {
          // Only this route is in the plan, so the fetch has one correct target.
          path: 'src/app/api/signals/route.ts',
          content:
            'export function GET() {\n  return Response.json({ trends: [] });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-api-fetch'), {
    chat,
  });
  const page = project.files.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';

  assert.match(page, /fetch\("\/api\/signals"\)/);
  assert.doesNotMatch(page, /\/api\/items/);
  assert.match(project.logs[0].message, /src\/app\/page\.tsx: fetch '\/api\/items' -> '\/api\/signals'/);
});

test('Model generation: several API routes leave the page fetch alone', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content:
            '"use client";\nexport default function Page() {\n  void fetch("/api/items");\n  return null;\n}\n',
        },
        {
          path: 'src/app/api/signals/route.ts',
          content: 'export function GET() {\n  return Response.json({});\n}\n',
        },
        {
          path: 'src/app/api/forecasts/route.ts',
          content: 'export function POST() {\n  return Response.json({});\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-api-ambiguous'), {
    chat,
  });
  const page = project.files.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';

  // Two routes mean no machine can tell which one the page meant, so the file
  // stays as written and the mismatch is still reported.
  assert.match(page, /fetch\("\/api\/items"\)/);
  assert.match(
    project.logs[0].message,
    /src\/app\/page\.tsx: fetch '\/api\/items' is not an API route the plan creates/
  );
});

test('Model generation: a page that reads a field the route does not return is reported', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content:
            '"use client";\nimport { useEffect, useState } from "react";\nexport default function Page() {\n  const [rows, setRows] = useState<unknown[]>([]);\n  useEffect(() => {\n    const load = async () => {\n      const res = await fetch("/api/items");\n      const data = await res.json();\n      setRows(data.items ?? []);\n    };\n    void load();\n  }, []);\n  return <p>{rows.length}</p>;\n}\n',
        },
        {
          // The route answers with id and name, but the page reads items.
          path: 'src/app/api/items/route.ts',
          content:
            'export function GET() {\n  return Response.json({ id: 1, name: "one" });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-fields'), {
    chat,
  });
  const page = project.files.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';

  assert.match(
    project.logs[0].message,
    /src\/app\/page\.tsx: reads 'items' from \/api\/items, which returns 'id, name'/
  );
  // The mismatch is a guess only the model can make, so the page stays as written.
  assert.match(page, /setRows\(data\.items \?\? \[\]\)/);
});

test('Model generation: a cast to a declared type drives the field check', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content: [
            '"use client";',
            'import { useEffect, useState } from "react";',
            'import type { SignalsPayload } from "@/lib/types";',
            'export default function Page() {',
            '  const [signals, setSignals] = useState<SignalsPayload | null>(null);',
            '  useEffect(() => {',
            '    const load = async () => {',
            '      const res = await fetch("/api/items");',
            '      const data: unknown = await res.json();',
            '      setSignals(data as SignalsPayload);',
            '    };',
            '    void load();',
            '  }, []);',
            '  return <p>{signals?.trends.length ?? 0}</p>;',
            '}',
            '',
          ].join('\n'),
        },
        {
          path: 'src/lib/types.ts',
          content:
            'export interface SignalsPayload {\n  weeklyScore: number;\n  trends: string[];\n}\n',
        },
        {
          path: 'src/app/api/items/route.ts',
          content: 'export function GET() {\n  return Response.json({ id: 1 });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-cast'), { chat });
  const page = project.files.find((file) => file.path === 'src/app/page.tsx')?.content ?? '';

  assert.match(
    project.logs[0].message,
    /src\/app\/page\.tsx: reads 'weeklyScore, trends' from \/api\/items via SignalsPayload, which returns 'id'/
  );
  // Log only: the cast and the page stay as the model wrote them.
  assert.match(page, /setSignals\(data as SignalsPayload\)/);
});

test('Model generation: a page that paints empty until an API answer is flagged', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content: [
            '"use client";',
            'import { useEffect, useState } from "react";',
            'export default function Page() {',
            '  const [rows, setRows] = useState<unknown[]>([]);',
            '  useEffect(() => {',
            '    const load = async () => {',
            '      const res = await fetch("/api/items");',
            '      const data = await res.json();',
            '      setRows(data.rows ?? []);',
            '    };',
            '    void load();',
            '  }, []);',
            '  return <p>{rows.length}</p>;',
            '}',
            '',
          ].join('\n'),
        },
        {
          path: 'src/app/api/items/route.ts',
          content: 'export function GET() {\n  return Response.json({ rows: [] });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-preview-fetch'), {
    chat,
  });

  assert.match(
    project.logs[0].message,
    /warning: src\/app\/page\.tsx paints 'rows' empty until fetch '\/api\/items' answers, and the preview frame has no API server/
  );
});

test('Model generation: a state set only in the catch branch is not flagged', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content: [
            '"use client";',
            'import { useEffect, useState } from "react";',
            'export default function Page() {',
            '  const [rows, setRows] = useState<unknown[]>([]);',
            '  const [error, setError] = useState<string | null>(null);',
            '  useEffect(() => {',
            '    const load = async () => {',
            '      try {',
            '        const res = await fetch("/api/items");',
            '        const data = await res.json();',
            '        setRows(data.rows ?? []);',
            '      } catch (err) {',
            '        setError(String(err));',
            '      }',
            '    };',
            '    void load();',
            '  }, []);',
            '  return <p>{error ?? rows.length}</p>;',
            '}',
            '',
          ].join('\n'),
        },
        {
          path: 'src/app/api/items/route.ts',
          content: 'export function GET() {\n  return Response.json({ rows: [] });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-preview-catch'), {
    chat,
  });

  assert.match(project.logs[0].message, /paints 'rows' empty/);
  assert.doesNotMatch(project.logs[0].message, /'error'/);
});

test('Model generation: a state set only in a .catch callback is not flagged', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content: [
            '"use client";',
            'import { useEffect, useState } from "react";',
            'export default function Page() {',
            '  const [rows, setRows] = useState<unknown[]>([]);',
            '  const [error, setError] = useState<string | null>(null);',
            '  useEffect(() => {',
            '    const load = async () => {',
            '      const res = await fetch("/api/items");',
            '      const data = await res.json();',
            '      setRows(data.rows ?? []);',
            '    };',
            '    load().catch((err) => setError(String(err)));',
            '  }, []);',
            '  return <p>{error ?? rows.length}</p>;',
            '}',
            '',
          ].join('\n'),
        },
        {
          path: 'src/app/api/items/route.ts',
          content: 'export function GET() {\n  return Response.json({ rows: [] });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-preview-dot-catch'), {
    chat,
  });

  assert.match(project.logs[0].message, /paints 'rows' empty/);
  assert.doesNotMatch(project.logs[0].message, /'error'/);
});

test('Model generation: a page that reads only fields the route sends is left quiet', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 5,
    text: JSON.stringify({
      files: [
        { path: 'package.json', content: '{}' },
        {
          path: 'src/app/page.tsx',
          content:
            '"use client";\nimport { useEffect, useState } from "react";\nexport default function Page() {\n  const [id, setId] = useState<number | null>(null);\n  useEffect(() => {\n    const load = async () => {\n      const res = await fetch("/api/items");\n      const data = await res.json();\n      setId(data.id ?? null);\n    };\n    void load();\n  }, []);\n  return <p>{id}</p>;\n}\n',
        },
        {
          path: 'src/app/api/items/route.ts',
          content:
            'export function GET() {\n  return Response.json({ id: 1, name: "one" });\n}\n',
        },
        { path: 'README.md', content: '# hi\n' },
      ],
    }),
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-fields-ok'), {
    chat,
  });

  assert.doesNotMatch(project.logs[0].message, /reads '/);
});

test('Model generation: the tsconfig stays unchanged when the plan uses relative imports', async () => {
  const chat = async () => ({
    ok: true,
    model: 'test-model',
    latencyMs: 7,
    text: MODEL_GENERATED_REPLY,
  });

  const project = await createBuildProjectWithModel(modelBuildParams('proj-model-no-alias'), { chat });
  const tsconfig = project.files.find((file) => file.path === 'tsconfig.json')?.content ?? '';

  assert.doesNotMatch(tsconfig, /"paths"/);
});

test('Model generation: the prompt asks for a page the preview frame can run', async () => {
  let sentPrompt = '';
  const chat = async (request: { prompt: string }) => {
    sentPrompt = request.prompt;
    return { ok: true, text: MODEL_GENERATED_REPLY, model: 'test-model', latencyMs: 3 };
  };

  await createBuildProjectWithModel(modelBuildParams('proj-model-prompt'), { chat });

  // The preview frame provides React only, so a page that imports a database
  // client or runs as a server component cannot be rendered there.
  assert.match(sentPrompt, /use client/);
  assert.match(sentPrompt, /matching API route with fetch in useEffect/);
  assert.match(sentPrompt, /may import only react and react-dom/);
  assert.match(sentPrompt, /Tailwind utility classes/);
  assert.match(sentPrompt, /min-h-screen bg-slate-950/);
  // A class chosen at runtime is invisible to the preview compiler, so the
  // prompt asks for the full class name in the markup.
  assert.match(sentPrompt, /Never pick a class from a map or a template string/);
  // The frame has no API server, so the page must not wait for the fetch to
  // paint. The prompt asks for real content on the first paint, and keeps the
  // sample in the page itself, which is all the frame can bundle.
  assert.match(sentPrompt, /renders real content before that fetch answers/);
  assert.match(sentPrompt, /sample records as a plain array inside page\.tsx/);
  assert.doesNotMatch(sentPrompt, /imported from src\/lib\/data\.ts/);
  assert.doesNotMatch(sentPrompt, /show an empty state/);
  // The frame is narrow, so a wide table loses its last column.
  assert.match(sentPrompt, /preview frame is about 320px wide/);
  assert.match(sentPrompt, /Keep a table to three columns/);
});

test('Model generation: a failed request is not retried', async () => {
  let calls = 0;
  const chat = async () => {
    calls += 1;
    return {
      ok: false,
      text: '',
      model: 'test-model',
      latencyMs: 5,
      failureReason: 'HTTP 503 Service Unavailable',
    };
  };

  const project = await createBuildProjectWithModel(
    modelBuildParams('proj-model-no-retry'),
    { chat }
  );

  assert.equal(calls, 1);
  assert.equal(project.generationSource, 'deterministic-fallback');
});
