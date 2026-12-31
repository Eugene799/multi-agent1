'use client';

import React, { useState } from 'react';
import {
  BUILD_PROFILES,
  BUILD_PROMPT_MAX_CHARS,
  PROJECT_TYPE_CATALOG,
} from '@/lib/forgepilot/config';
import { measuredTaskDurationMs } from '@/lib/forgepilot/engine';
import type {
  AgentDefinition,
  BuildProfileId,
  BuildProject,
  NavigationTabId,
  ProjectType,
} from '@/lib/forgepilot/types';
import { DagForceDirectedGraph } from './DagForceDirectedGraph';
import { InteractiveProjectPreview } from './InteractiveProjectPreview';
import {
  Clock,
  Play,
  RotateCcw,
  Square,
} from 'lucide-react';

interface BuildWorkspaceViewProps {
  project: BuildProject;
  agents: AgentDefinition[];
  isRunningBuild: boolean;
  liveElapsedSeconds: number;
  buildError?: string | null;
  onDismissBuildError?: () => void;
  onRunBuildFromWorkspace: (params: {
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
  }) => void;
  onCancelBuild: () => void;
  onRetryBuild: () => void;
  onMeasureProject?: (
    projectId: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string }>;
  onNavigate: (tab: NavigationTabId) => void;
}

