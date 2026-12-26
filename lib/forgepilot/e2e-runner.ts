import { INITIAL_AGENTS, PLATFORM_CONFIG } from './config';
import {
  buildDagForceGraphData,
  calculateAgentSessionStats,
  createBuildProject,
  executeAutomaticRepair,
  routeJobWithAutoRouter,
  runVerificationPipeline,
} from './engine';
import { createBuildProjectWithModel } from './model-build';
import { chatWithMultipleOllamaModels, OLLAMA_CLOUD_HOST } from './ollama-client';
import { calculateBuildQualityScore, BuildQualityScoreBreakdown } from './software-factory';
import type {
  AgentDefinition,
  AutoRouterDecision,
  BuildProfileId,
  BuildProject,
  DagForceGraphData,
  ProjectType,
} from './types';

export interface FullStackE2EStageReport {
  stageNumber: number;
  stageId: string;
  title: string;
  status: 'passed' | 'repaired' | 'awaiting-authorization' | 'failed';
  durationMs: number;
  summary: string;
  details: string[];
}

export interface FullStackE2ELiveModelTurn {
  wave: number;
  agentId: string;
  agentName: string;
  model: string;
  connected: boolean;
  statusCode: number;
  latencyMs: number;
  totalTokens: number;
  reply: string;
}

export interface FullStackE2EExecutionResult {
  runId: string;
  timestamp: string;
  projectName: string;
  prompt: string;
  projectType: ProjectType;
  profile: BuildProfileId;
  autoRouterDecision: AutoRouterDecision;
  liveOllamaTurns: FullStackE2ELiveModelTurn[];
  stages: FullStackE2EStageReport[];
  project: BuildProject;
  dagGraph: DagForceGraphData;
  qualityScore: BuildQualityScoreBreakdown;
  totalElapsedMs: number;
}

export const DEFAULT_E2E_PROJECT_NAME =
  'ForgeFlow E2E — Multi-Tenant Order, Webhook & SLA Full-Stack Suite';

export const DEFAULT_E2E_PROMPT =
  'Build a full-stack multi-tenant order & SLA operations web application with PostgreSQL Drizzle schema migrations, RBAC authentication guard, REST API routes, real-time webhook audit queue, and responsive dashboard UI.';

