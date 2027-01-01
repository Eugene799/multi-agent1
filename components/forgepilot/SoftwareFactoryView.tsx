'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDefinition,
  BuildProfileId,
  BuildProject,
  NavigationTabId,
  ProjectType,
} from '@/lib/forgepilot/types';
import {
  calculateBuildQualityScore,
  DynamicSwarmAgentInstance,
  FactoryFeatureItem,
  FLAGSHIP_SELF_DIRECTED_PROMPT,
  IMPLEMENTATION_PRIORITIES,
  ImplementationPriorityId,
  ModelCompetitionEntry,
  PRODUCT_FACTORY_BLUEPRINTS,
  ProductFactoryBlueprint,
  runDynamicSwarmSequentially,
  SelfDirectedBuildResult,
  SIXTY_SOFTWARE_FACTORY_FEATURES,
  SOFTWARE_FACTORY_MODULES,
  SoftwareFactoryModuleId,
  spawnDynamicAgentSwarm,
} from '@/lib/forgepilot/software-factory';
import { calculateCommandCenterSummary, MIN_AVERAGE_SAMPLE } from '@/lib/forgepilot/engine';
import { Play, Search } from 'lucide-react';

interface SoftwareFactoryViewProps {
  projects: BuildProject[];
  activeProject: BuildProject;
  agents: AgentDefinition[];
  concurrencyLimit: number;
  onCreateProjectFromFactory: (params: {
    name: string;
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    concurrencyLimit: number;
    navigateToWorkspace?: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onAdoptSelfDirectedProject: (
    builtProject: BuildProject,
    navigateToWorkspace?: boolean
  ) => void;
  onRunTargetedAgentTask: (
    agent: AgentDefinition,
    customDirective?: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string }>;
  onNavigate: (tab: NavigationTabId) => void;
}

type SwarmInstanceRow = DynamicSwarmAgentInstance & { startedAt?: number };

const FEATURE_ACTION_MODE_META: Record<
  FactoryFeatureItem['status'],
  { label: string; toneClass: string }
> = {
  wired: {
    label: 'Wired operation',
    toneClass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  },
  'model-instruction': {
    label: 'Model instruction only',
    toneClass: 'border-amber-200 bg-amber-50 text-amber-800',
  },
};

const SWARM_STATUS_META: Record<
  DynamicSwarmAgentInstance['status'],
  { label: string; toneClass: string }
> = {
  spawned: { label: 'Queued', toneClass: 'text-muted' },
  executing: { label: 'Running', toneClass: 'text-blue-700' },
  'completed-and-terminated': {
    label: 'Done',
    toneClass: 'text-emerald-700',
  },
  failed: { label: 'Failed', toneClass: 'text-red-700' },
};

function SwarmDuration({
  running,
  startedAt,
  durationMs,
}: {
  running: boolean;
  startedAt?: number;
  durationMs: number;
}) {
  const startedAtMs = running ? startedAt : undefined;
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (startedAtMs === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 50);
    return () => window.clearInterval(timer);
  }, [startedAtMs]);

  const shownDurationMs =
    startedAtMs === undefined ? durationMs : Math.max(0, now - startedAtMs);
  return <> · {shownDurationMs}ms</>;
}

function scrollToSection(headingId: string) {
  document.getElementById(headingId)?.scrollIntoView({
    behavior: 'smooth',
    block: 'start',
  });
}

