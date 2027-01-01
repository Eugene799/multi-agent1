'use client';

import { useState } from 'react';
import type { BuildProject, NavigationTabId } from '@/lib/forgepilot/types';
import {
  calculateProjectPerformanceMetrics,
  COMPUTE_ESTIMATE_FORMULA,
} from '@/lib/forgepilot/engine';

function StatusPill({ status }: { status: BuildProject['status'] }) {
  const styles: Record<BuildProject['status'], string> = {
    completed: 'bg-success-soft text-success',
    repaired: 'bg-success-soft text-success',
    running: 'bg-accent-soft text-accent',
    failed: 'bg-danger-soft text-danger',
    cancelled: 'bg-line/70 text-muted',
  };
  const labels: Record<BuildProject['status'], string> = {
    completed: 'Complete',
    repaired: 'Repaired',
    running: 'Building',
    failed: 'Failed',
    cancelled: 'Cancelled',
  };
  return <span className={`status-pill ${styles[status]}`}>{labels[status]}</span>;
}

export function AnalyticsView({
  projects,
  onSelectProject,
  onMeasureProject,
}: {
  projects: BuildProject[];
  onSelectProject: (projectId: string, navigateTo?: NavigationTabId) => void;
  onMeasureProject?: (
    projectId: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string }>;
}) {
  const metrics = calculateProjectPerformanceMetrics(projects);
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [measureNotice, setMeasureNotice] = useState<string | null>(null);

  const handleMeasure = async (projectId: string) => {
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

  return (
    <div className="space-y-6">
      <header>
        <p className="eyebrow">Workspace insights</p>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight sm:text-[32px]">Analytics</h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">
          Compare verification, efficiency, and estimated compute usage across your builds.
        </p>
      </header>
      <section className="grid gap-3 sm:grid-cols-3" aria-label="Build analytics summary">
        <div className="surface p-5">
          <p className="eyebrow">Builds tracked</p>
          <p className="mt-2 font-mono text-3xl tabular-nums">{metrics.rows.length}</p>
          <p className="mt-1 font-mono text-[11px] text-muted tabular-nums">
            {metrics.measuredProjectsCount} measured with time
          </p>
        </div>
        <div className="surface p-5" data-testid="analytics-average-efficiency">
          <p className="eyebrow">Average efficiency</p>
          <p className="mt-2 font-mono text-3xl tabular-nums">
            {metrics.averageEfficiencyScore === null ? (
              <span className="text-lg">
                {metrics.scoredProjectsCount > 0
                  ? `needs ${metrics.minimumSampleForAverage} builds`
                  : 'not measured'}
              </span>
            ) : (
              <>
                {metrics.averageEfficiencyScore}
                <span className="text-sm text-muted">/100</span>
              </>
            )}
          </p>
          <p className="mt-1 font-mono text-[11px] text-muted tabular-nums">
            {metrics.scoredProjectsCount} scored · {metrics.measuredProjectsCount} measured ·
            average shown at {metrics.minimumSampleForAverage}+ scored builds
          </p>
        </div>
        <div className="surface p-5">
          <p className="eyebrow">Estimated compute</p>
          <p className="mt-2 font-mono text-3xl tabular-nums">
            {metrics.totalComputeHours}
            <span className="text-sm text-muted">h</span>
          </p>
          <p className="mt-1 font-mono text-[11px] text-muted tabular-nums">
            {COMPUTE_ESTIMATE_FORMULA}
          </p>
        </div>
      </section>

      <section
        className="rounded-card border border-line bg-surface-2 px-4 py-3 text-[11px] leading-relaxed text-muted"
        data-testid="analytics-efficiency-formula"
      >
        <p>
          <strong className="text-text">Efficiency score:</strong> {metrics.efficiencyFormula}
        </p>
        <p className="mt-1 font-mono tabular-nums">
          Scored builds: {metrics.scoredProjectsCount} · measured builds:{' '}
          {metrics.measuredProjectsCount} · minimum average sample:{' '}
          {metrics.minimumSampleForAverage}. Checks passing uses only checks that actually ran on
          each build.
        </p>
      </section>

      {measureNotice && (
        <div
          role="status"
          data-testid="measure-notice"
          className="rounded-card border border-accent/25 bg-accent-soft px-4 py-3 text-xs leading-relaxed text-text"
        >
          {measureNotice}
        </div>
      )}

      <section
        className="surface overflow-hidden"
        aria-label="Build efficiency by project"
        data-testid="performance-metrics-section"
      >
        <div className="border-b border-line px-5 py-4">
          <h2 className="text-[15px] font-semibold">Build efficiency</h2>
          <p className="mt-0.5 text-xs text-muted">
            Verification pass rate, efficiency score and estimated compute per project. The workspace
            efficiency average appears at {metrics.minimumSampleForAverage}+ scored builds;
            individual build scores stay visible.
          </p>
        </div>
        {metrics.rows.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted">Create a build to see workspace analytics.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table min-w-[760px]" data-testid="performance-metrics-table">
              <thead>
                <tr>
                  <th scope="col">Project</th>
                  <th scope="col">Profile</th>
                  <th scope="col" className="text-right">Checks that ran</th>
                  <th scope="col" className="text-right">Efficiency</th>
                  <th scope="col" className="text-right">Est. compute</th>
                  <th scope="col">Status</th>
                  {onMeasureProject && <th scope="col" className="text-right">Action</th>}
                </tr>
              </thead>
              <tbody>
                {metrics.rows.map((row) => (
                  <tr key={row.projectId}>
                    <td className="max-w-[280px]">
                      <button
                        type="button"
                        onClick={() => onSelectProject(row.projectId, 'workspace')}
                        className="block max-w-full truncate text-left font-medium hover:text-accent"
                      >
                        {row.projectName}
                      </button>
                    </td>
                    <td className="font-mono text-[11px] uppercase text-muted">{row.profile}</td>
                    <td className="text-right font-mono text-xs tabular-nums">
                      {row.checksRan === 0 ? (
                        <span className="text-muted">not measured (0 ran)</span>
                      ) : (
                        <>
                          {row.checkPassPercentage}%{' '}
                          <span className="text-muted">
                            ({row.checksPassed}/{row.checksRan} ran)
                          </span>
                        </>
                      )}
                    </td>
                    <td className="text-right">
                      {row.efficiencyScore === null ? (
                        <span className="font-mono text-xs text-muted">
                          not measured
                          {row.elapsedSeconds === null ? ' (no build time)' : ` (${row.checksRan} checks ran)`}
                        </span>
                      ) : (
                        <>
                          <span className="font-mono text-xs tabular-nums">{row.efficiencyScore}/100</span>
                          <span className="ml-2 inline-block h-1.5 w-14 overflow-hidden rounded-full bg-line align-middle">
                            <span
                              className={`block h-full rounded-full ${row.efficiencyScore >= 80 ? 'bg-success' : 'bg-warn'}`}
                              style={{ width: `${row.efficiencyScore}%` }}
                            />
                          </span>
                        </>
                      )}
                    </td>
                    <td className="text-right font-mono text-xs tabular-nums">{row.computeHoursConsumed}h</td>
                    <td>
                      <StatusPill status={row.status} />
                    </td>
                    {onMeasureProject && (
                      <td className="text-right">
                        <button
                          type="button"
                          disabled={isMeasuring}
                          onClick={() => void handleMeasure(row.projectId)}
                          className="min-h-8 rounded-control border border-line-strong bg-surface px-2.5 text-[11px] font-medium text-text hover:bg-surface-2 disabled:opacity-50"
                        >
                          Measure checks
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
