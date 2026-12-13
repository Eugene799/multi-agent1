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
import { AnalyticsView } from '@/components/forgepilot/AnalyticsView';
import { emptyWorkspaceContent } from '@/lib/forgepilot/view-selection';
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
  IntegrationsView,
} from '@/components/forgepilot/HistoryDeployAccountView';
import { SoftwareFactoryView } from '@/components/forgepilot/SoftwareFactoryView';
import { AdvancedEngineeringLabsView } from '@/components/forgepilot/AdvancedEngineeringLabsView';
import { PlatformShell, type SaveStatus } from '@/components/forgepilot/PlatformShell';
import { OperationsView } from '@/components/forgepilot/OperationsView';
import { AuthScreen, type AuthUser } from '@/components/forgepilot/AuthScreen';
import {
  DashboardSkeleton,
  EmptyWorkspaceState,
  LoadErrorState,
} from '@/components/forgepilot/StateViews';

const PENDING_SAVE_KEY = 'forgepilot:pending-save';

type PendingSave = { email: string; body: string };

function readPendingSave(): PendingSave | null {
  try {
    const raw = window.localStorage.getItem(PENDING_SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingSave>;
    return typeof parsed.email === 'string' && typeof parsed.body === 'string'
      ? { email: parsed.email, body: parsed.body }
      : null;
  } catch {
    return null;
  }
}

function queuePendingSave(pending: PendingSave) {
  try {
    window.localStorage.setItem(PENDING_SAVE_KEY, JSON.stringify(pending));
  } catch {
    // Storage can be full or disabled; the in-flight request still runs.
  }
}

function clearPendingSave(body: string) {
  try {
    const pending = readPendingSave();
    if (pending?.body === body) window.localStorage.removeItem(PENDING_SAVE_KEY);
  } catch {
    // Nothing to clear.
  }
}

export default function ForgePilotPlatformPage() {
  const [activeTab, setActiveTab] = useState<NavigationTabId>('dashboard');
  const [agents, setAgents] = useState<AgentDefinition[]>(INITIAL_AGENTS);
  const [availableModels, setAvailableModels] = useState<string[]>(
    CONFIGURABLE_OLLAMA_MODELS
  );
  const [projects, setProjects] = useState<BuildProject[]>([]);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [stateLoaded, setStateLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('connecting');
  const lastSavePayloadRef = useRef<string | null>(null);
  const saveSeqRef = useRef(0);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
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

  // Restore the integrations view after a Composio hosted-auth return.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('tab') === 'integrations' && params.get('composio') === 'connected') {
      setActiveTab('integrations');
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, []);

  // Establish the session before loading any workspace data.
  useEffect(() => {
    let mounted = true;

    fetch('/api/auth/me', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json()) as { user?: AuthUser };
        return data.user ?? null;
      })
      .then((user) => {
        if (!mounted) return;
        setAuthUser(user);
        setAuthChecked(true);
      })
      .catch(() => {
        if (!mounted) return;
        setAuthUser(null);
        setAuthChecked(true);
      });

    return () => {
      mounted = false;
    };
  }, []);

  // Replay a save that a reload interrupted, then load durable server state.
  useEffect(() => {
    if (!authUser) return;
    let mounted = true;

    const load = async () => {
      const pending = readPendingSave();
      if (pending && pending.email === authUser.email) {
        try {
          const response = await fetch('/api/projects', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: pending.body,
          });
          if (response.ok) clearPendingSave(pending.body);
        } catch {
          // The unconfirmed save stays queued and is retried on the next load.
        }
      }
      if (!mounted) return;

      fetch('/api/projects', { cache: 'no-store' })
        .then(async (res) => {
          if (res.status === 401) {
            if (mounted) {
              setAuthUser(null);
              setAuthChecked(true);
            }
            return null;
          }
          if (!res.ok) {
            const info = (await res.json().catch(() => null)) as { error?: string } | null;
            throw new Error(info?.error || `The server responded with HTTP ${res.status}.`);
          }
          return res.json();
        })
        .then((data) => {
          if (!mounted || !data) return;
          const loadedProjects: BuildProject[] = Array.isArray(data.projects) ? data.projects : [];
          if (Array.isArray(data.agents) && data.agents.length > 0) {
            setAgents(data.agents);
          }
          if (typeof data.concurrencyLimit === 'number') {
            setConcurrencyLimit(data.concurrencyLimit);
          }
          if (typeof data.retentionDays === 'number') {
            setRetentionDays(data.retentionDays);
          }
          setProjects(loadedProjects);
          setActiveProjectId((current) =>
            loadedProjects.some((project) => project.id === current)
              ? current
              : (loadedProjects[0]?.id ?? '')
          );
          setStateLoaded(true);
          setSaveStatus('saved');
        })
        .catch((error: unknown) => {
          if (!mounted) return;
          setLoadError(
            error instanceof Error
              ? error.message
              : 'The workspace could not be loaded from the server.'
          );
          setStateLoaded(true);
          setSaveStatus('error');
        });
    };

    void load();

    return () => {
      mounted = false;
    };
  }, [loadAttempt, authUser]);

  const handleSignOut = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      setAuthUser(null);
      setAuthChecked(true);
      setStateLoaded(false);
      setProjects([]);
      setLoadError(null);
      setSaveStatus('connecting');
    }
  };

  const account = authUser
    ? { email: authUser.email, workspaceName: authUser.workspaceName, onSignOut: handleSignOut }
    : undefined;

  const sendPlatformState = (body: string) => {
    const seq = ++saveSeqRef.current;
    setSaveStatus('saving');

    if (authUser) queuePendingSave({ email: authUser.email, body });

    fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: body.length < 60_000,
    })
      .then(async (res) => {
        if (!res.ok) {
          const info = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(info?.error || `The server responded with HTTP ${res.status}.`);
        }
        clearPendingSave(body);
        if (seq === saveSeqRef.current) {
          setSaveStatus('saved');
        }
      })
      .catch(() => {
        if (seq === saveSeqRef.current) {
          setSaveStatus('error');
        }
      });
  };

  const persistPlatformState = (next: {
    agents?: AgentDefinition[];
    projects?: BuildProject[];
    concurrencyLimit?: number;
    retentionDays?: number;
  }) => {
    const body = JSON.stringify({
      agents: next.agents ?? agents,
      projects: next.projects ?? projects,
      concurrencyLimit: next.concurrencyLimit ?? concurrencyLimit,
      retentionDays: next.retentionDays ?? retentionDays,
    });
    lastSavePayloadRef.current = body;
    sendPlatformState(body);
  };

  const handleRetryLoad = () => {
    setLoadError(null);
    setSaveStatus('connecting');
    setLoadAttempt((attempt) => attempt + 1);
  };

  const handleRetrySave = () => {
    if (lastSavePayloadRef.current) {
      sendPlatformState(lastSavePayloadRef.current);
      return;
    }
    handleRetryLoad();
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
    if (!activeProject) return;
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
    if (!activeProject) return;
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
    if (!activeProject) return;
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
    if (!activeProject) return;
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
    if (!activeProject) return;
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
    if (!activeProject) return;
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
    const hasFailure = reVerifiedChecks.some(
      (c) => c.status !== 'passed' && c.status !== 'repaired'
    );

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
    if (!activeProject) return;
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
    if (!activeProject) return;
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
    if (!activeProject) return;
    const freshChecks = runVerificationPipeline(activeProject.files, false);
    const hasFailure = freshChecks.some(
      (c) => c.status !== 'passed' && c.status !== 'repaired'
    );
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
    provider: 'Cloudflare Workers';
    userAuthorized: boolean;
    gitRepoUrl: string;
  }): Promise<{ deployed: boolean; message: string }> => {
    if (!activeProject) {
      return { deployed: false, message: 'Select a build before deploying.' };
    }
    try {
      const res = await fetch('/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: activeProject.id,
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
          ? `User authorized production promotion (${params.gitRepoUrl}), awaiting server-side deployment credentials (${params.provider}).`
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

  if (!authChecked) {
    return (
      <main className="min-h-screen bg-canvas p-6">
        <DashboardSkeleton />
      </main>
    );
  }

  if (!authUser) {
    return (
      <AuthScreen
        onSignedIn={(user) => {
          setAuthUser(user);
          setAuthChecked(true);
          setStateLoaded(false);
        }}
      />
    );
  }

  if (!stateLoaded) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={setActiveTab}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
      >
        <DashboardSkeleton />
      </PlatformShell>
    );
  }

  if (loadError) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={setActiveTab}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
      >
        <LoadErrorState
          message={loadError}
          onRetry={handleRetryLoad}
          retrying={saveStatus === 'connecting'}
        />
      </PlatformShell>
    );
  }

  if (!activeProject && activeTab === 'account') {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={setActiveTab}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
      >
        <AccountSettingsView
          projects={projects}
          agents={agents}
          account={
            authUser
              ? {
                  email: authUser.email,
                  workspaceName: authUser.workspaceName,
                  role: authUser.role,
                }
              : undefined
          }
        />
      </PlatformShell>
    );
  }

  if (!activeProject) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={setActiveTab}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
      >
        {emptyWorkspaceContent(activeTab) === 'new-project' ? (
          <NewProjectView
            agents={agents}
            defaultConcurrency={concurrencyLimit}
            onCreateProject={handleCreateProject}
          />
        ) : emptyWorkspaceContent(activeTab) === 'integrations' ? (
          <IntegrationsView />
        ) : emptyWorkspaceContent(activeTab) === 'analytics' ? (
          <AnalyticsView projects={projects} onSelectProject={handleSelectProject} />
        ) : (
          <EmptyWorkspaceState onCreate={() => setActiveTab('new-project')} />
        )}
      </PlatformShell>
    );
  }

  const activeContent = (
    <div className="min-w-0">
      <div>
          {activeTab === 'analytics' && (
            <AnalyticsView projects={projects} onSelectProject={handleSelectProject} />
          )}

          {activeTab === 'integrations' && (
            <IntegrationsView project={activeProject} />
          )}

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
              onRestoreCheckpoint={(restoredProject) => {
                const nextProjects = projects.map((project) =>
                  project.id === restoredProject.id ? restoredProject : project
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

          {activeTab === 'operations' && (
            <OperationsView
              projects={projects}
              agents={agents}
              activeProject={activeProject}
              onCreateTemplate={(template) => handleCreateProject({
                ...template,
                profile: 'standard',
                concurrencyLimit,
              })}
              onRestoreBackup={(restoredProjects) => {
                if (restoredProjects.length === 0) return;
                setProjects(restoredProjects);
                setActiveProjectId(restoredProjects[0].id);
                persistPlatformState({ projects: restoredProjects });
              }}
            />
          )}

          {activeTab === 'account' && (
            <AccountSettingsView
              projects={projects}
              agents={agents}
              account={
                authUser
                  ? {
                      email: authUser.email,
                      workspaceName: authUser.workspaceName,
                      role: authUser.role,
                    }
                  : undefined
              }
            />
          )}
      </div>
    </div>
  );

  return (
    <PlatformShell
      activeTab={activeTab}
      onNavigate={setActiveTab}
      activeProject={activeProject}
      agentCount={activeProject.selectedAgents.length}
      saveStatus={saveStatus}
      onRetrySave={handleRetrySave}
      account={account}
    >
      {activeContent}
    </PlatformShell>
  );
}