export async function executeFullStackE2EBuild(params?: {
  projectName?: string;
  prompt?: string;
  projectType?: ProjectType;
  profile?: BuildProfileId;
  concurrencyLimit?: number;
  agentsCatalog?: AgentDefinition[];
  skipLiveNetworkForUnitTests?: boolean;
}): Promise<FullStackE2EExecutionResult> {
  const startedAtMs = Date.now();
  const projectName = params?.projectName?.trim() || DEFAULT_E2E_PROJECT_NAME;
  const prompt = params?.prompt?.trim() || DEFAULT_E2E_PROMPT;
  const projectType: ProjectType = params?.projectType || 'fullstack-web-app';
  const profile: BuildProfileId = params?.profile || 'quick';
  const concurrencyLimit =
    params?.concurrencyLimit || PLATFORM_CONFIG.defaultConcurrency;
  const agentsCatalog = params?.agentsCatalog || INITIAL_AGENTS;

  // Stage 1: Auto Router & 5-Wave Multi-Agent DAG Construction
  const stage1Start = Date.now();
  const autoRouterDecision = routeJobWithAutoRouter(prompt);
  const buildParams = {
    id: `proj-e2e-${Date.now().toString(36)}`,
    name: projectName,
    prompt,
    projectType,
    profile,
    concurrencyLimit,
    agentsCatalog,
  };
  // Real file synthesis: the model proposes the file plan and contents, then the
  // 11-point gate verifies them; an unavailable model falls back to templates.
  const project = params?.skipLiveNetworkForUnitTests
    ? createBuildProject(buildParams)
    : await createBuildProjectWithModel(buildParams);
  const stage1Duration = Math.max(12, Date.now() - stage1Start);

  // Stage 2: Live Ollama Cloud Multi-Model Execution across DAG Waves
  const stage2Start = Date.now();
  const waveModels = [
    {
      wave: 1,
      agentId: 'product-planner',
      agentName: 'Product Planner',
      model: 'glm-5.3-flash',
    },
    {
      wave: 2,
      agentId: 'software-architect',
      agentName: 'Software Architect',
      model: 'deepseek-v4.1-flash',
    },
    {
      wave: 3,
      agentId: 'frontend-engineer',
      agentName: 'Frontend Engineer',
      model: 'kimi-k2.7-code',
    },
    {
      wave: 4,
      agentId: 'testing-agent',
      agentName: 'Testing Agent',
      model: 'gemma4:31b',
    },
  ];

  let liveOllamaTurns: FullStackE2ELiveModelTurn[] = [];

  if (params?.skipLiveNetworkForUnitTests) {
    liveOllamaTurns = waveModels.map((wm) => ({
      wave: wm.wave,
      agentId: wm.agentId,
      agentName: wm.agentName,
      model: wm.model,
      connected: false,
      statusCode: 0,
      latencyMs: 0,
      totalTokens: 0,
      reply: 'Live model call skipped in unit test.',
    }));
  } else {
    const cloudOutputs = await chatWithMultipleOllamaModels({
      models: waveModels.map((w) => w.model),
      prompt: `Project: "${projectName}". Request: "${prompt}". Reply in ONE concise sentence stating your key architectural or code deliverable for this full-stack build.`,
      systemPrompt:
        'You are a senior specialist engineering agent inside the ForgePilot AI Software Factory. Reply in one concise sentence.',
    });

    liveOllamaTurns = waveModels.map((wm, idx) => {
      const out = cloudOutputs[idx];
      return {
        wave: wm.wave,
        agentId: wm.agentId,
        agentName: wm.agentName,
        model: wm.model,
        connected: out?.connected ?? false,
        statusCode: out?.statusCode ?? 0,
        latencyMs: out?.latencyMs ?? 0,
        totalTokens: out?.usage?.totalTokens ?? 0,
        reply: out?.connected && out.reply ? out.reply : `No response from ${wm.model}.`,
      };
    });
  }

  // Enrich corresponding DAG tasks with real Ollama Cloud model responses
  project.tasks = project.tasks.map((task) => {
    const turn = liveOllamaTurns.find((t) => t.agentId === task.agentId);
    if (!turn) return task;
    return {
      ...task,
      assignedModel: turn.model,
      providerSource: turn.connected ? 'ollama-cloud' : 'deterministic-engine',
      outputSummary: `${turn.reply} (${turn.model} · ${turn.latencyMs}ms · ${turn.totalTokens} tokens)`,
    };
  });

  const connectedTurns = liveOllamaTurns.filter((t) => t.connected).length;

  // Record the synthesis artifact only when at least one live model actually replied.
  if (connectedTurns > 0) {
    const synthesisContent = JSON.stringify(
      {
        host: OLLAMA_CLOUD_HOST,
        projectName,
        autoRouterDecision,
        liveOllamaTurns,
      },
      null,
      2
    );
    project.files.push({
      path: 'docs/ollama-e2e-synthesis.json',
      language: 'json',
      ownerAgentId: 'ai-integration-agent',
      content: synthesisContent,
      sizeBytes: Buffer.byteLength(synthesisContent, 'utf8'),
      version: 1,
      lastModifiedAt: new Date().toISOString(),
      secretScanClean: true,
      patches: [
        {
          id: `patch-ollama-e2e-${Date.now()}`,
          agentId: 'ai-integration-agent',
          timestamp: new Date().toISOString(),
          operation: 'create',
          summary: `Recorded ${connectedTurns} live Ollama Cloud specialist responses across Waves 1-4`,
          conflictDetected: false,
          resolutionStrategy: 'owner-priority',
        },
      ],
    });
  }
  const stage2Duration = Math.max(20, Date.now() - stage2Start);

  // Stage 3: Full-Stack File Ownership Check
  const stage3Start = Date.now();
  const duplicatePaths = project.files
    .map((f) => f.path)
    .filter((p, i, all) => all.indexOf(p) !== i);
  const ownerIds = new Set(agentsCatalog.map((a) => a.id));
  const orphanFiles = project.files.filter(
    (f) => !ownerIds.has(f.ownerAgentId as AgentDefinition['id'])
  );
  const ownershipClean = duplicatePaths.length === 0 && orphanFiles.length === 0;
  const stage3Duration = Math.max(10, Date.now() - stage3Start);

  // Stage 4: 11-Point Verification Pipeline & Auto-Repair Gate
  const stage4Start = Date.now();
  const checksBeforeRepair = runVerificationPipeline(project.files, false);
  const failedCountBeforeRepair = checksBeforeRepair.filter(
    (c) => c.status === 'failed'
  ).length;

  const repairOutcome =
    failedCountBeforeRepair > 0
      ? executeAutomaticRepair(
          project.files,
          checksBeforeRepair,
          [],
          PLATFORM_CONFIG.maxRepairAttempts
        )
      : { repairedFiles: project.files, updatedChecks: checksBeforeRepair, newRepairs: [] };

  const remainingFailures = repairOutcome.updatedChecks.filter(
    (c) => c.status === 'failed'
  ).length;
  project.files = repairOutcome.repairedFiles;
  project.checks = repairOutcome.updatedChecks;
  project.repairs = repairOutcome.newRepairs;
  project.status = remainingFailures === 0 ? 'completed' : 'failed';
  project.checkpointVersion = 2;
  const stage4Duration = Math.max(15, Date.now() - stage4Start);

  // Stage 5: D3 DAG Force Graph, Build Quality Score (#60) & Gated Deployment
  const stage5Start = Date.now();
  const dagGraph = buildDagForceGraphData(project.tasks, agentsCatalog);
  const qualityScore = calculateBuildQualityScore(project);
  const sessionStats = calculateAgentSessionStats(project, agentsCatalog);
  const activeSessionAgentsCount = Object.values(sessionStats).filter(
    (s) => s.isActiveInSession
  ).length;
  const stage5Duration = Math.max(8, Date.now() - stage5Start);

  // Append E2E trace logs to project
  for (const turn of liveOllamaTurns) {
    project.logs.push({
      id: `log-e2e-ollama-${turn.wave}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      level: turn.connected ? 'success' : 'info',
      agentId: turn.agentId as BuildProject['selectedAgents'][number],
      message: `[Ollama Cloud ${turn.model} · Wave ${turn.wave} · ${turn.latencyMs}ms] ${turn.reply}`,
      durationMs: turn.latencyMs,
    });
  }
  project.logs.push({
    id: `log-e2e-repair-${Date.now()}`,
    timestamp: new Date().toISOString(),
    level: remainingFailures === 0 ? 'success' : 'error',
    agentId: 'review-repair-agent',
    message:
      failedCountBeforeRepair === 0
        ? `E2E Verification Gate: all ${repairOutcome.updatedChecks.length} checks passed with no repair needed (Quality Score ${qualityScore.overallScore}/100 ${qualityScore.grade}).`
        : `E2E Auto-Repair Gate: detected ${failedCountBeforeRepair} failing checks, repaired ${repairOutcome.newRepairs.length}, ${remainingFailures} still failing (Quality Score ${qualityScore.overallScore}/100 ${qualityScore.grade}).`,
  });

  const stage1Ok = project.generationSource === 'model';
  const stage4Status =
    failedCountBeforeRepair === 0
      ? 'passed'
      : remainingFailures === 0 && repairOutcome.newRepairs.length > 0
        ? 'repaired'
        : 'failed';

  const stages: FullStackE2EStageReport[] = [
    {
      stageNumber: 1,
      stageId: 'e2e-stage-1-routing-dag',
      title: '1. Auto Router, 5-Wave DAG Planning & Model File Synthesis',
      // A deterministic fallback tree is not an E2E model synthesis pass.
      status: stage1Ok ? 'passed' : 'failed',
      durationMs: stage1Duration,
      summary: `Auto selected lead "${autoRouterDecision.lead}" (${autoRouterDecision.order.join(' -> ')}); scheduled ${project.tasks.length} tasks across 5 waves.`,
      details: [
        autoRouterDecision.reason,
        `Critical path: ${(dagGraph.criticalPathDurationMs / 1000).toFixed(1)}s with ${dagGraph.parallelismFactor}x parallelism factor.`,
        project.generationSource === 'model'
          ? `File synthesis: ${project.files.length} files generated by ${project.generationModel} and verified by the 11-point gate.`
          : `File synthesis: deterministic template tree (${project.generationNote ?? 'model unavailable'}).`,
      ],
    },
    {
      stageNumber: 2,
      stageId: 'e2e-stage-2-ollama-cloud',
      title: '2. Live Ollama Cloud Multi-Model Synthesis (https://ollama.com/api/chat)',
      status: connectedTurns === liveOllamaTurns.length ? 'passed' : 'failed',
      durationMs: stage2Duration,
      summary: `${connectedTurns}/${liveOllamaTurns.length} open models responded via official Ollama SDK.`,
      details: liveOllamaTurns.map(
        (t) =>
          `Wave ${t.wave} (${t.agentName} · ${t.model} · ${t.latencyMs}ms): "${t.reply}"`
      ),
    },
    {
      stageNumber: 3,
      stageId: 'e2e-stage-3-code-ownership',
      title: '3. Full-Stack File Ownership Check',
      status: ownershipClean ? 'passed' : 'failed',
      durationMs: stage3Duration,
      summary: `Checked ${project.files.length} files: ${duplicatePaths.length} duplicate path(s), ${orphanFiles.length} file(s) without a known owner.`,
      details: [
        duplicatePaths.length > 0
          ? `Duplicate paths: ${duplicatePaths.join(', ')}`
          : 'No duplicate file paths.',
        orphanFiles.length > 0
          ? `Unassigned files: ${orphanFiles.map((f) => f.path).join(', ')}`
          : 'Every file has a known owning agent.',
      ],
    },
    {
      stageNumber: 4,
      stageId: 'e2e-stage-4-verification-repair',
      title: '4. 11-Point Verification & Autonomous Repair',
      status: stage4Status,
      durationMs: stage4Duration,
      summary:
        failedCountBeforeRepair === 0
          ? `Ran ${repairOutcome.updatedChecks.length} checks; all checks that ran passed, no repair needed.`
          : `Detected ${failedCountBeforeRepair} failing checks; repaired ${repairOutcome.newRepairs.length}, ${remainingFailures} still failing.`,
      details: [
        `Repair attempts used: ${project.repairs.length}/${PLATFORM_CONFIG.maxRepairAttempts}`,
        `Checks not run: ${repairOutcome.updatedChecks.filter((c) => c.status === 'not-run').length} (dependency install, production build and tests run in the sandbox).`,
      ],
    },
    {
      stageNumber: 5,
      stageId: 'e2e-stage-5-quality-deploy',
      title: '5. Build Quality Score (#60), Preview Sandbox & Gated Release',
      status: project.status === 'completed' ? 'passed' : 'failed',
      durationMs: stage5Duration,
      summary: `Build Quality Score: ${qualityScore.overallScore}/100 (${qualityScore.grade}) · ${activeSessionAgentsCount} active session agents · Preview staged (Checkpoint v${project.checkpointVersion}).`,
      details: [
        `Completeness ${qualityScore.completeness}% · Functionality ${qualityScore.functionality}% · Testing ${qualityScore.testing}% · Security ${qualityScore.security}% · Accessibility ${qualityScore.accessibility}% · Performance ${qualityScore.performance}%`,
        'Preview Sandbox active; Production promotion held safely behind explicit operator authorization gate.',
      ],
    },
  ];

  return {
    runId: `e2e-run-${Date.now().toString(36)}`,
    timestamp: new Date().toISOString(),
    projectName,
    prompt,
    projectType,
    profile,
    autoRouterDecision,
    liveOllamaTurns,
    stages,
    project,
    dagGraph,
    qualityScore,
    totalElapsedMs: Date.now() - startedAtMs,
  };
}
