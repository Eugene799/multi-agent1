'use client';

import React, { useState } from 'react';
import {
  BUILD_PROFILES,
  PROJECT_TYPE_CATALOG,
} from '@/lib/forgepilot/config';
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
  onRunBuildFromWorkspace: (params: {
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
  }) => void;
  onCancelBuild: () => void;
  onRetryBuild: () => void;
  onNavigate: (tab: NavigationTabId) => void;
}

export function BuildWorkspaceView({
  project,
  agents,
  isRunningBuild,
  liveElapsedSeconds,
  onRunBuildFromWorkspace,
  onCancelBuild,
  onRetryBuild,
  onNavigate,
}: BuildWorkspaceViewProps) {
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
            ? 'Wave 3 · Concurrent Code & Schema Synthesis'
            : w === 4
              ? 'Wave 4 · Automated Testing, Security & Packaging'
              : 'Wave 5 · Review, Conflict Merge & Repair Gate',
    tasks: project.tasks.filter((t) => t.wave === w),
  }));

  const displayedSeconds = isRunningBuild
    ? liveElapsedSeconds
    : project.elapsedSeconds;

  return (
    <div className="space-y-6">
      {/* Top Workspace Header & Live 180s Timer Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>Active Workspace</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">{project.id}</span>
            <span aria-hidden="true">·</span>
            <span>Checkpoint v{project.checkpointVersion}</span>
          </div>
          <h1 className="text-xl font-bold text-slate-900 mt-1">
            {project.name}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Elapsed Build Timer */}
          <div className="px-3.5 py-2 rounded-lg bg-slate-100 border border-slate-200 text-xs font-mono tabular-nums flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 text-slate-600" />
            <span>
              Elapsed: <strong className="text-slate-900">{displayedSeconds}s</strong> /{' '}
              {project.targetSeconds}s Target
            </span>
            <span className="text-slate-400">|</span>
            <span
              className={
                displayedSeconds <= project.targetSeconds
                  ? 'text-emerald-700 font-semibold'
                  : 'text-amber-700 font-semibold'
              }
            >
              {isRunningBuild
                ? 'Executing DAG...'
                : displayedSeconds <= project.targetSeconds
                  ? 'SLA Met (<180s)'
                  : 'Complex Scope (>180s)'}
            </span>
          </div>

          <button
            type="button"
            onClick={onRetryBuild}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Retry Build
          </button>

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

      {/* Prompt Editor, Project Type, Profile & Model Summary Controls */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label
              htmlFor="ws-project-type"
              className="block text-xs font-semibold text-slate-700 mb-1"
            >
              Project Type
            </label>
            <select
              id="ws-project-type"
              value={selectedType}
              onChange={(e) => setSelectedType(e.target.value as ProjectType)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 bg-white"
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
              className="block text-xs font-semibold text-slate-700 mb-1"
            >
              Build Speed Profile
            </label>
            <select
              id="ws-build-profile"
              value={selectedProfile}
              onChange={(e) =>
                setSelectedProfile(e.target.value as BuildProfileId)
              }
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900 bg-white"
            >
              {(Object.keys(BUILD_PROFILES) as BuildProfileId[]).map((k) => (
                <option key={k} value={k}>
                  {BUILD_PROFILES[k].name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <span className="block text-xs font-semibold text-slate-700 mb-1">
              Ollama Cloud Model Routing
            </span>
            <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
              <span className="font-mono text-slate-700 truncate">
                {project.selectedAgents.length} agents · concurrency{' '}
                {project.concurrencyLimit}
              </span>
              <button
                type="button"
                onClick={() => onNavigate('models')}
                className="text-blue-700 font-medium hover:underline ml-2 whitespace-nowrap shrink-0"
              >
                Configure Models
              </button>
            </div>
          </div>
        </div>

        <div>
          <label
            htmlFor="ws-prompt-input"
            className="block text-xs font-semibold text-slate-700 mb-1"
          >
            Prompt Editor (Incremental Change or Full Specification)
          </label>
          <div className="flex flex-col sm:flex-row gap-3">
            <textarea
              id="ws-prompt-input"
              rows={2}
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
              className="flex-1 rounded-lg border border-slate-300 p-3 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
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
        </div>
      </div>

      {/* Workspace Mode Switcher: Task Dependency DAG | Live Application Preview | Build Logs */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-200">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => setActiveBottomPane('dag')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                activeBottomPane === 'dag'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Task Dependency Graph ({project.tasks.length} Tasks)
            </button>
            <button
              type="button"
              onClick={() => setActiveBottomPane('preview')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                activeBottomPane === 'preview'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Interactive Application Preview
            </button>
            <button
              type="button"
              onClick={() => setActiveBottomPane('logs')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                activeBottomPane === 'logs'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Build & Agent Logs ({project.logs.length})
            </button>
          </div>

          <div className="flex items-center gap-3 text-xs">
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
              className="text-slate-700 font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Verification Checks (11/11) →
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

            <div className="space-y-4 pt-2 border-t border-slate-200">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-slate-900">
                  5-Wave Concurrent Execution Schedule
                </h2>
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {project.tasks.length} scheduled tasks across 5 waves
                </span>
              </div>
              {waves.map((wave) => {
                if (wave.tasks.length === 0) return null;
                return (
                  <div
                    key={wave.waveNumber}
                    className="border border-slate-200 rounded-lg p-4"
                  >
                  <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                    <span className="text-xs font-semibold text-slate-900">
                      {wave.waveLabel}
                    </span>
                    <span className="text-xs font-mono text-slate-500 tabular-nums">
                      {wave.tasks.length} concurrent task(s) in wave
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 mt-3">
                    {wave.tasks.map((task) => {
                      const agent = agentMap.get(task.agentId);
                      return (
                        <div
                          key={task.id}
                          className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/60 flex flex-col justify-between"
                        >
                          <div>
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-semibold text-slate-900">
                                {agent?.name || task.agentId}
                              </span>
                              <span
                                className={`font-mono tabular-nums ${
                                  task.status === 'completed'
                                    ? 'text-emerald-700 font-medium'
                                    : task.status === 'running'
                                      ? 'text-blue-700 font-medium'
                                      : 'text-slate-600'
                                }`}
                              >
                                {task.status} · {(task.durationMs / 1000).toFixed(1)}s
                              </span>
                            </div>
                            <div className="text-xs font-medium text-slate-800 mt-1">
                              {task.title}
                            </div>
                            <p className="text-xs text-slate-500 mt-1">
                              {task.outputSummary || task.description}
                            </p>
                          </div>

                          <div className="mt-3 pt-2 border-t border-slate-200/80 text-xs text-slate-500 font-mono space-y-0.5">
                            <div className="truncate">
                              Model: {task.assignedModel}
                            </div>
                            <div className="truncate">
                              Files: {task.targetFiles.join(', ')}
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
          <div className="mt-5 bg-slate-900 text-slate-100 rounded-lg p-4 font-mono text-xs space-y-2 max-h-96 overflow-y-auto">
            {project.logs.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-3 py-1 border-b border-slate-800 last:border-b-0"
              >
                <span className="text-slate-400 shrink-0 tabular-nums">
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
