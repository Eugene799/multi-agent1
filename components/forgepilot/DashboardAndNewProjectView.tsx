'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILD_PROFILES,
  BUILD_PROMPT_MAX_CHARS,
  PLATFORM_CONFIG,
  PROJECT_TYPE_CATALOG,
} from '@/lib/forgepilot/config';
import { inferBuildFormFromPrompt } from '@/lib/forgepilot/build-prompt-autofill';
import {
  auditAllProjectsBatch,
  buildLastTenExecutionTrends,
  calculateCommandCenterSummary,
  calculateProjectPerformanceMetrics,
  MIN_AVERAGE_SAMPLE,
  runAllPendingBuildsBatch,
  selectAgentGroupForBuild,
  summarizeVerificationChecks,
  type BatchQuickTaskExecutionSummary,
} from '@/lib/forgepilot/engine';
import {
  CartesianGrid,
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
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Clock,
  FileCode2,
  FolderGit2,
  Gauge,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';

/* ------------------------------------------------------------------ */
/* Shared primitives                                                   */
/* ------------------------------------------------------------------ */

function StatusPill({ status }: { status: BuildProject['status'] }) {
  const map: Record<BuildProject['status'], { label: string; className: string }> = {
    completed: { label: 'Complete', className: 'bg-success-soft text-success' },
    repaired: { label: 'Repaired', className: 'bg-success-soft text-success' },
    running: { label: 'Building', className: 'bg-accent-soft text-accent' },
    failed: { label: 'Failed', className: 'bg-danger-soft text-danger' },
    cancelled: { label: 'Cancelled', className: 'bg-line/70 text-muted' },
  };
  const item = map[status];
  return (
    <span className={`status-pill ${item.className}`}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
      {item.label}
    </span>
  );
}

function Meter({
  value,
  tone = 'accent',
  label,
}: {
  value: number;
  tone?: 'accent' | 'success' | 'warn';
  label: string;
}) {
  const toneClass =
    tone === 'success' ? 'bg-success' : tone === 'warn' ? 'bg-warn' : 'bg-accent';
  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-line"
      role="img"
      aria-label={label}
    >
      <div
        className={`h-full rounded-full ${toneClass} transition-[width] duration-500`}
        style={{ width: `${Math.max(2, Math.min(100, value))}%` }}
      />
    </div>
  );
}

