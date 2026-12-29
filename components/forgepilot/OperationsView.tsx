'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { PROJECT_TYPE_CATALOG } from '@/lib/forgepilot/config';
import type { AgentDefinition, BuildProject, NavigationTabId, ProjectType } from '@/lib/forgepilot/types';

interface OperationsViewProps {
  projects: BuildProject[];
  agents: AgentDefinition[];
  activeProject: BuildProject | undefined;
  onCreateTemplate: (template: { name: string; prompt: string; projectType: ProjectType }) => void;
  onRestoreBackup: (projects: BuildProject[]) => void;
  onNavigate: (tab: NavigationTabId) => void;
}

const cardClass = 'surface space-y-3 p-5';

export function OperationsView({ projects, agents, activeProject, onCreateTemplate, onRestoreBackup, onNavigate }: OperationsViewProps) {
  const [health, setHealth] = useState<{
    status?: string;
    database?: string;
    warnings?: string[];
    modelGeneration?: { configured?: boolean; defaultModel?: string };
  } | null>(null);
  const [healthError, setHealthError] = useState('Checking runtime health…');
  const [githubStatus, setGithubStatus] = useState<{
    configured?: boolean;
    connected?: boolean;
    login?: string | null;
  } | null>(null);
  const [restoreMessage, setRestoreMessage] = useState('');

  useEffect(() => {
    let mounted = true;
    const check = () => fetch('/api/health', { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.status || `Health endpoint returned ${response.status}`);
        if (mounted) { setHealth(body); setHealthError(''); }
      })
      .catch((error: unknown) => {
        if (mounted) { setHealth(null); setHealthError(error instanceof Error ? error.message : 'Health check failed.'); }
      });
    void check();
    const timer = window.setInterval(check, 60_000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    let mounted = true;
    fetch('/api/github/status', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return null;
        return response.json() as Promise<{ configured?: boolean; connected?: boolean; login?: string | null }>;
      })
      .then((status) => {
        if (mounted && status) setGithubStatus(status);
      })
      .catch(() => {});
    return () => { mounted = false; };
  }, []);

  const totalTasks = projects.reduce((sum, project) => sum + project.tasks.length, 0);
  const modelCount = Math.max(1, activeProject?.selectedAgents.length ?? agents.length);
  const estimatedTokens = activeProject ? activeProject.tasks.reduce((sum, task) => sum + Math.max(300, task.description.length * 2), 0) : 0;
  const approval = activeProject?.deployments[0];
  const templates = useMemo(() => Object.values(PROJECT_TYPE_CATALOG).slice(0, 6), []);

  const downloadBackup = () => {
    const backup = { format: 'forgepilot-workspace-v1', exportedAt: new Date().toISOString(), projects, agents };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `forgepilot-workspace-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const restoreBackup = async (file?: File) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { format?: string; projects?: unknown };
      if (parsed.format !== 'forgepilot-workspace-v1' || !Array.isArray(parsed.projects)) throw new Error('This is not a ForgePilot workspace backup.');
      const restored = parsed.projects as BuildProject[];
      if (!restored.every((project) => project && typeof project.id === 'string' && Array.isArray(project.files) && Array.isArray(project.tasks))) throw new Error('The backup contains invalid project data.');
      onRestoreBackup(restored);
      setRestoreMessage(`Restored ${restored.length} project(s).`);
    } catch (error) {
      setRestoreMessage(error instanceof Error ? error.message : 'Could not restore this backup.');
    }
  };

  return (
    <div className="space-y-6">
      <header className="border-b border-line pb-5">
        <p className="text-xs font-medium text-muted">Operations · integrations, reliability, recovery and governance</p>
        <h1 className="mt-1 text-2xl font-bold tracking-tight text-text">Operations &amp; team workflows</h1>
        <p className="mt-1 text-xs text-muted">Workspace data remains server-side and isolated to your signed-in account. Secrets are never shown here.</p>
      </header>

      <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <article className={cardClass}>
          <h2 className="text-sm font-semibold">Runtime health</h2>
          <p className="text-xs text-muted">Automatically checks the application and database every minute.</p>
          <p className={`text-xs font-mono ${health?.status === 'ok' ? 'text-emerald-700' : 'text-amber-700'}`} role="status">
            {health ? `${health.status} · ${health.database}` : healthError}
          </p>
          {health?.warnings?.map((warning) => (
            <p key={warning} className="text-[11px] text-amber-700">{warning}</p>
          ))}
          <a className="text-xs text-accent underline" href="/api/health" target="_blank" rel="noreferrer">Open health endpoint</a>
        </article>

        <article className={cardClass}>
          <h2 className="text-sm font-semibold">Environment readiness</h2>
          <p className="text-xs text-muted">Presence checks only; values are never exposed to the browser.</p>
          <ul className="space-y-1 text-xs">
            <li>DATABASE_URL: <strong className={health?.database === 'postgres' ? 'text-emerald-700' : 'text-amber-700'}>{health?.database === 'postgres' ? 'configured' : health ? 'missing or not using Postgres' : 'checking'}</strong></li>
            <li>
              OLLAMA_API_KEY:{' '}
              <strong className={health?.modelGeneration?.configured ? 'text-emerald-700' : 'text-amber-700'}>
                {health?.modelGeneration
                  ? health.modelGeneration.configured
                    ? `configured · ${health.modelGeneration.defaultModel}`
                    : 'missing · builds use the template tree'
                  : 'checking'}
              </strong>
            </li>
            <li>
              GitHub OAuth:{' '}
              <strong className={githubStatus?.connected ? 'text-emerald-700' : 'text-amber-700'}>
                {githubStatus
                  ? githubStatus.connected
                    ? `connected · @${githubStatus.login}`
                    : githubStatus.configured
                      ? 'configured · not connected'
                      : 'not configured'
                  : 'checking'}
              </strong>
            </li>
          </ul>
          <p className="text-[11px] text-muted">Add production secrets in Cloudflare Worker → Settings → Variables and Secrets.</p>
        </article>

        <article className={cardClass}>
          <h2 className="text-sm font-semibold">Build usage estimate</h2>
          <p className="text-xs text-muted">A rough prompt-size estimate, not provider billing or a token-meter reading.</p>
          <div className="font-mono text-lg font-semibold text-text">{estimatedTokens.toLocaleString()} estimated tokens</div>
          <p className="text-xs text-muted">{activeProject ? `${modelCount} agents · ${activeProject.tasks.length} tasks · ${activeProject.elapsedSeconds === null ? 'build time not measured' : `${activeProject.elapsedSeconds}s recorded`}` : 'Select a project to see its estimate.'}</p>
          <p className="text-[11px] text-muted">Across workspace: {totalTasks} recorded tasks. No cost is charged or inferred.</p>
        </article>

        <article className={cardClass}>
          <h2 className="text-sm font-semibold">GitHub repository</h2>
          <p className="text-xs text-muted">Connect GitHub in Integrations, link a repository in Deployment, then push a branch or open a pull request.</p>
          <button
            type="button"
            className="w-fit rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white"
            onClick={() => onNavigate('integrations')}
          >
            Open GitHub integrations
          </button>
          <p className="text-[11px] text-muted" role="status">
            {githubStatus?.connected
              ? `Connected as @${githubStatus.login}. Repository links are stored per project.`
              : githubStatus?.configured
                ? 'GitHub OAuth is configured. Connect an account to push code.'
                : 'GitHub OAuth is not configured on the server.'}
          </p>
        </article>

        <article className={cardClass}>
          <h2 className="text-sm font-semibold">Build logs &amp; approvals</h2>
          {activeProject ? <>
            <p className="text-xs text-muted">{activeProject.name} · {activeProject.logs.length} log entries · {activeProject.status}</p>
            <div className="max-h-36 space-y-1 overflow-auto rounded-lg bg-surface-2 p-3">
              {activeProject.logs.slice(-8).reverse().map((entry) => <p key={entry.id} className="text-[11px] text-text"><span className="mr-2 font-mono text-muted">{entry.level}</span>{entry.message}</p>)}
            </div>
            <p className="text-xs text-muted">Latest deployment gate: {approval ? `${approval.status} · ${approval.userAuthorized ? 'approved' : 'approval not given'}` : 'no deployment request yet'}</p>
            <p className="text-[11px] text-muted">Production deploy approval is enforced in Deployment. Automated post-deploy checks depend on a public health URL.</p>
          </> : <p className="text-xs text-muted">Create a project to view its logs and approval state.</p>}
        </article>

        <article className={cardClass}>
          <h2 className="text-sm font-semibold">Workspace backup &amp; restore</h2>
          <p className="text-xs text-muted">Export project snapshots to a JSON file, or restore projects from a ForgePilot backup.</p>
          <button type="button" onClick={downloadBackup} className="rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white">Download workspace backup</button>
          <label className="block text-xs font-medium text-text">Restore backup
            <input className="mt-2 block w-full text-xs" type="file" accept="application/json,.json" onChange={(event) => void restoreBackup(event.target.files?.[0])} />
          </label>
          <p className="text-[11px] text-muted" role="status">{restoreMessage}</p>
        </article>
      </section>

      <section className={cardClass}>
        <div>
          <h2 className="text-sm font-semibold">Project templates</h2>
          <p className="mt-1 text-xs text-muted">Start a real ForgePilot project from a catalog template; open the build workspace to run it.</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {templates.map((template) => <div key={template.id} className="rounded-lg border border-line p-4">
            <h3 className="text-xs font-semibold text-text">{template.label}</h3>
            <p className="mt-1 min-h-9 text-[11px] text-muted">{template.shortDescription}</p>
            <button type="button" onClick={() => onCreateTemplate({ name: `${template.label} starter`, prompt: template.samplePrompt, projectType: template.id as ProjectType })} className="mt-3 rounded-lg border border-line-strong px-3 py-2 text-xs font-medium hover:bg-surface-2">Create from template</button>
          </div>)}
        </div>
      </section>

      <section className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-950">
        <h2 className="font-semibold">Integrations requiring setup</h2>
        <p className="mt-1">Email invitations and role administration, deployment-provider rollback, and real model-cost accounting require an email provider, provider API access, and model usage telemetry. Native GitHub connect supports branch pushes and pull requests from Deployment. Checkpoint exports and the existing explicit production approval gate are available now.</p>
      </section>
    </div>
  );
}