export function SoftwareFactoryView({
  projects,
  activeProject,
  agents,
  concurrencyLimit,
  onCreateProjectFromFactory,
  onAdoptSelfDirectedProject,
  onRunTargetedAgentTask,
  onNavigate,
}: SoftwareFactoryViewProps) {
  const commandCenterSummary = useMemo(
    () => calculateCommandCenterSummary(projects),
    [projects]
  );
  // Flagship Self-Directed Project Builder state
  const [selfDirectedPrompt, setSelfDirectedPrompt] = useState<string>(
    FLAGSHIP_SELF_DIRECTED_PROMPT
  );
  const [selfDirectedProjectName, setSelfDirectedProjectName] = useState<string>(
    'ChronoBook SaaS — Appointment Scheduling Business Suite'
  );
  const [authorizeDeployOnBuild, setAuthorizeDeployOnBuild] =
    useState<boolean>(false);
  const [selfDirectedResult, setSelfDirectedResult] =
    useState<SelfDirectedBuildResult | null>(null);
  const [selfDirectedBusy, setSelfDirectedBusy] = useState<boolean>(false);
  const [selfDirectedError, setSelfDirectedError] = useState<string | null>(null);

  // 8 Major Product Modules & Priority filters
  const [selectedModuleFilter, setSelectedModuleFilter] = useState<
    SoftwareFactoryModuleId | 'all'
  >('all');
  const [selectedPriorityFilter, setSelectedPriorityFilter] = useState<
    ImplementationPriorityId | 'all'
  >('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [pendingFeatureNumber, setPendingFeatureNumber] = useState<number | null>(
    null
  );
  const pendingFeatureNumberRef = useRef<number | null>(null);

  // Dynamic Agent Swarm (#1)
  const [swarmObjective, setSwarmObjective] = useState<string>(
    'Harden multi-tenant appointment booking concurrency, Stripe webhook retries, and mobile accessibility'
  );
  const [swarmInstances, setSwarmInstances] = useState<
    SwarmInstanceRow[]
  >([]);
  const [isSwarmRunning, setIsSwarmRunning] = useState<boolean>(false);
  const isSwarmRunningRef = useRef(false);

  // Model Competition Mode (#15)
  const [competitionTaskPrompt, setCompetitionTaskPrompt] = useState<string>(
    'Write an idempotent appointment slot reservation transaction with UTC timezone normalization and conflict recovery.'
  );
  const [competitionResults, setCompetitionResults] = useState<
    ModelCompetitionEntry[]
  >([]);
  const [competitionError, setCompetitionError] = useState<string | null>(null);
  const [isRunningLiveOllamaCompetition, setIsRunningLiveOllamaCompetition] =
    useState<boolean>(false);

  // Live Feature Execution Ledger
  const [executionLedger, setExecutionLedger] = useState<
    Array<{
      id: string;
      timestamp: string;
      featureNumber: number;
      featureTitle: string;
      moduleCode: string;
      priority: ImplementationPriorityId;
      agentName: string;
      outcome: string;
    }>
  >([]);

  const activeQualityScore = useMemo(
    () => calculateBuildQualityScore(activeProject),
    [activeProject]
  );

  const filteredFeatures = useMemo(() => {
    return SIXTY_SOFTWARE_FACTORY_FEATURES.filter((item) => {
      if (
        selectedModuleFilter !== 'all' &&
        item.moduleId !== selectedModuleFilter
      ) {
        return false;
      }
      if (
        selectedPriorityFilter !== 'all' &&
        item.priority !== selectedPriorityFilter
      ) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchTitle = item.title.toLowerCase().includes(q);
        const matchDesc = item.description.toLowerCase().includes(q);
        const matchDeliverable = item.deliverableSummary
          .toLowerCase()
          .includes(q);
        const matchNum =
          `#${item.number}` === q || `${item.number}` === q.trim();
        return matchTitle || matchDesc || matchDeliverable || matchNum;
      }
      return true;
    });
  }, [selectedModuleFilter, selectedPriorityFilter, searchQuery]);

  const handleRunSelfDirectedPipeline = async (navigateAfter?: boolean) => {
    setSelfDirectedBusy(true);
    setSelfDirectedError(null);
    try {
      const started = Date.now();
      const res = await fetch('/api/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: selfDirectedProjectName,
          projectName: selfDirectedProjectName,
          prompt: selfDirectedPrompt,
          projectType: 'fullstack-web-app',
          profile: 'quick',
          concurrencyLimit,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { project?: BuildProject; error?: { message?: string } | string }
        | null;
      if (!res.ok || !data?.project) {
        const message =
          typeof data?.error === 'string'
            ? data.error
            : data?.error?.message || `Build service responded with HTTP ${res.status}.`;
        throw new Error(message);
      }
      const builtProject = data.project;
      const actualDuration = ((Date.now() - started) / 1000).toFixed(1);
      const qualityScore = calculateBuildQualityScore(builtProject);
      const tasks = builtProject.tasks;
      const realStages: SelfDirectedBuildResult['stages'] = [
        {
          stageNumber: 1,
          id: 'model-build',
          title: 'Real model-backed project generation',
          status: 'completed',
          agentIds: ['software-architect'],
          durationMs: Date.now() - started,
          artifactSummary: `${builtProject.files.length} files generated (${builtProject.generationSource}).`,
          details: [
            builtProject.generationNote ||
              (builtProject.generationSource === 'model'
                ? 'The build model generated the file plan and contents.'
                : 'The deterministic template tree was used; no model reply was recorded.'),
          ],
        },
        {
          stageNumber: 2,
          id: 'task-dag',
          title: 'Planned agent task DAG recorded by the build',
          status: 'completed',
          agentIds: Array.from(new Set(tasks.map((t) => t.agentId))),
          durationMs: 0,
          artifactSummary: `${tasks.length} planned task(s) recorded across waves (none executed by this build).`,
          details: tasks.slice(0, 8).map((t) => `${t.title} [${t.status}]`),
        },
        {
          stageNumber: 3,
          id: 'verification',
          title: 'Verification checks that actually ran',
          status:
            builtProject.status === 'failed'
              ? 'failed'
              : builtProject.status === 'running'
                ? 'running'
                : 'completed',
          agentIds: ['review-repair-agent'],
          durationMs: 0,
          artifactSummary: (() => {
            const ran = builtProject.checks.filter((c) => c.status !== 'not-run');
            const passed = ran.filter(
              (c) => c.status === 'passed' || c.status === 'repaired'
            ).length;
            return `${passed}/${ran.length} checks that ran passed (${builtProject.checks.length - ran.length} did not run).`;
          })(),
          details: builtProject.checks.map((c) => `${c.name}: ${c.status}`),
        },
        {
          stageNumber: 4,
          id: 'release-gate',
          title: 'Preview and deploy approval gate',
          status: authorizeDeployOnBuild ? 'completed' : 'awaiting-authorization',
          agentIds: ['devops-agent'],
          durationMs: 0,
          artifactSummary: authorizeDeployOnBuild
            ? 'Deployment authorization checked; complete deployment from the Deploy tab.'
            : 'Waiting for explicit deployment approval.',
          details: [builtProject.generationSource || 'unknown'],
        },
      ];
      const result: SelfDirectedBuildResult = {
        id: `sdpb-${builtProject.id}-${Date.now()}`,
        prompt: selfDirectedPrompt,
        projectName: builtProject.name,
        identifiedMissingRequirements: [],
        stages: realStages,
        generatedProject: builtProject,
        qualityScore,
        deploymentAuthorized: authorizeDeployOnBuild,
        totalDurationSeconds: Number(actualDuration),
      };
      setSelfDirectedResult(result);
      onAdoptSelfDirectedProject(builtProject, navigateAfter);
      setExecutionLedger((prev) => [
        {
          id: `exec-sdpb-${Date.now()}`,
          timestamp: new Date().toISOString(),
          featureNumber: 61,
          featureTitle: 'Self-Directed Project Builder',
          moduleCode: '03',
          priority: 'P0',
          agentName: 'Model build pipeline',
          outcome: `Built "${builtProject.name}" with ${builtProject.files.length} real files in ${actualDuration}s (${builtProject.generationSource}). Quality score ${qualityScore.overallScore}/100.`,
        },
        ...prev,
      ]);
    } catch (err) {
      setSelfDirectedError(err instanceof Error ? err.message : 'Build failed.');
    } finally {
      setSelfDirectedBusy(false);
    }
  };

  const handleLaunchProductFactory = async (
    blueprint: ProductFactoryBlueprint,
    openWorkspace?: boolean
  ) => {
    const result = await onCreateProjectFromFactory({
      name: blueprint.defaultProjectName,
      prompt: blueprint.defaultPrompt,
      projectType: blueprint.projectType,
      profile: blueprint.recommendedProfile,
      concurrencyLimit,
      navigateToWorkspace: openWorkspace,
    });

    setExecutionLedger((prev) => [
      {
        id: `exec-factory-${Date.now()}`,
        timestamp: new Date().toISOString(),
        featureNumber: blueprint.featureNumber,
        featureTitle: blueprint.name,
        moduleCode: '03',
        priority: 'P1',
        agentName: `${blueprint.leadAgents.length} Factory Specialists`,
        outcome: result.ok
          ? `Provisioned "${blueprint.defaultProjectName}" (${blueprint.deliverables}).`
          : `Factory launch failed: ${result.error || 'the build could not start'}.`,
      },
      ...prev,
    ]);
  };

  const handleSpawnSwarm = async () => {
    if (isSwarmRunningRef.current) return;
    isSwarmRunningRef.current = true;
    setIsSwarmRunning(true);
    try {
      const spawned = spawnDynamicAgentSwarm(swarmObjective, agents);
      setSwarmInstances(spawned);

      const { succeeded, failed } = await runDynamicSwarmSequentially({
        instances: spawned,
        agents,
        runTask: (agent, instance) =>
          onRunTargetedAgentTask(
            agent,
            `Dynamic Agent Swarm: ${instance.taskScope || swarmObjective}`
          ),
        onStatusChange: (instanceId, status, durationMs, startedAt) =>
          setSwarmInstances((prev) =>
            prev.map((instance) =>
              instance.id === instanceId
                ? { ...instance, status, durationMs, startedAt }
                : instance
            )
          ),
      });

      setExecutionLedger((prev) => [
        {
          id: `exec-swarm-${prev.length + 1}`,
          timestamp: new Date().toISOString(),
          featureNumber: 1,
          featureTitle: 'Dynamic Agent Swarm',
          moduleCode: '04',
          priority: 'P0',
          agentName:
            spawned
              .map(
                (instance) =>
                  agents.find((candidate) => candidate.id === instance.parentSpecialistId)
                    ?.name
              )
              .filter((name): name is string => Boolean(name))
              .join(' + ') || 'Agents',
          outcome: `Ran ${spawned.length} agent task(s) for "${swarmObjective}"; ${succeeded} succeeded, ${failed} failed.`,
        },
        ...prev,
      ]);
    } finally {
      isSwarmRunningRef.current = false;
      setIsSwarmRunning(false);
    }
  };

  const handleRunLiveModelCompetition = async () => {
    setIsRunningLiveOllamaCompetition(true);
    setCompetitionError(null);
    try {
      const res = await fetch('/api/labs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'competition',
          instruction: competitionTaskPrompt,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | {
            results?: Array<{
              model: string;
              connected: boolean;
              latencyMs: number;
              totalTokens: number;
              responsePreview: string;
              score: number | null;
              isWinner: boolean;
            }>;
            error?: { message?: string };
          }
        | null;
      if (!res.ok || !data?.results) {
        throw new Error(
          data?.error?.message || `Competition service responded with HTTP ${res.status}.`
        );
      }
      setCompetitionResults(
        data.results.map((r) => ({
          modelId: r.model,
          latencyMs: r.latencyMs,
          qualityScore: r.score ?? 0,
          testPassRate: r.connected ? 'responded' : 'failed',
          tokenCount: r.totalTokens,
          outputSnippet: r.responsePreview,
          isWinner: r.isWinner,
        }))
      );
    } catch (err) {
      setCompetitionResults([]);
      setCompetitionError(
        err instanceof Error ? err.message : 'Model competition failed.'
      );
    } finally {
      setIsRunningLiveOllamaCompetition(false);
    }
  };

  const handleExecuteFeatureAction = async (feature: FactoryFeatureItem) => {
    if (pendingFeatureNumberRef.current !== null) return;
    pendingFeatureNumberRef.current = feature.number;
    setPendingFeatureNumber(feature.number);
    try {
      if (feature.status === 'wired') {
        switch (feature.operation) {
          case 'dynamic-swarm':
            scrollToSection('swarm-heading');
            await handleSpawnSwarm();
            return;
          case 'model-competition':
            scrollToSection('competition-quality-heading');
            await handleRunLiveModelCompetition();
            return;
          case 'product-factory': {
            const blueprint = PRODUCT_FACTORY_BLUEPRINTS.find(
              (candidate) => candidate.featureNumber === feature.number
            );
            if (blueprint) await handleLaunchProductFactory(blueprint, false);
            return;
          }
          case 'self-directed-builder':
            scrollToSection('self-directed-builder-heading');
            return;
          case 'quality-score':
            scrollToSection('competition-quality-heading');
            return;
          default:
            onNavigate(feature.operation);
            return;
        }
      }

      const leadAgent =
        agents.find((a) => a.id === feature.leadAgentId) || agents[0];
      const mod = SOFTWARE_FACTORY_MODULES.find((m) => m.id === feature.moduleId);
      const result = await onRunTargetedAgentTask(
        leadAgent,
        `Implement and verify Feature #${feature.number} (${feature.title}) for "${activeProject.name}".\nExpected outcome: ${feature.deliverableSummary}\nRequested model task: ${feature.actionLabel}`
      );
      setExecutionLedger((prev) => [
        {
          id: `exec-feat-${feature.number}-${prev.length + 1}`,
          timestamp: new Date().toISOString(),
          featureNumber: feature.number,
          featureTitle: feature.title,
          moduleCode: mod?.code ?? '01',
          priority: feature.priority,
          agentName: leadAgent.name,
          outcome: result.ok
            ? `Model instruction completed${result.notice ? `: ${result.notice}` : '.'}`
            : `Model instruction failed: ${result.error || 'no response from the agent service'}.`,
        },
        ...prev,
      ]);
    } finally {
      pendingFeatureNumberRef.current = null;
      setPendingFeatureNumber(null);
    }
  };

  return (
    <div className="space-y-8">
      {/* Section Header & Architecture Summary */}
      <div className="surface p-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1.5">
            <div className="text-xs font-mono text-muted">
              AI Software Factory · 8 Product Modules · 60 Features + Flagship Self-Directed Builder
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-text">
              AI Software Factory & Autonomous Product Studio
            </h1>
            <p className="text-sm text-muted max-w-3xl">
              Plan, build, test, launch, improve, and maintain complete digital products across 8 unified modules and P0–P3 engineering priorities powered by the 50-agent roster and Ollama Cloud.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div className="text-right">
              <div className="text-xs text-muted">Active Build Quality Score (#60)</div>
              <div
                data-testid="factory-overall-quality-score"
                className="text-lg font-bold font-mono text-text tabular-nums"
              >
                {activeQualityScore.overallScore}/100 ({activeQualityScore.grade})
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('workspace')}
              className="px-4 py-2 text-xs font-semibold text-white bg-ink hover:bg-ink-2 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Inspect Active DAG Workspace
            </button>
          </div>
        </div>

        {/* 8 Major Product Modules Navigation Strip (01 to 08) */}
        <div className="mt-6 pt-6 border-t border-line">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-semibold text-text">
              8 Major Product Modules (AI Software Factory Architecture)
            </h2>
            {selectedModuleFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setSelectedModuleFilter('all')}
                className="text-xs font-medium text-blue-700 hover:underline"
              >
                Show All 8 Modules (60 Features)
              </button>
            )}
          </div>
          <div
            data-testid="eight-product-modules-grid"
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
          >
            {SOFTWARE_FACTORY_MODULES.map((mod) => {
              const isSelected = selectedModuleFilter === mod.id;
              return (
                <button
                  key={mod.id}
                  type="button"
                  onClick={() =>
                    setSelectedModuleFilter(isSelected ? 'all' : mod.id)
                  }
                  className={`p-3.5 rounded-lg border text-left transition-colors ${
                    isSelected
                      ? 'bg-ink text-white border-slate-900'
                      : 'bg-surface-2/70 hover:bg-surface-2 text-text border-line'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums">
                    <span
                      className={`truncate ${
                        isSelected ? 'text-blue-300 font-bold' : 'text-blue-700 font-bold'
                      }`}
                    >
                      {mod.code} · {mod.name}
                    </span>
                    <span
                      className={`whitespace-nowrap shrink-0 ${
                        isSelected ? 'text-slate-300' : 'text-muted'
                      }`}
                    >
                      {mod.featureNumbers.length} features
                    </span>
                  </div>
                  <div
                    className={`mt-1 text-xs line-clamp-1 ${
                      isSelected ? 'text-slate-200' : 'text-muted'
                    }`}
                  >
                    {mod.subtitle}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 01 Command Center Build Performance Summary Strip */}
        <div
          data-testid="factory-command-center-summary"
          className="mt-6 pt-5 border-t border-line grid grid-cols-1 md:grid-cols-3 gap-4"
        >
          <div className="p-3.5 rounded-lg border border-line bg-surface-2/70">
            <div className="text-xs text-muted">
              01 Command Center · Total Active Build Time
            </div>
            <div className="mt-1 text-lg font-bold font-mono text-text tabular-nums">
              {commandCenterSummary.totalActiveBuildTimeFormatted}
            </div>
            <div className="text-[11px] font-mono text-muted tabular-nums">
              {commandCenterSummary.measuredProjectsCount}/{commandCenterSummary.totalProjects} projects measured
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-line bg-surface-2/70">
            <div className="text-xs text-muted">
              01 Command Center · Success Rate Percentage
            </div>
            <div
              className={`mt-1 text-lg font-bold font-mono tabular-nums ${
                commandCenterSummary.successRatePercentage === null
                  ? 'text-muted'
                  : 'text-emerald-700'
              }`}
            >
              {commandCenterSummary.successRatePercentage === null
                ? 'no builds yet'
                : `${commandCenterSummary.successRatePercentage}%`}
            </div>
            <div className="text-[11px] font-mono text-muted tabular-nums">
              {commandCenterSummary.successfulProjectsCount} passed · {commandCenterSummary.failedProjectsCount} failed
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-line bg-surface-2/70">
            <div className="text-xs text-muted">
              01 Command Center · Average Build Duration
            </div>
            <div className="mt-1 text-lg font-bold font-mono text-text tabular-nums">
              {commandCenterSummary.averageBuildDurationSeconds === null
                ? 'not measured'
                : `${commandCenterSummary.averageBuildDurationSeconds}s`}
            </div>
            <div className="text-[11px] font-mono text-muted tabular-nums">
              {commandCenterSummary.withinSlaCount}/{commandCenterSummary.measuredProjectsCount} measured within &lt;180s target · average shown at {MIN_AVERAGE_SAMPLE}+ measured builds
            </div>
          </div>
        </div>
      </div>

      {/* FLAGSHIP CAPABILITY: 10. Self-Directed Project Builder */}
      <section
        aria-labelledby="self-directed-builder-heading"
        className="surface p-6 space-y-6"
      >
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4 border-b border-line pb-5">
          <div className="space-y-1">
            <div className="text-xs font-mono text-blue-700">
Flagship Capability · Real model-backed build pipeline
            </div>
            <h2
              id="self-directed-builder-heading"
              className="text-xl font-bold text-text"
            >
              Self-Directed Project Builder (Idea to Complete SaaS Business)
            </h2>
            <p className="text-xs text-muted max-w-3xl">
Describe an entire business or SaaS product in one prompt. This runs the build pipeline (Ollama-backed when a key is configured), records the planned agent task graph and the verification checks that actually ran, and opens the generated project. Deployment stays behind the explicit approval gate.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2 lg:shrink-0">
            <button
              type="button"
              onClick={() => handleRunSelfDirectedPipeline(false)}
              className="inline-flex w-full sm:w-auto items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              Run Self-Directed Project Builder
            </button>
            <button
              type="button"
              onClick={() => handleRunSelfDirectedPipeline(true)}
              className="inline-flex w-full sm:w-auto items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-text bg-surface-2 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
            >
              Build & Open in DAG Workspace
            </button>
          </div>
        </div>

        {/* Prompt & Configuration Form */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 space-y-2">
            <label
              htmlFor="self-directed-prompt-input"
              className="block text-xs font-semibold text-text"
            >
              Single Customer Prompt (Full Business Specification Input)
            </label>
            <textarea
              id="self-directed-prompt-input"
              rows={3}
              value={selfDirectedPrompt}
              onChange={(e) => setSelfDirectedPrompt(e.target.value)}
              className="w-full rounded-lg border border-line-strong px-3.5 py-2.5 text-xs text-text focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div className="space-y-3">
            <div>
              <label
                htmlFor="self-directed-project-name"
                className="block text-xs font-semibold text-text mb-1"
              >
                Generated Business Product Name
              </label>
              <input
                id="self-directed-project-name"
                type="text"
                value={selfDirectedProjectName}
                onChange={(e) => setSelfDirectedProjectName(e.target.value)}
                className="w-full rounded-lg border border-line-strong px-3 py-2 text-xs text-text focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <label className="flex items-start gap-2.5 text-xs text-text cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={authorizeDeployOnBuild}
                onChange={(e) => setAuthorizeDeployOnBuild(e.target.checked)}
                className="mt-0.5 rounded border-line-strong text-blue-600 focus:ring-blue-600"
              />
              <span>
                Authorize Stage 11 Production Promotion (when unchecked, pipeline holds safely at Stage 10 Preview Approval Gate)
              </span>
            </label>
          </div>
        </div>

        {selfDirectedBusy && (
          <div className="text-xs text-blue-700">Running a real model-backed build…</div>
        )}
        {selfDirectedError && (
          <div className="text-xs text-red-700 border border-red-200 bg-red-50 rounded p-3">
            {selfDirectedError}
          </div>
        )}
        {!selfDirectedResult ? (
          <div className="text-xs text-muted border border-line rounded-lg p-4">
            No build has run yet. Click Run Self-Directed Project Builder to call the real
            model-backed build pipeline.
          </div>
        ) : (
          <>
            {/* Identified Missing Requirements & Auto-Resolutions */}
            <div className="border-t border-line pt-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-text">
                  Unresolved requirement gaps reported by this build ({selfDirectedResult.identifiedMissingRequirements.length})
                </h3>
                <span className="text-xs font-mono text-muted tabular-nums">
                  Total Pipeline Time: {selfDirectedResult.totalDurationSeconds}s · Quality Score: {selfDirectedResult.qualityScore.overallScore}/100 ({selfDirectedResult.qualityScore.grade})
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {selfDirectedResult.identifiedMissingRequirements.map((req) => (
                  <div
                    key={req.id}
                    className="p-3.5 rounded-lg border border-line bg-surface-2/60 text-xs space-y-1"
                  >
                    <div className="font-semibold text-text">
                      {req.category} · {req.requirement}
                    </div>
                    <div className="text-muted">
                      Auto-Resolution: {req.autoResolution}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Real build pipeline execution table */}
            <div className="border-t border-line pt-5">
              <h3 className="text-xs font-semibold text-text mb-3">
                Real Build Pipeline Executed for {selfDirectedResult.projectName}
              </h3>
              <div className="overflow-x-auto border border-line rounded-lg">
                <table
                  data-testid="self-directed-pipeline-table"
                  className="w-full text-left border-collapse text-xs"
                >
                  <thead>
                    <tr className="bg-surface-2 border-b border-line text-muted">
                      <th className="py-2.5 px-3 font-semibold">Stage</th>
                      <th className="py-2.5 px-3 font-semibold">Assigned Specialists</th>
                      <th className="py-2.5 px-3 font-semibold">Deliverable & Verification</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Duration</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {selfDirectedResult.stages.map((st) => (
                      <tr key={st.id} className="hover:bg-surface-2/80">
                        <td className="py-2.5 px-3 font-semibold text-text whitespace-nowrap">
                          {st.title}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-muted">
                          {st.agentIds.join(', ')}
                        </td>
                        <td className="py-2.5 px-3 text-text">
                          <div className="font-medium text-text">
                            {st.artifactSummary}
                          </div>
                          <div className="text-muted">{st.details[0]}</div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-muted tabular-nums whitespace-nowrap">
                          {st.durationMs > 0
                            ? `${(st.durationMs / 1000).toFixed(1)}s`
                            : 'not measured'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap">
                          {st.status === 'completed' ? (
                            <span className="text-emerald-700 font-semibold">
                              Completed
                            </span>
                          ) : st.status === 'failed' ? (
                            <span className="text-red-700 font-semibold">
                              Failed checks
                            </span>
                          ) : st.status === 'running' ? (
                            <span className="text-blue-700 font-semibold">
                              In progress
                            </span>
                          ) : (
                            <span className="text-amber-700 font-semibold">
                              Awaiting Auth
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </section>

      {/* SECTION 2: 8 Complete App and Business Creation Factories (#6 - #13) */}
      <section
        aria-labelledby="product-factories-heading"
        className="surface p-6 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-line pb-4">
          <div>
            <div className="text-xs font-mono text-muted">
              Module 03 · Build Studio · Features #6–#13
            </div>
            <h2
              id="product-factories-heading"
              className="text-lg font-bold text-text"
            >
              Complete App & Business Creation Factories (8 Domain Factories)
            </h2>
          </div>
          <span className="text-xs text-muted">
            Click any factory to synthesize a complete project in the active workspace
          </span>
        </div>

        <div
          data-testid="eight-product-factories-grid"
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4"
        >
          {PRODUCT_FACTORY_BLUEPRINTS.map((bp) => (
            <div
              key={bp.id}
              className="p-4 rounded-lg border border-line flex flex-col justify-between gap-4 bg-surface-2/40"
            >
              <div className="space-y-1.5">
                <div className="text-xs font-mono text-blue-700 tabular-nums">
                  Feature #{bp.featureNumber} · {bp.leadAgents.length} Agents
                </div>
                <h3 className="text-sm font-bold text-text">{bp.name}</h3>
                <p className="text-xs text-muted">{bp.deliverables}</p>
                <div className="pt-1 text-xs font-mono text-muted truncate">
                  Output: {bp.includedArtifacts.join(' · ')}
                </div>
              </div>

              <div className="flex items-center gap-2 pt-2 border-t border-line/80">
                <button
                  type="button"
                  onClick={() => handleLaunchProductFactory(bp, false)}
                  className="flex-1 px-3 py-1.5 text-xs font-semibold text-white bg-ink hover:bg-ink-2 rounded-md transition-colors whitespace-nowrap"
                >
                  Launch Factory
                </button>
                <button
                  type="button"
                  onClick={() => handleLaunchProductFactory(bp, true)}
                  className="px-2.5 py-1.5 text-xs font-medium text-text bg-slate-200/70 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap"
                >
                  Open DAG
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* P0 WORKBENCHES: Dynamic Agent Swarm (#1), Model Competition (#15), Build Quality Score (#60) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Workbench A: Dynamic Agent Swarm (#1) */}
        <section
          aria-labelledby="swarm-heading"
          className="surface p-6 space-y-5"
        >
          <div className="border-b border-line pb-3">
            <div className="text-xs font-mono text-muted">
              Module 04 · Workflow Studio · Priority P0 (Feature #1)
            </div>
            <h2
              id="swarm-heading"
              className="text-base font-bold text-text"
            >
              1. Dynamic Agent Swarm
            </h2>
          </div>

          {/* Dynamic Agent Swarm Spawner */}
          <div className="space-y-3">
            <label
              htmlFor="swarm-objective-input"
              className="block text-xs font-semibold text-text"
            >
              Dynamic Agent Swarm Task Objective (Spawns Temporary Specialists & Auto-Terminates)
            </label>
            <div className="flex gap-2">
              <input
                id="swarm-objective-input"
                type="text"
                value={swarmObjective}
                onChange={(e) => setSwarmObjective(e.target.value)}
                className="flex-1 rounded-lg border border-line-strong px-3 py-1.5 text-xs text-text"
              />
              <button
                type="button"
                disabled={isSwarmRunning}
                onClick={handleSpawnSwarm}
                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {isSwarmRunning ? 'Swarm Running...' : 'Spawn Ephemeral Swarm'}
              </button>
            </div>

            <div className="divide-y divide-slate-200 border border-line rounded-lg">
              {swarmInstances.map((inst) => {
                const statusMeta = SWARM_STATUS_META[inst.status];
                return (
                  <div
                    key={inst.id}
                    className="p-2.5 text-xs flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-text truncate">
                        {inst.title} · <span className="font-mono text-muted">{inst.assignedModel}</span>
                      </div>
                      <div className="text-muted truncate">{inst.taskScope}</div>
                    </div>
                    <span
                      className={`font-mono whitespace-nowrap shrink-0 tabular-nums ${statusMeta.toneClass}`}
                    >
                      {statusMeta.label}
                      {inst.status !== 'spawned' && (
                        <SwarmDuration
                          key={
                            inst.status === 'executing'
                              ? `${inst.id}-${inst.startedAt ?? 'running'}`
                              : inst.id
                          }
                          running={inst.status === 'executing'}
                          startedAt={inst.startedAt}
                          durationMs={inst.durationMs}
                        />
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Workbench B: Model Competition Mode (#15) & Build Quality Score (#60) */}
        <section
          aria-labelledby="competition-quality-heading"
          className="surface p-6 space-y-5"
        >
          <div className="border-b border-line pb-3">
            <div className="text-xs font-mono text-muted">
              Module 02 & Module 01 · Features #15 & #60
            </div>
            <h2
              id="competition-quality-heading"
              className="text-base font-bold text-text"
            >
              15. Model Competition Mode & 60. Build Quality Score
            </h2>
          </div>

          {/* Feature #15: Model Competition Mode */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="competition-prompt-input"
                className="text-xs font-semibold text-text"
              >
                Model Competition Arena (Compare 4 Open Models on Same Task)
              </label>
              <button
                type="button"
                disabled={isRunningLiveOllamaCompetition}
                onClick={handleRunLiveModelCompetition}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {isRunningLiveOllamaCompetition
                  ? 'Competing on Ollama Cloud...'
                  : 'Run Model Competition'}
              </button>
            </div>
            <input
              id="competition-prompt-input"
              type="text"
              value={competitionTaskPrompt}
              onChange={(e) => setCompetitionTaskPrompt(e.target.value)}
              className="w-full rounded-lg border border-line-strong px-3 py-1.5 text-xs text-text"
            />

            {competitionError && (
              <div className="text-xs text-red-700 border border-red-200 bg-red-50 rounded p-2.5">
                {competitionError}
              </div>
            )}
            {competitionResults.length === 0 && !competitionError && (
              <div className="text-xs text-muted border border-line rounded-lg p-3">
                No competition has run yet. Start a live run to compare real model responses.
              </div>
            )}
            <div className="overflow-x-auto border border-line rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-surface-2 border-b border-line text-muted">
                    <th className="py-2 px-2.5 font-semibold">Model</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Latency</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Quality</th>
                    <th className="py-2 px-2.5 font-semibold text-right">Result</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {competitionResults.map((entry) => (
                    <tr key={entry.modelId}>
                      <td className="py-2 px-2.5 font-mono font-semibold text-text">
                        {entry.modelId}
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono text-muted tabular-nums">
                        {entry.latencyMs}ms
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono text-text tabular-nums">
                        {entry.qualityScore}/100
                      </td>
                      <td className="py-2 px-2.5 text-right font-mono">
                        {entry.isWinner ? (
                          <span className="text-emerald-700 font-bold">
                            Selected Winner
                          </span>
                        ) : (
                          <span className="text-muted">Candidate</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Feature #60: Build Quality Score 5-Pillar Breakdown */}
          <div className="pt-3 border-t border-line space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-text">
                60. Build Quality Score Breakdown ({activeProject.name})
              </span>
              <span className="text-xs font-mono font-bold text-text tabular-nums">
                {activeQualityScore.overallScore}/100 ({activeQualityScore.grade})
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
              {[
                { label: 'Completeness', val: activeQualityScore.completeness },
                { label: 'Functionality', val: activeQualityScore.functionality },
                { label: 'Testing', val: activeQualityScore.testing },
                { label: 'Security', val: activeQualityScore.security },
                { label: 'Accessibility', val: activeQualityScore.accessibility },
              ].map((pillar) => (
                <div
                  key={pillar.label}
                  className="p-2.5 rounded border border-line bg-surface-2/70 flex items-center justify-between"
                >
                  <span className="text-muted">{pillar.label}</span>
                  <span className="font-mono font-bold text-text tabular-nums">
                    {pillar.val === null ? 'not measured' : `${pillar.val}%`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* SECTION 9: Recommended Implementation Priorities (P0, P1, P2, P3) & Complete 60-Feature Interactive Catalog */}
      <section
        aria-labelledby="master-roadmap-heading"
        className="surface p-6 space-y-6"
      >
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-line pb-4">
          <div>
            <div className="text-xs font-mono text-muted">
              Master 60-Feature Roadmap · Section 9 Implementation Priorities (P0–P3)
            </div>
            <h2
              id="master-roadmap-heading"
              className="text-lg font-bold text-text"
            >
              Complete 60-Feature AI Software Factory Directory & Priority Matrix
            </h2>
          </div>

          {/* Search & Filter Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-subtle absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                aria-label="Filter 60 software factory features"
                placeholder="Search 60 features (#1–#60)..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 pr-3 py-1.5 rounded-lg border border-line-strong text-xs text-text w-56"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-surface-2 rounded-lg">
              {(['all', 'P0', 'P1', 'P2', 'P3'] as const).map((prio) => (
                <button
                  key={prio}
                  type="button"
                  onClick={() => setSelectedPriorityFilter(prio)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    selectedPriorityFilter === prio
                      ? 'bg-surface text-text shadow-xs'
                      : 'text-muted hover:text-text'
                  }`}
                >
                  {prio === 'all' ? 'All Priorities (60)' : prio}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Priority Tiers Overview Table (P0 to P3) */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
          {IMPLEMENTATION_PRIORITIES.map((tier) => {
            const active = selectedPriorityFilter === tier.id;
            return (
              <button
                key={tier.id}
                type="button"
                onClick={() =>
                  setSelectedPriorityFilter(active ? 'all' : tier.id)
                }
                className={`p-3.5 rounded-lg border text-left transition-colors ${
                  active
                    ? 'bg-ink text-white border-slate-900'
                    : 'bg-surface-2/70 hover:bg-surface-2 text-text border-line'
                }`}
              >
                <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                  <span className="font-bold">{tier.id} · Features {tier.featureRangeLabel}</span>
                  <span>{tier.featureNumbers.length} items</span>
                </div>
                <div
                  className={`mt-1 text-xs font-semibold ${
                    active ? 'text-blue-200' : 'text-text'
                  }`}
                >
                  {tier.objective}
                </div>
                <div
                  className={`mt-0.5 text-[11px] font-mono ${
                    active ? 'text-slate-300' : 'text-muted'
                  }`}
                >
                  {tier.releaseStatus}
                </div>
              </button>
            );
          })}
        </div>

        {/* Live Feature Execution Ledger */}
        {executionLedger.length > 0 && (
          <div className="p-3.5 rounded-lg border border-line bg-surface-2 text-xs space-y-1.5">
            <div className="font-semibold text-text">
              Recent AI Software Factory Operations Ledger
            </div>
            {executionLedger.slice(0, 3).map((entry) => (
              <div
                key={entry.id}
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 text-text font-mono text-[11px]"
              >
                <span>
                  [Module {entry.moduleCode} · {entry.priority} · Feature #{entry.featureNumber} {entry.featureTitle}] {entry.outcome}
                </span>
                <span className="text-muted shrink-0">
                  Lead: {entry.agentName}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* 60-Feature High-Density Data Grid */}
        <p className="text-xs text-muted">
          <strong className="text-text">Wired operation</strong> buttons run an existing action or open an
          existing view/tool; they do not build the full feature.{' '}
          <strong className="text-text">Model instruction only</strong> buttons send a text request to
          the lead specialist&apos;s model; no dedicated tool runs.
        </p>
        <div className="overflow-x-auto border border-line rounded-lg">
          <table
            data-testid="sixty-features-catalog-table"
            className="w-full text-left border-collapse text-xs"
          >
            <thead>
              <tr className="bg-surface-2 border-b border-line text-muted">
                <th className="py-2.5 px-3 font-semibold">#</th>
                <th className="py-2.5 px-3 font-semibold min-w-[260px]">Feature & Deliverable</th>
                <th className="py-2.5 px-3 font-semibold">Module</th>
                <th className="py-2.5 px-3 font-semibold">Priority</th>
                <th className="py-2.5 px-3 font-semibold">Lead Specialist</th>
                <th className="py-2.5 px-3 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filteredFeatures.map((feat) => {
                const mod = SOFTWARE_FACTORY_MODULES.find(
                  (m) => m.id === feat.moduleId
                );
                const actionMode = FEATURE_ACTION_MODE_META[feat.status];
                const isPending = pendingFeatureNumber === feat.number;
                return (
                  <tr key={feat.number} className="hover:bg-surface-2/80">
                    <td className="py-2.5 px-3 font-mono font-bold text-text tabular-nums whitespace-nowrap">
                      #{feat.number}
                    </td>
                    <td className="py-2.5 px-3 min-w-[260px]">
                      <div className="font-semibold text-text">
                        {feat.title}
                      </div>
                      <div className="text-muted">{feat.description}</div>
                      <div className="text-muted font-mono text-[11px]">
                        Deliverable: {feat.deliverableSummary}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-text whitespace-nowrap">
                      {mod ? `${mod.code} · ${mod.name}` : feat.moduleId}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-semibold text-text whitespace-nowrap">
                      {feat.priority}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-muted whitespace-nowrap">
                      {feat.leadAgentId}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <div className="flex flex-col items-end gap-1.5">
                        <span
                          className={`inline-flex rounded border px-2 py-0.5 text-[11px] font-medium ${actionMode.toneClass}`}
                        >
                          {actionMode.label}
                        </span>
                        <button
                          type="button"
                          disabled={pendingFeatureNumber !== null}
                          aria-busy={isPending}
                          aria-label={
                            feat.status === 'wired'
                              ? feat.actionLabel
                              : `Send model instruction for Feature #${feat.number}: ${feat.title}`
                          }
                          onClick={() => handleExecuteFeatureAction(feat)}
                          className="px-3 py-1.5 text-xs font-medium text-text bg-surface-2 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap disabled:cursor-wait disabled:opacity-60"
                        >
                          {isPending
                            ? 'Working…'
                            : feat.status === 'wired'
                              ? feat.actionLabel
                              : 'Send model instruction'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