function StatCard({
  label,
  value,
  unit,
  meter,
  meterLabel,
  tone,
  footer,
  testId,
}: {
  label: string;
  value: string;
  unit?: string;
  meter?: number;
  meterLabel?: string;
  tone?: 'accent' | 'success' | 'warn';
  footer: string;
  testId?: string;
}) {
  return (
    <div className="bg-surface p-5" data-testid={testId}>
      <div className="flex items-center justify-between gap-2">
        <span className="eyebrow">{label}</span>
      </div>
      <div className="mt-2 flex items-baseline gap-1.5">
        <span
          className={`font-mono leading-none font-semibold tabular-nums tracking-tight ${
            value.length > 6 ? 'text-[18px]' : 'text-[30px]'
          }`}
        >
          {value}
        </span>
        {unit && <span className="font-mono text-xs uppercase text-muted">{unit}</span>}
      </div>
      {meter !== undefined && (
        <div className="mt-4">
          <Meter value={meter} tone={tone} label={meterLabel ?? ''} />
        </div>
      )}
      <p className="mt-2 text-[12px] leading-snug text-muted">{footer}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Dashboard (Command center)                                          */
/* ------------------------------------------------------------------ */

interface DashboardProps {
  projects: BuildProject[];
  activeProject: BuildProject;
  agents: AgentDefinition[];
  benchmarkRuns: FastBuildBenchmarkRun[];
  onSelectProject: (projectId: string, navigateTo?: NavigationTabId) => void;
  onNavigate: (tab: NavigationTabId) => void;
  onRunBenchmarks: () => void;
  onUpdateProjectsBatch?: (projects: BuildProject[]) => void;
  onMeasureProject?: (
    projectId: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string }>;
}

type ProjectFilter = 'all' | BuildProfileId;

const SLA_TARGET_SECONDS = 180;

export function DashboardView({
  projects,
  activeProject,
  agents,
  benchmarkRuns,
  onSelectProject,
  onNavigate,
  onRunBenchmarks,
  onUpdateProjectsBatch,
  onMeasureProject,
}: DashboardProps) {
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>('all');
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [measureNotice, setMeasureNotice] = useState<string | null>(null);

  const handleMeasureProject = async (projectId: string) => {
    if (!onMeasureProject || isMeasuring) return;
    setIsMeasuring(true);
    const result = await onMeasureProject(projectId);
    setMeasureNotice(
      result.ok
        ? result.notice ?? 'Checks measured.'
        : result.error ?? 'Could not measure this build.'
    );
    setIsMeasuring(false);
  };
  const [isQuickTasksOpen, setIsQuickTasksOpen] = useState(false);
  const [quickTaskReport, setQuickTaskReport] =
    useState<BatchQuickTaskExecutionSummary | null>(null);
  const quickTasksRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isQuickTasksOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (quickTasksRef.current?.contains(event.target as Node)) return;
      setIsQuickTasksOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isQuickTasksOpen]);

  const commandCenterSummary = calculateCommandCenterSummary(projects);
  const performanceMetrics = calculateProjectPerformanceMetrics(projects);
  const lastTenExecutionTrends = buildLastTenExecutionTrends(projects);
  const completedCount = commandCenterSummary.successfulProjectsCount;
  const failedCount = commandCenterSummary.failedProjectsCount;
  const totalGeneratedFiles = projects.reduce((acc, p) => acc + p.files.length, 0);
  // Rows that did not run are left out of the rate, so it cannot read as a pass.
  const checkTotals = projects.reduce(
    (acc, p) => {
      const { ran, passed } = summarizeVerificationChecks(p.checks);
      return { ran: acc.ran + ran, passed: acc.passed + passed };
    },
    { ran: 0, passed: 0 }
  );
  const totalChecks = checkTotals.ran;
  const passedChecks = checkTotals.passed;
  const totalRepairs = projects.reduce((acc, p) => acc + p.repairs.length, 0);
  const checkPassRate =
    totalChecks > 0 ? Math.round((passedChecks / totalChecks) * 100) : null;
  const activeChecks = summarizeVerificationChecks(activeProject.checks);
  const successRate = commandCenterSummary.successRatePercentage;
  const avgDuration = commandCenterSummary.averageBuildDurationSeconds;
  const durationMeter =
    avgDuration === null
      ? null
      : Math.min(100, Math.round((avgDuration / SLA_TARGET_SECONDS) * 100));
  const activeElapsed = activeProject.elapsedSeconds;
  const activeProgress =
    activeElapsed === null
      ? null
      : Math.min(
          100,
          Math.round(
            (activeElapsed / Math.max(activeProject.targetSeconds, 1)) * 100
          )
        );

  const modelDistribution = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of agents) {
      counts.set(agent.assignedModel, (counts.get(agent.assignedModel) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  }, [agents]);

  const recentChecks = useMemo(
    () => activeProject.checks.slice(-4).reverse(),
    [activeProject.checks]
  );

  const filteredProjects = projects.filter((p) =>
    projectFilter === 'all' ? true : p.profile === projectFilter
  );

  const handleQuickRunAllPendingBuilds = () => {
    const { updatedProjects, report } = runAllPendingBuildsBatch(projects, 3);
    onUpdateProjectsBatch?.(updatedProjects);
    setQuickTaskReport(report);
    setIsQuickTasksOpen(false);
  };

  const handleQuickAuditAllProjects = () => {
    const { updatedProjects, report } = auditAllProjectsBatch(projects);
    onUpdateProjectsBatch?.(updatedProjects);
    setQuickTaskReport(report);
    setIsQuickTasksOpen(false);
  };


  return (
    <div className="space-y-6">
      {/* Page header */}
      <header className="relative z-40 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="eyebrow">Operations · Live fleet</p>
          <h1 className="mt-2 text-[28px] leading-tight font-semibold sm:text-[32px]">
            Build operations
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">
            {projects.length} builds tracked across {agents.length} agents, with a{' '}
            <span className="font-mono text-text">{SLA_TARGET_SECONDS}s</span> target per build.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative" ref={quickTasksRef}>
            <button
              type="button"
              data-testid="quick-tasks-header-btn"
              aria-expanded={isQuickTasksOpen}
              aria-haspopup="menu"
              onClick={() => setIsQuickTasksOpen((prev) => !prev)}
              className="btn-secondary"
            >
              <Zap className="h-4 w-4 text-accent" />
              Quick actions
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform duration-150 ${isQuickTasksOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {isQuickTasksOpen && (
              <>
                <div
                  role="menu"
                  aria-label="Quick actions"
                  className="surface absolute right-0 z-30 mt-2 flex w-[min(92vw,360px)] flex-col gap-1 overflow-hidden p-1.5 shadow-pop"
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="quick-task-run-pending-builds"
                    onClick={handleQuickRunAllPendingBuilds}
                    className="flex w-full items-start gap-3 rounded-control p-2.5 text-left transition-colors hover:bg-canvas"
                  >
                    <Play className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                    <span>
                      <span className="block text-[13px] font-medium">Verify &amp; repair checks</span>
                      <span className="mt-0.5 block text-xs leading-snug text-muted">
                        Re-run verification and auto-repair checks without claiming pending agent tasks ran.
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="quick-task-audit-all-projects"
                    onClick={handleQuickAuditAllProjects}
                    className="flex w-full items-start gap-3 rounded-control p-2.5 text-left transition-colors hover:bg-canvas"
                  >
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                    <span>
                      <span className="block text-[13px] font-medium">Audit every build</span>
                      <span className="mt-0.5 block text-xs leading-snug text-muted">
                        Re-run verification and secret scans across the fleet.
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="quick-task-run-benchmarks"
                    onClick={() => {
                      onRunBenchmarks();
                      setIsQuickTasksOpen(false);
                    }}
                    className="flex w-full items-start gap-3 rounded-control p-2.5 text-left transition-colors hover:bg-canvas"
                  >
                    <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                    <span>
                      <span className="block text-[13px] font-medium">Re-run benchmarks</span>
                      <span className="mt-0.5 block text-xs leading-snug text-muted">
                        Recalculate SLA benchmarks from actual workspace projects.
                      </span>
                    </span>
                  </button>
                </div>
              </>
            )}
          </div>


        </div>
      </header>

      {quickTaskReport && (
        <div
          role="status"
          data-testid="quick-task-report"
          className="surface flex items-start justify-between gap-4 p-4 fade-rise"
        >
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
            <div>
              <p className="text-[13px] font-medium">{quickTaskReport.actionTitle}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted">
                {quickTaskReport.summaryMessage}
              </p>
              <p className="mt-1 font-mono text-[11px] text-subtle">
                {quickTaskReport.projectsProcessed} builds · {quickTaskReport.tasksCompletedCount} tasks ·{' '}
                {quickTaskReport.checksPassedCount}/{quickTaskReport.checksTotalCount} checks ·{' '}
                {quickTaskReport.repairsAppliedCount} repairs
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setQuickTaskReport(null)}
            className="icon-btn shrink-0"
            aria-label="Dismiss report"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* KPI band */}
      <section
        aria-label="Fleet summary"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-card border border-line bg-line sm:grid-cols-2 xl:grid-cols-4"
      >
        <StatCard
          label="Builds tracked"
          value={String(commandCenterSummary.totalProjects)}
          meter={100}
          meterLabel="All tracked builds"
          footer={`${completedCount} successful · ${failedCount} failed or cancelled`}
          testId="summary-total-active-build-time"
        />
        <StatCard
          label="Success rate"
          value={successRate === null ? 'no builds yet' : String(successRate)}
          unit={successRate === null ? undefined : '%'}
          meter={successRate ?? undefined}
          meterLabel={successRate === null ? undefined : `${successRate}% of builds successful`}
          tone="success"
          footer={
            successRate === null
              ? 'No builds in this workspace'
              : `${completedCount} of ${commandCenterSummary.totalProjects} completed or repaired`
          }
          testId="summary-success-rate-percentage"
        />
        <StatCard
          label="Mean build time"
          value={
            avgDuration !== null
              ? String(avgDuration)
              : commandCenterSummary.measuredProjectsCount > 0
                ? `needs ${MIN_AVERAGE_SAMPLE} builds`
                : 'not measured'
          }
          unit={avgDuration === null ? undefined : 's'}
          meter={durationMeter ?? undefined}
          meterLabel={
            durationMeter === null
              ? undefined
              : `Mean build time ${avgDuration} seconds against a ${SLA_TARGET_SECONDS} second target`
          }
          tone={durationMeter === null || durationMeter <= 100 ? 'accent' : 'warn'}
          footer={`${commandCenterSummary.withinSlaCount} of ${commandCenterSummary.measuredProjectsCount} measured within the ${SLA_TARGET_SECONDS}s target${avgDuration === null ? ` · mean shown at ${MIN_AVERAGE_SAMPLE} measured builds` : ''}`}
          testId="summary-average-build-duration"
        />
        <StatCard
          label="Mean efficiency"
          value={
            performanceMetrics.averageEfficiencyScore === null
              ? performanceMetrics.scoredProjectsCount > 0
                ? `needs ${MIN_AVERAGE_SAMPLE} builds`
                : 'not measured'
              : String(performanceMetrics.averageEfficiencyScore)
          }
          unit={performanceMetrics.averageEfficiencyScore === null ? undefined : '/100'}
          meter={performanceMetrics.averageEfficiencyScore ?? undefined}
          meterLabel={
            performanceMetrics.averageEfficiencyScore === null
              ? undefined
              : `Average efficiency score ${performanceMetrics.averageEfficiencyScore} out of 100`
          }
          tone={
            performanceMetrics.averageEfficiencyScore === null
              ? 'accent'
              : performanceMetrics.averageEfficiencyScore >= 80
                ? 'success'
                : 'warn'
          }
          footer={`${performanceMetrics.scoredProjectsCount} scored · ${performanceMetrics.measuredProjectsCount} measured with time · ${performanceMetrics.totalComputeHours}h estimated compute${performanceMetrics.averageEfficiencyScore === null ? ` · average shown at ${MIN_AVERAGE_SAMPLE} scored builds` : ''}`}
        />
      </section>

      <div
        data-testid="efficiency-formula"
        className="rounded-card border border-line bg-surface-2 px-4 py-3 text-[11px] leading-relaxed text-muted"
      >
        <p>
          <strong className="text-text">Efficiency score:</strong>{' '}
          {performanceMetrics.efficiencyFormula}
        </p>
        <p className="mt-1 font-mono tabular-nums">
          Measured builds: {performanceMetrics.measuredProjectsCount} · scored builds:{' '}
          {performanceMetrics.scoredProjectsCount} · minimum sample for an average:{' '}
          {performanceMetrics.minimumSampleForAverage}. Mean build time hides below{' '}
          {MIN_AVERAGE_SAMPLE} measured builds; mean efficiency hides below{' '}
          {MIN_AVERAGE_SAMPLE} scored builds.
        </p>
      </div>

      {measureNotice && (
        <div
          role="status"
          data-testid="measure-notice"
          className="rounded-card border border-accent/25 bg-accent-soft px-4 py-3 text-xs leading-relaxed text-text"
        >
          {measureNotice}
        </div>
      )}

      {/* Activity + active build */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <section className="surface lg:col-span-2" aria-label="Build activity">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <h2 className="text-[15px] font-semibold">Build activity</h2>
              <p className="mt-0.5 text-xs text-muted">
                Rolling success, verification and efficiency over the last executions.
              </p>
            </div>
            <div className="flex items-center gap-4 text-[11px] text-muted">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded bg-accent" /> Success
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded bg-ink" /> Verification
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 rounded bg-line-strong" /> Efficiency
              </span>
            </div>
          </div>
          <div className="h-[248px] px-2 py-4">
            {lastTenExecutionTrends.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={lastTenExecutionTrends}
                  margin={{ top: 8, right: 14, bottom: 0, left: -18 }}
                >
                  <CartesianGrid stroke="var(--line)" strokeDasharray="3 4" vertical={false} />
                  <XAxis
                    dataKey="executionLabel"
                    tick={{ fill: 'var(--muted)', fontSize: 10, fontFamily: 'var(--font-mono)' }}
                    tickLine={false}
                    axisLine={{ stroke: 'var(--line)' }}
                    minTickGap={28}
                  />
                  <YAxis
                    domain={[0, 100]}
                    tick={{ fill: 'var(--muted)', fontSize: 10, fontFamily: 'var(--font-mono)' }}
                    tickLine={false}
                    axisLine={false}
                    width={44}
                  />
                  <Tooltip
                    contentStyle={{
                      background: 'var(--surface)',
                      border: '1px solid var(--line)',
                      borderRadius: 8,
                      fontSize: 12,
                      boxShadow: 'var(--shadow-pop)',
                    }}
                    labelStyle={{ color: 'var(--muted)', fontSize: 11 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="rollingSuccessRate"
                    name="Success"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 3 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="verificationScore"
                    name="Verification"
                    stroke="var(--ink)"
                    strokeWidth={1.5}
                    dot={false}
                    activeDot={{ r: 3 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="efficiencyScore"
                    name="Efficiency"
                    stroke="var(--line-strong)"
                    strokeWidth={1.5}
                    strokeDasharray="4 3"
                    dot={false}
                    activeDot={{ r: 3 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <Gauge className="h-6 w-6 text-subtle" />
                <p className="text-sm text-muted">No execution history yet.</p>
                <p className="text-xs text-subtle">Run a build to start the trend line.</p>
              </div>
            )}
          </div>
          <dl className="grid grid-cols-3 gap-px border-t border-line bg-line">
            <div className="bg-surface px-5 py-3">
              <dt className="eyebrow">Checks passing</dt>
              <dd className="mt-1 font-mono text-sm tabular-nums">
                {checkPassRate === null ? (
                  <span className="text-xs text-muted">not measured</span>
                ) : (
                  <>
                    {checkPassRate}%{' '}
                    <span className="text-muted">({passedChecks}/{totalChecks})</span>
                  </>
                )}
              </dd>
            </div>
            <div className="bg-surface px-5 py-3">
              <dt className="eyebrow">Repairs applied</dt>
              <dd className="mt-1 font-mono text-sm tabular-nums">{totalRepairs}</dd>
            </div>
            <div className="bg-surface px-5 py-3">
              <dt className="eyebrow">Estimated compute</dt>
              <dd className="mt-1 font-mono text-sm tabular-nums">{performanceMetrics.totalComputeHours}h</dd>
            </div>
          </dl>
        </section>

        <div className="space-y-6">
          <section className="surface p-5" aria-label="Active build">
            <div className="flex items-center justify-between">
              <span className="eyebrow">Active build</span>
              <StatusPill status={activeProject.status} />
            </div>
            <h2 className="mt-3 line-clamp-2 text-[16px] font-semibold leading-snug">
              {activeProject.name}
            </h2>
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted">
              {activeProject.prompt}
            </p>

            <div className="mt-4">
              <div className="flex items-baseline justify-between font-mono text-[11px] text-muted">
                <span>
                  {activeElapsed === null ? (
                    'Build time not measured'
                  ) : (
                    <>
                      {activeElapsed}s elapsed
                      <span className="text-subtle"> / {activeProject.targetSeconds}s target</span>
                    </>
                  )}
                </span>
                <span className={activeProgress !== null && activeProgress > 100 ? 'text-warn' : 'text-text'}>
                  {activeProgress === null ? '' : `${activeProgress}%`}
                </span>
              </div>
              {activeProgress !== null && (
                <div className="mt-1.5">
                  <Meter
                    value={activeProgress}
                    tone={activeProgress > 100 ? 'warn' : 'accent'}
                    label={`${activeProgress}% of build target time used`}
                  />
                </div>
              )}
            </div>

            {onMeasureProject && (
              <button
                type="button"
                disabled={isMeasuring}
                onClick={() => void handleMeasureProject(activeProject.id)}
                className="btn-secondary mt-3 w-full disabled:opacity-50"
              >
                {isMeasuring ? 'Measuring checks…' : 'Measure checks & request sandbox'}
              </button>
            )}

            <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
              <div>
                <dt className="text-muted">Agents</dt>
                <dd className="mt-0.5 font-mono tabular-nums">
                  {activeProject.selectedAgents.length}
                </dd>
              </div>
              <div>
                <dt className="text-muted">Files</dt>
                <dd className="mt-0.5 font-mono tabular-nums">{activeProject.files.length}</dd>
              </div>
              <div>
                <dt className="text-muted">Checks</dt>
                <dd className="mt-0.5 font-mono tabular-nums">
                  {activeChecks.ran === 0 ? (
                    <span className="text-[11px] text-muted">not measured</span>
                  ) : (
                    `${activeChecks.passed}/${activeChecks.ran} ran`
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-muted">Checkpoint</dt>
                <dd className="mt-0.5 font-mono tabular-nums">v{activeProject.checkpointVersion}</dd>
              </div>
            </dl>

            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => onNavigate('workspace')}
                className="btn-dark flex-1"
              >
                Open workspace
                <ArrowRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate('new-project')}
                className="btn-secondary"
                aria-label="Create a new build"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>
          </section>

          <section className="surface p-5" aria-label="Verification gate">
            <div className="flex items-center justify-between">
              <span className="eyebrow">Verification gate</span>
              <span className="font-mono text-xs tabular-nums text-muted">
                {checkPassRate === null ? 'not measured' : `${checkPassRate}% passing`}
              </span>
            </div>
            <ul className="mt-3 space-y-2">
              {recentChecks.length > 0 ? (
                recentChecks.map((check) => {
                  const ok = check.status === 'passed' || check.status === 'repaired';
                  const notRun = check.status === 'not-run';
                  return (
                    <li key={check.id} className="flex items-start gap-2 text-xs">
                      <span
                        className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${
                          ok
                            ? 'bg-success-soft text-success'
                            : notRun
                              ? 'bg-surface-2 text-muted'
                              : 'bg-danger-soft text-danger'
                        }`}
                      >
                        {ok ? (
                          <Check className="h-2.5 w-2.5" strokeWidth={3} />
                        ) : notRun ? (
                          <span className="h-0.5 w-2 rounded bg-current" />
                        ) : (
                          <X className="h-2.5 w-2.5" strokeWidth={3} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-text">{check.name}</span>
                      <span className="font-mono text-[10px] uppercase text-subtle">
                        {notRun ? 'not run' : check.status}
                      </span>
                    </li>
                  );
                })
              ) : (
                <li className="text-xs text-muted">No checks have run for this build yet.</li>
              )}
            </ul>
            <button
              type="button"
              onClick={() => onNavigate('tests')}
              className="mt-4 inline-flex min-h-9 items-center gap-1 text-xs font-medium text-accent hover:text-accent-strong"
            >
              View test results
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </section>
        </div>
      </div>

      {/* Recent builds + fleet */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <section className="surface lg:col-span-2" aria-label="Recent builds">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <h2 className="text-[15px] font-semibold">Recent builds</h2>
              <p className="mt-0.5 text-xs text-muted">
                {filteredProjects.length} of {projects.length} builds
              </p>
            </div>
            <div className="flex items-center gap-2">
              <div
                role="group"
                aria-label="Filter builds by profile"
                className="flex rounded-control border border-line p-0.5"
              >
                {(['all', 'quick', 'standard', 'advanced'] as ProjectFilter[]).map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    data-testid={`project-filter-${filter}`}
                    aria-pressed={projectFilter === filter}
                    onClick={() => setProjectFilter(filter)}
                    className={`rounded-[4px] px-2.5 py-1 text-[11px] font-medium capitalize transition-colors ${
                      projectFilter === filter
                        ? 'bg-ink text-white'
                        : 'text-muted hover:bg-canvas hover:text-text'
                    }`}
                  >
                    {filter}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {filteredProjects.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="data-table min-w-[560px]">
                <thead>
                  <tr>
                    <th scope="col">Build</th>
                    <th scope="col">Profile</th>
                    <th scope="col" className="text-right">Agents</th>
                    <th scope="col" className="text-right">Time</th>
                    <th scope="col">SLA</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredProjects.slice(0, 6).map((project) => (
                    <tr key={project.id} className="group">
                      <td className="max-w-[260px]">
                        <button
                          type="button"
                          onClick={() => onSelectProject(project.id, 'workspace')}
                          className="block text-left"
                        >
                          <span className="block truncate font-medium text-text group-hover:text-accent">
                            {project.name}
                          </span>
                          <span className="mt-0.5 block truncate font-mono text-[11px] text-subtle">
                            {project.projectType} · {project.files.length} files
                          </span>
                        </button>
                      </td>
                      <td className="font-mono text-[11px] uppercase text-muted">{project.profile}</td>
                      <td className="text-right font-mono text-xs tabular-nums">
                        {project.selectedAgents.length}
                      </td>
                      <td className="text-right font-mono text-xs tabular-nums">
                        {project.elapsedSeconds === null ? (
                          <>
                            <span className="text-muted">not measured</span>
                            {onMeasureProject && (
                              <button
                                type="button"
                                disabled={isMeasuring}
                                onClick={() => void handleMeasureProject(project.id)}
                                className="ml-1.5 text-[11px] font-medium text-accent hover:underline disabled:opacity-50"
                              >
                                Measure
                              </button>
                            )}
                          </>
                        ) : (
                          `${project.elapsedSeconds}s`
                        )}
                      </td>
                      <td>
                        {project.metFastBuildTarget === null ? (
                          <span className="text-[11px] text-muted">not measured</span>
                        ) : project.metFastBuildTarget ? (
                          <span className="inline-flex items-center gap-1 text-[11px] text-success">
                            <Check className="h-3 w-3" strokeWidth={3} /> met
                          </span>
                        ) : (
                          <span className="text-[11px] text-warn">over</span>
                        )}
                      </td>
                      <td>
                        <StatusPill status={project.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="px-5 py-12 text-center">
              <p className="text-sm font-medium">No builds match this profile</p>
              <p className="mt-1 text-xs text-muted">Switch the filter or start a new build.</p>
              <button
                type="button"
                onClick={() => setProjectFilter('all')}
                className="btn-secondary mt-4"
              >
                Show all builds
              </button>
            </div>
          )}

          <div className="flex items-center justify-between border-t border-line px-5 py-3">
            <span className="font-mono text-[11px] text-subtle">
              {totalGeneratedFiles} files across the fleet
            </span>
            <button
              type="button"
              onClick={() => onNavigate('history')}
              className="inline-flex min-h-9 items-center gap-1 text-xs font-medium text-accent hover:text-accent-strong"
            >
              Build history
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </section>

        <section className="surface p-5" aria-label="Agent fleet">
          <div className="flex items-center justify-between">
            <span className="eyebrow">Agent fleet</span>
            <button
              type="button"
              onClick={() => onNavigate('agents')}
              className="text-xs font-medium text-accent hover:text-accent-strong"
            >
              Manage
            </button>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="font-mono text-[30px] leading-none font-semibold tabular-nums">
              {agents.length}
            </span>
            <span className="text-xs text-muted">agents on the roster</span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-muted">
            {activeProject.selectedAgents.length} planned for the active build across{' '}
            {new Set(activeProject.tasks.map((task) => task.wave)).size} pipeline waves.
          </p>

          <div className="mt-4 border-t border-line pt-4">
            <p className="eyebrow">Saved model preferences</p>
            <ul className="mt-2 space-y-2">
              {modelDistribution.map(([model, count]) => (
                <li key={model} className="flex items-center gap-2 text-xs">
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{model}</span>
                  <span className="h-1 w-16 overflow-hidden rounded-full bg-line">
                    <span
                      className="block h-full rounded-full bg-accent"
                      style={{ width: `${Math.max(4, (count / agents.length) * 100)}%` }}
                    />
                  </span>
                  <span className="w-5 text-right font-mono text-[11px] tabular-nums">{count}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-control border border-line p-2.5">
              <FolderGit2 className="h-3.5 w-3.5 text-subtle" />
              <p className="mt-1.5 font-mono text-sm tabular-nums">{projects.length}</p>
              <p className="text-[11px] text-muted">projects</p>
            </div>
            <div className="rounded-control border border-line p-2.5">
              <Layers className="h-3.5 w-3.5 text-subtle" />
              <p className="mt-1.5 font-mono text-sm tabular-nums">
                {projects.reduce((acc, p) => acc + p.tasks.length, 0)}
              </p>
              <p className="text-[11px] text-muted">DAG tasks</p>
            </div>
          </div>
        </section>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4 text-[11px] text-subtle">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5" />
          Target {SLA_TARGET_SECONDS}s per build · {commandCenterSummary.withinSlaCount} of {commandCenterSummary.measuredProjectsCount} measured within target
        </span>
        <span className="inline-flex items-center gap-1.5">
          <FileCode2 className="h-3.5 w-3.5" />
          State persisted server-side
        </span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Build studio                                                        */
/* ------------------------------------------------------------------ */

interface NewProjectViewProps {
  agents: AgentDefinition[];
  defaultConcurrency: number;
  isCreatingProject?: boolean;
  buildError?: string | null;
  onDismissBuildError?: () => void;
  onCreateProject: (params: {
    name: string;
    prompt: string;
    projectType: ProjectType;
    profile: BuildProfileId;
    concurrencyLimit: number;
  }) => void;
  onImportRepository?: (repository: string) => void;
  onOpenIntegrations?: () => void;
}

interface ImportRepoOption {
  id: string;
  fullName: string;
  defaultBranch: string;
  privateRepo: boolean;
}

export function NewProjectView({
  agents,
  defaultConcurrency,
  isCreatingProject = false,
  buildError = null,
  onDismissBuildError,
  onCreateProject,
  onImportRepository,
  onOpenIntegrations,
}: NewProjectViewProps) {
  const [mode, setMode] = useState<'new' | 'import'>('new');
  const [name, setName] = useState('PulseOps Incident & SLA Console');
  const [projectType, setProjectType] = useState<ProjectType>('fullstack-web-app');
  const [profile, setProfile] = useState<BuildProfileId>('quick');
  const [prompt, setPrompt] = useState(PROJECT_TYPE_CATALOG['fullstack-web-app'].samplePrompt);
  const [concurrency, setConcurrency] = useState(defaultConcurrency);
  const [validationError, setValidationError] = useState('');
  const [repository, setRepository] = useState('');
  const [repos, setRepos] = useState<ImportRepoOption[]>([]);
  const [repoPage, setRepoPage] = useState(1);
  const [hasMoreRepos, setHasMoreRepos] = useState(false);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposLoaded, setReposLoaded] = useState(false);
  const [reposError, setReposError] = useState('');
  const errorMessage = validationError || buildError || '';

  const loadRepos = useCallback(async (pageToLoad: number, append: boolean) => {
    setReposLoading(true);
    setReposError('');
    try {
      const response = await fetch(`/api/github/repos?page=${pageToLoad}`, {
        cache: 'no-store',
      });
      const data = (await response.json().catch(() => null)) as {
        repos?: ImportRepoOption[];
        page?: number;
        hasMore?: boolean;
        error?: unknown;
      } | null;
      if (!response.ok) {
        const message =
          typeof data?.error === 'string'
            ? data.error
            : 'Could not load GitHub repositories.';
        throw new Error(message);
      }
      const next = Array.isArray(data?.repos) ? data.repos : [];
      setRepos((current) => {
        if (!append) return next;
        const seen = new Set(current.map((repo) => repo.id));
        return [...current, ...next.filter((repo) => !seen.has(repo.id))];
      });
      setRepoPage(typeof data?.page === 'number' ? data.page : pageToLoad);
      setHasMoreRepos(Boolean(data?.hasMore));
      setReposLoaded(true);
    } catch (error) {
      setReposError(
        error instanceof Error && error.message
          ? error.message
          : 'Could not load GitHub repositories.'
      );
      setReposLoaded(true);
    } finally {
      setReposLoading(false);
    }
  }, []);

  useEffect(() => {
    if (mode !== 'import' || reposLoaded || reposLoading) return;
    const timer = window.setTimeout(() => {
      void loadRepos(1, false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [mode, reposLoaded, reposLoading, loadRepos]);

  const handleImportSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const value = repository.trim();
    if (!value) {
      setValidationError('Enter a repository as owner/name or a GitHub URL.');
      return;
    }
    setValidationError('');
    onDismissBuildError?.();
    onImportRepository?.(value);
  };

  const repoSelectValue = repos.some((repo) => repo.fullName === repository)
    ? repository
    : '';

  const plannedAgentIds = selectAgentGroupForBuild(projectType, profile, prompt);
  const plannedAgents = agents.filter((a) => plannedAgentIds.includes(a.id));

  const handleSelectType = (type: ProjectType) => {
    setProjectType(type);
    const samplePrompt = PROJECT_TYPE_CATALOG[type].samplePrompt;
    const autofill = inferBuildFormFromPrompt(samplePrompt);
    setPrompt(samplePrompt);
    setName(autofill.name);
    setProfile(autofill.profile);
    setConcurrency(autofill.concurrency);
    setValidationError('');
    onDismissBuildError?.();
  };

  const handlePromptPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedText = event.clipboardData.getData('text');
    if (!pastedText.trim()) return;
    const input = event.currentTarget;
    const nextPrompt = (
      input.value.slice(0, input.selectionStart) +
      pastedText +
      input.value.slice(input.selectionEnd)
    ).slice(0, BUILD_PROMPT_MAX_CHARS);
    event.preventDefault();
    const autofill = inferBuildFormFromPrompt(nextPrompt);
    setPrompt(nextPrompt);
    setName(autofill.name);
    setProjectType(autofill.projectType);
    setProfile(autofill.profile);
    setConcurrency(autofill.concurrency);
    setValidationError('');
    onDismissBuildError?.();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || name.trim().length < 3) {
      setValidationError('Please enter a project name (at least 3 characters).');
      return;
    }
    if (!prompt.trim() || prompt.trim().length < 12) {
      setValidationError('Please provide a clear architectural prompt (at least 12 characters).');
      return;
    }
    if (prompt.trim().length > BUILD_PROMPT_MAX_CHARS) {
      setValidationError(
        `Please keep the prompt to ${BUILD_PROMPT_MAX_CHARS.toLocaleString()} characters or fewer.`
      );
      return;
    }
    setValidationError('');
    onDismissBuildError?.();
    onCreateProject({
      name: name.trim(),
      prompt: prompt.trim(),
      projectType,
      profile,
      concurrencyLimit: concurrency,
    });
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header>
        <p className="eyebrow">
          Build studio · {mode === 'new' ? 'New build' : 'Import repository'}
        </p>
        <h1 className="mt-2 text-[28px] leading-tight font-semibold sm:text-[32px]">
          {mode === 'new' ? 'Describe what to ship' : 'Import a GitHub repository'}
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">
          {mode === 'new'
            ? 'One prompt becomes a generated codebase with planned agent tasks and the verification checks that apply. Choose an architecture template and the execution profile, then start the pipeline.'
            : 'Load an existing repository into ForgePilot, then describe changes in the workspace. The imported files stay linked to GitHub, so you can push improvements back as a branch or pull request.'}
        </p>
      </header>

      <div
        role="tablist"
        aria-label="Build studio mode"
        className="inline-flex rounded-control border border-line bg-surface p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'new'}
          onClick={() => {
            setMode('new');
            setValidationError('');
            onDismissBuildError?.();
          }}
          className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            mode === 'new' ? 'bg-accent-soft text-accent' : 'text-muted hover:text-text'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          New build
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'import'}
          onClick={() => {
            setMode('import');
            setValidationError('');
            onDismissBuildError?.();
          }}
          className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
            mode === 'import' ? 'bg-accent-soft text-accent' : 'text-muted hover:text-text'
          }`}
        >
          <FolderGit2 className="h-3.5 w-3.5" />
          Import repo
        </button>
      </div>

      {mode === 'new' ? (
      <form onSubmit={handleSubmit} className="space-y-6">
        {errorMessage && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft p-4"
          >
            <div className="flex items-start gap-3 min-w-0">
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
              <p className="text-xs font-medium leading-relaxed text-danger">{errorMessage}</p>
            </div>
            <button
              type="button"
              onClick={() => {
                setValidationError('');
                onDismissBuildError?.();
              }}
              className="shrink-0 text-xs font-medium text-danger underline"
            >
              Dismiss
            </button>
          </div>
        )}

        <section className="surface p-5 sm:p-6">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            <div>
              <label className="field-label" htmlFor="project-name-input">
                Project name
              </label>
              <input
                id="project-name-input"
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setValidationError('');
                  onDismissBuildError?.();
                }}
                placeholder="e.g., Horizon multi-tenant billing portal"
                className="field"
                required
                minLength={3}
                maxLength={120}
              />
            </div>

            <div>
              <label className="field-label" htmlFor="concurrency-slider">
                Concurrent agent slots (Auto Router limit)
                <span className="ml-2 font-mono text-text">{concurrency}</span>
                <span className="text-subtle"> / {PLATFORM_CONFIG.maxConcurrency} max</span>
              </label>
              <input
                id="concurrency-slider"
                type="range"
                min={1}
                max={PLATFORM_CONFIG.maxConcurrency}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
                className="mt-2 w-full accent-[var(--accent)]"
              />
              <div className="mt-1 flex justify-between font-mono text-[10px] text-subtle">
                <span>1 · sequential</span>
                <span>6 · recommended</span>
                <span>{PLATFORM_CONFIG.maxConcurrency} · full parallel</span>
              </div>
              <p className="mt-1.5 text-[11px] text-muted">
                Saved on the workspace. Auto Router runs up to {concurrency} routed agents at the same time; a build makes one generation request.
              </p>
            </div>
          </div>

          <div className="mt-6">
            <span className="field-label">Architecture template</span>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {(Object.keys(PROJECT_TYPE_CATALOG) as ProjectType[]).map((typeKey) => {
                const item = PROJECT_TYPE_CATALOG[typeKey];
                const active = projectType === typeKey;
                return (
                  <button
                    key={typeKey}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSelectType(typeKey)}
                    className={`rounded-control border p-3 text-left transition-colors ${
                      active
                        ? 'border-accent bg-accent-soft'
                        : 'border-line-strong bg-surface hover:border-subtle hover:bg-surface-2'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">{item.label}</span>
                      <span className="font-mono text-[10px] tabular-nums text-muted">
                        ~{item.estimatedQuickSeconds}s
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted">
                      {item.shortDescription}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-6">
            <span className="field-label">Execution profile</span>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              {(Object.keys(BUILD_PROFILES) as BuildProfileId[]).map((profKey) => {
                const prof = BUILD_PROFILES[profKey];
                const active = profile === profKey;
                return (
                  <button
                    key={profKey}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setProfile(profKey);
                      setConcurrency(prof.defaultConcurrency);
                    }}
                    className={`rounded-control border p-3.5 text-left transition-colors ${
                      active
                        ? 'border-accent bg-accent-soft'
                        : 'border-line-strong bg-surface hover:border-subtle hover:bg-surface-2'
                    }`}
                  >
                    <div className="text-xs font-semibold">{prof.name}</div>
                    <p className="mt-1 text-[11px] leading-snug text-muted">{prof.description}</p>
                    <div className="mt-2 font-mono text-[10px] tabular-nums text-muted">
                      up to {prof.maxAgents} agents · target {prof.targetSeconds}s
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-6">
            <div className="mb-1.5 flex items-center justify-between gap-3">
              <label className="field-label !mb-0" htmlFor="build-prompt-textarea">
                Architecture prompt
              </label>
              <button
                type="button"
                onClick={() => setPrompt(PROJECT_TYPE_CATALOG[projectType].samplePrompt)}
                className="min-h-9 text-xs font-medium text-accent hover:text-accent-strong"
              >
                Load template
              </button>
            </div>
            <textarea
              id="build-prompt-textarea"
              rows={4}
              value={prompt}
              onChange={(e) => {
                setPrompt(e.target.value);
                setValidationError('');
                onDismissBuildError?.();
              }}
              onPaste={handlePromptPaste}
              placeholder="Describe the application, key features, data entities, auth rules and target users…"
              className="field resize-y leading-relaxed"
              maxLength={BUILD_PROMPT_MAX_CHARS}
              required
            />
            <p className="mt-1 font-mono text-[10px] text-subtle">
              {prompt.trim().length.toLocaleString()} / {BUILD_PROMPT_MAX_CHARS.toLocaleString()} characters
            </p>
            <p className="mt-1 text-[11px] text-muted">Pasting a prompt fills the project name, architecture template, build profile, and concurrency.</p>
          </div>
        </section>

        <section className="surface" aria-label="Planned agent roster">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <h2 className="text-[15px] font-semibold">
                Planned roster · {plannedAgents.length} of {agents.length} agents
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Planned tasks for this prompt in up to five dependency waves. Agents do not run during the build; tasks start as planned. Saved agent models and prompts apply to live builds, improvements, targeted agent tasks and Auto Router runs.
              </p>
            </div>
            <span className="font-mono text-[11px] tabular-nums text-muted">
              est. ~{PROJECT_TYPE_CATALOG[projectType].estimatedQuickSeconds}s
            </span>
          </div>

          <div className="grid grid-cols-1 gap-px bg-line sm:grid-cols-2 lg:grid-cols-4">
            {plannedAgents.map((agent) => (
              <div key={agent.id} className="bg-surface p-3">
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-subtle">
                  {String(agent.index).padStart(2, '0')}
                </div>
                <div className="mt-1 truncate text-xs font-medium">{agent.name}</div>
                <div className="mt-1 truncate font-mono text-[10px] text-muted" title="Saved model for this agent. Applies to builds, improvements, targeted agent tasks and Auto Router runs.">
                  {agent.assignedModel}
                </div>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-line px-5 py-4">
            <p className="text-[11px] text-muted">
              {isCreatingProject
                ? 'Generating the file plan and contents, then running the verification checks that apply…'
                : 'The build starts immediately and runs the verification checks that apply.'}
            </p>
            <button
              type="submit"
              disabled={isCreatingProject}
              aria-busy={isCreatingProject}
              className="btn-primary shrink-0 disabled:cursor-wait disabled:opacity-60"
            >
              <Play className="h-4 w-4" />
              {isCreatingProject ? 'Generating build…' : 'Start build'}
            </button>
          </div>
        </section>
      </form>
      ) : (
      <form onSubmit={handleImportSubmit} className="space-y-6">
        {errorMessage && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft p-4"
          >
            <div className="flex items-start gap-3 min-w-0">
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
              <p className="text-xs font-medium leading-relaxed text-danger">{errorMessage}</p>
            </div>
            <button
              type="button"
              onClick={() => {
                setValidationError('');
                onDismissBuildError?.();
              }}
              className="shrink-0 text-xs font-medium text-danger underline"
            >
              Dismiss
            </button>
          </div>
        )}

        <section className="surface space-y-5 p-5 sm:p-6">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            <div>
              <label className="field-label" htmlFor="import-repo-select">
                Choose a repository
              </label>
              <select
                id="import-repo-select"
                className="field"
                value={repoSelectValue}
                disabled={reposLoading && repos.length === 0}
                onChange={(event) => {
                  setRepository(event.target.value);
                  setValidationError('');
                  onDismissBuildError?.();
                }}
              >
                <option value="">
                  {reposLoading && repos.length === 0
                    ? 'Loading repositories…'
                    : repos.length === 0
                      ? 'No repositories loaded'
                      : 'Choose a repository'}
                </option>
                {repos.map((repo) => (
                  <option key={repo.id} value={repo.fullName}>
                    {repo.fullName} · {repo.privateRepo ? 'private' : 'public'} ·{' '}
                    {repo.defaultBranch}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="field-label" htmlFor="import-repo-input">
                Or enter owner/repository
              </label>
              <input
                id="import-repo-input"
                type="text"
                className="field"
                value={repository}
                onChange={(event) => {
                  setRepository(event.target.value);
                  setValidationError('');
                  onDismissBuildError?.();
                }}
                placeholder="owner/repository or https://github.com/owner/repository"
              />
            </div>
          </div>

          {hasMoreRepos && (
            <button
              type="button"
              disabled={reposLoading}
              onClick={() => void loadRepos(repoPage + 1, true)}
              className="btn-secondary !min-h-9 text-xs disabled:opacity-60"
            >
              {reposLoading ? 'Loading…' : 'Load more repositories'}
            </button>
          )}

          {reposError && (
            <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-950">
              <p role="alert">{reposError}</p>
              <button
                type="button"
                disabled={reposLoading}
                onClick={() => void loadRepos(1, false)}
                className="btn-secondary !min-h-8 text-xs disabled:opacity-60"
              >
                {reposLoading ? 'Reloading…' : 'Reload repositories'}
              </button>
            </div>
          )}

          <div className="rounded-control border border-line bg-surface-2 p-4 text-xs leading-relaxed text-muted">
            <p className="font-medium text-text">What gets imported</p>
            <ul className="mt-2 list-disc space-y-1 pl-4">
              <li>Text files from the default branch, up to 200 files and 2 MB.</li>
              <li>
                Binary files, .env files, lockfiles, generated folders, symlinks and submodules
                are skipped. Skipped files stay on GitHub unchanged.
              </li>
              <li>
                After import, open the Workspace and describe an improvement. Only the files the
                model changes are patched; every other file stays as it is.
              </li>
            </ul>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <p className="text-[11px] text-muted">
              Only repositories where your GitHub account can push are listed.{' '}
              {onOpenIntegrations && (
                <button
                  type="button"
                  onClick={onOpenIntegrations}
                  className="font-medium text-accent underline"
                >
                  Open Integrations
                </button>
              )}
            </p>
            <button
              type="submit"
              disabled={isCreatingProject || !repository.trim() || !onImportRepository}
              aria-busy={isCreatingProject}
              className="btn-primary shrink-0 disabled:cursor-wait disabled:opacity-60"
            >
              {isCreatingProject ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <FolderGit2 className="h-4 w-4" />
              )}
              {isCreatingProject ? 'Importing repository…' : 'Import repository'}
            </button>
          </div>
        </section>
      </form>
      )}
    </div>
  );
}
