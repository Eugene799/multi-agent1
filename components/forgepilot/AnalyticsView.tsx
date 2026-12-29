'use client';

import type { BuildProject, NavigationTabId } from '@/lib/forgepilot/types';
import { calculateProjectPerformanceMetrics } from '@/lib/forgepilot/engine';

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
}: {
  projects: BuildProject[];
  onSelectProject: (projectId: string, navigateTo?: NavigationTabId) => void;
}) {
  const metrics = calculateProjectPerformanceMetrics(projects);

  return (
    <div className="space-y-6">
      <header>
        <p className="eyebrow">Workspace insights</p>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight sm:text-[32px]">Analytics</h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted">
          Compare verification, efficiency, and compute usage across your builds.
        </p>
      </header>
      <section className="grid gap-3 sm:grid-cols-3" aria-label="Build analytics summary">
        <div className="surface p-5"><p className="eyebrow">Builds tracked</p><p className="mt-2 font-mono text-3xl tabular-nums">{metrics.rows.length}</p></div>
        <div className="surface p-5"><p className="eyebrow">Average efficiency</p><p className="mt-2 font-mono text-3xl tabular-nums">{metrics.averageEfficiencyScore === null ? <span className="text-lg">not measured</span> : <>{metrics.averageEfficiencyScore}<span className="text-sm text-muted">/100</span></>}</p></div>
        <div className="surface p-5"><p className="eyebrow">Compute used</p><p className="mt-2 font-mono text-3xl tabular-nums">{metrics.totalComputeHours}<span className="text-sm text-muted">h</span></p></div>
      </section>
      <section className="surface overflow-hidden" aria-label="Build efficiency by project" data-testid="performance-metrics-section">
        <div className="border-b border-line px-5 py-4">
          <h2 className="text-[15px] font-semibold">Build efficiency</h2>
          <p className="mt-0.5 text-xs text-muted">Verification pass rate and compute cost per project.</p>
        </div>
        {metrics.rows.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted">Create a build to see workspace analytics.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table min-w-[620px]" data-testid="performance-metrics-table">
              <thead><tr><th scope="col">Project</th><th scope="col">Profile</th><th scope="col" className="text-right">Checks</th><th scope="col" className="text-right">Efficiency</th><th scope="col" className="text-right">Compute</th><th scope="col">Status</th></tr></thead>
              <tbody>{metrics.rows.map((row) => (
                <tr key={row.projectId}>
                  <td className="max-w-[280px]"><button type="button" onClick={() => onSelectProject(row.projectId, 'workspace')} className="block max-w-full truncate text-left font-medium hover:text-accent">{row.projectName}</button></td>
                  <td className="font-mono text-[11px] uppercase text-muted">{row.profile}</td>
                  <td className="text-right font-mono text-xs tabular-nums">{row.checkPassPercentage === null ? <span className="text-muted">not measured</span> : `${row.checkPassPercentage}%`}</td>
                  <td className="text-right">{row.efficiencyScore === null ? <span className="font-mono text-xs text-muted">not measured</span> : <><span className="font-mono text-xs tabular-nums">{row.efficiencyScore}/100</span><span className="ml-2 inline-block h-1.5 w-14 overflow-hidden rounded-full bg-line align-middle"><span className={`block h-full rounded-full ${row.efficiencyScore >= 80 ? 'bg-success' : 'bg-warn'}`} style={{ width: `${row.efficiencyScore}%` }} /></span></>}</td>
                  <td className="text-right font-mono text-xs tabular-nums">{row.computeHoursConsumed}h</td>
                  <td><StatusPill status={row.status} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
