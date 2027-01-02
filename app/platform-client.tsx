'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  BUILD_PROMPT_MAX_CHARS,
  CONFIGURABLE_OLLAMA_MODELS,
  clampAgentTimeoutMs,
  INITIAL_AGENTS,
  PLATFORM_CONFIG,
} from '@/lib/forgepilot/config';
import {
  applyControlledFilePatch,
  deriveBuildStatusFromChecks,
  executeAutomaticRepair,
  runFastBuildBenchmarkSuite,
  runVerificationPipeline,
} from '@/lib/forgepilot/engine';
import type { SandboxSetup } from '@/lib/forgepilot/sandbox-verify';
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
import { AdminDashboardView } from '@/components/forgepilot/AdminDashboardView';
import {
  emptyWorkspaceContent,
  navigationTabFromSearch,
  switchesBuildForms,
} from '@/lib/forgepilot/view-selection';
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
  CloudflareConnectNoticeBanner,
  DeploymentSettingsView,
  IntegrationsView,
} from '@/components/forgepilot/HistoryDeployAccountView';
import { SoftwareFactoryView } from '@/components/forgepilot/SoftwareFactoryView';
import { FoundingHundredView } from '@/components/forgepilot/FoundingHundredView';
import { AdvancedEngineeringLabsView } from '@/components/forgepilot/AdvancedEngineeringLabsView';
import { PlatformShell, type SaveStatus } from '@/components/forgepilot/PlatformShell';
import { OperationsView } from '@/components/forgepilot/OperationsView';
import { DmarcReportsView } from '@/components/forgepilot/DmarcReportsView';
import { AuthScreen, type AuthUser } from '@/components/forgepilot/AuthScreen';
import { InviteAcceptView } from '@/components/forgepilot/InviteAcceptView';
import {
  DashboardSkeleton,
  EmptyWorkspaceState,
  LoadErrorState,
} from '@/components/forgepilot/StateViews';

const PENDING_SAVE_KEY = 'forgepilot:pending-save';

type PendingSave = { email: string; workspaceId: string; body: string };