export function BuildWorkspaceView({
  project,
  agents,
  isRunningBuild,
  liveElapsedSeconds,
  buildError = null,
  onDismissBuildError,
  onRunBuildFromWorkspace,
  onCancelBuild,
  onRetryBuild,
  onMeasureProject,
  onNavigate,
}: BuildWorkspaceViewProps) {
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [measureNotice, setMeasureNotice] = useState<string | null>(null);
  const [promptDraft, setPromptDraft] = useState(project.prompt);
  const [selectedType, setSelectedType] = useState<ProjectType>(
    project.projectType
  );
  const [selectedProfile, setSelectedProfile] = useState<BuildProfileId>(
    project.profile
  );
  const [activeBottomPane, setActiveBottomPane] = useState<
    'dag' | 'preview' | 'logs'
  >('dag');
  const [prevProjectId, setPrevProjectId] = useState(project.id);

  if (prevProjectId !== project.id) {
    setPrevProjectId(project.id);
    setPromptDraft(project.prompt);
    setSelectedType(project.projectType);
    setSelectedProfile(project.profile);
  }

  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const waves = [1, 2, 3, 4, 5].map((w) => ({
    waveNumber: w,
    waveLabel:
      w === 1
        ? 'Wave 1 · Product & Domain Planning'
        : w === 2
          ? 'Wave 2 · System Architecture & Design Tokens'
          : w === 3
            ? 'Wave 3 · Code & Schema Tasks'
            : w === 4
              ? 'Wave 4 · Testing, Security & Packaging Tasks'
              : 'Wave 5 · Review & Repair Tasks',
    tasks: project.tasks.filter((t) => t.wave === w),
  }));

  const displayedSeconds: number | null = isRunningBuild
    ? liveElapsedSeconds
    : project.elapsedSeconds;

  const handleMeasure = async () => {
    if (!onMeasureProject || isMeasuring) return;
    setIsMeasuring(true);
    const result = await onMeasureProject(project.id);
    setMeasureNotice(
      result.ok
        ? result.notice ?? 'Checks measured.'
        : result.error ?? 'Could not measure this build.'
    );
    setIsMeasuring(false);
  };

  return (
    <div className="space-y-6">
      {/* Top Workspace Header & Live 180s Timer Bar */}
      <div className="surface p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs text-muted">
            <span>Active Workspace</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">{project.id}</span>
            <span aria-hidden="true">·</span>
            <span>Checkpoint v{project.checkpointVersion}</span>
          </div>
          <h1 className="text-xl font-bold text-text mt-1">
            {project.name}
          </h1>
          {project.importedFromGithub && (
            <p className="mt-1 text-xs text-muted">
              Imported from{' '}
              <a
                href={project.importedFromGithub.htmlUrl}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-blue-700 hover:underline"
              >
                {project.importedFromGithub.owner}/{project.importedFromGithub.name}
              </a>{' '}
              at {project.importedFromGithub.defaultBranch}. Describe an improvement below; files
              you do not change stay as they are.
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Elapsed Build Timer */}
          <div className="px-3.5 py-2 rounded-lg bg-surface-2 border border-line text-xs font-mono tabular-nums flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 text-muted" />
            <span>
              {displayedSeconds === null ? (
                <>Elapsed: <strong className="text-text">not measured</strong></>
              ) : (
                <>
                  Elapsed: <strong className="text-text">{displayedSeconds}s</strong> /{' '}
                  {project.targetSeconds}s target
                </>
              )}
            </span>
            {displayedSeconds !== null && (
              <>
                <span className="text-subtle">|</span>
                <span
                  className={
                    displayedSeconds <= project.targetSeconds
                      ? 'text-emerald-700 font-semibold'
                      : 'text-amber-700 font-semibold'
                  }
                >
                  {isRunningBuild
                    ? 'Build running...'
                    : displayedSeconds <= project.targetSeconds
                      ? `Within ${project.targetSeconds}s target`
                      : `Over ${project.targetSeconds}s target`}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={onRetryBuild}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-text bg-surface border border-line-strong rounded-lg hover:bg-surface-2 transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Retry Build
          </button>

          {onMeasureProject && (
            <button
              type="button"
              disabled={isMeasuring}
              onClick={() => void handleMeasure()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-text bg-surface border border-line-strong rounded-lg hover:bg-surface-2 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {isMeasuring ? 'Measuring…' : 'Measure checks'}
            </button>
          )}

          {isRunningBuild && (
            <button
              type="button"
              onClick={onCancelBuild}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 transition-colors whitespace-nowrap shrink-0"
            >
              <Square className="w-3.5 h-3.5" />
              Cancel Build
            </button>
          )}
        </div>
      </div>

      {project.importWarnings && project.importWarnings.length > 0 && (
        <div
          role="status"
          className="space-y-1 rounded-card border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-950"
        >
          {project.importWarnings.map((warning, index) => (
            <p key={index}>{warning}</p>
          ))}
        </div>
      )}

      {measureNotice && (
        <div
          role="status"
          data-testid="measure-notice"
          className="rounded-card border border-accent/25 bg-accent-soft p-4 text-xs leading-relaxed text-text"
        >
          {measureNotice}
        </div>
      )}

      {project.storedDataWarnings && project.storedDataWarnings.length > 0 && (
        <div
          role="status"
          data-testid="stored-data-warnings"
          className="space-y-1 rounded-card border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-950"
        >
          <p className="font-semibold">Stored record repairs and flags</p>
          {project.storedDataWarnings.map((warning, index) => (
            <p key={index}>{warning}</p>
          ))}
        </div>
      )}

      {buildError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft p-4"
        >
          <p className="text-xs font-medium leading-relaxed text-danger">{buildError}</p>
          <button
            type="button"
            onClick={() => onDismissBuildError?.()}
            className="shrink-0 text-xs font-medium text-danger underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Prompt Editor, Project Type, Profile & Model Summary Controls */}
      <div className="surface p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label
              htmlFor="ws-project-type"
              className="block text-xs font-semibold text-text mb-1"
            >
              Project Type
            </label>
            <select
              id="ws-project-type"
              value={selectedType}
              onChange={(e) => setSelectedType(e.target.value as ProjectType)}
              className="w-full rounded-lg border border-line-strong px-3 py-2 text-xs text-text bg-surface"
            >
              {(Object.keys(PROJECT_TYPE_CATALOG) as ProjectType[]).map((k) => (
                <option key={k} value={k}>
                  {PROJECT_TYPE_CATALOG[k].label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="ws-build-profile"
              className="block text-xs font-semibold text-text mb-1"
            >
              Build Speed Profile
            </label>
            <select
              id="ws-build-profile"
              value={selectedProfile}
              onChange={(e) =>
                setSelectedProfile(e.target.value as BuildProfileId)
              }
              className="w-full rounded-lg border border-line-strong px-3 py-2 text-xs text-text bg-surface"
            >
              {(Object.keys(BUILD_PROFILES) as BuildProfileId[]).map((k) => (
                <option key={k} value={k}>
                  {BUILD_PROFILES[k].name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <span className="block text-xs font-semibold text-text mb-1">
              Saved model &amp; slot settings
            </span>
            <div className="flex items-center justify-between rounded-lg border border-line bg-surface-2 px-3 py-2 text-xs">
              <span className="font-mono text-text truncate">
                {project.selectedAgents.length} planned agents · {project.concurrencyLimit} Auto Router slots
              </span>
              <button
                type="button"
                onClick={() => onNavigate('models')}
                className="text-blue-700 font-medium hover:underline ml-2 whitespace-nowrap shrink-0"
              >
                Configure Models
              </button>
            </div>
            <p className="mt-1 text-[11px] text-muted">
              Auto Router runs routed agents in parallel up to {project.concurrencyLimit} saved slots. A build makes one generation call; the saved Software Architect model and system prompt lead generation.
            </p>
          </div>
        </div>

        <div>
          <label
            htmlFor="ws-prompt-input"
            className="block text-xs font-semibold text-text mb-1"
          >
            Prompt Editor (Improvement Instruction)
          </label>
          <div className="flex flex-col sm:flex-row gap-3">
            <textarea
              id="ws-prompt-input"
              rows={2}
              value={promptDraft}
              onChange={(e) => {
                setPromptDraft(e.target.value);
                onDismissBuildError?.();
              }}
              maxLength={BUILD_PROMPT_MAX_CHARS}
              className="flex-1 rounded-lg border border-line-strong p-3 text-sm text-text focus:border-blue-600 focus:outline-none"
            />
            <button
              type="button"
              disabled={isRunningBuild}
              onClick={() =>
                onRunBuildFromWorkspace({
                  prompt: promptDraft,
                  projectType: selectedType,
                  profile: selectedProfile,
                })
              }
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              {isRunningBuild
                ? 'Running Build...'
                : 'Execute Incremental Build'}
            </button>
          </div>
          <p className="mt-1 text-[11px] text-muted">
            ForgePilot patches only the files the model changes. Other files in this project stay
            unchanged. Improvements use the saved Review &amp; Repair agent model and system prompt;
            new builds use the saved Software Architect model and system prompt. Targeted agent tasks
            use each agent&apos;s saved model and prompt. Auto Router runs routed agents in parallel up
            to the saved concurrency limit. Planned tasks stay a plan until an agent task runs.
          </p>
        </div>
      </div>

      {project.timings && (
        <div className="surface p-4" data-testid="build-timings">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xs font-semibold text-text">Measured server build timing</h2>
            <span className="font-mono text-[11px] text-muted tabular-nums">
              total {project.timings.durationMs} ms
            </span>
          </div>
          <ul className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-4">
            {project.timings.steps.map((step) => (
              <li
                key={step.id}
                className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[11px]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-text">{step.label}</span>
                  <span className="font-mono tabular-nums text-muted">{step.durationMs} ms</span>
                </div>
                <div className="mt-0.5 text-muted">
                  {step.outcome}
                  {step.detail ? ` · ${step.detail}` : ''}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Workspace Mode Switcher: Task Dependency DAG | Live Application Preview | Build Logs */}
      <div className="surface p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-line">
          <div className="flex w-full flex-wrap items-center gap-1 p-1 bg-surface-2 rounded-lg sm:w-auto">
            <button
              type="button"
              onClick={() => setActiveBottomPane('dag')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeBottomPane === 'dag'
                  ? 'bg-surface text-text shadow-xs'
                  : 'text-muted hover:text-text'
              }`}
            >
              Task Dependency Graph ({project.tasks.length} Tasks)
            </button>
            <button
              type="button"
              onClick={() => setActiveBottomPane('preview')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeBottomPane === 'preview'
                  ? 'bg-surface text-text shadow-xs'
                  : 'text-muted hover:text-text'
              }`}
            >
              Interactive Application Preview
            </button>
            <button
              type="button"
              onClick={() => setActiveBottomPane('logs')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeBottomPane === 'logs'
                  ? 'bg-surface text-text shadow-xs'
                  : 'text-muted hover:text-text'
              }`}
            >
              Build & Agent Logs ({project.logs.length})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <button
              type="button"
              onClick={() => onNavigate('files')}
              className="text-blue-700 font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Inspect {project.files.length} Generated Files →
            </button>
            <button
              type="button"
              onClick={() => onNavigate('tests')}
              className="text-text font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Verification Checks (
              {project.checks.filter((c) => c.status === 'passed' || c.status === 'repaired').length}/
              {project.checks.filter((c) => c.status !== 'not-run').length}) →
            </button>
          </div>
        </div>

        {/* Pane 1: D3 Force-Directed Task Dependency Graph + 5-Wave Breakdown */}
        {activeBottomPane === 'dag' && (
          <div className="mt-5 space-y-6">
            <DagForceDirectedGraph
              tasks={project.tasks}
              agents={agents}
              isRunningBuild={isRunningBuild}
              onNavigate={onNavigate}
            />

            <div className="space-y-4 pt-2 border-t border-line">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-text">
                  5-Wave Task Schedule
                </h2>
                <span className="text-xs font-mono text-muted tabular-nums">
                  {project.tasks.length} tasks across up to 5 waves (planned and real runs)
                </span>
              </div>
              {waves.map((wave) => {
                if (wave.tasks.length === 0) return null;
                return (
                  <div
                    key={wave.waveNumber}
                    className="border border-line rounded-lg p-4"
                  >
                  <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                    <span className="text-xs font-semibold text-text">
                      {wave.waveLabel}
                    </span>
                    <span className="text-xs font-mono text-muted tabular-nums">
                      {wave.tasks.length} planned task(s) in wave
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 mt-3">
                    {wave.tasks.map((task) => {
                      const agent = agentMap.get(task.agentId);
                      return (
                        <div
                          key={task.id}
                          className="p-3.5 rounded-lg border border-line bg-surface-2/60 flex flex-col justify-between"
                        >
                          <div>
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-semibold text-text">
                                {agent?.name || task.agentId}
                              </span>
                              <span
                                className={`font-mono tabular-nums ${
                                  task.status === 'completed'
                                    ? 'text-emerald-700 font-medium'
                                    : task.status === 'failed'
                                      ? 'text-red-700 font-medium'
                                      : task.status === 'running'
                                        ? 'text-blue-700 font-medium'
                                        : 'text-muted'
                                }`}
                              >
                                {task.status} ·{' '}
                                {measuredTaskDurationMs(task) > 0
                                  ? `${(measuredTaskDurationMs(task) / 1000).toFixed(1)}s`
                                  : 'not measured'}
                              </span>
                            </div>
                            <div className="text-xs font-medium text-text mt-1">
                              {task.title}
                            </div>
                            <p className="text-xs text-muted mt-1">
                              {task.outputSummary || task.description}
                            </p>
                            {task.failureReason && (
                              <p className="mt-1 rounded border border-red-200 bg-red-50 p-1.5 text-[11px] text-red-800">
                                Failure: {task.failureReason}
                              </p>
                            )}
                          </div>

                          <div className="mt-3 pt-2 border-t border-line/80 text-xs text-muted font-mono space-y-0.5">
                            <div className="truncate">
                              Saved model: {task.assignedModel}
                              {task.providerSource ? ` · ${task.providerSource}` : ' · planned only'}
                            </div>
                            {task.totalTokens !== undefined && (
                              <div className="truncate">
                                Tokens: {task.promptTokens ?? 0} prompt + {task.completionTokens ?? 0}{' '}
                                completion = {task.totalTokens} total
                              </div>
                            )}
                            <div className="truncate">
                              Files: {task.targetFiles.length > 0 ? task.targetFiles.join(', ') : 'none recorded'}
                            </div>
                            <div className="truncate">
                              Prereqs:{' '}
                              {task.dependencies.length > 0
                                ? `${task.dependencies.length} upstream task(s)`
                                : 'Root Wave (None)'}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Pane 2: Interactive Application Preview Sandbox */}
        {activeBottomPane === 'preview' && (
          <div className="mt-5">
            <InteractiveProjectPreview
              project={project}
              onNavigate={onNavigate}
            />
          </div>
        )}

        {/* Pane 3: Build Logs */}
        {activeBottomPane === 'logs' && (
          <div className="mt-5 bg-ink text-white rounded-lg p-4 font-mono text-xs space-y-2 max-h-96 overflow-y-auto">
            {project.logs.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-3 py-1 border-b border-slate-800 last:border-b-0"
              >
                <span className="text-subtle shrink-0 tabular-nums">
                  {new Date(entry.timestamp).toLocaleTimeString()}
                </span>
                <span
                  className={`shrink-0 font-semibold ${
                    entry.level === 'success'
                      ? 'text-emerald-400'
                      : entry.level === 'warn'
                        ? 'text-amber-400'
                        : entry.level === 'error'
                          ? 'text-red-400'
                          : 'text-blue-400'
                  }`}
                >
                  [{entry.agentId || 'orchestrator'}]
                </span>
                <span className="text-slate-200">{entry.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
