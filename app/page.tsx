'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  CONFIGURABLE_OLLAMA_MODELS,
  INITIAL_AGENTS,
  PLATFORM_CONFIG,
} from '@/lib/forgepilot/config';
import {
  applyControlledFilePatch,
  createBuildProject,
  createInitialProjects,
  dispatchAutoRoutedTeam,
  executeAutomaticRepair,
  executeTargetedAgentTask,
  runFastBuildBenchmarkSuite,
  runVerificationPipeline,
} from '@/lib/forgepilot/engine';
import type {
  AgentDefinition,
  AgentId,
  AutoRouterDecision,
  BuildProfileId,
  BuildProject,
  FastBuildBenchmarkRun,
  NavigationTabId,
  ProjectType,
} from '@/lib/forgepilot/types';
import {
  DashboardView,
  NewProjectView,
} from '@/components/forgepilot/DashboardAndNewProjectView';
import { BuildWorkspaceView } from '@/components/forgepilot/BuildWorkspaceView';
import {
  AgentControlCenterView,
  ModelSettingsView,
} from '@/components/forgepilot/AgentsAndModelsView';
import {
  ProjectFilesView,
  TestResultsView,
} from '@/components/forgepilot/FilesAndTestsView';
import {
  AccountSettingsView,
  BuildHistoryView,
  DeploymentSettingsView,
} from '@/components/forgepilot/HistoryDeployAccountView';
import { SoftwareFactoryView } from '@/components/forgepilot/SoftwareFactoryView';
import { AdvancedEngineeringLabsView } from '@/components/forgepilot/AdvancedEngineeringLabsView';
import {
  Cpu,
  FileCode2,
  FolderPlus,
  History,
  LayoutDashboard,
  Plus,
  Rocket,
  Settings,
  ShieldCheck,
  Sliders,
  Terminal,
} from 'lucide-react';

const NAV_ITEMS: Array<{
  id: NavigationTabId;
  label: string;
  shortLabel: string;
}> = [
  { id: 'dashboard', label: '1. Dashboard', shortLabel: '01 Command Center' },
  { id: 'software-factory', label: '11. AI Software Factory', shortLabel: 'AI Software Factory (60 Features)' },
  { id: 'advanced-labs', label: '12. Advanced Engineering Labs', shortLabel: '5 Autonomous Labs (55 Agents)' },
  { id: 'new-project', label: '2. New Project', shortLabel: '03 Build Studio' },
  { id: 'workspace', label: '3. Build Workspace', shortLabel: '04 Workflow & DAG' },
  { id: 'agents', label: '4. Agent Control Center', shortLabel: '02 Agent Intelligence' },
  { id: 'models', label: '5. Model Settings', shortLabel: 'Ollama Cloud Models' },
  { id: 'history', label: '6. Build History', shortLabel: 'Checkpoints' },
  { id: 'files', label: '7. Project Files', shortLabel: '05 Code Editor' },
  { id: 'tests', label: '8. Test Results', shortLabel: '05 Verification Lab' },
  { id: 'deployment', label: '9. Deployment Settings', shortLabel: '06 Deployment Center' },
  { id: 'account', label: '10. Account Settings', shortLabel: '08 Admin & Readiness' },
];

