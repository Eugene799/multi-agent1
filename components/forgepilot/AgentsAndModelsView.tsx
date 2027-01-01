'use client';

import React, { useState } from 'react';
import {
  AGENT_TASK_TIMEOUT_MAX_MS,
  AGENT_TASK_TIMEOUT_MIN_MS,
  AUTO_ROUTER_CONFIG,
  clampAgentTimeoutMs,
  CONFIGURABLE_OLLAMA_MODELS,
  DEDUPLICATED_EXISTING_ROSTER_MAP,
  PLATFORM_CONFIG,
} from '@/lib/forgepilot/config';
import {
  calculateAgentSessionStats,
  resolveRosterAgentId,
  routeJobWithAutoRouter,
} from '@/lib/forgepilot/engine';
import type {
  AgentDefinition,
  AgentId,
  AutoRouterDecision,
  BuildProject,
  OllamaConnectionTestResult,
} from '@/lib/forgepilot/types';
import {
  CheckCircle2,
  Cpu,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  Sliders,
} from 'lucide-react';

interface AgentControlCenterProps {
  agents: AgentDefinition[];
  activeProject: BuildProject;
  availableModels: string[];
  concurrencyLimit: number;
  onUpdateAgentModel: (agentId: AgentId, newModel: string) => void;
  onUpdateAgentPrompt: (
    agentId: AgentId,
    newPrompt: string,
    timeoutMs: number
  ) => void;
  onUpdateConcurrency: (slots: number) => void;
  onResetAgents: () => void;
  onRunTargetedAgentTask: (
    agent: AgentDefinition,
    customDirective?: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string } | void>;
  onDispatchAutoRoutedTeam?: (
    decision: AutoRouterDecision,
    jobDescription: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string } | void>;
}

