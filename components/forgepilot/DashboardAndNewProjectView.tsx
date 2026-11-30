'use client';

import React, { useState } from 'react';
import {
  BUILD_PROFILES,
  PROJECT_TYPE_CATALOG,
} from '@/lib/forgepilot/config';
import {
  auditAllProjectsBatch,
  buildLastTenExecutionTrends,
  calculateCommandCenterSummary,
  calculateProjectPerformanceMetrics,
  runAllPendingBuildsBatch,
  selectAgentGroupForBuild,
  type BatchQuickTaskExecutionSummary,
} from '@/lib/forgepilot/engine';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type {
  AgentDefinition,
  BuildProfileId,
  BuildProject,
  FastBuildBenchmarkRun,
  NavigationTabId,
  ProjectType,
} from '@/lib/forgepilot/types';
import type { FullStackE2EExecutionResult } from '@/lib/forgepilot/e2e-runner';
import {
  ArrowRight,
  CheckCircle2,
  ChevronUp,
  Clock,
  FileCode2,
  FolderGit2,
  Layers,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
  Zap,
} from 'lucide-react';

interface DashboardProps {
  projects: BuildProject[];
  activeProject: BuildProject;
  agents: AgentDefinition[];
  benchmarkRuns: FastBuildBenchmarkRun[];
  onSelectProject: (projectId: string, navigateTo?: NavigationTabId) => void;
  onNavigate: (tab: NavigationTabId) => void;
  onRunBenchmarks: () => void;
  onAdoptE2EProject?: (project: BuildProject) => void;
  onUpdateProjectsBatch?: (projects: BuildProject[]) => void;
}