function readPendingSave(): PendingSave | null {
  try {
    const raw = window.localStorage.getItem(PENDING_SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingSave>;
    return typeof parsed.email === 'string' &&
      typeof parsed.workspaceId === 'string' &&
      typeof parsed.body === 'string'
      ? { email: parsed.email, workspaceId: parsed.workspaceId, body: parsed.body }
      : null;
  } catch {
    return null;
  }
}

function removeAnyPendingSave() {
  try {
    window.localStorage.removeItem(PENDING_SAVE_KEY);
  } catch {
    // Nothing to clear.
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

export default function ForgePilotPlatformPage({
  resetToken = '',
  resetDone = false,
  verifyToken = '',
  verifiedDone = false,
  inviteToken = '',
  accountDeleted = false,
  signInRequested = false,
  turnstileSiteKey = '',
  initialSignedOut = false,
}: {
  resetToken?: string;
  resetDone?: boolean;
  verifyToken?: string;
  verifiedDone?: boolean;
  inviteToken?: string;
  accountDeleted?: boolean;
  signInRequested?: boolean;
  turnstileSiteKey?: string;
  initialSignedOut?: boolean;
}) {
  const [activeTab, setActiveTab] = useState<NavigationTabId>('dashboard');

  const [accountDeletedNotice, setAccountDeletedNotice] = useState(accountDeleted);

  // Show the post-deletion notice once, then remove the marker from the URL so
  // a later reload or sign-out does not show it again.
  useEffect(() => {
    if (!accountDeleted) return;
    const url = new URL(window.location.href);
    if (url.searchParams.has('account_deleted')) {
      url.searchParams.delete('account_deleted');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, [accountDeleted]);

  // OAuth callbacks and shared links name the tab in the URL, for example
  // ?tab=integrations&github=connected.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const tab = navigationTabFromSearch(window.location.search);
      if (tab) setActiveTab(tab);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const [agents, setAgents] = useState<AgentDefinition[]>(INITIAL_AGENTS);
  const [availableModels, setAvailableModels] = useState<string[]>(
    CONFIGURABLE_OLLAMA_MODELS
  );
  const [projects, setProjects] = useState<BuildProject[]>([]);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authChecked, setAuthChecked] = useState(initialSignedOut);
  const [pendingInviteToken, setPendingInviteToken] = useState(inviteToken);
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
  // Read from the server: which sandbox secrets are missing, if any.
  const [sandboxSetup, setSandboxSetup] = useState<SandboxSetup | null>(null);
  const [benchmarkRuns, setBenchmarkRuns] = useState<FastBuildBenchmarkRun[]>(
    () => runFastBuildBenchmarkSuite(INITIAL_AGENTS, [])
  );

  // Live build timer simulation state
  const [isRunningBuild, setIsRunningBuild] = useState(false);
  const [liveElapsedSeconds, setLiveElapsedSeconds] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [buildError, setBuildError] = useState<string | null>(null);
  // Bumped on cancel or a newer run so a slow response cannot overwrite them.
  const buildRunTokenRef = useRef(0);
  // The latest project list, so an update that finishes late applies to the
  // current projects instead of the list captured when it started.
  const projectsRef = useRef<BuildProject[]>([]);
  const isCreatingProjectRef = useRef(false);

  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  const activeProject =
    projects.find((p) => p.id === activeProjectId) || projects[0];

  // Establish the session before loading any workspace data. A visitor with no
  // session cookie is already signed out, so the server rendered the landing page.
  useEffect(() => {
    if (initialSignedOut) return;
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
        setActiveTab((current) =>
          current === 'admin' && user?.isAdmin !== true ? 'dashboard' : current
        );
      })
      .catch(() => {
        if (!mounted) return;
        setAuthUser(null);
        setAuthChecked(true);
      });

    return () => {
      mounted = false;
    };
  }, [initialSignedOut]);

  // Replay a save that a reload interrupted, then load durable server state.
  useEffect(() => {
    if (!authUser) return;
    let mounted = true;

    const load = async () => {
      const pending = readPendingSave();
      if (
        pending &&
        pending.email === authUser.email &&
        pending.workspaceId === authUser.workspaceId
      ) {
        try {
          await fetch('/api/projects', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: pending.body,
          });
          clearPendingSave(pending.body);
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
          const setup = data.verifySetup as Partial<SandboxSetup> | undefined;
          if (typeof setup?.runnerToken === 'boolean' && typeof setup.dispatchToken === 'boolean') {
            setSandboxSetup({
              runnerToken: setup.runnerToken,
              dispatchToken: setup.dispatchToken,
            });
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

  const handleUserChanged = (user: AuthUser) => {
    // A save queued for the previous workspace must not be replayed into the
    // new one, and an in-flight response must not set the new workspace status.
    removeAnyPendingSave();
    saveSeqRef.current += 1;
    setAuthUser(user);
    setAuthChecked(true);
    setActiveTab((current) =>
      current === 'admin' && !user.isAdmin ? 'dashboard' : current
    );
    setStateLoaded(false);
    setLoadError(null);
    setProjects([]);
    setActiveProjectId('');
    setSaveStatus('connecting');
  };

  const account = authUser
    ? { email: authUser.email, workspaceName: authUser.workspaceName, onSignOut: handleSignOut }
    : undefined;

  const sendPlatformState = (body: string) => {
    const seq = ++saveSeqRef.current;
    setSaveStatus('saving');

    if (authUser) {
      queuePendingSave({ email: authUser.email, workspaceId: authUser.workspaceId, body });
    }

    fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: body.length < 60_000,
    })
      .then(async (res) => {
        if (!res.ok) {
          const info = (await res.json().catch(() => null)) as { error?: string } | null;
          clearPendingSave(body);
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

  // Saves merge projects by id on the server, which keeps a deleted build
  // deleted: deletions and restores are named explicitly, never inferred.
  const persistPlatformState = (next: {
    agents?: AgentDefinition[];
    projects?: BuildProject[];
    concurrencyLimit?: number;
    retentionDays?: number;
    removedProjectIds?: string[];
    restoredProjectIds?: string[];
  }) => {
    const body = JSON.stringify({
      agents: next.agents ?? agents,
      projects: next.projects ?? projects,
      concurrencyLimit: next.concurrencyLimit ?? concurrencyLimit,
      retentionDays: next.retentionDays ?? retentionDays,
      removedProjectIds: next.removedProjectIds ?? [],
      restoredProjectIds: next.restoredProjectIds ?? [],
    });
    lastSavePayloadRef.current = body;
    sendPlatformState(body);
  };

  // Applies an update to the latest project list, then persists the result.
  // Reading projectsRef instead of the render closure keeps a build that
  // finishes while a project is being created from restoring its stale list.
  const commitProjects = (
    update: (current: BuildProject[]) => BuildProject[],
    extra: {
      concurrencyLimit?: number;
      retentionDays?: number;
      agents?: AgentDefinition[];
    } = {}
  ) => {
    const next = update(projectsRef.current);
    projectsRef.current = next;
    setProjects(next);
    persistPlatformState({ projects: next, ...extra });
    return next;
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

  const handleNavigate = (tab: NavigationTabId) => {
    if (tab === 'admin' && !authUser?.isAdmin) return;
    if (switchesBuildForms(activeTab, tab)) {
      setBuildError(null);
    }
    setActiveTab(tab);
  };

  const handleSelectProject = (
    projectId: string,
    navigateTo?: NavigationTabId
  ) => {
    setActiveProjectId(projectId);
    setBuildError(null);
    if (navigateTo) {
      handleNavigate(navigateTo);
    }
  };

  // Asks the server to generate the project with a model. A failed build is
  // reported to the person as the server explained it; it never becomes a
  // silent local template build.
  const buildProjectOnServer = async (params: {
    id: string;
    name: string;
    prompt: string;
    feedback?: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    concurrencyLimit: number;
  }): Promise<{ project: BuildProject; improved?: boolean }> => {
    let response: Response;
    try {
      response = await fetch('/api/build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...params,
          ...(params.feedback ? { feedback: params.feedback } : {}),
          agentModels: Object.fromEntries(
            agents.map((agent) => [agent.id, agent.assignedModel])
          ),
          agentPrompts: Object.fromEntries(
            agents.map((agent) => [agent.id, agent.systemPrompt])
          ),
        }),
      });
    } catch {
      throw new Error(
        'Could not reach the build service. Check the connection and try again.'
      );
    }

    const payload = (await response.json().catch(() => null)) as {
      project?: BuildProject;
      improved?: boolean;
      error?: { message?: string } | string;
      message?: string;
    } | null;
    if (!response.ok) {
      const message =
        typeof payload?.error === 'string'
          ? payload.error
          : payload?.error?.message ||
            payload?.message ||
            `The build service responded with HTTP ${response.status}.`;
      throw new Error(message);
    }
    const project = payload?.project;
    if (
      !project ||
      !Array.isArray(project.files) ||
      !Array.isArray(project.tasks) ||
      !Array.isArray(project.checks)
    ) {
      throw new Error('The build service returned an unexpected response. Try again.');
    }
    return { project, improved: payload?.improved };
  };

  const startNewBuild = async (
    params: {
      name: string;
      prompt: string;
      projectType: ProjectType;
      profile: BuildProfileId;
      concurrencyLimit: number;
    },
    options?: { openWorkspace?: boolean }
  ): Promise<{ ok: boolean; error?: string }> => {
    if (isCreatingProjectRef.current) {
      return { ok: false, error: 'Another build is already running.' };
    }
    isCreatingProjectRef.current = true;
    setIsCreatingProject(true);
    setBuildError(null);

    let built: BuildProject | null = null;
    let failure: string | undefined;
    try {
      built = (
        await buildProjectOnServer({
          id: `proj-${Date.now().toString(36)}`,
          ...params,
        })
      ).project;
    } catch (error) {
      failure =
        error instanceof Error && error.message
          ? error.message
          : 'The build could not start. Try again.';
      setBuildError(failure);
    } finally {
      isCreatingProjectRef.current = false;
      setIsCreatingProject(false);
    }
    if (!built) {
      return { ok: false, error: failure ?? 'The build could not start. Try again.' };
    }

    // Another build or a cancel can finish while this project is generated,
    // so prepend onto the latest list rather than the captured one.
    commitProjects(
      (current) => [built, ...current.filter((p) => p.id !== built.id)],
      { concurrencyLimit: params.concurrencyLimit }
    );
    setActiveProjectId(built.id);
    setConcurrencyLimit(params.concurrencyLimit);
    if (options?.openWorkspace) {
      handleNavigate('workspace');
    }
    return { ok: true };
  };

  const handleCreateProject = (params: {
    name: string;
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    concurrencyLimit: number;
  }) => {
    void startNewBuild(params, { openWorkspace: true });
  };

  // The import route saves the project and its GitHub link before it answers.
  // Adding the project to the client list is enough here: a second save would
  // post every imported file back and could rewrite the repository manifest.
  const handleImportRepository = async (repository: string) => {
    if (isCreatingProjectRef.current) return;
    isCreatingProjectRef.current = true;
    setIsCreatingProject(true);
    setBuildError(null);

    let imported: BuildProject | null = null;
    try {
      let response: Response;
      try {
        response = await fetch('/api/github/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repository }),
        });
      } catch {
        throw new Error('Could not reach ForgePilot. Check the connection and try again.');
      }
      const payload = (await response.json().catch(() => null)) as {
        project?: BuildProject;
        error?: string;
      } | null;
      if (!response.ok) {
        throw new Error(
          payload?.error || `The repository import failed (HTTP ${response.status}).`
        );
      }
      const project = payload?.project;
      if (
        !project ||
        !Array.isArray(project.files) ||
        !Array.isArray(project.tasks) ||
        !Array.isArray(project.checks)
      ) {
        throw new Error('The import service returned an unexpected response. Try again.');
      }
      imported = project;
    } catch (error) {
      setBuildError(
        error instanceof Error && error.message
          ? error.message
          : 'The repository could not be imported. Try again.'
      );
    } finally {
      isCreatingProjectRef.current = false;
      setIsCreatingProject(false);
    }
    if (!imported) return;

    const next = [imported, ...projectsRef.current.filter((p) => p.id !== imported.id)];
    projectsRef.current = next;
    setProjects(next);
    setActiveProjectId(imported.id);
    setSaveStatus('saved');
    handleNavigate('workspace');
  };

  const handleRunBuildFromWorkspace = async (params: {
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    feedback?: string;
  }): Promise<{ ok: boolean; error?: string; checkpointVersion?: number }> => {
    if (!activeProject) return { ok: false, error: 'Select a project before starting a build.' };
    const prompt = params.prompt.trim();
    if (prompt.length < 12) {
      const error = 'Please provide a clear architectural prompt (at least 12 characters).';
      setBuildError(error);
      return { ok: false, error };
    }
    if (prompt.length > BUILD_PROMPT_MAX_CHARS) {
      const error = `Please keep the prompt to ${BUILD_PROMPT_MAX_CHARS.toLocaleString()} characters or fewer.`;
      setBuildError(error);
      return { ok: false, error };
    }
    setBuildError(null);
    if (timerRef.current) clearInterval(timerRef.current);
    const runToken = buildRunTokenRef.current + 1;
    buildRunTokenRef.current = runToken;
    setIsRunningBuild(true);
    setLiveElapsedSeconds(1);

    let tick = 1;
    timerRef.current = setInterval(() => {
      tick += 1;
      setLiveElapsedSeconds(tick);
    }, 1000);

    const projectId = activeProject.id;
    let rebuilt: BuildProject;
    let serverImproved: boolean | undefined;
    try {
      const result = await buildProjectOnServer({
        id: projectId,
        name: activeProject.name,
        prompt,
        feedback: params.feedback,
        projectType: params.projectType,
        profile: params.profile,
        concurrencyLimit,
      });
      rebuilt = result.project;
      serverImproved = result.improved;
    } catch (error) {
      if (buildRunTokenRef.current !== runToken) {
        return { ok: false, error: 'The build was cancelled or replaced.' };
      }
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      setIsRunningBuild(false);
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'The build failed. Try again.';
      setBuildError(message);
      return { ok: false, error: message };
    }

    if (buildRunTokenRef.current !== runToken) {
      return { ok: false, error: 'The build was cancelled or replaced.' };
    }
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setIsRunningBuild(false);

    // A project may have been created while this build ran; update only the
    // built project so that new one is not dropped. An improvement that
    // changed no files keeps the checkpoint number instead of saving an empty
    // new checkpoint.
    let checkpointVersion = activeProject.checkpointVersion;
    commitProjects((current) =>
      current.map((p) => {
        if (p.id !== projectId) return p;
        checkpointVersion =
          serverImproved === false ? p.checkpointVersion : p.checkpointVersion + 1;
        return { ...rebuilt, checkpointVersion };
      })
    );
    return { ok: true, checkpointVersion };
  };

  const handleFixGithubFeedback = async (feedback: string) => {
    if (!activeProject) return { ok: false, error: 'Select a project before starting a build.' };
    if (isRunningBuild) {
      return { ok: false, error: 'A build is already running. Wait for it to finish.' };
    }
    return handleRunBuildFromWorkspace({
      prompt: activeProject.prompt,
      projectType: activeProject.projectType,
      profile: activeProject.profile,
      feedback,
    });
  };

  const handleCancelBuild = () => {
    if (!activeProject) return;
    // A newer token makes any in-flight server build drop its result.
    buildRunTokenRef.current += 1;
    if (timerRef.current) clearInterval(timerRef.current);
    setIsRunningBuild(false);
    const projectId = activeProject.id;
    commitProjects((current) =>
      current.map((p) =>
        p.id === projectId
          ? {
              ...p,
              status: 'cancelled',
              logs: [
                ...p.logs,
                {
                  id: `log-cancel-${Date.now()}`,
                  timestamp: new Date().toISOString(),
                  level: 'warn',
                  message:
                    'Build cancelled by operator; previous verified checkpoint preserved.',
                },
              ],
            }
          : p
      )
    );
  };

  const handleRetryBuild = () => {
    if (!activeProject) return;
    void handleRunBuildFromWorkspace({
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
    const safeTimeoutMs = clampAgentTimeoutMs(timeoutMs);
    const nextAgents = agents.map((a) =>
      a.id === agentId
        ? { ...a, systemPrompt: newPrompt, timeoutMs: safeTimeoutMs }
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

  const runServerAgentTask = async (payload: {
    mode: 'targeted' | 'auto';
    agentId?: AgentId;
    directive?: string;
    agentPrompt?: string;
    jobDescription?: string;
  }): Promise<{ ok: boolean; notice?: string; error?: string }> => {
    const latestProject = activeProject
      ? projectsRef.current.find((project) => project.id === activeProject.id)
      : undefined;
    if (!latestProject) {
      return { ok: false, error: 'Create or open a project before running an agent task.' };
    }
    try {
      const response = await fetch('/api/agents/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          project: latestProject,
          agentTimeouts: Object.fromEntries(
            agents.map((agent) => [agent.id, clampAgentTimeoutMs(agent.timeoutMs)])
          ),
          agentModels: Object.fromEntries(
            agents.map((agent) => [agent.id, agent.assignedModel])
          ),
          agentPrompts: Object.fromEntries(
            agents.map((agent) => [agent.id, agent.systemPrompt])
          ),
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | {
            project?: BuildProject;
            error?: { message?: string };
            execution?: {
              agentId: AgentId;
              model: string;
              latencyMs: number;
              promptTokens?: number;
              completionTokens?: number;
              totalTokens: number;
              changedPaths: string[];
            };
            executions?: Array<{
              agentId: AgentId;
              model: string;
              latencyMs: number;
              promptTokens?: number;
              completionTokens?: number;
              totalTokens: number;
              changedPaths: string[];
            }>;
          }
        | null;

      // Even a failed run can return the project with its failed task record.
      // Save it, so the failure reason and token counts stay on the task card.
      if (data?.project) {
        const updatedProject = data.project;
        commitProjects((current) =>
          current.map((project) =>
            project.id === updatedProject.id ? updatedProject : project
          )
        );
      }

      if (!response.ok || !data?.project) {
        return {
          ok: false,
          error:
            data?.error?.message ??
            `Agent execution failed with HTTP ${response.status}. No project changes were applied.`,
        };
      }

      if (data.execution) {
        const execution = data.execution;
        return {
          ok: true,
          notice: `${execution.agentId} completed with ${execution.model} (${(
            execution.latencyMs / 1000
          ).toFixed(1)}s, ${execution.totalTokens} tokens: ${execution.promptTokens ?? 0} prompt + ${
            execution.completionTokens ?? 0
          } completion, ${execution.changedPaths.length} file(s) updated).`,
        };
      }

      const executions = data.executions ?? [];
      return {
        ok: true,
        notice: `Auto Router ran ${executions
          .map((execution) => execution.agentId)
          .join(', ')} in parallel up to the project concurrency limit with ${
          executions[0]?.model ?? 'the configured model'
        } (${executions.reduce(
          (sum, execution) => sum + execution.changedPaths.length,
          0
        )} file(s) updated).`,
      };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? `Could not reach /api/agents/execute: ${error.message}`
            : 'Could not reach /api/agents/execute.',
      };
    }
  };

  // Re-runs the in-process checks with measured timing and asks for a real
  // sandbox run. The route writes the project on the server, so this replaces
  // the local copy without a second state save.
  const measureProjectOnServer = async (
    projectId: string
  ): Promise<{ ok: boolean; notice?: string; error?: string }> => {
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/measure`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }
      );
      const data = (await response.json().catch(() => null)) as
        | {
            project?: BuildProject;
            notice?: string;
            error?: string | { message?: string };
          }
        | null;
      if (data?.project && data.project.id === projectId) {
        const updatedProject = data.project;
        const nextProjects = projectsRef.current.map((project) =>
          project.id === updatedProject.id ? updatedProject : project
        );
        projectsRef.current = nextProjects;
        setProjects(nextProjects);
        setSaveStatus('saved');
      }
      if (!response.ok || !data?.project) {
        return {
          ok: false,
          error:
            (typeof data?.error === 'string'
              ? data.error
              : data?.error?.message) ??
            `Could not measure this build (HTTP ${response.status}).`,
        };
      }
      return { ok: true, notice: data.notice };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? `Could not reach the measure endpoint: ${error.message}`
            : 'Could not reach the measure endpoint.',
      };
    }
  };

  const handleRestoreCheckpoint = async (
    projectId: string,
    checkpointVersion: number
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/checkpoints`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checkpointVersion }),
        }
      );
      const data = (await response.json().catch(() => null)) as
        | { project?: BuildProject; error?: string }
        | null;
      if (!response.ok || !data?.project) {
        return {
          ok: false,
          error:
            typeof data?.error === 'string'
              ? data.error
              : `Could not restore checkpoint (HTTP ${response.status}).`,
        };
      }
      const restored = data.project;
      const nextProjects = projectsRef.current.map((project) =>
        project.id === restored.id ? restored : project
      );
      projectsRef.current = nextProjects;
      setProjects(nextProjects);
      setSaveStatus('saved');
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error
            ? `Could not reach the checkpoint service: ${error.message}`
            : 'Could not reach the checkpoint service.',
      };
    }
  };

  const handleRunTargetedAgentTask = (
    agent: AgentDefinition,
    customDirective?: string
  ) =>
    runServerAgentTask({
      mode: 'targeted',
      agentId: agent.id,
      directive: customDirective,
      agentPrompt: agent.systemPrompt,
    });

  const handleDispatchAutoRoutedTeam = (
    _decision: AutoRouterDecision,
    jobDescription: string
  ) =>
    runServerAgentTask({
      mode: 'auto',
      jobDescription,
    });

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

    const updatedProject: BuildProject = {
      ...activeProject,
      files: patchRes.updatedFiles,
      checks: reVerifiedChecks,
      // The files changed, so the old sandbox result no longer fits them.
      sandboxVerification: undefined,
      status: deriveBuildStatusFromChecks(reVerifiedChecks),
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
      sandboxVerification: undefined,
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

  const handleRunAutoRepair = async (): Promise<{
    ok: boolean;
    notice?: string;
    error?: string;
  }> => {
    const currentProject = activeProject
      ? projectsRef.current.find((project) => project.id === activeProject.id) ??
        activeProject
      : undefined;
    if (!currentProject) {
      return { ok: false, error: 'Create or open a project before repairing checks.' };
    }
    const failedChecks = currentProject.checks.filter(
      (check) => check.status === 'failed'
    );
    if (failedChecks.length === 0) {
      return { ok: true, notice: 'No failed checks to repair.' };
    }
    if (currentProject.repairs.length >= PLATFORM_CONFIG.maxRepairAttempts) {
      return {
        ok: false,
        error: `Repair limit reached (${PLATFORM_CONFIG.maxRepairAttempts} attempts). Inspect the failed checks and edit the files manually.`,
      };
    }

    const repairOutcome = executeAutomaticRepair(
      currentProject.files,
      currentProject.checks,
      currentProject.repairs,
      PLATFORM_CONFIG.maxRepairAttempts
    );

    if (repairOutcome.appliedCount > 0) {
      const derivedStatus = deriveBuildStatusFromChecks(repairOutcome.updatedChecks);
      const repairedAnyCheck = repairOutcome.updatedChecks.some(
        (check) => check.status === 'repaired'
      );
      const updatedProject: BuildProject = {
        ...currentProject,
        status:
          derivedStatus === 'failed'
            ? 'failed'
            : derivedStatus === 'running'
              ? 'running'
              : repairedAnyCheck
                ? 'repaired'
                : 'completed',
        files: repairOutcome.repairedFiles,
        checks: repairOutcome.updatedChecks,
        // The repair patched files, so the old sandbox result no longer fits them.
        sandboxVerification: undefined,
        repairs: repairOutcome.newRepairs,
        checkpointVersion: currentProject.checkpointVersion + 1,
        logs: [
          ...currentProject.logs,
          {
            id: `log-rep-${Date.now()}`,
            timestamp: new Date().toISOString(),
            level: repairOutcome.allResolved ? 'success' : 'warn',
            agentId: 'review-repair-agent',
            message: repairOutcome.allResolved
              ? `Local controlled-fault repair patched ${repairOutcome.appliedCount} file(s); every check that ran passes. No model call was made.`
              : `Local controlled-fault repair patched ${repairOutcome.appliedCount} file(s); some checks still fail and need manual or model-backed repair.`,
          },
        ],
      };

      const nextProjects = projectsRef.current.map((project) =>
        project.id === updatedProject.id ? updatedProject : project
      );
      projectsRef.current = nextProjects;
      setProjects(nextProjects);
      persistPlatformState({ projects: nextProjects });
      return repairOutcome.allResolved
        ? {
            ok: true,
            notice: `Local controlled-fault repair patched ${repairOutcome.appliedCount} file(s). Every check that ran passes.`,
          }
        : {
            ok: false,
            error: `Local controlled-fault repair patched ${repairOutcome.appliedCount} file(s), but some checks still fail.`,
          };
    }

    // No controlled demo fault matched. Ask the real Review & Repair agent
    // model, using its saved model, system prompt and timeout settings.
    const repairDirective = [
      'Repair the failing verification checks in this build and return the corrected files in the JSON response.',
      'Failed checks:',
      ...failedChecks.map(
        (check) =>
          `- ${check.name}: ${(check.diagnostics || check.details || '')
            .replace(/\s+/g, ' ')
            .trim()}`
      ),
    ]
      .join('\n')
      .slice(0, 3000);
    const outcome = await runServerAgentTask({
      mode: 'targeted',
      agentId: 'review-repair-agent',
      directive: repairDirective,
    });
    if (!outcome.ok) {
      return {
        ok: false,
        error: outcome.error ?? 'The Review & Repair agent could not repair this build.',
      };
    }
    return {
      ok: true,
      notice: outcome.notice ?? 'Review & Repair agent finished.',
    };
  };

  const handleReRunChecks = () => {
    if (!activeProject) return;
    const freshChecks = runVerificationPipeline(
      activeProject.files,
      false,
      activeProject.sandboxVerification
    );
    const updatedProject: BuildProject = {
      ...activeProject,
      checks: freshChecks,
      status: deriveBuildStatusFromChecks(freshChecks),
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
    target?: 'platform' | 'composio';
    cloudflareAccountId?: string;
  }): Promise<{ deployed: boolean; message: string }> => {
    if (!activeProject) {
      return { deployed: false, message: 'Select a build before deploying.' };
    }
    try {
      const res = await fetch('/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The route reads only the id; posted checks are never trusted.
        body: JSON.stringify({
          project: { id: activeProject.id },
          provider: params.provider,
          userAuthorized: params.userAuthorized,
          gitRepoUrl: params.gitRepoUrl,
          target: params.target,
          cloudflareAccountId: params.cloudflareAccountId,
        }),
      });
      const data = await res.json();
      // The server writes and audits the deployment record itself, so this tab
      // reloads the ledger instead of saving a copy back over it.
      handleRetryLoad();
      return {
        deployed: Boolean(data.deployed),
        message:
          data.message ||
          data.error ||
          'Production deployment request evaluated.',
      };
    } catch {
      // A failed request proves nothing about the token, so no record is
      // invented here: reload whatever the server has.
      handleRetryLoad();
      return {
        deployed: false,
        message:
          'The deployment request did not reach the server, so nothing was recorded. Retry once the connection is back.',
      };
    }
  };

  const handleFoundingProjectClaimed = (builtProject: BuildProject) => {
    const next = [
      builtProject,
      ...projectsRef.current.filter((project) => project.id !== builtProject.id),
    ];
    projectsRef.current = next;
    setProjects(next);
    setActiveProjectId(builtProject.id);
    setSaveStatus('saved');
    handleNavigate('workspace');
  };

  const handleOpenFoundingProject = (projectId: string) => {
    const found = projectsRef.current.find((project) => project.id === projectId);
    if (!found) return;
    setActiveProjectId(found.id);
    setBuildError(null);
    handleNavigate('workspace');
  };

  const foundingHundredView = (
    <FoundingHundredView
      role={authUser?.role}
      projectIds={projects.map((project) => project.id)}
      onOpenProject={handleOpenFoundingProject}
      onProjectClaimed={handleFoundingProjectClaimed}
    />
  );

  if (!authChecked) {
    return (
      <main className="min-h-screen bg-canvas p-6">
        <DashboardSkeleton />
      </main>
    );
  }

  if (!authUser || resetToken || verifyToken) {
    return (
      <AuthScreen
        onSignedIn={(user) => {
          setAccountDeletedNotice(false);
          setAuthUser(user);
          setAuthChecked(true);
          setActiveTab((current) =>
            current === 'admin' && !user.isAdmin ? 'dashboard' : current
          );
          setStateLoaded(false);
        }}
        initialMode={
          verifyToken
            ? 'verify'
            : resetToken
              ? 'reset'
              : verifiedDone || resetDone || accountDeletedNotice || signInRequested
                ? 'signin'
                : 'signup'
        }
        resetToken={resetToken}
        verifyToken={verifyToken}
        inviteToken={pendingInviteToken}
        turnstileSiteKey={turnstileSiteKey}
        initialNotice={
          verifiedDone && !verifyToken
            ? 'Email verified. Sign in with your password.'
            : resetDone && !resetToken
              ? 'Password updated. Sign in with your new password.'
              : accountDeletedNotice
                ? 'Your account was deleted.'
                : null
        }
      />
    );
  }

  if (pendingInviteToken) {
    return (
      <InviteAcceptView
        token={pendingInviteToken}
        user={authUser}
        onAccepted={(user) => {
          window.history.replaceState({}, '', '/?tab=account');
          setPendingInviteToken('');
          setActiveTab('account');
          handleUserChanged(user);
        }}
        onDismiss={() => {
          window.history.replaceState({}, '', '/?tab=account');
          setPendingInviteToken('');
        }}
        onSignOut={handleSignOut}
      />
    );
  }

  if (!stateLoaded) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={handleNavigate}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
        isAdmin={authUser?.isAdmin === true}
      >
        <DashboardSkeleton />
      </PlatformShell>
    );
  }

  if (loadError) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={handleNavigate}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
        isAdmin={authUser?.isAdmin === true}
      >
        <LoadErrorState
          message={loadError}
          onRetry={handleRetryLoad}
          retrying={saveStatus === 'connecting'}
        />
      </PlatformShell>
    );
  }

  if (
    !activeProject &&
    (activeTab === 'dmarc' || activeTab === 'account' || (activeTab === 'admin' && authUser?.isAdmin === true))
  ) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={handleNavigate}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
        isAdmin={authUser?.isAdmin === true}
      >
        {activeTab === 'dmarc' ? (
          <DmarcReportsView />
        ) : activeTab === 'admin' ? (
          <AdminDashboardView />
        ) : (
          <AccountSettingsView
            projects={projects}
            agents={agents}
            onUserChanged={handleUserChanged}
            account={
              authUser
                ? {
                    email: authUser.email,
                    workspaceName: authUser.workspaceName,
                    role: authUser.role,
                    workspaceId: authUser.workspaceId,
                  }
                : undefined
            }
          />
        )}
      </PlatformShell>
    );
  }

  if (!activeProject) {
    return (
      <PlatformShell
        activeTab={activeTab}
        onNavigate={handleNavigate}
        activeProject={undefined}
        agentCount={0}
        saveStatus={saveStatus}
        onRetrySave={handleRetrySave}
        account={account}
        isAdmin={authUser?.isAdmin === true}
      >
        {emptyWorkspaceContent(activeTab) === 'new-project' ? (
          <NewProjectView
            agents={agents}
            defaultConcurrency={concurrencyLimit}
            isCreatingProject={isCreatingProject}
            buildError={buildError}
            onDismissBuildError={() => setBuildError(null)}
            onCreateProject={handleCreateProject}
            onImportRepository={handleImportRepository}
            onOpenIntegrations={() => handleNavigate('integrations')}
          />
        ) : emptyWorkspaceContent(activeTab) === 'integrations' ? (
          <IntegrationsView
            role={authUser?.role}
            onFixGithubFeedback={handleFixGithubFeedback}
          />
        ) : emptyWorkspaceContent(activeTab) === 'analytics' ? (
          <AnalyticsView
            projects={projects}
            onSelectProject={handleSelectProject}
            onMeasureProject={measureProjectOnServer}
          />
        ) : emptyWorkspaceContent(activeTab) === 'admin' && authUser?.isAdmin === true ? (
          <AdminDashboardView />
        ) : emptyWorkspaceContent(activeTab) === 'founding-100' ? (
          foundingHundredView
        ) : activeTab === 'deployment' ? (
          <div className="space-y-6">
            <CloudflareConnectNoticeBanner />
            <EmptyWorkspaceState onCreate={() => handleNavigate('new-project')} />
          </div>
        ) : (
          <EmptyWorkspaceState onCreate={() => handleNavigate('new-project')} />
        )}
      </PlatformShell>
    );
  }

  const activeContent = (
    <div className="min-w-0">
      <div>
        <main>
          {activeTab !== 'new-project' && activeTab !== 'workspace' && buildError && (
            <div
              role="alert"
              className="mb-4 flex items-start justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft p-4"
            >
              <p className="text-xs font-medium leading-relaxed text-danger">{buildError}</p>
              <button
                type="button"
                onClick={() => setBuildError(null)}
                className="shrink-0 text-xs font-medium text-danger underline"
              >
                Dismiss
              </button>
            </div>
          )}
          {activeTab === 'analytics' && (
            <AnalyticsView
              projects={projects}
              onSelectProject={handleSelectProject}
              onMeasureProject={measureProjectOnServer}
            />
          )}

          {activeTab === 'integrations' && (
            <IntegrationsView
              project={activeProject}
              role={authUser?.role}
              onFixGithubFeedback={handleFixGithubFeedback}
            />
          )}

          {activeTab === 'dashboard' && (
            <DashboardView
              projects={projects}
              activeProject={activeProject}
              agents={agents}
              benchmarkRuns={benchmarkRuns}
              onSelectProject={handleSelectProject}
              onNavigate={handleNavigate}
              onMeasureProject={measureProjectOnServer}
              onRunBenchmarks={() =>
                setBenchmarkRuns(runFastBuildBenchmarkSuite(agents, projects))
              }
              onUpdateProjectsBatch={(updatedProjects) => {
                setProjects(updatedProjects);
                persistPlatformState({ projects: updatedProjects });
              }}
            />
          )}

          {activeTab === 'founding-100' && foundingHundredView}

          {activeTab === 'software-factory' && (
            <SoftwareFactoryView
              projects={projects}
              activeProject={activeProject}
              agents={agents}
              concurrencyLimit={concurrencyLimit}
              onCreateProjectFromFactory={(params) =>
                startNewBuild(params, {
                  openWorkspace: params.navigateToWorkspace,
                })
              }
              onAdoptSelfDirectedProject={(builtProject, navigateToWorkspace) => {
                const nextProjects = [
                  builtProject,
                  ...projects.filter((p) => p.id !== builtProject.id),
                ];
                setProjects(nextProjects);
                setActiveProjectId(builtProject.id);
                persistPlatformState({ projects: nextProjects });
                if (navigateToWorkspace) {
                  handleNavigate('workspace');
                }
              }}
              onRunTargetedAgentTask={handleRunTargetedAgentTask}
              onNavigate={handleNavigate}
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
                  handleNavigate(navigateTo);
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
              onNavigate={handleNavigate}
            />
          )}

          {activeTab === 'new-project' && (
            <NewProjectView
              agents={agents}
              defaultConcurrency={concurrencyLimit}
              isCreatingProject={isCreatingProject}
              buildError={buildError}
              onDismissBuildError={() => setBuildError(null)}
              onCreateProject={handleCreateProject}
              onImportRepository={handleImportRepository}
              onOpenIntegrations={() => handleNavigate('integrations')}
            />
          )}

          {activeTab === 'workspace' && (
            <BuildWorkspaceView
              project={activeProject}
              agents={agents}
              isRunningBuild={isRunningBuild}
              liveElapsedSeconds={liveElapsedSeconds}
              buildError={buildError}
              onDismissBuildError={() => setBuildError(null)}
              onRunBuildFromWorkspace={handleRunBuildFromWorkspace}
              onCancelBuild={handleCancelBuild}
              onRetryBuild={handleRetryBuild}
              onMeasureProject={measureProjectOnServer}
              onNavigate={handleNavigate}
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
                // Auto Router reads the active project's concurrency limit, so
                // the saved slot value from this page must reach that project.
                const nextProjects = projectsRef.current.map((project) =>
                  project.id === activeProject?.id && project.concurrencyLimit !== slots
                    ? { ...project, concurrencyLimit: slots }
                    : project
                );
                projectsRef.current = nextProjects;
                setProjects(nextProjects);
                persistPlatformState({ concurrencyLimit: slots, projects: nextProjects });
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
              role={authUser?.role}
              onRestoreCheckpoint={handleRestoreCheckpoint}
              onSelectProject={handleSelectProject}
              onUpdateRetention={(days) => {
                if (authUser?.role === 'viewer') return;
                setRetentionDays(days);
                persistPlatformState({ retentionDays: days });
              }}
              onDeleteProject={(id) => {
                if (authUser?.role === 'viewer') return;
                if (projects.length <= 1) return;
                const remaining = projects.filter((p) => p.id !== id);
                setProjects(remaining);
                if (activeProjectId === id) {
                  setActiveProjectId(remaining[0].id);
                }
                persistPlatformState({ projects: remaining, removedProjectIds: [id] });
              }}
              onCreateCheckpoint={(id) => {
                if (authUser?.role === 'viewer') return;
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
              onMeasureProject={measureProjectOnServer}
              sandboxSetup={sandboxSetup}
            />
          )}

          {activeTab === 'deployment' && (
            <DeploymentSettingsView
              project={activeProject}
              role={authUser?.role}
              isAdmin={authUser?.isAdmin === true}
              onFixGithubFeedback={handleFixGithubFeedback}
              onTriggerProductionDeploy={handleTriggerProductionDeploy}
              onReloadProjects={async () => {
                // A rebuild writes on the server, so the panel reads the build
                // back instead of saving a copy of the old note over the repair.
                const response = await fetch('/api/projects', { cache: 'no-store' });
                if (!response.ok) return;
                const data = (await response.json()) as { projects?: BuildProject[] };
                if (!Array.isArray(data.projects)) return;
                projectsRef.current = data.projects;
                setProjects(data.projects);
                setSaveStatus('saved');
              }}
            />
          )}

          {activeTab === 'dmarc' && <DmarcReportsView />}

          {activeTab === 'admin' && authUser?.isAdmin === true && <AdminDashboardView />}

          {activeTab === 'operations' && (
            <OperationsView
              projects={projects}
              agents={agents}
              activeProject={activeProject}
              onNavigate={handleNavigate}
              onCreateTemplate={(template) => {
                void startNewBuild({
                  ...template,
                  profile: 'standard',
                  concurrencyLimit,
                });
              }}
              onRestoreBackup={(restoredProjects) => {
                if (restoredProjects.length === 0) return;
                setProjects(restoredProjects);
                setActiveProjectId(restoredProjects[0].id);
                const restoredIds = new Set(restoredProjects.map((project) => project.id));
                persistPlatformState({
                  projects: restoredProjects,
                  removedProjectIds: projects
                    .filter((project) => !restoredIds.has(project.id))
                    .map((project) => project.id),
                  // A restore explicitly brings back builds deleted since the backup.
                  restoredProjectIds: [...restoredIds],
                });
              }}
            />
          )}

          {activeTab === 'account' && (
            <AccountSettingsView
              projects={projects}
              agents={agents}
              onUserChanged={handleUserChanged}
              account={
                authUser
                  ? {
                      email: authUser.email,
                      workspaceName: authUser.workspaceName,
                      role: authUser.role,
                      workspaceId: authUser.workspaceId,
                    }
                  : undefined
              }
            />
          )}
        </main>
      </div>
    </div>
  );

  return (
    <PlatformShell
      activeTab={activeTab}
      onNavigate={handleNavigate}
      activeProject={activeProject}
      agentCount={activeProject.selectedAgents.length}
      saveStatus={saveStatus}
      onRetrySave={handleRetrySave}
      account={account}
      isAdmin={authUser?.isAdmin === true}
    >
      {activeContent}
    </PlatformShell>
  );
}