export function AgentControlCenterView({
  agents,
  activeProject,
  availableModels,
  concurrencyLimit,
  onUpdateAgentModel,
  onUpdateAgentPrompt,
  onUpdateConcurrency,
  onResetAgents,
  onRunTargetedAgentTask,
  onDispatchAutoRoutedTeam,
}: AgentControlCenterProps) {
  const [categoryFilter, setCategoryFilter] = useState<
    | 'all'
    | 'newly-added'
    | 'core-existing'
    | 'active-session'
    | 'Product'
    | 'Platform'
    | 'Quality and security'
    | 'Data and AI'
  >('all');
  const [selectedAgentId, setSelectedAgentId] =
    useState<AgentId>('fullstack');

  const selectedAgent =
    agents.find((a) => a.id === selectedAgentId) || agents[0];

  const [promptDraft, setPromptDraft] = useState(selectedAgent.systemPrompt);
  const [timeoutDraft, setTimeoutDraft] = useState(selectedAgent.timeoutMs);
  const [saveFeedback, setSaveFeedback] = useState('');
  const [saveError, setSaveError] = useState('');
  const [taskDirectiveDraft, setTaskDirectiveDraft] = useState(
    'Execute deep verification & module boundary optimization pass'
  );
  const [taskRunNotice, setTaskRunNotice] = useState('');
  const [isRunningTargetedTask, setIsRunningTargetedTask] = useState(false);

  // Auto Router ('auto') interactive state
  const [autoJobPrompt, setAutoJobPrompt] = useState(
    'Build a Solidity smart contract vault with Foundry invariant tests and a wallet-connected dashboard screen'
  );
  const [autoDispatchNotice, setAutoDispatchNotice] = useState('');
  const [isRunningAutoRouter, setIsRunningAutoRouter] = useState(false);
  const autoDecision = routeJobWithAutoRouter(autoJobPrompt);

  const sessionStats = calculateAgentSessionStats(activeProject, agents);
  const totalSessionTasks = Object.values(sessionStats).reduce(
    (acc, item) => acc + item.tasksProcessed,
    0
  );
  const activeAgentsInSession = Object.values(sessionStats).filter(
    (s) => s.isActiveInSession
  ).length;
  const newlyAddedCount = agents.filter((a) => a.isNewlyAddedSpecialist).length;
  const coreExistingCount = agents.length - newlyAddedCount;

  const handleSelectAgent = (agent: AgentDefinition) => {
    setSelectedAgentId(agent.id);
    setPromptDraft(agent.systemPrompt);
    setTimeoutDraft(agent.timeoutMs);
    setSaveFeedback('');
    setSaveError('');
    setTaskRunNotice('');
  };

  const handleJumpToHandoff = (handoffId: string) => {
    const resolvedId = resolveRosterAgentId(handoffId);
    const target = agents.find((a) => a.id === resolvedId);
    if (target) {
      handleSelectAgent(target);
    }
  };

  const handleSaveSpec = (e: React.FormEvent) => {
    e.preventDefault();
    if (promptDraft.trim().length === 0) {
      setSaveFeedback('');
      setSaveError(
        'Enter a system prompt before saving, or select Reset Defaults to restore the catalog prompt.'
      );
      return;
    }
    setSaveError('');
    const safeTimeout = clampAgentTimeoutMs(timeoutDraft);
    setTimeoutDraft(safeTimeout);
    onUpdateAgentPrompt(selectedAgent.id, promptDraft, safeTimeout);
    setSaveFeedback(`Saved specification for ${selectedAgent.name}.`);
  };

  const runTargetedTask = async (agent: AgentDefinition, directive?: string) => {
    if (isRunningTargetedTask) return;
    setIsRunningTargetedTask(true);
    setTaskRunNotice(`Running ${agent.name} against the live model…`);
    try {
      const result = await onRunTargetedAgentTask(agent, directive);
      if (result?.ok) {
        setTaskRunNotice(result.notice ?? `${agent.name} completed.`);
      } else {
        setTaskRunNotice(`Error: ${result?.error ?? 'Agent task failed.'}`);
      }
    } catch (error) {
      setTaskRunNotice(
        `Error: ${error instanceof Error ? error.message : 'Agent task failed.'}`
      );
    } finally {
      setIsRunningTargetedTask(false);
    }
  };

  const handleDispatchSessionTask = async (e: React.FormEvent) => {
    e.preventDefault();
    await runTargetedTask(selectedAgent, taskDirectiveDraft);
  };

  const handleDispatchAutoRouter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onDispatchAutoRoutedTeam) {
      setAutoDispatchNotice('Error: Auto Router execution is not connected.');
      return;
    }
    if (isRunningAutoRouter) return;
    setIsRunningAutoRouter(true);
    setAutoDispatchNotice(
      `Auto Router is running ${autoDecision.order.join(' → ')} against the live model…`
    );
    try {
      const result = await onDispatchAutoRoutedTeam(autoDecision, autoJobPrompt);
      if (result?.ok) {
        setAutoDispatchNotice(result.notice ?? 'Auto Router team completed.');
      } else {
        setAutoDispatchNotice(`Error: ${result?.error ?? 'Auto Router task failed.'}`);
      }
    } catch (error) {
      setAutoDispatchNotice(
        `Error: ${error instanceof Error ? error.message : 'Auto Router task failed.'}`
      );
    } finally {
      setIsRunningAutoRouter(false);
    }
  };

  const filteredAgents = agents.filter((a) => {
    if (categoryFilter === 'all') return true;
    if (categoryFilter === 'newly-added') return Boolean(a.isNewlyAddedSpecialist);
    if (categoryFilter === 'core-existing') return !a.isNewlyAddedSpecialist;
    if (categoryFilter === 'active-session') {
      return sessionStats[a.id]?.isActiveInSession === true;
    }
    return a.rosterCategory === categoryFilter;
  });

  const selectedStat = sessionStats[selectedAgent.id];
  const autoJsonOutput = JSON.stringify(
    {
      lead: autoDecision.lead,
      supporting: autoDecision.supporting,
      reason: autoDecision.reason,
      order: autoDecision.order,
    },
    null,
    2
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-xs font-medium text-muted">
            Auto Router + {agents.length} Specialist Engineers ({coreExistingCount} Core +{' '}
            {newlyAddedCount} Newly Added · 6 Overlapping Deduplicated) · Active Session:{' '}
            <strong className="text-text">{activeProject.name}</strong>
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
            Agent Control Center, Auto Router & Session Usage Telemetry
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <div className="px-3.5 py-2 rounded-lg bg-surface border border-line text-xs font-mono tabular-nums">
            Session Tasks Processed:{' '}
            <strong className="text-text">{totalSessionTasks}</strong> ·{' '}
            <span className="text-blue-700">
              {activeAgentsInSession}/{agents.length} active
            </span>
          </div>
          <div className="px-3.5 py-2 rounded-lg bg-surface border border-line text-xs font-mono tabular-nums">
            Recorded Slots:{' '}
            <strong className="text-blue-700">{concurrencyLimit} / {PLATFORM_CONFIG.maxConcurrency} slots</strong>
          </div>
          <button
            type="button"
            onClick={onResetAgents}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-text bg-surface border border-line-strong rounded-lg hover:bg-surface-2 transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset Defaults
          </button>
        </div>
      </div>

      <div className="rounded-lg border border-line bg-surface-2 px-4 py-3 text-[11px] leading-relaxed text-muted">
        <strong className="text-text">What these settings affect:</strong> saved per-agent models and system prompts now apply to live work. Build generation uses the Software Architect model and prompt; incremental improvements use the Review &amp; Repair model and prompt; targeted agent tasks use the selected agent&apos;s settings; Auto Router runs its routed agents in parallel up to {concurrencyLimit} saved slots, using each routed agent&apos;s saved model and prompt. The {AGENT_TASK_TIMEOUT_MIN_MS}–{AGENT_TASK_TIMEOUT_MAX_MS} ms timeout applies to on-demand agent calls. Planned tasks show the saved model and stay a plan until a task runs.
      </div>

      {/* Auto Router ('auto') Specialist Selector & Deduplication Summary */}
      <div className="surface p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 border-b border-line pb-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 rounded bg-blue-600 text-white font-mono text-xs font-semibold">
                router: {AUTO_ROUTER_CONFIG.id}
              </span>
              <h2 className="text-sm font-bold text-text">
                {AUTO_ROUTER_CONFIG.name} Router — Specialist Team Selector
              </h2>
            </div>
            <p className="text-xs text-muted mt-1">
              {AUTO_ROUTER_CONFIG.description}
            </p>
          </div>
          <div className="text-xs text-muted font-mono">
            Deduplicated Existing (6):{' '}
            {Object.entries(DEDUPLICATED_EXISTING_ROSTER_MAP)
              .map(([alias, id]) => `${alias}→${id}`)
              .join(', ')}
          </div>
        </div>

        <form
          onSubmit={handleDispatchAutoRouter}
          className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start"
        >
          <div className="lg:col-span-2 space-y-3">
            <div>
              <label
                htmlFor="auto-router-job-input"
                className="block text-xs font-semibold text-text mb-1"
              >
                Job Prompt for Auto Router (Picks 1 Lead + up to 3 Supporting Engineers; Frontend leads design on anything with a screen)
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  id="auto-router-job-input"
                  type="text"
                  value={autoJobPrompt}
                  onChange={(e) => {
                    setAutoJobPrompt(e.target.value);
                    setAutoDispatchNotice('');
                  }}
                  placeholder="Describe any engineering job (e.g. mobile offline sync, Solidity vault with wallet UI, RAG eval suite)..."
                  className="flex-1 rounded-lg border border-line-strong px-3 py-2 text-xs text-text"
                />
                <button
                  type="submit"
                  disabled={isRunningAutoRouter}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                >
                  <Play className="w-3.5 h-3.5" />
                  {isRunningAutoRouter ? 'Running Auto Router…' : 'Dispatch Auto-Routed Team'}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted font-medium">Sample Jobs:</span>
              {[
                {
                  label: 'Web3 Vault + Wallet Screen',
                  prompt:
                    'Build a Solidity smart contract vault with Foundry invariant tests and a wallet-connected dashboard screen',
                },
                {
                  label: 'Mobile iOS/Android Offline Push',
                  prompt:
                    'Build a React Native mobile app screen with offline storage sync and push notifications',
                },
                {
                  label: 'Embedded Firmware Watchdog',
                  prompt:
                    'Write deterministic embedded device driver firmware with strict RAM budget and watchdog fault recovery',
                },
                {
                  label: 'AI Engineering RAG + Evals',
                  prompt:
                    'Build an LLM RAG retrieval pipeline with reranking, untrusted output guardrails, and an evaluation suite',
                },
              ].map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => {
                    setAutoJobPrompt(preset.prompt);
                    setAutoDispatchNotice('');
                  }}
                  className="px-2.5 py-1 rounded border border-line bg-surface-2 hover:bg-surface-2 text-text text-xs transition-colors"
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="p-3.5 rounded-lg bg-surface-2 border border-line text-xs space-y-2">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  <strong className="text-text">Lead Engineer:</strong>{' '}
                  <button
                    type="button"
                    onClick={() => handleJumpToHandoff(autoDecision.lead)}
                    className="font-mono font-semibold text-blue-700 hover:underline"
                  >
                    {autoDecision.lead}
                  </button>
                </span>
                <span>
                  <strong className="text-text">Supporting:</strong>{' '}
                  {autoDecision.supporting.map((sup, i) => (
                    <React.Fragment key={sup}>
                      {i > 0 && ', '}
                      <button
                        type="button"
                        onClick={() => handleJumpToHandoff(sup)}
                        className="font-mono text-text hover:underline"
                      >
                        {sup}
                      </button>
                    </React.Fragment>
                  ))}
                </span>
                <span>
                  <strong className="text-text">Execution Order:</strong>{' '}
                  <span className="font-mono text-emerald-700">
                    {autoDecision.order.join(' → ')}
                  </span>
                </span>
              </div>
              <p className="text-text">
                <strong className="text-text">Why Auto chose this team:</strong>{' '}
                {autoDecision.reason}
              </p>
              {autoDispatchNotice && (
                <p
                  className={`font-semibold ${
                    autoDispatchNotice.startsWith('Error:')
                      ? 'text-red-700'
                      : 'text-emerald-700'
                  }`}
                >
                  {autoDispatchNotice}
                </p>
              )}
            </div>
          </div>

          <div className="bg-ink text-white rounded-lg p-3.5 font-mono text-xs overflow-x-auto">
            <div className="text-subtle mb-1.5">
              Auto Router JSON Response:
            </div>
            <pre className="text-xs leading-relaxed text-emerald-300 whitespace-pre-wrap">
              {autoJsonOutput}
            </pre>
          </div>
        </form>
      </div>

      {/* Category Filter Bar & Concurrency Slider */}
      <div className="surface p-5 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-surface-2 rounded-lg self-start">
          {(
            [
              { id: 'all', label: `All ${agents.length} Agents` },
              { id: 'newly-added', label: `Newly Added (${newlyAddedCount})` },
              { id: 'core-existing', label: `Original Core (${coreExistingCount})` },
              { id: 'active-session', label: `Active in Session (${activeAgentsInSession})` },
              { id: 'Product', label: 'Product' },
              { id: 'Platform', label: 'Platform' },
              { id: 'Quality and security', label: 'Quality & Security' },
              { id: 'Data and AI', label: 'Data & AI' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setCategoryFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                categoryFilter === tab.id
                  ? 'bg-surface text-text shadow-xs'
                  : 'text-muted hover:text-text'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div>
          <div className="flex items-center gap-3">
            <label
              htmlFor="agent-concurrency-range"
              className="text-xs font-medium text-text whitespace-nowrap"
            >
              Auto Router Parallel Agent Slots:
            </label>
            <input
              id="agent-concurrency-range"
              type="range"
              min={1}
              max={PLATFORM_CONFIG.maxConcurrency}
              value={concurrencyLimit}
              onChange={(e) => onUpdateConcurrency(Number(e.target.value))}
              className="w-36 accent-blue-600"
            />
            <span className="font-mono text-xs font-semibold text-text tabular-nums w-12">
              {concurrencyLimit} slots
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted">
            Auto Router runs up to {concurrencyLimit} routed agents at the same time. A build makes one generation request, and incremental improvements make one model call.
          </p>
        </div>
      </div>

      {/* Master 2-Column Split: Specialist Agents Table + Agent Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* Left 2 Columns: Specialist Agents Table with Per-Agent Session Task Usage Counter */}
        <div className="lg:col-span-2 surface p-4">
          <div className="overflow-x-auto max-h-[720px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0 bg-surface z-10">
                <tr className="border-b border-line text-xs font-medium text-muted">
                  <th className="py-2 pr-2">#</th>
                  <th className="py-2 px-2">Specialized Agent & Role</th>
                  <th className="py-2 px-2">Session Usage Counter</th>
                  <th className="py-2 px-2">Saved Agent Model</th>
                  <th className="py-2 pl-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredAgents.map((agent) => {
                  const isSelected = agent.id === selectedAgent.id;
                  const stat = sessionStats[agent.id] || {
                    tasksProcessed: 0,
                    dagTasksCount: 0,
                    patchCount: 0,
                    checkCount: 0,
                    totalDurationMs: 0,
                  };
                  return (
                    <tr
                      key={agent.id}
                      onClick={() => handleSelectAgent(agent)}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-blue-50/60'
                          : 'hover:bg-surface-2'
                      }`}
                    >
                      <td className="py-2.5 pr-2 font-mono text-muted tabular-nums">
                        {String(agent.index).padStart(2, '0')}
                      </td>
                      <td className="py-2.5 px-2 max-w-[225px]">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-text truncate">
                            {agent.name}
                          </span>
                          <span className="font-mono text-subtle">
                            ({agent.id})
                          </span>
                          {agent.isNewlyAddedSpecialist && (
                            <span className="text-emerald-700 font-semibold">
                              · New
                            </span>
                          )}
                          {agent.deduplicatedRosterAlias && (
                            <span className="text-blue-700 font-mono">
                              · Merged ({agent.deduplicatedRosterAlias})
                            </span>
                          )}
                        </div>
                        <div className="text-muted truncate mt-0.5">
                          {agent.rosterCategory || agent.category} —{' '}
                          {agent.roleSummary}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 font-mono tabular-nums">
                        <div
                          data-testid={`agent-usage-${agent.id}`}
                          className={`font-semibold whitespace-nowrap ${
                            stat.tasksProcessed > 0
                              ? 'text-blue-700'
                              : 'text-subtle'
                          }`}
                        >
                          {stat.tasksProcessed}{' '}
                          {stat.tasksProcessed === 1 ? 'task' : 'tasks'} ·{' '}
                          {stat.totalDurationMs > 0
                            ? `${(stat.totalDurationMs / 1000).toFixed(1)}s`
                            : 'duration not measured'}
                        </div>
                        <div className="text-muted whitespace-nowrap mt-0.5">
                          {stat.dagTasksCount} DAG · {stat.patchCount} patch ·{' '}
                          {stat.checkCount} check
                        </div>
                      </td>
                      <td
                        className="py-2.5 px-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <select
                          aria-label={`Saved model for ${agent.name}`}
                          value={agent.assignedModel}
                          onChange={(e) =>
                            onUpdateAgentModel(agent.id, e.target.value)
                          }
                          className="rounded border border-line-strong bg-surface px-1.5 py-1 font-mono text-xs text-text max-w-[148px]"
                        >
                          {availableModels.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td
                        className="py-2.5 pl-2 text-right"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          aria-label={`Run session task for ${agent.name}`}
                          disabled={isRunningTargetedTask}
                          onClick={() => void runTargetedTask(agent)}
                          className="px-2 py-1 rounded border border-line-strong bg-surface hover:bg-surface-2 text-text font-medium whitespace-nowrap shrink-0 transition-colors disabled:opacity-60"
                        >
                          {isRunningTargetedTask ? 'Running…' : '+1 Task'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right Column: Selected Agent Schema, Responsibilities, Standards, Handoffs & On-Demand Task Runner */}
        <div className="surface p-5 flex flex-col space-y-5">
          <form onSubmit={handleSaveSpec} className="space-y-4">
            <div className="border-b border-line pb-3">
              <div className="flex items-center justify-between text-xs font-mono text-muted tabular-nums">
                <span>
                  Agent #{String(selectedAgent.index).padStart(2, '0')} ·{' '}
                  {selectedAgent.rosterCategory || selectedAgent.category}
                </span>
                <span className="text-blue-700 font-semibold">
                  {selectedStat?.tasksProcessed ?? 0} session tasks processed
                </span>
              </div>
              <div className="flex items-center gap-2 mt-0.5">
                <h2 className="text-base font-bold text-text">
                  {selectedAgent.name}
                </h2>
                <span className="font-mono text-xs text-muted">
                  ({selectedAgent.id})
                </span>
                {selectedAgent.isNewlyAddedSpecialist && (
                  <span className="text-xs font-semibold text-emerald-700">
                    Newly Added Specialist
                  </span>
                )}
              </div>
              <p className="text-xs text-muted mt-1">
                {selectedAgent.roleSummary}
              </p>
            </div>

            {selectedAgent.responsibilities &&
              selectedAgent.responsibilities.length > 0 && (
                <div className="space-y-1 text-xs">
                  <div className="font-semibold text-text">
                    Responsibilities:
                  </div>
                  <ul className="space-y-1 text-muted pl-3 list-disc">
                    {selectedAgent.responsibilities.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

            {selectedAgent.standards && selectedAgent.standards.length > 0 && (
              <div className="space-y-1 text-xs">
                <div className="font-semibold text-text">
                  Engineering Standards:
                </div>
                <ul className="space-y-1 text-muted pl-3 list-disc">
                  {selectedAgent.standards.map((std, idx) => (
                    <li key={idx}>{std}</li>
                  ))}
                </ul>
              </div>
            )}

            {selectedAgent.handoffs && selectedAgent.handoffs.length > 0 && (
              <div className="space-y-1.5 text-xs">
                <div className="font-semibold text-text">
                  Specialist Handoffs (Click to inspect):
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {selectedAgent.handoffs.map((h) => (
                    <button
                      key={h}
                      type="button"
                      onClick={() => handleJumpToHandoff(h)}
                      className="px-2 py-1 rounded border border-line bg-surface-2 hover:bg-blue-50 hover:border-blue-300 font-mono text-xs text-blue-700 transition-colors"
                    >
                      → {h}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div>
              <label
                htmlFor="agent-system-prompt"
                className="block text-xs font-semibold text-text mb-1"
              >
                System Prompt Directive (saved for builds and agent runs)
              </label>
              <textarea
                id="agent-system-prompt"
                rows={5}
                value={promptDraft}
                onChange={(e) => {
                  setPromptDraft(e.target.value);
                  if (saveError) setSaveError('');
                }}
                className="w-full rounded-lg border border-line-strong p-2.5 text-xs font-mono text-text"
              />
              <p className="mt-1 text-[11px] text-muted">
                Used when you dispatch this agent directly or through Auto Router. New builds use the Software Architect system prompt; improvements use the Review &amp; Repair system prompt.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label
                  htmlFor="agent-timeout-input"
                  className="block font-semibold text-text mb-1"
                >
                  Task Timeout (ms, on-demand tasks)
                </label>
                <input
                  id="agent-timeout-input"
                  type="number"
                  min={AGENT_TASK_TIMEOUT_MIN_MS}
                  max={AGENT_TASK_TIMEOUT_MAX_MS}
                  step={1000}
                  value={timeoutDraft}
                  onChange={(e) => setTimeoutDraft(Number(e.target.value))}
                  className="w-full rounded border border-line-strong px-2.5 py-1.5 font-mono tabular-nums"
                />
                <p className="mt-1 text-[11px] text-muted">
                  Applied to targeted and Auto Router agent calls. The server clamps it to {AGENT_TASK_TIMEOUT_MIN_MS}–{AGENT_TASK_TIMEOUT_MAX_MS} ms.
                </p>
              </div>
              <div>
                <span className="block font-semibold text-text mb-1">
                  Session Breakdown
                </span>
                <div className="py-1.5 font-mono text-text tabular-nums">
                  {selectedStat?.dagTasksCount ?? 0} DAG ·{' '}
                  {selectedStat?.patchCount ?? 0} patch ·{' '}
                  {selectedStat?.checkCount ?? 0} check
                </div>
              </div>
            </div>

            <div className="space-y-1.5 text-xs border-t border-line pt-3">
              <div>
                <span className="font-semibold text-text">
                  Owned Paths Lock:
                </span>{' '}
                <span className="font-mono text-blue-700">
                  {selectedAgent.ownedPaths.join(', ')}
                </span>
              </div>
            </div>

            {saveFeedback && (
              <div className="text-xs font-medium text-emerald-700">
                {saveFeedback}
              </div>
            )}
            {saveError && (
              <p role="alert" className="text-xs font-medium text-red-700">
                {saveError}
              </p>
            )}

            <button
              type="submit"
              className="w-full py-2 px-4 rounded-lg bg-ink text-white text-xs font-semibold hover:bg-ink-2 transition-colors"
            >
              Save Agent Configuration
            </button>
          </form>

          {/* Interactive Targeted Session Task Dispatcher */}
          <form
            onSubmit={handleDispatchSessionTask}
            className="pt-4 border-t border-line space-y-2.5"
          >
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-text">
                Dispatch On-Demand Session Task
              </span>
              <span className="font-mono text-muted">
                Preferred: {selectedAgent.assignedModel}
              </span>
            </div>
            <input
              type="text"
              aria-label="Targeted session task directive"
              value={taskDirectiveDraft}
              onChange={(e) => setTaskDirectiveDraft(e.target.value)}
              placeholder="Enter custom task instruction for this agent..."
              className="w-full rounded-lg border border-line-strong px-3 py-1.5 text-xs text-text"
            />
            <button
              type="submit"
              disabled={isRunningTargetedTask}
              className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-4 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors disabled:opacity-60"
            >
              <Play className="w-3.5 h-3.5" />
              {isRunningTargetedTask
                ? 'Executing Task…'
                : `Execute Task with ${selectedAgent.name}`}
            </button>
            {taskRunNotice && (
              <p
                className={`text-xs font-medium ${
                  taskRunNotice.startsWith('Error:')
                    ? 'text-red-700'
                    : 'text-emerald-700'
                }`}
              >
                {taskRunNotice}
              </p>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}

interface ModelSettingsViewProps {
  agents: AgentDefinition[];
  availableModels: string[];
  onAddCustomModel: (modelId: string) => void;
  onUpdateAgentModel: (agentId: AgentId, newModel: string) => void;
  onApplyModelToCategory: (
    category: AgentDefinition['category'] | 'all',
    modelId: string
  ) => void;
}

export function ModelSettingsView({
  agents,
  availableModels,
  onAddCustomModel,
  onUpdateAgentModel,
  onApplyModelToCategory,
}: ModelSettingsViewProps) {
  const [testModel, setTestModel] = useState(
    availableModels.includes('glm-5.3-flash')
      ? 'glm-5.3-flash'
      : availableModels[0]
  );
  const [testPrompt, setTestPrompt] = useState(
    'Return a one-line confirmation of Ollama Cloud API readiness for ForgePilot.'
  );
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [isTestingMultiModels, setIsTestingMultiModels] = useState(false);
  const [connectionResult, setConnectionResult] =
    useState<OllamaConnectionTestResult | null>(null);
  const [multiModelResults, setMultiModelResults] = useState<
    OllamaConnectionTestResult[]
  >([]);
  const [customModelInput, setCustomModelInput] = useState('');
  const [customModelError, setCustomModelError] = useState('');
  const [bulkCategory, setBulkCategory] = useState<
    AgentDefinition['category'] | 'all'
  >('Engineering');
  const [bulkModel, setBulkModel] = useState(
    availableModels.includes('glm-5.3-flash')
      ? 'glm-5.3-flash'
      : availableModels[0]
  );

  const multiModelSuite = [
    'glm-5.3-flash',
    'kimi-k2.7-code',
    'deepseek-v4.1-flash',
    'gemma4:31b',
    'mistral-large-4',
    'gpt-oss:20b',
  ];

  const handleRunLiveConnectionTest = async () => {
    setIsTestingConnection(true);
    try {
      const res = await fetch('/api/ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: testModel,
          prompt: testPrompt,
        }),
      });
      const data = (await res.json()) as OllamaConnectionTestResult;
      setConnectionResult(data);
    } catch (err) {
      setConnectionResult({
        connected: false,
        configured: false,
        endpoint: `${PLATFORM_CONFIG.ollamaBaseUrl}/api/chat`,
        modelTested: testModel,
        statusCode: 500,
        latencyMs: 0,
        responsePreview: '',
        errorReason:
          err instanceof Error
            ? err.message
            : 'Failed to reach server-side /api/ollama proxy.',
        timestamp: new Date().toISOString(),
      });
    } finally {
      setIsTestingConnection(false);
    }
  };

  const handleRunMultiModelSweep = async () => {
    setIsTestingMultiModels(true);
    try {
      const res = await fetch('/api/ollama', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          models: multiModelSuite,
          prompt: testPrompt,
        }),
      });
      const data = (await res.json()) as OllamaConnectionTestResult & {
        results?: OllamaConnectionTestResult[];
      };
      setConnectionResult(data);
      if (Array.isArray(data.results)) {
        setMultiModelResults(data.results);
      }
    } catch (err) {
      setConnectionResult({
        connected: false,
        configured: false,
        endpoint: `${PLATFORM_CONFIG.ollamaBaseUrl}/api/chat`,
        modelTested: multiModelSuite.join(', '),
        statusCode: 500,
        latencyMs: 0,
        responsePreview: '',
        errorReason:
          err instanceof Error
            ? err.message
            : 'Failed to reach server-side /api/ollama multi-model proxy.',
        timestamp: new Date().toISOString(),
      });
    } finally {
      setIsTestingMultiModels(false);
    }
  };

  const handleAddModel = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = customModelInput.trim();
    if (!cleaned || !/^[a-zA-Z0-9._:-]+$/.test(cleaned)) {
      setCustomModelError(
        'Enter a valid Ollama model identifier (e.g. glm-5.3-flash or qwen2.5-coder:32b).'
      );
      return;
    }
    setCustomModelError('');
    onAddCustomModel(cleaned);
    setCustomModelInput('');
  };

  return (
    <div className="space-y-8">
      <div className="border-b border-line pb-5">
        <p className="text-xs font-medium text-muted">
          Phase 2 · Official Ollama Cloud SDK Endpoint (https://ollama.com · default model: glm-5.3-flash)
        </p>
        <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
          Ollama Cloud Provider Adapter & Per-Agent Model Settings
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted">
          Saved per-agent model choices and bulk routing now apply to live builds, incremental improvements, targeted agent tasks and Auto Router runs. The Software Architect model and prompt lead new builds; the Review &amp; Repair model and prompt lead improvements; each selected agent uses its own saved settings. A value of auto falls back to the server model (FORGEPILOT_MODEL, default glm-5.3-flash). The connection test and multi-model sweep below call the models you choose.
        </p>
      </div>

      {/* Server-Side Connection Verification Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        <div className="surface p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-line pb-3">
            <div>
              <h2 className="text-base font-semibold text-text">
                Server-Side Ollama Cloud Connection Test
              </h2>
              <p className="text-xs text-muted mt-0.5">
                Dispatches real server-side requests via new Ollama(&#123; host: &quot;https://ollama.com&quot;, headers: &#123; Authorization: &quot;Bearer &quot; + key &#125; &#125;) using process.env.OLLAMA_API_KEY
              </p>
            </div>
            <span className="font-mono text-xs text-muted">
              Bearer Auth · Server-Only
            </span>
          </div>

          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="ollama-test-model"
                  className="block font-semibold text-text mb-1"
                >
                  Model Identifier to Test
                </label>
                <select
                  id="ollama-test-model"
                  value={testModel}
                  onChange={(e) => setTestModel(e.target.value)}
                  className="w-full rounded-lg border border-line-strong px-3 py-2 font-mono text-xs text-text bg-surface"
                >
                  {availableModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <span className="block font-semibold text-text mb-1">
                  Endpoint & Secret Boundary
                </span>
                <div className="rounded-lg border border-line bg-surface-2 px-3 py-2 font-mono truncate" style={{ color: '#1f2937', backgroundColor: '#f8fafc' }}>
                  https://ollama.com · OLLAMA_API_KEY
                </div>
              </div>
            </div>

            <div>
              <label
                htmlFor="ollama-test-prompt"
                className="block font-semibold text-text mb-1"
              >
                Verification Prompt Payload
              </label>
              <input
                id="ollama-test-prompt"
                type="text"
                value={testPrompt}
                onChange={(e) => setTestPrompt(e.target.value)}
                className="w-full rounded-lg border border-line-strong px-3 py-2 text-xs text-text"
              />
            </div>

            <div className="flex flex-wrap items-start gap-2.5">
              <button
                type="button"
                disabled={isTestingConnection || isTestingMultiModels}
                onClick={handleRunLiveConnectionTest}
                className="inline-flex min-w-0 items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-center text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                {isTestingConnection
                  ? 'Testing Selected Model...'
                  : 'Send Real Verification Request to Ollama Cloud'}
              </button>

              <button
                type="button"
                disabled={isTestingConnection || isTestingMultiModels}
                onClick={handleRunMultiModelSweep}
                className="inline-flex min-w-0 items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold text-center text-white bg-ink rounded-lg hover:bg-ink-2 disabled:opacity-50 transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                {isTestingMultiModels
                  ? 'Calling 6 Open Models...'
                  : 'Call 6 Open Models on Ollama Cloud'}
              </button>
            </div>
          </div>
        </div>

        {/* Live Telemetry & Honest Credential Status Result */}
        <div className="surface p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between border-b border-line pb-3">
              <h2 className="text-base font-semibold text-text">
                Provider Response & Telemetry Output
              </h2>
              {connectionResult && (
                <span className="font-mono text-xs text-muted tabular-nums">
                  HTTP {connectionResult.statusCode} · {connectionResult.latencyMs}ms
                </span>
              )}
            </div>

            {!connectionResult ? (
              <div className="py-8 text-xs text-muted space-y-2">
                <p>
                  Run either verification request to check live connectivity through the server-side provider adapter.
                </p>
                <p>
                  Security policy: <code className="font-mono">OLLAMA_API_KEY</code> is read exclusively on the server and is never exposed in client bundles or fabricated.
                </p>
              </div>
            ) : (
              <div className="mt-4 space-y-3 text-xs">
                <div
                  className="p-3.5 rounded-lg border"
                  style={
                    connectionResult.connected
                      ? { backgroundColor: '#ecfdf5', borderColor: '#a7f3d0', color: '#064e3b' }
                      : { backgroundColor: '#fffbeb', borderColor: '#fde68a', color: '#451a03' }
                  }
                >
                  <div className="font-semibold" style={{ color: 'inherit' }}>
                    {connectionResult.connected
                      ? 'Connected to Ollama Cloud API — Live Response Received'
                      : !connectionResult.configured
                        ? 'Live Verification Blocked by Missing Server Secret (OLLAMA_API_KEY)'
                        : 'Ollama Cloud Provider Request Error'}
                  </div>
                  <div className="mt-1 font-mono text-xs" style={{ color: 'inherit' }}>
                    Endpoint: {connectionResult.endpoint} · Model:{' '}
                    {connectionResult.modelTested}
                  </div>
                </div>

                {connectionResult.responsePreview && (
                  <div className="p-3 rounded-lg bg-ink text-white font-mono text-xs">
                    {connectionResult.responsePreview}
                  </div>
                )}

                {connectionResult.errorReason && (
                  <div className="p-3 rounded-lg border border-line font-mono text-xs" style={{ color: '#111827', backgroundColor: '#f1f5f9' }}>
                    {connectionResult.errorReason}
                  </div>
                )}

                {connectionResult.usage && (
                  <div className="flex items-center gap-4 font-mono text-muted tabular-nums">
                    <span>Prompt Tokens: {connectionResult.usage.promptTokens}</span>
                    <span>Completion: {connectionResult.usage.completionTokens}</span>
                    <span>Total: {connectionResult.usage.totalTokens}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-line text-xs text-muted font-mono">
            Adapter Docs: docs.ollama.com/api/introduction.md · authentication.md
          </div>
        </div>
      </div>

      {/* Live Multi-Model Comparison Table (When Call 6 Open Models is executed) */}
      {multiModelResults.length > 0 && (
        <div
          data-testid="multi-model-results-table"
          className="surface p-6 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-line pb-3">
            <div>
              <h2 className="text-base font-bold text-text">
                Multi-Model Live Responses from Ollama Cloud (https://ollama.com/api/chat)
              </h2>
              <p className="text-xs text-muted">
                Concurrent responses across {multiModelResults.length} open models via official Ollama JS SDK
              </p>
            </div>
            <span className="text-xs font-mono font-semibold text-emerald-700 tabular-nums">
              {multiModelResults.filter((r) => r.connected).length} /{' '}
              {multiModelResults.length} Models Responded (HTTP 200)
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-line text-muted font-medium">
                  <th className="py-2 pr-3">Open Model (ollama.com/api/tags)</th>
                  <th className="py-2 px-3">Status</th>
                  <th className="py-2 px-3 text-right">Latency</th>
                  <th className="py-2 px-3 text-right">Tokens</th>
                  <th className="py-2 pl-3">Real Reply Received</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {multiModelResults.map((res) => (
                  <tr key={res.modelTested} className="hover:bg-surface-2">
                    <td className="py-2.5 pr-3 font-mono font-semibold text-text whitespace-nowrap">
                      {res.modelTested}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                      <span
                        className={
                          res.connected
                            ? 'text-emerald-700 font-semibold'
                            : 'text-amber-700 font-semibold'
                        }
                      >
                        HTTP {res.statusCode}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-right text-text tabular-nums whitespace-nowrap">
                      {res.latencyMs}ms
                    </td>
                    <td className="py-2.5 px-3 font-mono text-right text-muted tabular-nums whitespace-nowrap">
                      {res.usage?.totalTokens ?? 0}
                    </td>
                    <td className="py-2.5 pl-3 font-mono text-text">
                      {res.responsePreview || res.errorReason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add Configurable Model Identifier & Bulk Routing */}
      <div className="surface p-6 space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <form onSubmit={handleAddModel} className="space-y-2">
            <label
              htmlFor="add-custom-model-input"
              className="block text-xs font-semibold text-text"
            >
              Register Configurable Ollama Model Identifier
            </label>
            <div className="flex gap-2">
              <input
                id="add-custom-model-input"
                type="text"
                value={customModelInput}
                onChange={(e) => setCustomModelInput(e.target.value)}
                placeholder="e.g., qwen2.5-coder:7b or deepseek-coder-v2:16b"
                className="flex-1 rounded-lg border border-line-strong px-3 py-2 text-xs font-mono text-text"
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-ink text-white text-xs font-medium hover:bg-ink-2 whitespace-nowrap shrink-0"
              >
                Add Model ID
              </button>
            </div>
            {customModelError && (
              <p className="text-xs text-red-700">{customModelError}</p>
            )}
          </form>

          <div className="space-y-2">
            <span className="block text-xs font-semibold text-text">
              Bulk Assign Model by Agent Category
            </span>
            <div className="flex flex-wrap gap-2">
              <select
                aria-label="Select agent category for bulk model assignment"
                value={bulkCategory}
                onChange={(e) =>
                  setBulkCategory(
                    e.target.value as AgentDefinition['category'] | 'all'
                  )
                }
                className="rounded-lg border border-line-strong px-3 py-2 text-xs bg-surface"
              >
                <option value="all">All 16 Agents</option>
                <option value="Planning">Planning Agents</option>
                <option value="Engineering">Engineering Agents</option>
                <option value="Specialists">Specialist Agents</option>
                <option value="Verification">Verification Agents</option>
              </select>
              <select
                aria-label="Select model for bulk assignment"
                value={bulkModel}
                onChange={(e) => setBulkModel(e.target.value)}
                className="flex-1 rounded-lg border border-line-strong px-3 py-2 text-xs font-mono bg-surface"
              >
                {availableModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => onApplyModelToCategory(bulkCategory, bulkModel)}
                className="px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 whitespace-nowrap shrink-0"
              >
                Apply Routing
              </button>
            </div>
          </div>
        </div>

        {/* Per-Agent Routing Matrix */}
        <div className="pt-4 border-t border-line">
          <h3 className="text-sm font-semibold text-text mb-3">
            Per-Agent Model Settings (saved for builds and agent runs)
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {agents.map((agent) => (
              <div
                key={agent.id}
                className="p-3 rounded-lg border border-line bg-surface-2/40 space-y-2"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-text">
                    {agent.index}. {agent.name}
                  </span>
                  <span className="text-muted">{agent.category}</span>
                </div>
                <select
                  aria-label={`Saved model for ${agent.name}`}
                  value={agent.assignedModel}
                  onChange={(e) =>
                    onUpdateAgentModel(agent.id, e.target.value)
                  }
                  className="w-full rounded border border-line-strong bg-surface px-2.5 py-1.5 font-mono text-xs text-text"
                >
                  {availableModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