export default function ForgePilotPlatformPage() {
  const [activeTab, setActiveTab] = useState<NavigationTabId>('dashboard');
  const [agents, setAgents] = useState<AgentDefinition[]>(INITIAL_AGENTS);
  const [availableModels, setAvailableModels] = useState<string[]>(
    CONFIGURABLE_OLLAMA_MODELS
  );
  const [projects, setProjects] = useState<BuildProject[]>(() =>
    createInitialProjects(INITIAL_AGENTS)
  );
  const [activeProjectId, setActiveProjectId] =
    useState<string>('proj-sla-portal');
  const [concurrencyLimit, setConcurrencyLimit] = useState<number>(
    PLATFORM_CONFIG.defaultConcurrency
  );
  const [retentionDays, setRetentionDays] = useState<number>(90);
  const [benchmarkRuns, setBenchmarkRuns] = useState<FastBuildBenchmarkRun[]>(
    () => runFastBuildBenchmarkSuite(INITIAL_AGENTS)
  );

  // Live build timer simulation state
  const [isRunningBuild, setIsRunningBuild] = useState(false);
  const [liveElapsedSeconds, setLiveElapsedSeconds] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  const activeProject =
    projects.find((p) => p.id === activeProjectId) || projects[0];

  // Load persisted server state on mount
  useEffect(() => {
    let mounted = true;
    fetch('/api/projects')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!mounted || !data) return;
        if (
          Array.isArray(data.agents) &&
          data.agents.length === INITIAL_AGENTS.length
        ) {
          setAgents(data.agents);
        }
        if (Array.isArray(data.projects) && data.projects.length > 0) {
          setProjects(data.projects);
          setActiveProjectId(data.projects[0].id);
        }
        if (typeof data.concurrencyLimit === 'number') {
          setConcurrencyLimit(data.concurrencyLimit);
        }
        if (typeof data.retentionDays === 'number') {
          setRetentionDays(data.retentionDays);
        }
      })
      .catch(() => {
        // Fallback to initial in-memory state
      });
    return () => {
      mounted = false;
    };
  }, []);

  const persistPlatformState = (next: {
    agents?: AgentDefinition[];
    projects?: BuildProject[];
    concurrencyLimit?: number;
    retentionDays?: number;
  }) => {
    fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agents: next.agents ?? agents,
        projects: next.projects ?? projects,
        concurrencyLimit: next.concurrencyLimit ?? concurrencyLimit,
        retentionDays: next.retentionDays ?? retentionDays,
      }),
    }).catch(() => {
      // Non-blocking persistence
    });
  };

  const handleSelectProject = (
    projectId: string,
    navigateTo?: NavigationTabId
  ) => {
    setActiveProjectId(projectId);
    if (navigateTo) {
      setActiveTab(navigateTo);
    }
  };

  const handleCreateProject = (params: {
    name: string;
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    concurrencyLimit: number;
  }) => {
    const newId = `proj-${Date.now().toString(36)}`;
    const built = createBuildProject({
      id: newId,
      name: params.name,
      prompt: params.prompt,
      projectType: params.projectType,
      profile: params.profile,
      concurrencyLimit: params.concurrencyLimit,
      agentsCatalog: agents,
    });
    const nextProjects = [built, ...projects];
    setProjects(nextProjects);
    setActiveProjectId(built.id);
    setConcurrencyLimit(params.concurrencyLimit);
    persistPlatformState({
      projects: nextProjects,
      concurrencyLimit: params.concurrencyLimit,
    });
    setActiveTab('workspace');
  };

  const handleRunBuildFromWorkspace = (params: {
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
  }) => {
    if (timerRef.current) clearInterval(timerRef.current);
    setIsRunningBuild(true);
    setLiveElapsedSeconds(1);

    let tick = 1;
    timerRef.current = setInterval(() => {
      tick += 18;
      setLiveElapsedSeconds(tick);
      if (tick >= 72) {
        if (timerRef.current) clearInterval(timerRef.current);
        setIsRunningBuild(false);
      }
    }, 180);

    const rebuilt = createBuildProject({
      id: activeProject.id,
      name: activeProject.name,
      prompt: params.prompt,
      projectType: params.projectType,
      profile: params.profile,
      concurrencyLimit,
      agentsCatalog: agents,
    });
    rebuilt.checkpointVersion = activeProject.checkpointVersion + 1;

    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? rebuilt : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleCancelBuild = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    setIsRunningBuild(false);
    const updated: BuildProject = {
      ...activeProject,
      status: 'cancelled',
      logs: [
        ...activeProject.logs,
        {
          id: `log-cancel-${Date.now()}`,
          timestamp: new Date().toISOString(),
          level: 'warn',
          message: 'Build cancelled by operator; previous verified checkpoint preserved.',
        },
      ],
    };
    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updated : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleRetryBuild = () => {
    handleRunBuildFromWorkspace({
      prompt: activeProject.prompt,
      projectType: activeProject.projectType,
      profile: activeProject.profile,
    });
  };

  const handleUpdateAgentModel = (agentId: AgentId, newModel: string) => {
    const nextAgents = agents.map((a) =>
      a.id === agentId ? { ...a, assignedModel: newModel } : a
    );
    setAgents(nextAgents);
    persistPlatformState({ agents: nextAgents });
  };

  const handleUpdateAgentPrompt = (
    agentId: AgentId,
    newPrompt: string,
    timeoutMs: number
  ) => {
    const nextAgents = agents.map((a) =>
      a.id === agentId
        ? { ...a, systemPrompt: newPrompt, timeoutMs }
        : a
    );
    setAgents(nextAgents);
    persistPlatformState({ agents: nextAgents });
  };

  const handleApplyModelToCategory = (
    category: AgentDefinition['category'] | 'all',
    modelId: string
  ) => {
    const nextAgents = agents.map((a) =>
      category === 'all' || a.category === category
        ? { ...a, assignedModel: modelId }
        : a
    );
    setAgents(nextAgents);
    persistPlatformState({ agents: nextAgents });
  };

  const handleRunTargetedAgentTask = (
    agent: AgentDefinition,
    customDirective?: string
  ) => {
    const updatedProject = executeTargetedAgentTask(
      activeProject,
      agent,
      customDirective
    );
    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updatedProject : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleDispatchAutoRoutedTeam = (
    decision: AutoRouterDecision,
    jobDescription: string
  ) => {
    const updatedProject = dispatchAutoRoutedTeam(
      activeProject,
      decision,
      jobDescription,
      agents
    );
    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updatedProject : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleApplyFilePatch = (params: {
    filePath: string;
    agentId: AgentId;
    newContent: string;
    summary: string;
  }) => {
    const patchRes = applyControlledFilePatch(
      activeProject.files,
      params.filePath,
      params.agentId,
      params.newContent,
      params.summary
    );
    const reVerifiedChecks = runVerificationPipeline(
      patchRes.updatedFiles,
      false
    );
    const hasFailure = reVerifiedChecks.some((c) => c.status === 'failed');

    const updatedProject: BuildProject = {
      ...activeProject,
      files: patchRes.updatedFiles,
      checks: reVerifiedChecks,
      status: hasFailure ? 'failed' : 'completed',
      checkpointVersion: activeProject.checkpointVersion + 1,
    };

    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updatedProject : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleInjectControlledError = () => {
    const targetFile =
      activeProject.files.find((f) => f.path === 'src/app/page.tsx') ||
      activeProject.files[0];
    if (!targetFile) return;

    const brokenContent = `${targetFile.content}\n// Controlled error injection for Phase 6 test:\nconst brokenStatus = "__CONTROLLED_SYNTAX_ERROR__";\n`;
    const patchRes = applyControlledFilePatch(
      activeProject.files,
      targetFile.path,
      'frontend-engineer',
      brokenContent,
      'Injected controlled type error for Phase 6 verification acceptance gate'
    );
    const failedChecks = runVerificationPipeline(patchRes.updatedFiles, true);

    const updatedProject: BuildProject = {
      ...activeProject,
      status: 'failed',
      files: patchRes.updatedFiles,
      checks: failedChecks,
      logs: [
        ...activeProject.logs,
        {
          id: `log-err-${Date.now()}`,
          timestamp: new Date().toISOString(),
          level: 'error',
          agentId: 'testing-agent',
          message: `Controlled build error detected in ${targetFile.path} during TypeScript & Unit Test verification.`,
        },
      ],
    };

    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updatedProject : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleRunAutoRepair = () => {
    const repairOutcome = executeAutomaticRepair(
      activeProject.files,
      activeProject.checks,
      activeProject.repairs,
      PLATFORM_CONFIG.maxRepairAttempts
    );

    const updatedProject: BuildProject = {
      ...activeProject,
      status: repairOutcome.allResolved ? 'repaired' : 'failed',
      files: repairOutcome.repairedFiles,
      checks: repairOutcome.updatedChecks,
      repairs: repairOutcome.newRepairs,
      checkpointVersion: activeProject.checkpointVersion + 1,
      logs: [
        ...activeProject.logs,
        {
          id: `log-rep-${Date.now()}`,
          timestamp: new Date().toISOString(),
          level: repairOutcome.allResolved ? 'success' : 'warn',
          agentId: 'review-repair-agent',
          message: repairOutcome.allResolved
            ? 'Review & Repair Agent synthesized targeted patch and verified 11/11 checks pass.'
            : 'Repair limit reached; manual inspection required.',
        },
      ],
    };

    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updatedProject : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleReRunChecks = () => {
    const freshChecks = runVerificationPipeline(activeProject.files, false);
    const hasFailure = freshChecks.some((c) => c.status === 'failed');
    const updatedProject: BuildProject = {
      ...activeProject,
      checks: freshChecks,
      status: hasFailure ? 'failed' : 'completed',
    };
    const nextProjects = projects.map((p) =>
      p.id === activeProject.id ? updatedProject : p
    );
    setProjects(nextProjects);
    persistPlatformState({ projects: nextProjects });
  };

  const handleTriggerProductionDeploy = async (params: {
    provider:
      | 'Server4Agent MCP'
      | 'Cloud Run'
      | 'Vercel'
      | 'Docker Self-Hosted';
    userAuthorized: boolean;
    gitRepoUrl: string;
  }): Promise<{ deployed: boolean; message: string }> => {
    try {
      const res = await fetch('/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: activeProject,
          provider: params.provider,
          userAuthorized: params.userAuthorized,
          gitRepoUrl: params.gitRepoUrl,
        }),
      });
      const data = await res.json();
      if (data.record) {
        const updatedProject: BuildProject = {
          ...activeProject,
          deployments: [data.record, ...activeProject.deployments],
        };
        const nextProjects = projects.map((p) =>
          p.id === activeProject.id ? updatedProject : p
        );
        setProjects(nextProjects);
        persistPlatformState({ projects: nextProjects });
      }
      return {
        deployed: Boolean(data.deployed),
        message:
          data.message ||
          data.error ||
          'Production deployment request evaluated.',
      };
    } catch {
      const fallbackRecord = {
        id: `dep-${Date.now()}`,
        environment: 'production' as const,
        provider: params.provider,
        status: params.userAuthorized
          ? ('blocked-missing-credentials' as const)
          : ('awaiting-authorization' as const),
        timestamp: new Date().toISOString(),
        userAuthorized: params.userAuthorized,
        credentialsConfigured: false,
        notes: params.userAuthorized
          ? `User authorized production promotion (${params.gitRepoUrl}), awaiting server-side DEPLOYMENT_PROVIDER_TOKEN confirmation.`
          : 'Production deployment blocked: Explicit user authorization checkbox was not confirmed.',
      };
      const updatedProject: BuildProject = {
        ...activeProject,
        deployments: [fallbackRecord, ...activeProject.deployments],
      };
      const nextProjects = projects.map((p) =>
        p.id === activeProject.id ? updatedProject : p
      );
      setProjects(nextProjects);
      persistPlatformState({ projects: nextProjects });
      return {
        deployed: false,
        message: fallbackRecord.notes,
      };
    }
  };

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50 text-slate-900">
      {/* Left Sidebar Navigation (260px on Desktop) */}
      <aside className="w-full lg:w-64 bg-slate-900 text-slate-100 border-b lg:border-b-0 lg:border-r border-slate-800 shrink-0 flex flex-col justify-between">
        <div>
          <div className="px-6 py-5 border-b border-slate-800 flex items-center justify-between">
            <span className="text-lg font-bold tracking-tight text-white font-display whitespace-nowrap">
              ForgePilot
            </span>
            <span className="text-xs font-mono text-slate-400 tabular-nums">
              16-Agent Engine
            </span>
          </div>

          {/* 10 Core Navigation Pages */}
          <nav
            aria-label="Primary platform views"
            className="p-3 flex lg:flex-col gap-1 overflow-x-auto"
          >
            {NAV_ITEMS.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`px-3.5 py-2.5 rounded-lg text-xs font-medium text-left transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Active Workspace Summary Footer in Sidebar */}
        <div className="hidden lg:block p-4 m-3 rounded-lg bg-slate-800/80 border border-slate-700/80 text-xs space-y-1.5">
          <div className="text-slate-400">Active Workspace</div>
          <div className="font-semibold text-white truncate">
            {activeProject.name}
          </div>
          <div className="font-mono text-slate-300 tabular-nums">
            {activeProject.selectedAgents.length}/16 Agents ·{' '}
            {activeProject.elapsedSeconds}s
          </div>
          <div className="text-emerald-400 font-mono">
            Ollama Cloud Adapter Ready
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb on Left, Primary Actions on Right */}
        <header className="bg-white border-b border-slate-200 px-6 py-3.5 flex items-center justify-between gap-8">
          <div className="flex items-center gap-2 text-xs text-slate-600 truncate">
            <span className="font-semibold text-slate-900">ForgePilot</span>
            <span aria-hidden="true">/</span>
            <span className="truncate">{activeProject.name}</span>
            <span aria-hidden="true">/</span>
            <span className="font-medium text-blue-700">
              {NAV_ITEMS.find((n) => n.id === activeTab)?.shortLabel}
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('models')}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Ollama Cloud ({agents.length} Models)
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('new-project')}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              New Build
            </button>
          </div>
        </header>

        {/* Active View Canvas */}
        <main className="flex-1 p-6 lg:p-8 max-w-7xl w-full mx-auto">
          {activeTab === 'dashboard' && (
            <DashboardView
              projects={projects}
              activeProject={activeProject}
              agents={agents}
              benchmarkRuns={benchmarkRuns}
              onSelectProject={handleSelectProject}
              onNavigate={setActiveTab}
              onRunBenchmarks={() =>
                setBenchmarkRuns(runFastBuildBenchmarkSuite(agents))
              }
              onAdoptE2EProject={(builtProject) => {
                const nextProjects = [
                  builtProject,
                  ...projects.filter((p) => p.id !== builtProject.id),
                ];
                setProjects(nextProjects);
                setActiveProjectId(builtProject.id);
                persistPlatformState({ projects: nextProjects });
              }}
              onUpdateProjectsBatch={(updatedProjects) => {
                setProjects(updatedProjects);
                persistPlatformState({ projects: updatedProjects });
              }}
            />
          )}

          {activeTab === 'software-factory' && (
            <SoftwareFactoryView
              projects={projects}
              activeProject={activeProject}
              agents={agents}
              concurrencyLimit={concurrencyLimit}
              onCreateProjectFromFactory={(params) => {
                const newId = `proj-${Date.now().toString(36)}`;
                const built = createBuildProject({
                  id: newId,
                  name: params.name,
                  prompt: params.prompt,
                  projectType: params.projectType,
                  profile: params.profile,
                  concurrencyLimit: params.concurrencyLimit,
                  agentsCatalog: agents,
                });
                const nextProjects = [built, ...projects];
                setProjects(nextProjects);
                setActiveProjectId(built.id);
                persistPlatformState({ projects: nextProjects });
                if (params.navigateToWorkspace) {
                  setActiveTab('workspace');
                }
              }}
              onAdoptSelfDirectedProject={(builtProject, navigateToWorkspace) => {
                const nextProjects = [
                  builtProject,
                  ...projects.filter((p) => p.id !== builtProject.id),
                ];
                setProjects(nextProjects);
                setActiveProjectId(builtProject.id);
                persistPlatformState({ projects: nextProjects });
                if (navigateToWorkspace) {
                  setActiveTab('workspace');
                }
              }}
              onRunTargetedAgentTask={handleRunTargetedAgentTask}
              onNavigate={setActiveTab}
            />
          )}

          {activeTab === 'advanced-labs' && (
            <AdvancedEngineeringLabsView
              activeProject={activeProject}
              agents={agents}
              onUpdateProject={(updated) => {
                const nextProjects = projects.map((p) =>
                  p.id === updated.id ? updated : p
                );
                setProjects(nextProjects);
                persistPlatformState({ projects: nextProjects });
              }}
              onAdoptProject={(newProject, navigateTo) => {
                const nextProjects = [
                  newProject,
                  ...projects.filter((p) => p.id !== newProject.id),
                ];
                setProjects(nextProjects);
                setActiveProjectId(newProject.id);
                persistPlatformState({ projects: nextProjects });
                if (navigateTo) {
                  setActiveTab(navigateTo);
                }
              }}
              onApplyFrontierRoutingToAgents={(modelMap) => {
                const updatedAgents = agents.map((a) =>
                  modelMap[a.id]
                    ? { ...a, assignedModel: modelMap[a.id] }
                    : a
                );
                setAgents(updatedAgents);
                persistPlatformState({ agents: updatedAgents });
              }}
              onNavigate={setActiveTab}
            />
          )}

          {activeTab === 'new-project' && (
            <NewProjectView
              agents={agents}
              defaultConcurrency={concurrencyLimit}
              onCreateProject={handleCreateProject}
            />
          )}

          {activeTab === 'workspace' && (
            <BuildWorkspaceView
              project={activeProject}
              agents={agents}
              isRunningBuild={isRunningBuild}
              liveElapsedSeconds={liveElapsedSeconds}
              onRunBuildFromWorkspace={handleRunBuildFromWorkspace}
              onCancelBuild={handleCancelBuild}
              onRetryBuild={handleRetryBuild}
              onNavigate={setActiveTab}
            />
          )}

          {activeTab === 'agents' && (
            <AgentControlCenterView
              agents={agents}
              activeProject={activeProject}
              availableModels={availableModels}
              concurrencyLimit={concurrencyLimit}
              onUpdateAgentModel={handleUpdateAgentModel}
              onUpdateAgentPrompt={handleUpdateAgentPrompt}
              onUpdateConcurrency={(slots) => {
                setConcurrencyLimit(slots);
                persistPlatformState({ concurrencyLimit: slots });
              }}
              onResetAgents={() => {
                setAgents(INITIAL_AGENTS);
                persistPlatformState({ agents: INITIAL_AGENTS });
              }}
              onRunTargetedAgentTask={handleRunTargetedAgentTask}
              onDispatchAutoRoutedTeam={handleDispatchAutoRoutedTeam}
            />
          )}

          {activeTab === 'models' && (
            <ModelSettingsView
              agents={agents}
              availableModels={availableModels}
              onAddCustomModel={(m) => {
                if (!availableModels.includes(m)) {
                  setAvailableModels((prev) => [m, ...prev]);
                }
              }}
              onUpdateAgentModel={handleUpdateAgentModel}
              onApplyModelToCategory={handleApplyModelToCategory}
            />
          )}

          {activeTab === 'history' && (
            <BuildHistoryView
              projects={projects}
              activeProject={activeProject}
              retentionDays={retentionDays}
              onSelectProject={handleSelectProject}
              onUpdateRetention={(days) => {
                setRetentionDays(days);
                persistPlatformState({ retentionDays: days });
              }}
              onDeleteProject={(id) => {
                if (projects.length <= 1) return;
                const remaining = projects.filter((p) => p.id !== id);
                setProjects(remaining);
                if (activeProjectId === id) {
                  setActiveProjectId(remaining[0].id);
                }
                persistPlatformState({ projects: remaining });
              }}
              onCreateCheckpoint={(id) => {
                const nextProjects = projects.map((p) =>
                  p.id === id
                    ? { ...p, checkpointVersion: p.checkpointVersion + 1 }
                    : p
                );
                setProjects(nextProjects);
                persistPlatformState({ projects: nextProjects });
              }}
            />
          )}

          {activeTab === 'files' && (
            <ProjectFilesView
              project={activeProject}
              agents={agents}
              onApplyFilePatch={handleApplyFilePatch}
            />
          )}

          {activeTab === 'tests' && (
            <TestResultsView
              project={activeProject}
              onInjectControlledError={handleInjectControlledError}
              onRunAutoRepair={handleRunAutoRepair}
              onReRunChecks={handleReRunChecks}
            />
          )}

          {activeTab === 'deployment' && (
            <DeploymentSettingsView
              project={activeProject}
              onTriggerProductionDeploy={handleTriggerProductionDeploy}
            />
          )}

          {activeTab === 'account' && (
            <AccountSettingsView projects={projects} agents={agents} />
          )}
        </main>
      </div>
    </div>
  );
}