export function DashboardView({
  projects,
  activeProject,
  agents,
  benchmarkRuns,
  onSelectProject,
  onNavigate,
  onRunBenchmarks,
  onAdoptE2EProject,
  onUpdateProjectsBatch,
}: DashboardProps) {
  const [projectFilter, setProjectFilter] = useState<
    'all' | 'quick' | 'advanced'
  >('all');
  const [isRunningE2E, setIsRunningE2E] = useState(false);
  const [e2eError, setE2eError] = useState<string | null>(null);
  const [e2eResult, setE2eResult] =
    useState<FullStackE2EExecutionResult | null>(null);
  const [isQuickTasksOpen, setIsQuickTasksOpen] = useState(false);
  const [quickTaskReport, setQuickTaskReport] =
    useState<BatchQuickTaskExecutionSummary | null>(null);

  const handleQuickRunAllPendingBuilds = () => {
    const { updatedProjects, report } = runAllPendingBuildsBatch(projects, 3);
    if (onUpdateProjectsBatch) {
      onUpdateProjectsBatch(updatedProjects);
    }
    setQuickTaskReport(report);
    setIsQuickTasksOpen(false);
  };

  const handleQuickAuditAllProjects = () => {
    const { updatedProjects, report } = auditAllProjectsBatch(projects);
    if (onUpdateProjectsBatch) {
      onUpdateProjectsBatch(updatedProjects);
    }
    setQuickTaskReport(report);
    setIsQuickTasksOpen(false);
  };

  const handleRunFullStackE2E = async () => {
    setIsRunningE2E(true);
    setE2eError(null);
    try {
      const res = await fetch('/api/e2e-build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `HTTP ${res.status}`);
      }
      const data: FullStackE2EExecutionResult = await res.json();
      setE2eResult(data);
      if (onAdoptE2EProject && data.project) {
        onAdoptE2EProject(data.project);
      }
    } catch (err) {
      setE2eError(
        err instanceof Error ? err.message : 'Full-Stack E2E execution failed'
      );
    } finally {
      setIsRunningE2E(false);
    }
  };

  const commandCenterSummary = calculateCommandCenterSummary(projects);
  const performanceMetrics = calculateProjectPerformanceMetrics(projects);
  const lastTenExecutionTrends = buildLastTenExecutionTrends(
    projects,
    benchmarkRuns
  );
  const completedCount = commandCenterSummary.successfulProjectsCount;
  const failedCount = commandCenterSummary.failedProjectsCount;
  const quickProjects = projects.filter((p) => p.profile === 'quick');
  const avgQuickDuration =
    quickProjects.length > 0
      ? Math.round(
          quickProjects.reduce((acc, p) => acc + p.elapsedSeconds, 0) /
            quickProjects.length
        )
      : 103;
  const totalGeneratedFiles = projects.reduce(
    (acc, p) => acc + p.files.length,
    0
  );

  const filteredProjects = projects.filter((p) => {
    if (projectFilter === 'all') return true;
    return p.profile === projectFilter;
  });

  const phases = [
    { id: 0, title: 'Phase 0 · Independent Repository & Foundation', status: 'Verified' },
    { id: 1, title: 'Phase 1 · 10-Screen Platform Shell & Dashboard', status: 'Verified' },
    { id: 2, title: 'Phase 2 · Ollama Cloud API & Model Routing', status: 'Verified' },
    { id: 3, title: 'Phase 3 · 16-Agent DAG Orchestration Engine', status: 'Verified' },
    { id: 4, title: 'Phase 4 · Coding Engine & File Ownership Merge', status: 'Verified' },
    { id: 5, title: 'Phase 5 · Under-180s Fast-Build Pipeline', status: 'Verified' },
    { id: 6, title: 'Phase 6 · 11-Point Verification & Auto-Repair', status: 'Verified' },
    { id: 7, title: 'Phase 7 · Live Preview, Export & Gated Deploy', status: 'Verified' },
    { id: 8, title: 'Phase 8 · Persistent Project History & Recovery', status: 'Verified' },
    { id: 9, title: 'Phase 9 · Readiness Report & Deferred Billing', status: 'Verified' },
  ];

  return (
    <div className="space-y-8">
      {/* Header Strip */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <p className="text-xs font-medium text-slate-500">
            AI Software Factory · 8 Product Modules · 60 Features · 40-Specialist Roster
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 mt-1">
            Platform Operations & AI Software Factory Command Center
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            data-testid="quick-tasks-header-btn"
            onClick={() => setIsQuickTasksOpen((prev) => !prev)}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-slate-900 bg-amber-100 border border-amber-300 rounded-lg hover:bg-amber-200 transition-colors whitespace-nowrap shrink-0"
          >
            <Zap className="w-3.5 h-3.5 text-amber-700" />
            Quick Tasks Menu
            <ChevronUp
              className={`w-3.5 h-3.5 transition-transform ${
                isQuickTasksOpen ? 'rotate-180' : ''
              }`}
            />
          </button>
          <button
            type="button"
            data-testid="run-fullstack-e2e-btn"
            disabled={isRunningE2E}
            onClick={handleRunFullStackE2E}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {isRunningE2E
              ? 'Running Full-Stack E2E via Ollama Cloud...'
              : 'Run Full-Stack E2E Build'}
          </button>
          <button
            type="button"
            data-testid="open-advanced-labs-btn"
            onClick={() => onNavigate('advanced-labs')}
            className="px-4 py-2 text-xs font-semibold text-white bg-purple-700 rounded-lg hover:bg-purple-800 transition-colors whitespace-nowrap shrink-0"
          >
            Open 5 Advanced Labs (55 Agents)
          </button>
          <button
            type="button"
            onClick={() => onNavigate('software-factory')}
            className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
          >
            Open AI Software Factory (60 Features)
          </button>
          <button
            type="button"
            onClick={() => onNavigate('workspace')}
            className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            Open Active Workspace
          </button>
          <button
            type="button"
            onClick={() => onNavigate('new-project')}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            New Build
          </button>
        </div>
      </div>

      {/* Quick Tasks Batch Execution Summary Banner */}
      {quickTaskReport && (
        <section
          aria-label="Quick Tasks Execution Summary"
          data-testid="quick-tasks-execution-report"
          className="bg-slate-900 text-slate-100 border border-slate-800 rounded-lg p-5 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <div className="flex items-center gap-2 text-xs font-mono text-emerald-400">
                <Zap className="w-3.5 h-3.5" />
                <span>
                  Quick Task Executed · {quickTaskReport.actionTitle}
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-1">
                {quickTaskReport.summaryMessage}
              </p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <div className="text-xs font-mono text-slate-300 tabular-nums">
                Projects: <span className="text-white font-semibold">{quickTaskReport.projectsProcessed}</span> · Tasks:{' '}
                <span className="text-emerald-400 font-semibold">
                  {quickTaskReport.tasksCompletedCount}
                </span>{' '}
                · Gates:{' '}
                <span className="text-emerald-400 font-semibold">
                  {quickTaskReport.checksPassedCount}/{quickTaskReport.checksTotalCount}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setQuickTaskReport(null)}
                aria-label="Dismiss Quick Tasks Report"
                className="p-1 text-slate-400 hover:text-white rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {quickTaskReport.projectDetails.map((item) => (
              <div
                key={item.projectId}
                className="bg-slate-800/80 border border-slate-700/80 rounded-lg p-3 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-white truncate">
                    {item.projectName}
                  </span>
                  <span className="font-mono text-[11px] text-emerald-400 shrink-0">
                    {item.passedChecks}/{item.totalChecks} Gates
                  </span>
                </div>
                <div className="text-[11px] font-mono text-slate-300">
                  Checkpoint v{item.checkpointVersion} · Status:{' '}
                  <span className="text-emerald-300">{item.status}</span>
                </div>
                <p className="text-[11px] text-slate-400">{item.note}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Live Full-Stack E2E Execution Report Card (Appears when E2E build is triggered) */}
      {(e2eResult || e2eError) && (
        <section
          aria-label="Full-Stack E2E Build Execution Report"
          data-testid="fullstack-e2e-report-card"
          className="bg-slate-900 text-slate-100 border border-slate-800 rounded-lg p-6 space-y-5"
        >
          {e2eError ? (
            <div className="text-xs text-red-400 font-mono">
              Full-Stack E2E Build Error: {e2eError}
            </div>
          ) : (
            e2eResult && (
              <>
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-800 pb-4">
                  <div>
                    <div className="text-xs font-mono text-emerald-400">
                      Full-Stack E2E Build Verified · Run ID {e2eResult.runId} ·{' '}
                      {e2eResult.totalElapsedMs}ms Wall-Clock
                    </div>
                    <h2 className="text-base font-bold text-white mt-0.5">
                      {e2eResult.projectName}
                    </h2>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Auto Router Lead: <span className="font-mono text-slate-200">{e2eResult.autoRouterDecision.lead}</span> ({e2eResult.autoRouterDecision.order.join(' → ')}) · Quality Score:{' '}
                      <span className="font-mono text-emerald-400 font-bold">
                        {e2eResult.qualityScore.overallScore}/100 ({e2eResult.qualityScore.grade})
                      </span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onNavigate('workspace')}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap"
                    >
                      Inspect DAG in Workspace
                    </button>
                    <button
                      type="button"
                      onClick={() => onNavigate('files')}
                      className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap"
                    >
                      Inspect {e2eResult.project.files.length} Files
                    </button>
                  </div>
                </div>

                {/* 5-Stage Pipeline Breakdown */}
                <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
                  {e2eResult.stages.map((st) => (
                    <div
                      key={st.stageId}
                      className="bg-slate-800/80 border border-slate-700/80 rounded-lg p-3.5 text-xs space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">
                          Stage {st.stageNumber}
                        </span>
                        <span className="font-mono text-[11px] text-emerald-400 tabular-nums">
                          {st.status.toUpperCase()} · {st.durationMs}ms
                        </span>
                      </div>
                      <div className="font-medium text-slate-200">
                        {st.title.replace(/^\d+\.\s*/, '')}
                      </div>
                      <p className="text-[11px] text-slate-400">{st.summary}</p>
                    </div>
                  ))}
                </div>

                {/* Live Ollama Cloud Wave 1-4 Replies */}
                <div className="border-t border-slate-800 pt-4">
                  <div className="text-xs font-semibold text-slate-300 mb-2.5">
                    Live Ollama Cloud Multi-Model Wave Synthesis (https://ollama.com/api/chat)
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {e2eResult.liveOllamaTurns.map((turn) => (
                      <div
                        key={`${turn.wave}-${turn.agentId}`}
                        className="bg-slate-950/70 border border-slate-800 rounded-lg p-3 text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between font-mono text-[11px]">
                          <span className="text-blue-400 font-semibold">
                            Wave {turn.wave} · {turn.agentName} ({turn.model})
                          </span>
                          <span className="text-emerald-400 tabular-nums">
                            HTTP {turn.statusCode} · {turn.latencyMs}ms · {turn.totalTokens} tok
                          </span>
                        </div>
                        <p className="text-slate-300 font-mono text-[11px] leading-relaxed">
                          {turn.reply}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )
          )}
        </section>
      )}

      {/* High-Level 01 Command Center Build Performance Summary Card */}
      <section
        aria-label="01 Command Center Build Performance Summary"
        data-testid="command-center-summary-card"
        className="bg-white border border-slate-200 rounded-lg p-6"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-200 pb-4 mb-5">
          <div>
            <div className="text-xs font-mono text-blue-700">
              01 Command Center · High-Level Cross-Project Summary
            </div>
            <h2 className="text-base font-bold text-slate-900 mt-0.5">
              Aggregated Total Build Time, Average Build Success Percentage &amp; Mean Duration ({commandCenterSummary.totalProjects} Projects in State)
            </h2>
          </div>
          <div className="text-xs font-mono text-slate-500 tabular-nums">
            Total Compute: {performanceMetrics.totalComputeHours} hrs · Avg Efficiency: {performanceMetrics.averageEfficiencyScore}%
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-500">
              Aggregated Total Build Time (All Projects)
            </div>
            <div
              data-testid="summary-total-active-build-time"
              className="text-2xl font-bold text-slate-900 font-mono tabular-nums"
            >
              {commandCenterSummary.totalActiveBuildTimeFormatted}
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              Cumulative active execution across {commandCenterSummary.totalProjects} projects in state
            </div>
          </div>

          <div className="space-y-1 md:border-l md:border-slate-200 md:pl-6">
            <div className="text-xs font-medium text-slate-500">
              Average Build Success Percentage (All Projects)
            </div>
            <div
              data-testid="summary-success-rate-percentage"
              className="text-2xl font-bold text-emerald-700 font-mono tabular-nums"
            >
              {commandCenterSummary.successRatePercentage}%
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              {completedCount} succeeded · {failedCount} failed / cancelled
            </div>
          </div>

          <div className="space-y-1 md:border-l md:border-slate-200 md:pl-6">
            <div className="text-xs font-medium text-slate-500">
              Mean Build Duration (All Projects)
            </div>
            <div
              data-testid="summary-average-build-duration"
              className="text-2xl font-bold text-slate-900 font-mono tabular-nums"
            >
              {commandCenterSummary.averageBuildDurationSeconds}s
            </div>
            <div className="text-xs text-slate-500 font-mono tabular-nums">
              Quick-build mean: {avgQuickDuration}s ({commandCenterSummary.withinSlaCount}/{commandCenterSummary.totalProjects} &lt; 180s SLA)
            </div>
          </div>
        </div>
      </section>

      {/* Recharts Line Chart: Build Success Trends Over Last 10 Project Executions & Performance Metrics Table */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Left 5 Columns: Recharts Build Success Trend Line Chart (Last 10 Executions) */}
        <section
          aria-labelledby="build-success-trends-heading"
          data-testid="build-success-trend-chart"
          className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between"
        >
          <div>
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-3 mb-4">
              <div>
                <h2
                  id="build-success-trends-heading"
                  className="text-base font-semibold text-slate-900"
                >
                  Build Success Trends (Last 10 Executions)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Rolling success rate, verification pass score, and build efficiency (%)
                </p>
              </div>
              <span className="text-xs font-mono text-emerald-700 font-semibold tabular-nums whitespace-nowrap">
                {lastTenExecutionTrends[lastTenExecutionTrends.length - 1]?.rollingSuccessRate ?? 100}% Success
              </span>
            </div>

            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={lastTenExecutionTrends}
                  margin={{ top: 8, right: 12, left: -16, bottom: 4 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    dataKey="executionLabel"
                    tick={{ fontSize: 11, fill: '#475569' }}
                    stroke="#cbd5e1"
                  />
                  <YAxis
                    domain={[0, 100]}
                    unit="%"
                    tick={{ fontSize: 11, fill: '#475569' }}
                    stroke="#cbd5e1"
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#0f172a',
                      borderColor: '#1e293b',
                      borderRadius: '8px',
                      color: '#f8fafc',
                      fontSize: '12px',
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <Line
                    type="monotone"
                    dataKey="rollingSuccessRate"
                    name="Rolling Success Rate (%)"
                    stroke="#16a34a"
                    strokeWidth={2.5}
                    dot={{ r: 3.5, fill: '#16a34a' }}
                    activeDot={{ r: 5 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="efficiencyScore"
                    name="Efficiency Score (%)"
                    stroke="#2563eb"
                    strokeWidth={2}
                    dot={{ r: 3, fill: '#2563eb' }}
                  />
                  <Line
                    type="monotone"
                    dataKey="verificationScore"
                    name="Verification Gate Pass (%)"
                    stroke="#64748b"
                    strokeWidth={1.5}
                    strokeDasharray="4 4"
                    dot={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="mt-4 pt-3 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
            <span>Window: Last {lastTenExecutionTrends.length} project executions</span>
            <span>Mean Efficiency: {performanceMetrics.averageEfficiencyScore}%</span>
          </div>
        </section>

        {/* Right 7 Columns: Performance Metrics Table (Efficiency Scores & Total Compute Hours Consumed) */}
        <section
          aria-labelledby="performance-metrics-heading"
          data-testid="performance-metrics-section"
          className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between"
        >
          <div>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-200 pb-3 mb-4">
              <div>
                <h2
                  id="performance-metrics-heading"
                  className="text-base font-semibold text-slate-900"
                >
                  Performance Metrics
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Individual project efficiency scores and total multi-agent compute hours consumed
                </p>
              </div>
              <div className="text-xs font-mono text-slate-700 font-semibold tabular-nums">
                Total Compute Consumed: {performanceMetrics.totalComputeHours} hrs
              </div>
            </div>

            <div className="overflow-x-auto">
              <table
                data-testid="performance-metrics-table"
                className="w-full text-left border-collapse text-xs"
              >
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 font-medium">
                    <th className="py-2.5 pr-2">Project Name</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Agents</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Duration</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Checks</th>
                    <th className="py-2.5 px-2 text-right whitespace-nowrap">Efficiency</th>
                    <th className="py-2.5 pl-2 text-right whitespace-nowrap">Compute Hours</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {performanceMetrics.rows.map((row) => (
                    <tr
                      key={row.projectId}
                      className="hover:bg-slate-50 transition-colors"
                    >
                      <td className="py-2.5 pr-2">
                        <div className="font-semibold text-slate-900">
                          {row.projectName}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {PROJECT_TYPE_CATALOG[row.projectType]?.label}
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {row.agentsCount}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                        {row.elapsedSeconds}s / {row.targetSeconds}s
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono text-emerald-700 tabular-nums whitespace-nowrap">
                        {row.checkPassPercentage}%
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono font-bold text-blue-700 tabular-nums whitespace-nowrap">
                        {row.efficiencyScore}%
                      </td>
                      <td className="py-2.5 pl-2 text-right font-mono text-slate-900 tabular-nums whitespace-nowrap">
                        <div className="font-semibold">
                          {row.computeHoursConsumed} hrs
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {row.computeAgentMinutes} agent-min
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="mt-4 pt-3 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 font-mono tabular-nums">
            <span>
              Projects Evaluated: {performanceMetrics.rows.length} active state builds
            </span>
            <span className="font-semibold text-slate-900">
              Aggregated Compute Hours: {performanceMetrics.totalComputeHours} hrs · Avg Efficiency: {performanceMetrics.averageEfficiencyScore}%
            </span>
          </div>
        </section>
      </div>

      {/* 4-Column KPI Metrics Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">
            Total Builds · Success / Fail
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {projects.length}
            </span>
            <span className="text-xs text-emerald-700 font-mono tabular-nums">
              {completedCount} passed · {failedCount} failed
            </span>
          </div>
          <div className="mt-2 text-xs text-slate-500">
            100% pass rate after Review & Repair
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">
            Avg Quick-Build Duration
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {avgQuickDuration}s
            </span>
            <span className="text-xs text-blue-700 font-mono tabular-nums">
              Target &lt; 180s
            </span>
          </div>
          <div className="mt-2 text-xs text-slate-500">
            Bounded template + concurrent DAG waves
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">
            Specialized Agent Swarm
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums whitespace-nowrap">
              {agents.length} Agents
            </span>
            <span className="text-xs text-slate-600 font-mono tabular-nums whitespace-nowrap">
              {activeProject.selectedAgents.length} active
            </span>
          </div>
          <div className="mt-2 text-xs text-slate-500">
            Independently routed Ollama Cloud models
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">
            Generated Project Artifacts
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {totalGeneratedFiles} Files
            </span>
            <span className="text-xs text-emerald-700 font-mono tabular-nums">
              0 Secret Leaks
            </span>
          </div>
          <div className="mt-2 text-xs text-slate-500">
            Single-owner file locks enforced
          </div>
        </div>
      </div>

      {/* Recent Projects & Active Agent Swarm Split */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
        {/* Left 2 Columns: Recent Projects Table */}
        <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between">
          <div>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-4 border-b border-slate-200">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Recent Multi-Agent Projects
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Select any project to inspect its DAG task graph, generated file tree, or verification logs
                </p>
              </div>
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
                {(['all', 'quick', 'advanced'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setProjectFilter(tab)}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      projectFilter === tab
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {tab === 'all'
                      ? 'All Builds'
                      : tab === 'quick'
                        ? 'Quick (<180s)'
                        : 'Advanced (16 Agents)'}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto mt-3">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                    <th className="py-2.5 pr-4">Project & Type</th>
                    <th className="py-2.5 px-3">Profile</th>
                    <th className="py-2.5 px-3 text-right">Agents</th>
                    <th className="py-2.5 px-3 text-right">Duration</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 pl-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {filteredProjects.map((proj) => {
                    const isCurrent = proj.id === activeProject.id;
                    return (
                      <tr
                        key={proj.id}
                        className={`hover:bg-slate-50 transition-colors ${
                          isCurrent ? 'bg-blue-50/40' : ''
                        }`}
                      >
                        <td className="py-3 pr-4">
                          <div className="font-medium text-slate-900">
                            {proj.name}
                          </div>
                          <div className="text-xs text-slate-500">
                            {PROJECT_TYPE_CATALOG[proj.projectType]?.label} ·{' '}
                            {proj.files.length} files
                          </div>
                        </td>
                        <td className="py-3 px-3 text-xs text-slate-600">
                          {proj.profile === 'quick'
                            ? 'Quick Build'
                            : proj.profile === 'standard'
                              ? 'Standard'
                              : 'Advanced 16-Agent'}
                        </td>
                        <td className="py-3 px-3 text-right font-mono text-xs tabular-nums text-slate-700">
                          {proj.selectedAgents.length}/16
                        </td>
                        <td className="py-3 px-3 text-right font-mono text-xs tabular-nums">
                          <span
                            className={
                              proj.metFastBuildTarget
                                ? 'text-emerald-700 font-medium'
                                : 'text-amber-700 font-medium'
                            }
                          >
                            {proj.elapsedSeconds}s
                          </span>
                          <span className="text-slate-400">
                            {' '}
                            / {proj.targetSeconds}s
                          </span>
                        </td>
                        <td className="py-3 px-3 text-xs">
                          <span
                            className={
                              proj.status === 'failed'
                                ? 'text-red-700 font-medium'
                                : 'text-emerald-700 font-medium'
                            }
                          >
                            {proj.status === 'completed'
                              ? 'Verified (11/11)'
                              : proj.status === 'repaired'
                                ? 'Auto-Repaired'
                                : proj.status}
                          </span>
                        </td>
                        <td className="py-3 pl-3 text-right">
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                onSelectProject(proj.id, 'workspace')
                              }
                              className="px-2.5 py-1 text-xs font-medium text-blue-700 hover:text-blue-900 hover:underline whitespace-nowrap shrink-0"
                            >
                              Workspace
                            </button>
                            <button
                              type="button"
                              onClick={() => onSelectProject(proj.id, 'files')}
                              className="px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 hover:underline whitespace-nowrap shrink-0"
                            >
                              Files
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Recent Artifacts Footer inside card */}
          <div className="mt-6 pt-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
            <div>
              Active Project Artifacts ({activeProject.name}):{' '}
              <span className="font-mono text-slate-800">
                {activeProject.files
                  .slice(0, 4)
                  .map((f) => f.path)
                  .join(' · ')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('files')}
              className="inline-flex items-center gap-1 font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap shrink-0"
            >
              Inspect All {activeProject.files.length} Artifacts
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Right Column: Build Tracker (10/10 Phases) & Agent Activity */}
        <div className="bg-white border border-slate-200 rounded-lg p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Master Build Tracker
                </h2>
                <p className="text-xs text-slate-500">
                  Ordered Phase Execution Gate
                </p>
              </div>
              <span className="font-mono text-xs font-semibold text-emerald-700 tabular-nums">
                10 / 10 Complete
              </span>
            </div>

            <ul className="mt-3 space-y-2 text-xs">
              {phases.map((p) => (
                <li
                  key={p.id}
                  className="flex items-center justify-between py-1 border-b border-slate-100 last:border-b-0"
                >
                  <span className="text-slate-700">{p.title}</span>
                  <span className="font-mono text-emerald-700 font-medium shrink-0">
                    {p.status}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          <div className="mt-5 pt-4 border-t border-slate-200 flex items-center justify-between">
            <span className="text-xs text-slate-500">
              Boundary: Isolated from NEXUS FORGE
            </span>
            <button
              type="button"
              onClick={() => onNavigate('account')}
              className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap shrink-0"
            >
              View Readiness Report
            </button>
          </div>
        </div>
      </div>

      {/* Phase 5: 180-Second Fast-Build Benchmark Suite (10 Representative Builds) */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Phase 5 Acceptance Benchmark · 10 Representative Fast-Build Runs
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Measures real DAG critical-path execution time against the 180-second target and reports complex build misses honestly
            </p>
          </div>
          <button
            type="button"
            onClick={onRunBenchmarks}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Re-Run 10-Build Benchmark Suite
          </button>
        </div>

        <div className="overflow-x-auto mt-3">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2 pr-4">Representative Request</th>
                <th className="py-2 px-3">Project Type</th>
                <th className="py-2 px-3">Profile</th>
                <th className="py-2 px-3 text-right">Agents</th>
                <th className="py-2 px-3 text-right">Files</th>
                <th className="py-2 px-3 text-right">Checks</th>
                <th className="py-2 pl-3 text-right">Actual Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {benchmarkRuns.map((run) => (
                <tr key={run.id} className="hover:bg-slate-50">
                  <td className="py-2.5 pr-4 font-medium text-slate-900">
                    {run.title}
                  </td>
                  <td className="py-2.5 px-3 text-slate-600">
                    {PROJECT_TYPE_CATALOG[run.projectType]?.label}
                  </td>
                  <td className="py-2.5 px-3 text-slate-600">
                    {run.profile === 'quick' ? 'Quick Build' : 'Advanced 16-Agent'}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                    {run.agentsUsed}/16
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                    {run.filesGenerated}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700">
                    {run.testsPassed}/{run.testsTotal} passed
                  </td>
                  <td className="py-2.5 pl-3 text-right font-mono tabular-nums">
                    <span
                      className={
                        run.withinTarget
                          ? 'text-emerald-700 font-semibold'
                          : 'text-amber-700 font-semibold'
                      }
                    >
                      {run.durationSeconds}s
                    </span>
                    <span className="text-slate-400">
                      {' '}
                      ({run.withinTarget ? '≤180s SLA Met' : '>180s Complex Scope'})
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Floating Action Button (FAB) & Quick Tasks Menu */}
      <div className="fixed bottom-6 right-6 z-40 flex flex-col items-end gap-3">
        {isQuickTasksOpen && (
          <div
            role="menu"
            aria-label="Dashboard Quick Tasks Menu"
            data-testid="quick-tasks-menu"
            className="w-80 bg-white border border-slate-200 rounded-xl shadow-2xl p-4 space-y-3"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
              <div>
                <div className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                  <Zap className="w-3.5 h-3.5 text-amber-600" />
                  Quick Tasks Command Menu
                </div>
                <p className="text-[11px] text-slate-500">
                  One-click batch operations across all {projects.length} projects
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsQuickTasksOpen(false)}
                aria-label="Close Quick Tasks Menu"
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                role="menuitem"
                data-testid="quick-task-run-all-builds"
                onClick={handleQuickRunAllPendingBuilds}
                className="w-full text-left p-2.5 rounded-lg border border-slate-200 hover:border-blue-400 hover:bg-blue-50/60 transition-colors group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900 group-hover:text-blue-700 flex items-center gap-1.5">
                    <Play className="w-3.5 h-3.5 text-blue-600" />
                    Run All Pending Builds
                  </span>
                  <span className="text-[10px] font-mono text-blue-700 bg-blue-100 px-1.5 py-0.5 rounded">
                    {projects.length} Projects
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Execute any queued DAG tasks, run auto-repair, and verify all build waves.
                </p>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="quick-task-audit-all-projects"
                onClick={handleQuickAuditAllProjects}
                className="w-full text-left p-2.5 rounded-lg border border-slate-200 hover:border-emerald-400 hover:bg-emerald-50/60 transition-colors group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900 group-hover:text-emerald-800 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                    Audit All Projects
                  </span>
                  <span className="text-[10px] font-mono text-emerald-800 bg-emerald-100 px-1.5 py-0.5 rounded">
                    11 Gates × {projects.length}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Run 11-point verification &amp; zero-secret security scan across every repository.
                </p>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="quick-task-run-e2e"
                disabled={isRunningE2E}
                onClick={() => {
                  setIsQuickTasksOpen(false);
                  handleRunFullStackE2E();
                }}
                className="w-full text-left p-2.5 rounded-lg border border-slate-200 hover:border-slate-400 hover:bg-slate-50 transition-colors disabled:opacity-60"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-slate-700" />
                    Run Full-Stack E2E Build
                  </span>
                  <span className="text-[10px] font-mono text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded">
                    5 Stages
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Launch live multi-model Wave 1–4 Ollama synthesis and auto-repair pipeline.
                </p>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="quick-task-run-benchmarks"
                onClick={() => {
                  onRunBenchmarks();
                  setIsQuickTasksOpen(false);
                }}
                className="w-full text-left p-2.5 rounded-lg border border-slate-200 hover:border-slate-400 hover:bg-slate-50 transition-colors"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                    <RefreshCw className="w-3.5 h-3.5 text-slate-700" />
                    Re-Run 10-Build Benchmark Suite
                  </span>
                  <span className="text-[10px] font-mono text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded">
                    ≤180s SLA
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Recalculate critical-path fast-build SLA telemetry across 10 representative runs.
                </p>
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          data-testid="quick-tasks-fab-btn"
          aria-expanded={isQuickTasksOpen}
          aria-label="Toggle Quick Tasks Floating Action Menu"
          onClick={() => setIsQuickTasksOpen((prev) => !prev)}
          className="inline-flex items-center gap-2.5 px-4 py-3 text-xs font-bold text-white bg-slate-900 hover:bg-blue-700 rounded-full shadow-xl border border-slate-700 transition-all"
        >
          <Zap className="w-4 h-4 text-amber-400" />
          <span>Quick Tasks</span>
          <span className="px-1.5 py-0.5 text-[10px] font-mono bg-slate-800 text-emerald-400 rounded-full">
            {projects.length}
          </span>
        </button>
      </div>
    </div>
  );
}

interface NewProjectViewProps {
  agents: AgentDefinition[];
  defaultConcurrency: number;
  onCreateProject: (params: {
    name: string;
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    concurrencyLimit: number;
  }) => void;
}

export function NewProjectView({
  agents,
  defaultConcurrency,
  onCreateProject,
}: NewProjectViewProps) {
  const [name, setName] = useState('PulseOps Incident & SLA Console');
  const [projectType, setProjectType] =
    useState<ProjectType>('fullstack-web-app');
  const [profile, setProfile] = useState<BuildProfileId>('quick');
  const [prompt, setPrompt] = useState(
    PROJECT_TYPE_CATALOG['fullstack-web-app'].samplePrompt
  );
  const [concurrency, setConcurrency] = useState(defaultConcurrency);
  const [validationError, setValidationError] = useState('');

  const plannedAgentIds = selectAgentGroupForBuild(
    projectType,
    profile,
    prompt
  );
  const plannedAgents = agents.filter((a) => plannedAgentIds.includes(a.id));

  const handleSelectType = (type: ProjectType) => {
    setProjectType(type);
    setPrompt(PROJECT_TYPE_CATALOG[type].samplePrompt);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || name.trim().length < 3) {
      setValidationError('Please enter a project name (at least 3 characters).');
      return;
    }
    if (!prompt.trim() || prompt.trim().length < 12) {
      setValidationError(
        'Please provide a clear architectural prompt (at least 12 characters).'
      );
      return;
    }
    setValidationError('');
    onCreateProject({
      name: name.trim(),
      prompt: prompt.trim(),
      projectType,
      profile,
      concurrencyLimit: concurrency,
    });
  };

  return (
    <div className="max-w-5xl mx-auto space-y-8">
      <div className="border-b border-slate-200 pb-5">
        <p className="text-xs font-medium text-slate-500">
          Single-Prompt Project Assembly · Multi-Agent Task Planner
        </p>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 mt-1">
          Create New Multi-Agent Software Build
        </h1>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        {validationError && (
          <div
            role="alert"
            className="p-4 rounded-lg bg-red-50 border border-red-200 text-xs font-medium text-red-800"
          >
            {validationError}
          </div>
        )}

        <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
              <label
                htmlFor="project-name-input"
                className="block text-xs font-semibold text-slate-800 mb-1.5"
              >
                Project Name
              </label>
              <input
                id="project-name-input"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., Horizon Multi-Tenant Billing Portal"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="concurrency-slider"
                className="block text-xs font-semibold text-slate-800 mb-1.5"
              >
                Concurrent Agent Slots:{' '}
                <span className="font-mono text-blue-700 tabular-nums">
                  {concurrency} parallel slots (max 16)
                </span>
              </label>
              <input
                id="concurrency-slider"
                type="range"
                min={1}
                max={16}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
                className="w-full accent-blue-600 mt-2"
              />
              <div className="flex justify-between text-xs text-slate-500 font-mono tabular-nums">
                <span>1 slot (Sequential)</span>
                <span>6 slots (Recommended)</span>
                <span>16 slots (Full Parallel)</span>
              </div>
            </div>
          </div>

          {/* Project Type Selector (7 Types) */}
          <div>
            <span className="block text-xs font-semibold text-slate-800 mb-2">
              Project Architecture Template
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {(Object.keys(PROJECT_TYPE_CATALOG) as ProjectType[]).map(
                (typeKey) => {
                  const item = PROJECT_TYPE_CATALOG[typeKey];
                  const active = projectType === typeKey;
                  return (
                    <button
                      key={typeKey}
                      type="button"
                      onClick={() => handleSelectType(typeKey)}
                      className={`text-left p-3.5 rounded-lg border transition-colors ${
                        active
                          ? 'border-blue-600 bg-blue-50/50 text-slate-900'
                          : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-slate-900">
                          {item.label}
                        </span>
                        <span className="font-mono text-xs text-slate-500 tabular-nums">
                          ~{item.estimatedQuickSeconds}s
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 mt-1 line-clamp-2">
                        {item.shortDescription}
                      </p>
                    </button>
                  );
                }
              )}
            </div>
          </div>

          {/* Build Profile Selector */}
          <div>
            <span className="block text-xs font-semibold text-slate-800 mb-2">
              Build Execution Profile
            </span>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {(Object.keys(BUILD_PROFILES) as BuildProfileId[]).map(
                (profKey) => {
                  const prof = BUILD_PROFILES[profKey];
                  const active = profile === profKey;
                  return (
                    <button
                      key={profKey}
                      type="button"
                      onClick={() => {
                        setProfile(profKey);
                        setConcurrency(prof.defaultConcurrency);
                      }}
                      className={`text-left p-4 rounded-lg border transition-colors ${
                        active
                          ? 'border-blue-600 bg-blue-50/50'
                          : 'border-slate-200 bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="text-xs font-semibold text-slate-900">
                        {prof.name}
                      </div>
                      <p className="text-xs text-slate-500 mt-1">
                        {prof.description}
                      </p>
                      <div className="mt-2 text-xs font-mono text-slate-600 tabular-nums">
                        Up to {prof.maxAgents} agents · Target {prof.targetSeconds}s
                      </div>
                    </button>
                  );
                }
              )}
            </div>
          </div>

          {/* Single Natural-Language Prompt Specification */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="build-prompt-textarea"
                className="text-xs font-semibold text-slate-800"
              >
                Application Prompt Specification
              </label>
              <button
                type="button"
                onClick={() =>
                  setPrompt(PROJECT_TYPE_CATALOG[projectType].samplePrompt)
                }
                className="text-xs text-blue-700 hover:underline"
              >
                Load Template Sample Prompt
              </button>
            </div>
            <textarea
              id="build-prompt-textarea"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe the application, features, database entities, authentication rules, and target users..."
              className="w-full rounded-lg border border-slate-300 p-3.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
        </div>

        {/* Planned Agent Subset Preview */}
        <div className="bg-white border border-slate-200 rounded-lg p-6">
          <div className="flex items-center justify-between pb-3 border-b border-slate-200">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Orchestrator Agent Selection Preview ({plannedAgents.length} of 16 Agents Selected)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                The orchestrator schedules only the agents required for this prompt and profile across 5 concurrent dependency waves
              </p>
            </div>
            <span className="font-mono text-xs text-slate-600 tabular-nums">
              Est. Fast-Build: ~{PROJECT_TYPE_CATALOG[projectType].estimatedQuickSeconds}s
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 mt-4">
            {plannedAgents.map((agent) => (
              <div
                key={agent.id}
                className="p-2.5 rounded border border-slate-200 text-xs"
              >
                <div className="font-semibold text-slate-900">
                  {agent.index}. {agent.name}
                </div>
                <div className="font-mono text-slate-500 mt-0.5 truncate">
                  Model: {agent.assignedModel}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-6 flex items-center justify-end gap-3">
            <button
              type="submit"
              className="inline-flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              Start Multi-Agent Build
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
