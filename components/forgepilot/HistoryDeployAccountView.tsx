'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  PLATFORM_CONFIG,
  PROJECT_TYPE_CATALOG,
} from '@/lib/forgepilot/config';
import type {
  AgentDefinition,
  BuildProject,
  NavigationTabId,
} from '@/lib/forgepilot/types';
import {
  deriveBuildStatusFromChecks,
  gateCheckStatusLabel,
} from '@/lib/forgepilot/build-gates';
import {
  evaluatePreviewGate,
  evaluateVerificationGate,
} from '@/lib/forgepilot/engine';
import { ledgerDetail } from '@/lib/forgepilot/deploy-ledger';
import {
  canDeletePreview,
  describeDeleteResult,
  parsePreviewList,
  type DeleteResultNotice,
  type PreviewPanelState,
} from '@/lib/forgepilot/preview-panel';
import {
  latestTokenDeployment,
  resolveGateStatus,
  resolveTokenBadge,
} from '@/lib/forgepilot/deploy-badge';
import {
  CLOUDFLARE_CLEANUP_RESULT_PARAM,
  CLOUDFLARE_CONNECT_RESULT_PARAM,
  cloudflareConnectNoticeFromSearch,
  describeCloudflareConnectNotice,
  describeCloudflareTokenCheckWarning,
  resolveCloudflareConnectControl,
  type CloudflareConnectNotice,
  type CloudflareTokenCheck,
} from '@/lib/forgepilot/cloudflare-connection';
import {
  normalizeComposioTools,
  searchComposioTools,
  type ComposioToolInfo,
} from '@/lib/forgepilot/composio-tool-list';
import { InteractiveProjectPreview } from './InteractiveProjectPreview';
import { CustomDomainPanel } from './CustomDomainPanel';
import { AppSettingsPanel } from './AppSettingsPanel';
import { ClientReviewPanel } from './ClientReviewPanel';
import { ProductionReleasePanel } from './ProductionReleasePanel';
import { GitHubPanel } from './GitHubPanel';
import { BillingPanel } from './BillingPanel';
import { CloudflareTokenGuide } from './CloudflareTokenGuide';
import { AccountDeletionPanel, AccountSecurityPanel, TeamPanel } from './AccountTeamView';
import type { AuthUser } from './AuthScreen';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FolderGit2,
  GitBranch,
  History,
  Lock,
  Plug,
  Play,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';

// The panel remounts when the build changes, including edits saved at the same
// checkpoint number. The server still owns the approval decision; this key
// only clears stale UI state before the panel reads the new status.
function reviewUiBuildKey(project: BuildProject): string {
  let hash = 2166136261;
  const push = (text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  };
  push(`v${project.checkpointVersion}`);
  push(project.name);
  for (const file of [...project.files].sort((a, b) => a.path.localeCompare(b.path))) {
    push(file.path);
    push(file.content);
  }
  return `${project.id}:${(hash >>> 0).toString(16)}`;
}

type ReadinessTone = 'ok' | 'pending' | 'bad';

const toneFor = (
  completed: number,
  total: number,
  failures: number
): ReadinessTone =>
  total === 0
    ? 'pending'
    : failures > 0
      ? 'bad'
      : completed === total
        ? 'ok'
        : 'pending';

interface ServerDeployStatus {
  provider: 'Cloudflare Workers';
  cloudflareConfigured: boolean;
  cloudflareAccountId: string;
  workerName: string;
  ollamaConfigured: boolean;
  maxConcurrency: number;
  fastBuildTargetSeconds: number;
  cloudflareTokenVerified?: boolean | null;
  cloudflareTokenDetail?: string;
  composio?: {
    configured: boolean;
    cloudflareAuthConfigured: boolean;
    connected: boolean;
    connectionId: string | null;
    accounts: Array<{ id: string; name: string; tokenCheck?: CloudflareTokenCheck }>;
    detail: string;
  };
}

type ServerDeployStatusState = ServerDeployStatus | null | undefined;

/** undefined while the request is in flight, null when it failed. */
function useServerDeployStatus(): ServerDeployStatusState {
  const [status, setStatus] = useState<ServerDeployStatusState>(undefined);
  useEffect(() => {
    let active = true;
    fetch('/api/deploy', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active) setStatus(data ?? null);
      })
      .catch(() => {
        if (active) setStatus(null);
      });
    return () => {
      active = false;
    };
  }, []);
  return status;
}

function serverStatusLabel(
  status: ServerDeployStatusState,
  ready: boolean | undefined,
  readyLabel: string,
  missingLabel = 'Not Detected'
): string {
  if (status === undefined) return 'Checking…';
  if (status === null) return 'Status unavailable';
  return ready ? readyLabel : missingLabel;
}

function serverStatusTone(status: ServerDeployStatusState, ready: boolean | undefined): string {
  if (status === undefined || status === null) return 'text-[#475569]';
  return ready ? 'text-[#065f46]' : 'text-[#92400e]';
}

interface BuildHistoryViewProps {
  projects: BuildProject[];
  activeProject: BuildProject;
  retentionDays: number;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  onRestoreCheckpoint: (
    projectId: string,
    checkpointVersion: number
  ) => Promise<{ ok: boolean; error?: string }>;
  onSelectProject: (projectId: string, navigateTo?: NavigationTabId) => void;
  onUpdateRetention: (days: number) => void;
  onDeleteProject: (projectId: string) => void;
  onCreateCheckpoint: (projectId: string) => void;
}

interface CheckpointSummary {
  projectId: string;
  checkpointVersion: number;
  savedAt: string;
}

function parseCheckpointList(body: unknown): CheckpointSummary[] | null {
  if (!body || typeof body !== 'object') return null;
  const raw = (body as { checkpoints?: unknown }).checkpoints;
  if (!Array.isArray(raw)) return null;
  const list: CheckpointSummary[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const item = entry as {
      projectId?: unknown;
      checkpointVersion?: unknown;
      savedAt?: unknown;
    };
    if (
      typeof item.projectId !== 'string' ||
      typeof item.checkpointVersion !== 'number' ||
      !Number.isFinite(item.checkpointVersion) ||
      typeof item.savedAt !== 'string'
    ) {
      return null;
    }
    list.push({
      projectId: item.projectId,
      checkpointVersion: item.checkpointVersion,
      savedAt: item.savedAt,
    });
  }
  return list;
}

function formatCheckpointTime(savedAt: string): string {
  const date = new Date(savedAt);
  return Number.isFinite(date.getTime())
    ? `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`
    : savedAt;
}

function ProjectCheckpointsPanel({
  projectId,
  currentVersion,
  canWrite,
  onRestoreCheckpoint,
}: {
  projectId: string;
  currentVersion: number;
  canWrite: boolean;
  onRestoreCheckpoint: (
    projectId: string,
    checkpointVersion: number
  ) => Promise<{ ok: boolean; error?: string }>;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'error'; message: string }
    | { status: 'ready'; checkpoints: CheckpointSummary[] }
  >({ status: 'loading' });
  const [busyVersion, setBusyVersion] = useState<number | null>(null);
  const [notice, setNotice] = useState<{
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/projects/${encodeURIComponent(projectId)}/checkpoints`, {
      cache: 'no-store',
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as {
          checkpoints?: unknown;
          error?: unknown;
        } | null;
        if (!response.ok) {
          throw new Error(
            typeof body?.error === 'string'
              ? body.error
              : `Could not load checkpoints (HTTP ${response.status}).`
          );
        }
        const checkpoints = parseCheckpointList(body);
        if (!checkpoints) {
          throw new Error('The checkpoint list response was not valid.');
        }
        if (active) setState({ status: 'ready', checkpoints });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setState({
          status: 'error',
          message:
            error instanceof Error ? error.message : 'Could not load checkpoints.',
        });
      });
    return () => {
      active = false;
    };
  }, [projectId, reloadKey]);

  const handleRestore = async (checkpointVersion: number) => {
    if (busyVersion !== null || !canWrite) return;
    setBusyVersion(checkpointVersion);
    setNotice(null);
    const result = await onRestoreCheckpoint(projectId, checkpointVersion);
    if (result.ok) {
      setNotice({
        tone: 'ok',
        text: `Restored checkpoint v${checkpointVersion}. A new checkpoint version now holds the restored files.`,
      });
      setState({ status: 'loading' });
      setReloadKey((key) => key + 1);
    } else {
      setNotice({
        tone: 'error',
        text: result.error ?? `Could not restore checkpoint v${checkpointVersion}.`,
      });
    }
    setBusyVersion(null);
  };

  return (
    <div
      data-testid="checkpoint-panel"
      className="mt-4 rounded-lg border border-line bg-surface-2 p-4 space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-text">Saved checkpoints</span>
        <span className="text-[11px] text-muted font-mono">
          Current v{currentVersion}
        </span>
      </div>
      {state.status === 'loading' && (
        <p className="text-xs text-muted">Loading checkpoints…</p>
      )}
      {state.status === 'error' && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 text-xs text-red-800"
        >
          <span>{state.message}</span>
          <button
            type="button"
            onClick={() => {
              setState({ status: 'loading' });
              setReloadKey((key) => key + 1);
            }}
            className="underline"
          >
            Try again
          </button>
        </div>
      )}
      {state.status === 'ready' && state.checkpoints.length === 0 && (
        <p className="text-xs text-muted">
          {canWrite
            ? 'No checkpoints saved for this build yet. Click Save Checkpoint (+1) to create one.'
            : 'No checkpoints saved for this build yet. Read-only access cannot create checkpoints.'}
        </p>
      )}
      {state.status === 'ready' && state.checkpoints.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
          {state.checkpoints.map((checkpoint) => (
            <li
              key={checkpoint.checkpointVersion}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <span className="font-mono text-text">
                v{checkpoint.checkpointVersion}
                {checkpoint.checkpointVersion === currentVersion ? ' · current' : ''}
              </span>
              <span className="text-muted">
                {formatCheckpointTime(checkpoint.savedAt)}
              </span>
              <button
                type="button"
                disabled={!canWrite || busyVersion !== null}
                aria-label={`Restore checkpoint v${checkpoint.checkpointVersion}`}
                onClick={() => void handleRestore(checkpoint.checkpointVersion)}
                className="rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-50"
              >
                {busyVersion === checkpoint.checkpointVersion ? 'Restoring…' : 'Restore'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!canWrite && (
        <p className="text-[11px] text-muted">
          Read-only access cannot restore checkpoints.
        </p>
      )}
      {notice && (
        <p
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid="checkpoint-notice"
          className={`text-xs ${
            notice.tone === 'error' ? 'text-red-800' : 'text-emerald-800'
          }`}
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}

export function BuildHistoryView({
  projects,
  activeProject,
  retentionDays,
  role,
  onRestoreCheckpoint,
  onSelectProject,
  onUpdateRetention,
  onDeleteProject,
  onCreateCheckpoint,
}: BuildHistoryViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [openCheckpointsFor, setOpenCheckpointsFor] = useState<string | null>(null);
  const canWrite = role !== 'viewer';

  const filtered = projects.filter(
    (p) =>
      p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      p.prompt.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const handleExportProjectJson = (proj: BuildProject) => {
    const payload = JSON.stringify(proj, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${proj.id}-checkpoint-v${proj.checkpointVersion}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-xs font-medium text-muted">
            Phase 8 Project Memory & Recovery · Durable Checkpoints Across Restarts
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
            Persistent Build History & Checkpoint Recovery
          </h1>
        </div>

        <div className="flex flex-col items-start gap-1 sm:items-end">
          <div className="flex items-center gap-3">
            <label
              htmlFor="retention-select"
              className="text-xs font-medium text-muted"
            >
              History Retention:
            </label>
            <select
              id="retention-select"
              value={retentionDays}
              disabled={!canWrite}
              onChange={(e) => {
                if (!canWrite) return;
                onUpdateRetention(Number(e.target.value));
              }}
              className="rounded-lg border border-line-strong px-3 py-1.5 text-xs bg-surface font-mono disabled:opacity-50"
            >
              <option value={30}>30 Days</option>
              <option value={90}>90 Days</option>
              <option value={365}>365 Days</option>
            </select>
          </div>
          {!canWrite && (
            <p className="text-[11px] text-muted">
              Read-only access cannot change retention.
            </p>
          )}
        </div>
      </div>

      {/* Search & Isolation Note */}
      <div className="surface p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <input
          type="search"
          aria-label="Search build history"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search projects by name or specification prompt..."
          className="flex-1 rounded-lg border border-line-strong px-3.5 py-2 text-xs text-text"
        />
        <div className="text-xs text-muted font-mono">
          API Keys Excluded from Memory · {projects.length} Durable Project(s)
        </div>
      </div>

      {/* Persistent Projects Ledger */}
      <div className="space-y-4">
        {filtered.map((proj) => {
          const isCurrent = proj.id === activeProject.id;
          const passedChecks = proj.checks.filter(
            (c) => c.status === 'passed' || c.status === 'repaired'
          ).length;
          const ranChecks = proj.checks.filter((c) => c.status !== 'not-run').length;
          const buildStatus = deriveBuildStatusFromChecks(proj.checks);
          const verified = buildStatus === 'completed';

          return (
            <div
              key={proj.id}
              className={`bg-surface border rounded-lg p-5 transition-colors ${
                isCurrent ? 'border-blue-600' : 'border-line'
              }`}
            >
              <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 pb-4 border-b border-slate-100">
                <div>
                  <div className="flex items-center gap-2 text-xs text-muted font-mono">
                    <span>{proj.id}</span>
                    <span>·</span>
                    <span>Checkpoint v{proj.checkpointVersion}</span>
                    <span>·</span>
                    <span>
                      {PROJECT_TYPE_CATALOG[proj.projectType]?.label}
                    </span>
                    {isCurrent && (
                      <>
                        <span>·</span>
                        <span className="text-blue-700 font-semibold">
                          Active in Workspace
                        </span>
                      </>
                    )}
                  </div>
                  <h2 className="text-base font-bold text-text mt-1">
                    {proj.name}
                  </h2>
                  <p className="text-xs text-muted mt-0.5">{proj.prompt}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectProject(proj.id, 'workspace')}
                    className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 whitespace-nowrap shrink-0"
                  >
                    Reopen in Workspace
                  </button>
                  <button
                    type="button"
                    disabled={!canWrite}
                    onClick={() => {
                      if (!canWrite) return;
                      onCreateCheckpoint(proj.id);
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#e9edf3] text-[#1f242c] text-xs font-medium hover:bg-[#dde3ec] whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    Save Checkpoint (+1)
                  </button>
                  <button
                    type="button"
                    aria-expanded={openCheckpointsFor === proj.id}
                    onClick={() =>
                      setOpenCheckpointsFor((current) =>
                        current === proj.id ? null : proj.id
                      )
                    }
                    className="px-3 py-1.5 rounded-lg border border-line-strong text-text text-xs font-medium hover:bg-surface-2 whitespace-nowrap shrink-0"
                  >
                    Checkpoints
                  </button>
                  <button
                    type="button"
                    onClick={() => handleExportProjectJson(proj)}
                    className="px-3 py-1.5 rounded-lg border border-line-strong text-text text-xs font-medium hover:bg-surface-2 whitespace-nowrap shrink-0"
                  >
                    Export Memory JSON
                  </button>
                  {projects.length > 1 && (
                    <button
                      type="button"
                      disabled={!canWrite}
                      aria-label={`Delete project ${proj.name}`}
                      onClick={() => {
                        if (!canWrite) return;
                        onDeleteProject(proj.id);
                      }}
                      className="px-2.5 py-1.5 rounded-lg border border-red-200 text-red-700 text-xs font-medium hover:bg-red-50 whitespace-nowrap shrink-0 disabled:opacity-50"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 pt-3 text-xs font-mono tabular-nums text-muted">
                <div>
                  <span className="text-subtle block">Build Duration</span>
                  <strong className="text-text">
                    {proj.elapsedSeconds === null ? 'not measured' : `${proj.elapsedSeconds}s`}
                  </strong>{' '}
                  (Target {proj.targetSeconds}s)
                </div>
                <div>
                  <span className="text-subtle block">DAG Tasks</span>
                  <strong className="text-text">
                    {proj.tasks.length} tasks
                  </strong>{' '}
                  ({proj.selectedAgents.length} agents)
                </div>
                <div>
                  <span className="text-subtle block">Generated Files</span>
                  <strong className="text-text">
                    {proj.files.length} files
                  </strong>
                </div>
                <div>
                  <span className="text-subtle block">Verification</span>
                  <strong
                    className={
                      verified
                        ? 'text-emerald-700'
                        : buildStatus === 'failed'
                          ? 'text-red-700'
                          : 'text-amber-700'
                    }
                  >
                    {verified ? `${passedChecks}/${ranChecks} passed` : 'Not verified'}
                  </strong>
                  {!verified && ranChecks > 0 && (
                    <span className="block text-[11px] text-muted">
                      {passedChecks}/{ranChecks} passed
                      {buildStatus === 'failed' ? ' · failed' : ''}
                    </span>
                  )}
                </div>
                <div>
                  <span className="text-subtle block">Auto-Repairs</span>
                  <strong className="text-text">
                    {proj.repairs.length} patch(es)
                  </strong>
                </div>
              </div>

              {openCheckpointsFor === proj.id && (
                <ProjectCheckpointsPanel
                  projectId={proj.id}
                  currentVersion={proj.checkpointVersion}
                  canWrite={canWrite}
                  onRestoreCheckpoint={onRestoreCheckpoint}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

type ComposioToolkitId = 'github' | 'vercel' | 'netlify' | 'render' | 'slack' | 'linear' | 'googledrive' | 'cloudflare';
interface ComposioToolkitInfo { id: ComposioToolkitId; label: string; configured: boolean }
interface ComposioAccountInfo { id: string; toolkit: string; status: string; displayName: string | null }
interface ComposioSuggestion { toolSlug: string; toolName: string; arguments: Record<string, unknown>; explanation: string; approvalToken: string }
interface ComposioApiResponse { error?: string; redirectUrl?: string; suggestion?: ComposioSuggestion; result?: unknown; removed?: number; tools?: unknown }

const COMPOSIO_RESULT_PREVIEW_LIMIT = 2000;

/** Turns an action result into a short, readable preview and an item count. */
function formatComposioResult(result: unknown): { text: string; summary: string } {
  if (result === null || result === undefined) return { text: '', summary: '' };
  const text = (typeof result === 'string' ? result : JSON.stringify(result, null, 2) ?? '').trim();
  if (!text) return { text: '', summary: '' };
  const summary = Array.isArray(result)
    ? `${result.length} ${result.length === 1 ? 'item' : 'items'}`
    : '';
  return {
    text: text.length <= COMPOSIO_RESULT_PREVIEW_LIMIT ? text : `${text.slice(0, COMPOSIO_RESULT_PREVIEW_LIMIT).trimEnd()}\n… (shortened)`,
    summary,
  };
}

async function postComposio(payload: Record<string, unknown>): Promise<ComposioApiResponse> {
  const response = await fetch('/api/composio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json() as ComposioApiResponse;
  if (!response.ok) throw new Error(data.error ?? 'Composio request failed.');
  return data;
}

/** Short, searchable list of the selected service's tools for the connected account. */
function ComposioToolsBrowser({ toolkit, label }: { toolkit: ComposioToolkitId; label: string }) {
  const [toolSearch, setToolSearch] = useState('');
  const [toolsResult, setToolsResult] = useState<{ tools: ComposioToolInfo[]; error?: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let active = true;
    void postComposio({ action: 'tools', toolkit })
      .then((data) => {
        if (active) setToolsResult({ tools: normalizeComposioTools(data.tools) });
      })
      .catch((error: unknown) => {
        if (active) {
          setToolsResult({
            tools: [],
            error: error instanceof Error ? error.message : 'Could not load tools.',
          });
        }
      });
    return () => { active = false; };
  }, [toolkit, reloadKey]);
  const loading = toolsResult === null;
  const error = toolsResult?.error ?? '';
  const tools = toolsResult?.tools ?? [];
  const query = toolSearch.trim();
  const { matching, visible } = searchComposioTools(tools, toolSearch);
  return (
    <div data-testid="composio-tools" className="space-y-2 border-t border-line pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-xs font-semibold text-text">Available {label} tools{!loading && !error && tools.length > 0 ? ` · ${tools.length}` : ''}</p>
        {query && !loading && !error && tools.length > 0 && <span className="text-[11px] text-muted">{matching.length} matching</span>}
      </div>
      <label htmlFor="composio-tool-search" className="sr-only">Search {label} tools</label>
      <input id="composio-tool-search" data-testid="composio-tool-search" type="search" value={toolSearch} onChange={(event) => setToolSearch(event.target.value)} maxLength={100} placeholder={`Search ${label} tools`} className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs" />
      {loading ? (
        <p role="status" className="text-xs text-muted">Loading tools…</p>
      ) : error ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-50 p-2 text-xs text-amber-900">
          <span>{error}</span>
          <button type="button" onClick={() => { setToolsResult(null); setReloadKey((key) => key + 1); }} className="underline">Try again</button>
        </div>
      ) : tools.length === 0 ? (
        <p className="text-xs text-muted">No tools are available for this service.</p>
      ) : matching.length === 0 ? (
        <p className="text-xs text-muted">No tools match “{query}”.</p>
      ) : (
        <>
          <ul className="max-h-56 overflow-auto rounded-lg border border-line bg-surface">
            {visible.map((tool) => (
              <li key={tool.slug} data-testid="composio-tool-item" className="border-b border-line px-3 py-2 last:border-b-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-xs font-semibold text-text">{tool.name}</span>
                  <span className="font-mono text-[10px] text-muted">{tool.slug}</span>
                </div>
                {tool.description && <p className="mt-0.5 line-clamp-2 text-[11px] text-muted">{tool.description}</p>}
              </li>
            ))}
          </ul>
          {matching.length > visible.length && (
            <p className="text-[11px] text-muted">
              {query
                ? `Showing the first ${visible.length} of ${matching.length} matches. Type to narrow the list.`
                : `Showing ${visible.length} of ${tools.length} tools. Search to find more.`}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function ComposioIntegrationPanel({ project, role }: { project?: BuildProject; role?: 'owner' | 'admin' | 'member' | 'viewer' }) {
  const [toolkits, setToolkits] = useState<ComposioToolkitInfo[]>([]);
  const [accounts, setAccounts] = useState<ComposioAccountInfo[]>([]);
  const [configured, setConfigured] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [selectedToolkit, setSelectedToolkit] = useState<ComposioToolkitId>('github');
  const [task, setTask] = useState('Create a pull request for the current project');
  const [suggestion, setSuggestion] = useState<ComposioSuggestion | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState('');
  const [actionResult, setActionResult] = useState<{ projectId: string; toolName: string; summary: string; text: string } | null>(null);
  const [toolsRefreshKey, setToolsRefreshKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectToolkit, setDisconnectToolkit] = useState<ComposioToolkitId | null>(null);
  const [cloudflareTokenCheck, setCloudflareTokenCheck] = useState<CloudflareTokenCheck | null>(null);
  const [cloudflareCleanupFailed, setCloudflareCleanupFailed] = useState(false);
  const confirmingDisconnect = disconnectToolkit === selectedToolkit;
  const disconnectButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelDisconnectRef = useRef<HTMLButtonElement | null>(null);
  const refresh = async () => {
    const response = await fetch('/api/composio', { cache: 'no-store' });
    const data = await response.json() as { configured?: boolean; aiConfigured?: boolean; toolkits?: ComposioToolkitInfo[]; accounts?: ComposioAccountInfo[]; cloudflareTokenCheck?: CloudflareTokenCheck | null; error?: string };
    if (!response.ok) throw new Error(data.error ?? 'Could not load Composio services.');
    setConfigured(Boolean(data.configured)); setAiConfigured(Boolean(data.aiConfigured)); setToolkits(data.toolkits ?? []); setAccounts(data.accounts ?? []);
    const check = data.cloudflareTokenCheck ?? null;
    setCloudflareTokenCheck(check);
    // A failed Cloudflare token check is the next step, so select Cloudflare
    // to put the Reconnect account button in reach right after a connect.
    if (check && check.ok === false) { setSelectedToolkit('cloudflare'); setDisconnectToolkit(null); }
  };
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (new URLSearchParams(window.location.search).get('cloudflare_cleanup') !== 'failed') return;
      setCloudflareCleanupFailed(true);
      // A failed cleanup leaves the old connection listed, so put the Reconnect
      // account button in reach with Cloudflare selected.
      setSelectedToolkit('cloudflare');
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    let active = true;
    void fetch('/api/composio', { cache: 'no-store' })
      .then(async (response) => {
        const data = await response.json() as { configured?: boolean; aiConfigured?: boolean; toolkits?: ComposioToolkitInfo[]; accounts?: ComposioAccountInfo[]; cloudflareTokenCheck?: CloudflareTokenCheck | null; error?: string };
        if (!response.ok) throw new Error(data.error ?? 'Could not load Composio services.');
        if (!active) return;
        setConfigured(Boolean(data.configured));
        setAiConfigured(Boolean(data.aiConfigured));
        setToolkits(data.toolkits ?? []);
        setAccounts(data.accounts ?? []);
        const check = data.cloudflareTokenCheck ?? null;
        setCloudflareTokenCheck(check);
        if (check && check.ok === false) { setSelectedToolkit('cloudflare'); setDisconnectToolkit(null); }
      })
      .catch((error: unknown) => {
        if (active) setMessage(error instanceof Error ? error.message : 'Could not load Composio services.');
      });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (confirmingDisconnect) cancelDisconnectRef.current?.focus();
  }, [confirmingDisconnect]);
  const activeConnected = accounts.some((account) => account.toolkit === selectedToolkit && account.status.toUpperCase() === 'ACTIVE');
  const selectedToolkitAccounts = accounts.filter((account) => account.toolkit === selectedToolkit);
  const hasConnections = selectedToolkitAccounts.length > 0;
  const canChangeConnections = role !== 'viewer';
  const selectedToolkitConfigured = Boolean(toolkits.find((item) => item.id === selectedToolkit)?.configured);
  const selectedToolkitLabel = toolkits.find((item) => item.id === selectedToolkit)?.label ?? selectedToolkit;
  const disconnectConfirmDetail = selectedToolkitAccounts.length === 1
    ? `This removes the saved ${selectedToolkitLabel} connection and revokes its token. This cannot be undone.`
    : `This removes all ${selectedToolkitAccounts.length} ${selectedToolkitLabel} connections and revokes their tokens. This cannot be undone.`;
  const connect = async () => {
    setBusy(true); setMessage('');
    try { const data = await postComposio({ action: 'connect', toolkit: selectedToolkit }); if (!data.redirectUrl) throw new Error('Composio did not return a connection link.'); window.location.assign(data.redirectUrl); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Could not start provider connection.'); setBusy(false); }
  };
  const closeDisconnectConfirm = () => {
    setDisconnectToolkit(null);
    window.requestAnimationFrame(() => disconnectButtonRef.current?.focus());
  };
  const disconnect = async (toolkit: ComposioToolkitId) => {
    setDisconnecting(true); setMessage(''); setSuggestion(null); setConfirmed(false); setActionResult(null);
    try {
      const data = await postComposio({ action: 'disconnect', toolkit, confirmed: true });
      const label = toolkits.find((item) => item.id === toolkit)?.label ?? toolkit;
      const removed = typeof data.removed === 'number' ? data.removed : 0;
      setMessage(removed > 1 ? `${label} disconnected (${removed} accounts). The saved token was revoked.` : `${label} disconnected. The saved token was revoked.`);
      // The disconnect already succeeded, so a refresh failure must not hide that.
      await refresh().catch(() => {});
    }
    catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not disconnect the service.');
      // A partial failure may have removed some accounts, so show what is left.
      await refresh().catch(() => {});
    }
    finally {
      setDisconnecting(false);
      setDisconnectToolkit(null);
      window.requestAnimationFrame(() => disconnectButtonRef.current?.focus());
    }
  };
  const suggest = async (event: React.FormEvent) => {
    event.preventDefault(); if (!project) return;
    setBusy(true); setSuggestion(null); setConfirmed(false); setMessage(''); setActionResult(null);
    try { const data = await postComposio({ action: 'suggest', toolkit: selectedToolkit, task, projectId: project.id }); if (!data.suggestion) throw new Error('No action suggestion was returned.'); setSuggestion(data.suggestion); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Could not suggest an action.'); }
    finally { setBusy(false); }
  };
  const execute = async () => {
    if (!project || !suggestion || !confirmed) return;
    setBusy(true); setMessage('');
    try {
      const data = await postComposio({ action: 'execute', toolkit: selectedToolkit, toolSlug: suggestion.toolSlug, projectId: project.id, arguments: suggestion.arguments, confirmed: true, approvalToken: suggestion.approvalToken });
      const formatted = formatComposioResult(data.result);
      setActionResult(formatted.text ? { projectId: project.id, toolName: suggestion.toolName, ...formatted } : null);
      setMessage('The confirmed action completed successfully.');
      setSuggestion(null);
      setConfirmed(false);
      // The action already succeeded, so a refresh failure must not hide that.
      await refresh().catch(() => {});
    }
    catch (error) { setMessage(error instanceof Error ? error.message : 'The action failed.'); }
    finally { setBusy(false); }
  };
  return (
    <section className="surface p-5 space-y-4" aria-labelledby="composio-title">
      <div className="flex items-start gap-3"><div className="rounded-lg bg-violet-100 p-2 text-violet-700"><Plug className="h-4 w-4" /></div><div className="min-w-0 flex-1"><h2 id="composio-title" className="text-base font-semibold text-text">Composio connections and AI actions</h2><p className="mt-1 text-xs text-muted">Connect GitHub, Cloudflare, hosting, collaboration, and storage accounts. AI suggestions require your review and confirmation.</p></div><button type="button" onClick={() => { setDisconnectToolkit(null); setToolsRefreshKey((key) => key + 1); void refresh().catch((error: unknown) => setMessage(error instanceof Error ? error.message : 'Refresh failed.')); }} className="text-xs text-blue-700 underline">Refresh</button></div>
      {!configured && <p className="rounded-md bg-amber-50 p-3 text-xs text-amber-900">Composio is not configured on the server.</p>}
      {configured && !aiConfigured && <p className="rounded-md bg-amber-50 p-3 text-xs text-amber-900">Account connections are available, but AI suggestions need the server-side OLLAMA_API_KEY.</p>}
      <div className="grid gap-3 sm:grid-cols-[1fr_auto]"><label className="text-xs font-medium text-text">Connected service<select value={selectedToolkit} onChange={(event) => { setSelectedToolkit(event.target.value as ComposioToolkitId); setSuggestion(null); setConfirmed(false); setActionResult(null); setDisconnectToolkit(null); }} className="mt-1 block w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm">{toolkits.map((item) => <option key={item.id} value={item.id}>{item.label}{accounts.some((a) => a.toolkit === item.id && a.status.toUpperCase() === 'ACTIVE') ? ' · connected' : ''}{!item.configured ? ' · setup required' : ''}</option>)}</select></label><div className="flex flex-wrap gap-2 self-end"><button type="button" disabled={busy || disconnecting || !configured || !selectedToolkitConfigured} onClick={() => void connect()} className="rounded-lg bg-violet-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">{activeConnected ? 'Reconnect account' : 'Connect account'}</button>{canChangeConnections && hasConnections && !confirmingDisconnect && <button ref={disconnectButtonRef} type="button" data-testid="composio-disconnect" disabled={busy || disconnecting} onClick={() => setDisconnectToolkit(selectedToolkit)} className="rounded-lg border border-red-200 px-4 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">{disconnecting ? 'Disconnecting…' : 'Disconnect'}</button>}</div></div>
      {canChangeConnections && hasConnections && confirmingDisconnect && (
        <div
          role="alertdialog"
          aria-labelledby="composio-disconnect-confirm-title"
          aria-describedby="composio-disconnect-confirm-detail"
          data-testid="composio-disconnect-confirm"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !busy && !disconnecting) {
              event.preventDefault();
              closeDisconnectConfirm();
            }
          }}
        >
          <p id="composio-disconnect-confirm-title" className="font-semibold">
            Disconnect {selectedToolkitLabel}?
          </p>
          <p id="composio-disconnect-confirm-detail" className="mt-1">
            {disconnectConfirmDetail}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="composio-disconnect-confirm-button"
              disabled={busy || disconnecting}
              onClick={() => void disconnect(selectedToolkit)}
              className="rounded-lg border border-red-300 bg-red-50 px-4 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
            >
              {disconnecting ? 'Disconnecting…' : 'Confirm disconnect'}
            </button>
            <button
              ref={cancelDisconnectRef}
              type="button"
              data-testid="composio-disconnect-cancel"
              disabled={busy || disconnecting}
              onClick={closeDisconnectConfirm}
              className="rounded-lg border border-line-strong bg-surface px-4 py-2 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {accounts.filter((a) => a.status.toUpperCase() === 'ACTIVE').map((account) => <span key={account.id} className="mr-2 inline-flex rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] text-emerald-800">{toolkits.find((item) => item.id === account.toolkit)?.label ?? account.toolkit}{account.displayName ? ` · ${account.displayName}` : ''}</span>)}
      {cloudflareCleanupFailed && <p role="alert" data-testid="composio-cloudflare-cleanup-warning" className="rounded-md border border-[#fecaca] bg-[#fef2f2] p-3 text-xs text-[#991b1b]">The old Cloudflare connection could not be removed. Click Reconnect account and enter the Cloudflare token again to replace it.</p>}
      {cloudflareTokenCheck && !cloudflareTokenCheck.ok && <p role="alert" data-testid="composio-cloudflare-token-check" className="rounded-md border border-[#fde68a] bg-[#fffbeb] p-3 text-xs text-[#92400e]">{describeCloudflareTokenCheckWarning(cloudflareTokenCheck, 'Reconnect account')}</p>}
      {configured && activeConnected && <ComposioToolsBrowser key={`${selectedToolkit}:${toolsRefreshKey}`} toolkit={selectedToolkit} label={selectedToolkitLabel} />}
      {configured && !activeConnected && selectedToolkitConfigured && <p className="text-[11px] text-muted">Connect {selectedToolkitLabel} to see its available tools.</p>}
      {activeConnected && !project && <p className="border-t border-line pt-4 text-xs text-muted">Select a project to use AI-suggested actions.</p>}
      {activeConnected && project && <form onSubmit={(event) => void suggest(event)} className="space-y-2 border-t border-line pt-4"><label htmlFor="composio-task" className="text-xs font-semibold text-text">What should the AI do with this connected service?</label><div className="flex flex-col gap-2 sm:flex-row"><input id="composio-task" maxLength={2000} value={task} onChange={(event) => setTask(event.target.value)} className="min-w-0 flex-1 rounded-lg border border-line-strong px-3 py-2 text-xs" placeholder="Describe a task" /><button disabled={busy || disconnecting || !task.trim() || !aiConfigured} className="rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">{busy ? 'Working…' : 'Suggest action'}</button></div></form>}
      {suggestion && <div className="space-y-3 rounded-lg border border-violet-200 bg-violet-50 p-4"><div><p className="text-xs font-semibold text-violet-950">Suggested: {suggestion.toolName}</p><p className="mt-1 text-xs text-violet-900">{suggestion.explanation}</p></div><pre className="max-h-48 overflow-auto rounded bg-white p-3 text-[11px]">{JSON.stringify(suggestion.arguments, null, 2)}</pre><label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /><span>I reviewed these arguments and authorize this service action.</span></label><button type="button" disabled={!confirmed || busy || disconnecting} onClick={() => void execute()} className="rounded-lg bg-violet-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50">Confirm and run action</button></div>}
      {message && <p role="status" className="rounded-md bg-surface-2 p-3 text-xs">{message}</p>}
      {actionResult && actionResult.projectId === project?.id && <div role="status" data-testid="composio-action-result" className="space-y-1.5 rounded-lg border border-line bg-surface-2 p-3"><p className="text-xs font-semibold text-text">Result from {actionResult.toolName}{actionResult.summary ? ` · ${actionResult.summary}` : ''}</p><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-white p-3 text-[11px] text-text">{actionResult.text}</pre></div>}
    </section>
  );
}

/**
 * Shows the result of the Composio Cloudflare connect flow once, then removes
 * the result flags from the URL. It renders on the Deployment tab with or
 * without an active project.
 */
export function CloudflareConnectNoticeBanner() {
  const [notice, setNotice] = useState<CloudflareConnectNotice | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const result = cloudflareConnectNoticeFromSearch(window.location.search);
      if (!result) return;
      setNotice(result);
      const params = new URLSearchParams(window.location.search);
      params.delete(CLOUDFLARE_CONNECT_RESULT_PARAM);
      params.delete(CLOUDFLARE_CLEANUP_RESULT_PARAM);
      const query = params.toString();
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  if (!notice) return null;
  const copy = describeCloudflareConnectNotice(notice);
  return (
    <div
      data-testid="cloudflare-connect-notice"
      role={notice.outcome === 'failed' ? 'alert' : 'status'}
      className={`p-4 rounded-lg border text-xs ${
        notice.outcome === 'failed'
          ? 'bg-[#fef2f2] border-[#fecaca] text-[#991b1b]'
          : 'bg-[#ecfdf5] border-[#a7f3d0] text-[#065f46]'
      }`}
    >
      <p className="font-semibold">{copy.title}</p>
      <p className="mt-0.5">{copy.detail}</p>
    </div>
  );
}

type FixGithubFeedbackHandler = (
  feedback: string
) => Promise<{ ok: boolean; checkpointVersion?: number; error?: string } | void>;

export function IntegrationsView({
  project,
  role,
  onFixGithubFeedback,
}: {
  project?: BuildProject;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  onFixGithubFeedback?: FixGithubFeedbackHandler;
}) {
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header>
        <p className="eyebrow">Connected services</p>
        <h1 className="mt-2 text-[28px] font-semibold">Integrations</h1>
        <p className="mt-1.5 text-sm text-muted">
          Connect service accounts and review AI-proposed actions before they run.
        </p>
      </header>
      <GitHubPanel
        project={project}
        role={role}
        returnTo="integrations"
        onFixGithubFeedback={onFixGithubFeedback}
      />
      <ComposioIntegrationPanel project={project} role={role} />
    </div>
  );
}

interface DeploymentSettingsViewProps {
  project: BuildProject;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  /** Platform owner accounts may use the platform Cloudflare target. */
  isAdmin?: boolean;
  /** Reads the workspace again after a server-side repair, so the panel shows it. */
  onReloadProjects?: () => Promise<void>;
  onFixGithubFeedback?: FixGithubFeedbackHandler;
  onTriggerProductionDeploy: (params: {
    provider: 'Cloudflare Workers';
    userAuthorized: boolean;
    gitRepoUrl: string;
    target?: 'platform' | 'composio';
    cloudflareAccountId?: string;
  }) => Promise<{ deployed: boolean; message: string }> | void;
}

async function fetchPreviews(): Promise<PreviewPanelState> {
  try {
    const res = await fetch('/api/deploy/previews', { cache: 'no-store' });
    const body = await res.json().catch(() => null);
    return parsePreviewList(body);
  } catch {
    return { kind: 'error', message: 'Could not reach the preview list.' };
  }
}

/**
 * Lists the preview Workers this platform published and deletes one on demand.
 * The list comes from the route, which already filters to this platform's
 * Workers; the panel re-checks the name before showing a Delete button.
 */
function PublishedPreviewsPanel({
  role,
  refreshKey,
}: {
  role?: string;
  refreshKey: number;
}) {
  const [state, setState] = useState<PreviewPanelState>({ kind: 'loading' });
  const [pendingName, setPendingName] = useState<string | null>(null);
  const [notice, setNotice] = useState<DeleteResultNotice | null>(null);

  const load = React.useCallback(() => {
    setState({ kind: 'loading' });
    void fetchPreviews().then(setState);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchPreviews().then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const handleDelete = async (name: string) => {
    setPendingName(name);
    setNotice(null);
    try {
      const res = await fetch('/api/deploy/previews', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workerName: name }),
      });
      setNotice(describeDeleteResult(await res.json().catch(() => null)));
    } catch {
      setNotice({
        tone: 'error',
        message: 'The delete request did not reach the server.',
      });
    } finally {
      setPendingName(null);
      load();
    }
  };

  return (
    <div className="surface p-5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold text-text">Preview deployments</h2>
          <p className="text-xs text-muted mt-0.5">
            Each preview has its own address. Deleting a preview removes that address.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          className="px-2.5 py-1.5 rounded-lg border border-line-strong text-text text-xs font-medium hover:bg-surface-2 shrink-0"
        >
          Refresh
        </button>
      </div>

      {state.kind === 'loading' && (
        <p className="text-xs text-muted">Reading published previews…</p>
      )}
      {state.kind === 'error' && (
        <p className="text-xs text-[#92400e]">{state.message}</p>
      )}
      {state.kind === 'ready' && state.workers.length === 0 && (
        <p className="text-xs text-muted">No preview Worker is published yet.</p>
      )}
      {state.kind === 'ready' && state.workers.length > 0 && (
        <ul className="space-y-2">
          {state.workers.map((name) => (
            <li
              key={name}
              className="p-2.5 rounded border border-line text-xs flex items-center justify-between gap-2"
            >
              <span className="font-mono text-text truncate">{name}</span>
              <button
                type="button"
                aria-label={`Delete preview ${name}`}
                disabled={!canDeletePreview(state, name, role, pendingName)}
                onClick={() => handleDelete(name)}
                className="px-2.5 py-1 rounded border border-red-200 text-red-700 font-medium hover:bg-red-50 disabled:opacity-50 shrink-0"
              >
                {pendingName === name ? 'Deleting…' : 'Delete'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {role === 'viewer' && state.kind === 'ready' && state.workers.length > 0 && (
        <p className="text-[11px] text-muted">
          Read-only accounts can see published previews but not delete them.
        </p>
      )}
      {notice && (
        <p
          data-testid="preview-delete-result"
          className={`text-xs ${
            notice.tone === 'ok'
              ? 'text-[#065f46]'
              : notice.tone === 'warn'
                ? 'text-[#92400e]'
                : 'text-[#991b1b]'
          }`}
        >
          {notice.message}
        </p>
      )}
    </div>
  );
}

export function DeploymentSettingsView({
  project,
  role,
  isAdmin = false,
  onTriggerProductionDeploy,
  onReloadProjects,
  onFixGithubFeedback,
}: DeploymentSettingsViewProps) {
  const [deployTarget, setDeployTarget] = useState<'platform' | 'composio'>(
    isAdmin ? 'platform' : 'composio'
  );
  const [selectedCloudflareAccountId, setSelectedCloudflareAccountId] = useState('');
  const [composioConnectMessage, setComposioConnectMessage] = useState('');
  const [connectingCloudflare, setConnectingCloudflare] = useState(false);
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0);
  const [releaseRefreshKey, setReleaseRefreshKey] = useState(0);
  const [releaseActive, setReleaseActive] = useState({
    projectId: '',
    active: false,
  });
  const handleActiveReleaseChange = React.useCallback(
    (active: boolean) => {
      setReleaseActive({ projectId: project.id, active });
    },
    [project.id]
  );
  // Every outside check keeps its own copy of a settled publish. A row whose note
  // or verify time no longer matches that copy is marked here and rebuilt on click.
  const [damagedIds, setDamagedIds] = useState<string[]>([]);
  const [rebuildingId, setRebuildingId] = useState('');
  const [rebuildNotice, setRebuildNotice] = useState('');

  React.useEffect(() => {
    let active = true;
    fetch('/api/deploy/verify/rebuild', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { damaged?: Array<{ projectId: string; deploymentId: string }> } | null) => {
        if (!active || !data) return;
        setDamagedIds(
          (data.damaged ?? [])
            .filter((entry) => entry.projectId === project.id)
            .map((entry) => entry.deploymentId)
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [project.id]);

  const handleRebuildNote = async (deploymentId: string) => {
    setRebuildingId(deploymentId);
    setRebuildNotice('');
    try {
      const response = await fetch('/api/deploy/verify/rebuild', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id, deploymentId }),
      });
      const body = (await response.json().catch(() => null)) as {
        restored?: boolean;
        error?: string;
      } | null;
      if (!response.ok) {
        setRebuildNotice(body?.error || `The rebuild failed with HTTP ${response.status}.`);
        return;
      }
      setRebuildNotice('The kept note and verify time are back on that publish.');
      setDamagedIds((ids) => ids.filter((id) => id !== deploymentId));
      if (onReloadProjects) await onReloadProjects();
    } finally {
      setRebuildingId('');
    }
  };
  const provider = 'Cloudflare Workers' as const;
  const [gitRepo, setGitRepo] = useState({ projectId: project.id, url: '' });
  const gitRepoUrl = gitRepo.projectId === project.id ? gitRepo.url : '';
  const handleRepoLinkChange = React.useCallback((url: string) => {
    setGitRepo({ projectId: project.id, url });
  }, [project.id]);
  const reviewBuildKey = React.useMemo(() => reviewUiBuildKey(project), [project]);
  // Both approvals belong to one exact build, so an edit or rebuild clears
  // them until the member confirms the new version again.
  const [authorization, setAuthorization] = useState<{
    buildKey: string;
    authorized: boolean;
  }>({ buildKey: '', authorized: false });
  const [deployMessage, setDeployMessage] = useState('');
  const [deployTone, setDeployTone] = useState<'info' | 'error'>('info');
  const [isDeploying, setIsDeploying] = useState(false);
  const [clientApproval, setClientApproval] = useState<{
    buildKey: string;
    approved: boolean;
  }>({ buildKey: '', approved: false });
  const userAuthorized =
    authorization.buildKey === reviewBuildKey && authorization.authorized;
  const clientApproved =
    clientApproval.buildKey === reviewBuildKey && clientApproval.approved;
  const handleClientApprovalChange = React.useCallback(
    (approved: boolean) => {
      setClientApproval({ buildKey: reviewBuildKey, approved });
    },
    [reviewBuildKey]
  );
  const [showEmbeddedPreview, setShowEmbeddedPreview] = useState(true);
  const serverDeployStatus = useServerDeployStatus();
  const deployStatusLoading = serverDeployStatus === undefined;
  const deployStatusFailed = serverDeployStatus === null;

  const activeProviderConfigured = Boolean(
    serverDeployStatus?.cloudflareConfigured
  );
  const composio = serverDeployStatus?.composio;
  const canDeploy = role !== 'viewer';
  const effectiveTarget: 'platform' | 'composio' = isAdmin ? deployTarget : 'composio';
  const composioAccounts = composio?.accounts ?? [];
  const selectedCloudflareAccount =
    composioAccounts.find((account) => account.id === selectedCloudflareAccountId) ??
    composioAccounts[0];
  const selectedTokenCheck = selectedCloudflareAccount?.tokenCheck;
  const cloudflareConnect = resolveCloudflareConnectControl(
    composio,
    selectedCloudflareAccount
  );
  const composioNeedsAction = cloudflareConnect.actionNeeded;
  const composioConnectionLabel = composioNeedsAction
    ? 'Connected, action needed'
    : serverStatusLabel(
        serverDeployStatus,
        composio?.connected,
        'Connected',
        'Not Connected'
      );
  const composioReady = Boolean(
    composio?.connected &&
      selectedCloudflareAccount &&
      selectedTokenCheck?.ok !== false
  );
  const handleConnectCloudflare = async () => {
    if (connectingCloudflare) return;
    setConnectingCloudflare(true);
    setComposioConnectMessage('');
    try {
      const response = await fetch('/api/composio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'connect', toolkit: 'cloudflare' }),
      });
      const data = (await response.json().catch(() => null)) as
        | { redirectUrl?: string; error?: string }
        | null;
      if (!response.ok || !data?.redirectUrl) {
        throw new Error(data?.error || 'Could not start the Cloudflare connection.');
      }
      window.location.assign(data.redirectUrl);
    } catch (error) {
      setConnectingCloudflare(false);
      setComposioConnectMessage(
        error instanceof Error
          ? error.message
          : 'Could not start the Cloudflare connection.'
      );
    }
  };

  // The persisted deployment ledger owns the verification result, so remounting
  // the view cannot contradict it. Only a real token-verify outcome counts,
  // including a preview publish, which runs the same verification.
  const tokenDeployment = latestTokenDeployment(project.deployments);

  const passedChecks = project.checks.filter(
    (check) => check.status === 'passed' || check.status === 'repaired'
  ).length;
  const ranChecks = project.checks.filter((check) => check.status !== 'not-run');
  const totalChecks = ranChecks.length;
  const notRunChecks = project.checks.length - totalChecks;
  // Preview publish needs the fast checks and a fresh sandbox result for the
  // current files; the promotion notice also waits for the real full-stack
  // check. The step 1 summary and the preview form both show the preview gate
  // reason, so a stale or missing sandbox result is named on screen.
  const previewGate = evaluatePreviewGate(project.checks, {
    files: project.files,
    sandbox: project.sandboxVerification,
  });
  const verificationGate = evaluateVerificationGate(project.checks, {
    files: project.files,
    sandbox: project.sandboxVerification,
  });
  const notRunNote =
    notRunChecks > 0 ? ` · ${notRunChecks} did not run in this environment` : '';
  const verificationSummary = previewGate.open
    ? `${passedChecks}/${totalChecks} checks that ran passed${notRunNote} · Preview checks passing${verificationGate.open ? ' · promotion checks passing' : ' · promotion needs the real full-stack check'}`
    : totalChecks === 0
      ? 'No verification checks ran · Preview is staged, not verified'
      : `${passedChecks}/${totalChecks} checks that ran passed${notRunNote} · ${previewGate.reason}`;

  // A recorded publish that reached Cloudflare outweighs the configuration
  // probe: the ledger proves the token when the server-side env is unreadable.
  // The status path also proves the token read-only, so a rejection shows up
  // before any publish attempt exists.
  const tokenProbe =
    typeof serverDeployStatus?.cloudflareTokenVerified === 'boolean'
      ? {
          verified: serverDeployStatus.cloudflareTokenVerified,
          detail: serverDeployStatus.cloudflareTokenDetail ?? '',
        }
      : null;
  const tokenBadge = resolveTokenBadge(
    project.deployments,
    activeProviderConfigured,
    tokenProbe
  );

  const handleDownloadSourceBundle = () => {
    const bundle = {
      projectId: project.id,
      projectName: project.name,
      generatedAt: new Date().toISOString(),
      platform: PLATFORM_CONFIG.productName,
      files: project.files.map((f) => ({
        path: f.path,
        language: f.language,
        ownerAgentId: f.ownerAgentId,
        version: f.version,
        content: f.content,
      })),
      verificationChecks: project.checks,
    };

    const blob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.id}-source-bundle.json`;
    a.click();
    URL.revokeObjectURL(url);
    setDeployTone('info');
    setDeployMessage(
      `Exported complete ${project.files.length}-file source bundle for ${project.name}.`
    );
  };

  const handleProductionDeployRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canDeploy) {
      setDeployTone('error');
      setDeployMessage('Read-only access cannot publish this build.');
      return;
    }
    if (!previewGate.open) {
      setDeployTone('error');
      setDeployMessage(previewGate.reason);
      return;
    }
    if (!clientApproved) {
      setDeployTone('error');
      setDeployMessage(
        'Publishing waits for client approval. Create a review link in step 2 and wait for the client to approve this exact build.'
      );
      return;
    }
    if (!userAuthorized) {
      setDeployTone('error');
      setDeployMessage(
        'Production deployment blocked: You must check the explicit user authorization confirmation gate first.'
      );
      return;
    }
    setIsDeploying(true);
    try {
      const outcome = await onTriggerProductionDeploy({
        provider,
        userAuthorized,
        gitRepoUrl,
        target: effectiveTarget,
        cloudflareAccountId:
          effectiveTarget === 'composio' ? selectedCloudflareAccount?.id : undefined,
      });
      if (outcome && typeof outcome === 'object' && 'message' in outcome) {
        setDeployMessage(outcome.message);
        setDeployTone(outcome.deployed ? 'info' : 'error');
      } else {
        setDeployTone('info');
        setDeployMessage(
          `Production deployment evaluated for ${provider}.`
        );
      }
    } finally {
      setIsDeploying(false);
      // A publish creates or replaces a preview Worker, so re-read the list.
      setPreviewRefreshKey((key) => key + 1);
    }
  };

  const envExampleFile = project.files.find((f) => f.path === '.env.example');
  const hasPublishedApp =
    (releaseActive.projectId === project.id && releaseActive.active) ||
    project.deployments.some((deployment) => {
      if (!deployment.url) return false;
      if (deployment.environment === 'preview') {
        return deployment.status === 'deployed' || deployment.status === 'pending';
      }
      return deployment.environment === 'production' && deployment.status === 'deployed';
    });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-xs font-medium text-muted">
            Review, publish, and manage this project
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
            Deployment
          </h1>
        </div>
        <button
          type="button"
          onClick={handleDownloadSourceBundle}
          className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          Download source ({project.files.length} files)
        </button>
      </div>

      <CloudflareConnectNoticeBanner />

      {deployMessage && (
        <div
          data-testid="deploy-status-banner"
          role={deployTone === 'error' ? 'alert' : 'status'}
          className={`p-4 rounded-lg border text-xs font-medium ${
            deployTone === 'error'
              ? 'bg-[#fef2f2] border-[#fecaca] text-[#991b1b]'
              : 'bg-blue-50 border-blue-200 text-blue-900'
          }`}
        >
          {deployMessage}
        </div>
      )}

      <section className="surface p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-text">1. Preview your project</h2>
            <p className="mt-0.5 text-xs text-muted">
              Check the app before asking for approval or publishing.
            </p>
            <p data-testid="preview-verification-summary" className="mt-1 text-xs text-muted">
              {verificationSummary}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className={`text-xs ${previewGate.open ? 'text-emerald-700' : 'text-amber-700'}`}>
              {previewGate.open ? 'Preview checks passing' : 'Preview blocked'}
            </span>
            <button
              type="button"
              onClick={() => setShowEmbeddedPreview((visible) => !visible)}
              className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold"
            >
              {showEmbeddedPreview ? 'Hide preview' : 'Open preview'}
            </button>
          </div>
        </div>
        {showEmbeddedPreview && <InteractiveProjectPreview project={project} />}
      </section>

      <ClientReviewPanel
        key={reviewBuildKey}
        projectId={project.id}
        checkpointVersion={project.checkpointVersion}
        role={role}
        onApprovalChange={handleClientApprovalChange}
      />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        {/* Project resources */}
        <div className="surface p-6 space-y-4">
          <div className="border-b border-line pb-3">
            <h2 className="text-base font-semibold text-text">Project resources</h2>
            <p className="text-xs text-muted mt-0.5">
              Repository and environment-variable reference for this project.
            </p>
          </div>

          <div>
            <span className="block text-xs font-semibold text-text mb-1">
              GitHub repository
            </span>
            {gitRepoUrl ? (
              <a
                href={gitRepoUrl}
                target="_blank"
                rel="noreferrer"
                className="block break-all font-mono text-[11px] text-accent underline"
              >
                {gitRepoUrl}
              </a>
            ) : (
              <p className="text-xs text-muted">
                Link a repository in the GitHub section below to push code or open a
                pull request.
              </p>
            )}
          </div>

          <div>
            <span className="block text-xs font-semibold text-[#334155] mb-1">
              Environment variable template
            </span>
            {envExampleFile ? (
              <pre className="p-3 rounded-lg bg-[#020617] text-[#f1f5f9] font-mono text-xs overflow-x-auto">
                {envExampleFile.content}
              </pre>
            ) : (
              <p
                data-testid="env-template-empty"
                className="p-3 rounded-lg border border-dashed border-line-strong text-xs text-muted"
              >
                No <code className="font-mono">.env.example</code> file exists in
                this build, so no environment variable template is shown. Add one
                to the project files to document its variables.
              </p>
            )}
          </div>
        </div>

        {/* Right: Production Deployment Authorization Gate */}
        <div className="surface p-6 flex flex-col justify-between">
          <form onSubmit={handleProductionDeployRequest} className="space-y-4">
            <div className="border-b border-line pb-3 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-text">
                  3. Publish a preview
                </h2>
                <p className="text-xs text-muted mt-0.5">
                  Publish the verified build to Cloudflare using the connected account shown below.
                </p>
              </div>
              {(serverDeployStatus || tokenDeployment) && (
                <span
                  data-testid="cloudflare-token-badge"
                  className={`px-2.5 py-1 rounded font-mono text-[11px] font-semibold shrink-0 border ${
                    tokenBadge.tone === 'verified'
                      ? 'bg-[#ecfdf5] text-[#065f46] border-[#a7f3d0]'
                      : tokenBadge.tone === 'rejected'
                        ? 'bg-[#fef2f2] text-[#991b1b] border-[#fecaca]'
                        : 'bg-[#fffbeb] text-[#92400e] border-[#fde68a]'
                  }`}
                >
                  {tokenBadge.label}
                </span>
              )}
            </div>

            {!canDeploy && (
              <p
                id="deploy-viewer-gate"
                data-testid="deploy-viewer-gate"
                role="status"
                className="rounded-lg border border-[#fde68a] bg-[#fffbeb] p-3 text-xs text-[#92400e]"
              >
                Read-only access cannot publish this build. Ask a workspace writer to publish.
              </p>
            )}

            <div className="rounded-lg border border-line-strong px-3 py-2.5 text-xs bg-surface space-y-2">
              <span className="block text-[11px] font-semibold text-muted uppercase tracking-wide">
                Hosting destination
              </span>
              <span className="flex items-center gap-2 font-medium text-text">
                <span className="inline-block w-2 h-2 rounded-full bg-[#f6821f]" />
                Cloudflare Workers
              </span>
              {isAdmin && (
                <div className="grid grid-cols-2 gap-1.5 rounded-control border border-line bg-surface-2 p-1">
                  <button
                    type="button"
                    onClick={() => setDeployTarget('platform')}
                    aria-pressed={effectiveTarget === 'platform'}
                    className={`rounded-[6px] px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                      effectiveTarget === 'platform'
                        ? 'bg-surface text-text shadow-sm'
                        : 'text-muted hover:text-text'
                    }`}
                  >
                    Platform account
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeployTarget('composio')}
                    aria-pressed={effectiveTarget === 'composio'}
                    className={`rounded-[6px] px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                      effectiveTarget === 'composio'
                        ? 'bg-surface text-text shadow-sm'
                        : 'text-muted hover:text-text'
                    }`}
                  >
                    My Cloudflare account
                  </button>
                </div>
              )}
            </div>

            {effectiveTarget === 'platform' ? (
              <div className="p-3.5 rounded-lg bg-[#f8fafc] border border-[#e2e8f0] text-xs space-y-1.5">
                <div className="font-semibold text-[#0f172a]">
                  Platform owner deployment credentials
                </div>
                <div className="font-mono text-[11px] text-[#334155] space-y-0.5">
                  <div>
                    • CLOUDFLARE_API_TOKEN:{' '}
                    <strong
                      className={serverStatusTone(
                        serverDeployStatus,
                        serverDeployStatus?.cloudflareConfigured
                      )}
                    >
                      {serverStatusLabel(
                        serverDeployStatus,
                        serverDeployStatus?.cloudflareConfigured,
                        'Configured on Server (not proof of validity)'
                      )}
                    </strong>
                  </div>
                  <div>
                    • CLOUDFLARE_ACCOUNT_ID:{' '}
                    <strong
                      className={serverStatusTone(
                        serverDeployStatus,
                        Boolean(serverDeployStatus?.cloudflareAccountId)
                      )}
                    >
                      {serverStatusLabel(
                        serverDeployStatus,
                        Boolean(serverDeployStatus?.cloudflareAccountId),
                        'Configured on Server'
                      )}
                    </strong>
                  </div>
                  <div>
                    • OLLAMA_API_KEY:{' '}
                    <strong
                      className={serverStatusTone(
                        serverDeployStatus,
                        serverDeployStatus?.ollamaConfigured
                      )}
                    >
                      {serverStatusLabel(
                        serverDeployStatus,
                        serverDeployStatus?.ollamaConfigured,
                        'Configured on Server'
                      )}
                    </strong>
                  </div>
                </div>
                <p data-testid="cloudflare-token-detail" className="text-[11px] text-[#475569]">
                  {deployStatusLoading
                    ? 'Checking the server deployment settings and Cloudflare token…'
                    : deployStatusFailed
                      ? 'Could not read the server deployment settings. Reload the page to try again.'
                      : tokenBadge.detail}
                </p>
              </div>
            ) : (
              <div className="p-3.5 rounded-lg bg-[#f8fafc] border border-[#e2e8f0] text-xs space-y-2">
                <div className="font-semibold text-[#0f172a]">
                  Your Cloudflare account via Composio
                </div>
                <div className="font-mono text-[11px] text-[#334155] space-y-0.5">
                  <div>
                    • COMPOSIO_API_KEY:{' '}
                    <strong className={serverStatusTone(serverDeployStatus, composio?.configured)}>
                      {serverStatusLabel(
                        serverDeployStatus,
                        composio?.configured,
                        'Configured on Server'
                      )}
                    </strong>
                  </div>
                  <div>
                    • Cloudflare connection:{' '}
                    <strong
                      className={serverStatusTone(
                        serverDeployStatus,
                        Boolean(composio?.connected && !composioNeedsAction)
                      )}
                    >
                      {composioConnectionLabel}
                    </strong>
                  </div>
                  <div>
                    • Cloudflare auth config:{' '}
                    <strong
                      className={serverStatusTone(
                        serverDeployStatus,
                        composio?.cloudflareAuthConfigured
                      )}
                    >
                      {serverStatusLabel(
                        serverDeployStatus,
                        composio?.cloudflareAuthConfigured,
                        'Configured on Server'
                      )}
                    </strong>
                  </div>
                </div>
                {composio?.connected && composioAccounts.length > 0 && (
                  <label className="block text-[11px] font-semibold text-[#334155]">
                    Cloudflare account
                    <select
                      value={selectedCloudflareAccount?.id ?? ''}
                      onChange={(event) => setSelectedCloudflareAccountId(event.target.value)}
                      className="mt-1 block w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs font-normal text-text"
                    >
                      {composioAccounts.map((account) => (
                        <option key={account.id} value={account.id}>
                          {account.name} ({account.id})
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {selectedTokenCheck?.ok === false ? (
                  <p
                    role="alert"
                    data-testid="cloudflare-token-check"
                    className="rounded-md border border-[#fde68a] bg-[#fffbeb] p-3 text-[11px] font-medium text-[#92400e]"
                  >
                    {selectedTokenCheck.tokenRejected
                      ? selectedTokenCheck.detail
                      : describeCloudflareTokenCheckWarning(selectedTokenCheck)}
                  </p>
                ) : (
                  <p className="text-[11px] text-[#475569]">
                    {selectedTokenCheck?.ok === true
                      ? 'Connected Cloudflare account is ready.'
                      : composio?.detail ||
                        (deployStatusFailed
                          ? 'Could not read the server deployment settings. Reload the page to try again.'
                          : 'Checking your connected Cloudflare account through Composio…')}
                  </p>
                )}
                {cloudflareConnect.visible && (
                  <div className="space-y-2">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start">
                      <button
                        type="button"
                        onClick={() => void handleConnectCloudflare()}
                        disabled={connectingCloudflare || cloudflareConnect.disabled}
                        aria-busy={connectingCloudflare}
                        className="shrink-0 self-start rounded-lg bg-violet-700 px-3 py-2 text-[11px] font-semibold text-white disabled:opacity-50"
                      >
                        {connectingCloudflare
                          ? 'Opening Composio…'
                          : cloudflareConnect.label}
                      </button>
                      <CloudflareTokenGuide />
                    </div>
                    {(!composio?.configured || !composio?.cloudflareAuthConfigured) && (
                      <span className="block text-[11px] text-amber-800">
                        Server setup required: add COMPOSIO_API_KEY and
                        COMPOSIO_AUTH_CONFIG_CLOUDFLARE.
                      </span>
                    )}
                  </div>
                )}
                {composioConnectMessage && (
                  <p role="status" className="text-[11px] text-[#92400e]">
                    {composioConnectMessage}
                  </p>
                )}
                <p className="text-[11px] text-[#475569]">
                  Preview builds use your Cloudflare account. Live releases and custom domains
                  are managed by the platform.
                </p>
              </div>
            )}

            <div
              id="deploy-gate-notice"
              data-testid="deploy-gate-notice"
              role="status"
              aria-live="polite"
              className={`p-3 rounded-lg border text-xs ${
                previewGate.open
                  ? 'bg-[#ecfdf5] border-[#a7f3d0] text-[#065f46]'
                  : 'bg-[#fef2f2] border-[#fecaca] text-[#991b1b]'
              }`}
            >
              <div className="font-semibold">
                {previewGate.open
                  ? verificationGate.open
                    ? 'Ready to publish'
                    : 'Ready to publish a preview'
                  : 'Fix these checks before publishing a preview'}
              </div>
              <div className="mt-0.5">
                {previewGate.open && verificationGate.open
                  ? verificationGate.reason
                  : previewGate.reason}
              </div>
              {!previewGate.open && previewGate.blockingChecks.length > 0 && (
                <ul className="mt-1 list-disc pl-4 space-y-0.5">
                  {previewGate.blockingChecks.map((check) => (
                    <li key={check.id}>
                      {check.name} ({gateCheckStatusLabel(check.status)})
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {previewGate.open && !verificationGate.open && (
              <div
                id="promotion-gate-notice"
                data-testid="promotion-gate-notice"
                role="status"
                aria-live="polite"
                className="p-3 rounded-lg border border-[#fde68a] bg-[#fffbeb] text-xs text-[#92400e]"
              >
                <div className="font-semibold">
                  Production release still needs the real full-stack check
                </div>
                <div className="mt-0.5">{verificationGate.reason}</div>
                {verificationGate.blockingChecks.length > 0 && (
                  <ul className="mt-1 list-disc pl-4 space-y-0.5">
                    {verificationGate.blockingChecks.map((check) => (
                      <li key={check.id}>
                        {check.name} ({gateCheckStatusLabel(check.status)})
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div
              id="client-review-gate"
              data-testid="client-review-gate"
              role="status"
              aria-live="polite"
              className={`p-3 rounded-lg border text-xs ${
                clientApproved
                  ? 'bg-[#ecfdf5] border-[#a7f3d0] text-[#065f46]'
                  : 'bg-[#fffbeb] border-[#fde68a] text-[#92400e]'
              }`}
            >
              <div className="font-semibold">
                {clientApproved
                  ? 'Client approval received'
                  : 'Waiting for client approval'}
              </div>
              <div className="mt-0.5">
                {clientApproved
                  ? 'A client approved this exact build. Publishing can continue after the verification and authorization checks.'
                  : 'Create a client review link in step 2 and wait for the client to approve this exact build. Publishing stays blocked until then.'}
              </div>
            </div>

            <label className="flex items-start gap-2.5 text-xs text-text cursor-pointer">
              <input
                type="checkbox"
                checked={userAuthorized}
                disabled={!canDeploy}
                onChange={(e) =>
                  setAuthorization({
                    buildKey: reviewBuildKey,
                    authorized: e.target.checked,
                  })
                }
                aria-describedby="deploy-authorization-gate"
                className="mt-0.5 rounded border-line-strong accent-blue-600 disabled:opacity-50"
              />
              <span>
                I approve publishing <strong>{project.name}</strong>, version{' '}
                <code className="font-mono">v{project.checkpointVersion}</code>, to{' '}
                <strong>{provider}</strong> using{' '}
                {effectiveTarget === 'composio'
                  ? 'your connected Cloudflare account through Composio'
                  : 'the platform owner Cloudflare credentials'}.
              </span>
            </label>
            <p
              id="deploy-authorization-gate"
              data-testid="deploy-authorization-gate"
              className={`text-[11px] ${
                userAuthorized ? 'text-emerald-700' : 'text-[#92400e]'
              }`}
            >
              {!canDeploy
                ? 'Read-only access cannot authorize a publish.'
                : userAuthorized
                  ? 'Authorization is recorded for this build.'
                  : 'Publishing stays blocked until you check the authorization box.'}
            </p>

            <button
              type="submit"
              aria-describedby={
                !canDeploy
                  ? 'deploy-viewer-gate'
                  : !previewGate.open
                    ? 'deploy-gate-notice'
                    : !clientApproved
                      ? 'client-review-gate'
                      : !userAuthorized
                        ? 'deploy-authorization-gate'
                        : undefined
              }
              disabled={
                isDeploying ||
                !canDeploy ||
                !previewGate.open ||
                !clientApproved ||
                !userAuthorized ||
                (effectiveTarget === 'composio' && !composioReady)
              }
              className="w-full py-2.5 px-4 rounded-lg bg-ink text-white text-xs font-semibold hover:bg-ink-2 disabled:opacity-50 transition-colors"
            >
              {isDeploying
                ? `Promoting to ${provider}...`
                : !canDeploy
                  ? 'Read-only access cannot deploy'
                  : !previewGate.open
                    ? 'Verification checks block deploy'
                    : !clientApproved
                      ? 'Waiting for client approval'
                      : !userAuthorized
                        ? 'Check authorization to deploy'
                        : effectiveTarget === 'composio' && deployStatusLoading
                          ? 'Checking Cloudflare connection…'
                          : effectiveTarget === 'composio' && deployStatusFailed
                            ? 'Cloudflare status unavailable'
                            : effectiveTarget === 'composio' && !composioReady
                              ? cloudflareConnect.reconnect
                                ? 'Reconnect Cloudflare to deploy'
                                : 'Connect Cloudflare to deploy'
                              : `Deploy Checkpoint v${project.checkpointVersion} via ${provider}`}
            </button>
            <p className="text-[11px] text-muted">
              {!canDeploy
                ? 'Publishing is disabled for read-only access.'
                : !clientApproved
                  ? 'Publishing waits for client approval of this exact build.'
                  : !userAuthorized
                    ? 'Publishing also waits for the authorization box above.'
                    : 'Client approval and authorization are recorded for this exact build.'}
            </p>
          </form>

          {/* Deployment Records Ledger */}
          <div className="mt-5 pt-4 border-t border-line">
            <h3 className="text-xs font-semibold text-text mb-2">
              Recent deployments
            </h3>
            <div className="space-y-2">
              {project.deployments.map((dep) => {
                const detail = ledgerDetail(dep);
                return (
                  <div
                    key={dep.id}
                    className="p-2.5 rounded border border-line text-xs flex items-center justify-between"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-text uppercase">
                        [{dep.environment}]
                      </span>{' '}
                      <span className="text-text">{dep.provider}</span>
                      <div className="text-muted mt-0.5">{dep.notes}</div>
                      {detail.url && (
                        <a
                          href={detail.url}
                          target="_blank"
                          rel="noreferrer"
                          className="block font-mono text-[11px] text-[#1d4ed8] break-all mt-0.5"
                        >
                          {detail.url}
                        </a>
                      )}
                      {detail.verifiedAtLabel && (
                        <div className="text-[11px] text-muted mt-0.5">
                          {detail.verifiedAtLabel}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 ml-2 flex flex-col items-end gap-1.5">
                      <span
                        className={`font-mono font-semibold ${
                          dep.status === 'ready-for-preview' ||
                          dep.status === 'deployed'
                            ? 'text-[#065f46]'
                            : 'text-[#92400e]'
                        }`}
                      >
                        {dep.status}
                      </span>
                      {damagedIds.includes(dep.id) && (
                        <>
                          <span className="text-[11px] text-[#92400e] max-w-[220px] text-right">
                            The note no longer matches its kept check.
                          </span>
                          <button
                            type="button"
                            disabled={role === 'viewer' || rebuildingId === dep.id}
                            onClick={() => void handleRebuildNote(dep.id)}
                            className="px-2 py-1 rounded border border-line-strong text-[11px] font-semibold text-text hover:bg-line disabled:opacity-50"
                          >
                            {rebuildingId === dep.id ? 'Rebuilding…' : 'Rebuild note'}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {rebuildNotice && (
              <p className="text-[11px] text-muted mt-2">{rebuildNotice}</p>
            )}
          </div>
        </div>
      </div>

      <ProductionReleasePanel
        key={`${project.id}:${reviewBuildKey}`}
        projectId={project.id}
        projectName={project.name}
        checkpointVersion={project.checkpointVersion}
        role={role}
        approvalSignal={`${reviewBuildKey}:${clientApproved ? 'approved' : 'waiting'}`}
        onReloadProjects={onReloadProjects}
        onReleaseChanged={() => setReleaseRefreshKey((key) => key + 1)}
        onActiveReleaseChange={handleActiveReleaseChange}
      />

      <CustomDomainPanel
        key={`${project.id}:${project.deployments.length}:${releaseRefreshKey}`}
        projectId={project.id}
        projectName={project.name}
        published={hasPublishedApp}
        role={role}
      />

      <AppSettingsPanel
        key={project.id}
        projectId={project.id}
        projectName={project.name}
        role={role}
        hasApiRoutes={project.files.some((file) =>
          /^(?:src\/)?app\/api\/(?:.*\/)?route\.(?:tsx?|jsx?|mjs)$/.test(file.path)
        )}
      />

      <GitHubPanel
        project={project}
        role={role}
        returnTo="deployment"
        onRepoLinkChange={handleRepoLinkChange}
        onFixGithubFeedback={onFixGithubFeedback}
      />

      <PublishedPreviewsPanel role={role} refreshKey={previewRefreshKey} />


    </div>
  );
}

interface AccountSettingsViewProps {
  projects: BuildProject[];
  agents: AgentDefinition[];
  account?: {
    email: string;
    workspaceName: string;
    role?: 'owner' | 'admin' | 'member' | 'viewer';
    workspaceId?: string;
  };
  onUserChanged?: (user: AuthUser) => void;
}

interface AuditRow {
  id: number;
  action: string;
  detail: string;
  createdAt: string;
}

function describeAuditDetail(row: AuditRow): string {
  if (row.action !== 'composio.action.refused' && row.action !== 'composio.action.failed') {
    return row.detail;
  }
  try {
    const detail = JSON.parse(row.detail) as {
      projectId?: unknown;
      toolkit?: unknown;
      toolSlug?: unknown;
      reason?: unknown;
    };
    const toolkit = typeof detail.toolkit === 'string' && detail.toolkit.trim() ? detail.toolkit.trim() : 'service';
    const toolSlug = typeof detail.toolSlug === 'string' && detail.toolSlug.trim() ? detail.toolSlug.trim() : '';
    const projectId = typeof detail.projectId === 'string' && detail.projectId.trim() ? detail.projectId.trim() : '';
    const reason = typeof detail.reason === 'string' && detail.reason.trim() ? detail.reason.trim() : '';
    const outcome = row.action === 'composio.action.refused' ? 'refused' : 'failed';
    return `Composio ${toolkit} action${toolSlug ? ` ${toolSlug}` : ''} ${outcome}${projectId ? ` for project ${projectId}` : ''}${reason ? `: ${reason}` : '.'}`;
  } catch {
    return row.detail;
  }
}

export function AccountSettingsView({
  projects,
  agents,
  account,
  onUserChanged,
}: AccountSettingsViewProps) {
  const [auditRows, setAuditRows] = useState<AuditRow[]>([]);
  const [auditState, setAuditState] = useState<'loading' | 'ready' | 'error'>(
    'loading'
  );
  const serverDeployStatus = useServerDeployStatus();

  useEffect(() => {
    let cancelled = false;
    fetch('/api/audit', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error('audit request failed');
        const body = (await res.json()) as { entries?: AuditRow[] };
        if (cancelled) return;
        setAuditRows(body.entries ?? []);
        setAuditState('ready');
      })
      .catch(() => {
        if (!cancelled) setAuditState('error');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The gated-deployment row shares the badge's helper, so the two views read
  // the same token evidence and cannot drift apart.
  const tokenProbe =
    typeof serverDeployStatus?.cloudflareTokenVerified === 'boolean'
      ? {
          verified: serverDeployStatus.cloudflareTokenVerified,
          detail: serverDeployStatus.cloudflareTokenDetail ?? '',
        }
      : null;
  const gateStatus = resolveGateStatus(
    projects.flatMap((project) => project.deployments),
    serverDeployStatus ? serverDeployStatus.cloudflareConfigured : null,
    tokenProbe
  );

  // Every checklist row below is derived from stored build, agent and server
  // state; claims this component cannot check are not shown.
  const allChecks = projects.flatMap((project) => project.checks);
  const ranChecks = allChecks.filter((check) => check.status !== 'not-run');
  const notRunCheckCount = allChecks.length - ranChecks.length;
  const passedCheckCount = allChecks.filter(
    (check) => check.status === 'passed' || check.status === 'repaired'
  ).length;
  const failedCheckCount = allChecks.filter(
    (check) => check.status === 'failed'
  ).length;

  const allFiles = projects.flatMap((project) => project.files);
  const cleanFileCount = allFiles.filter((file) => file.secretScanClean).length;

  const allRepairs = projects.flatMap((project) => project.repairs);
  const resolvedRepairCount = allRepairs.filter(
    (repair) => repair.resolved
  ).length;

  const distinctModelCount = new Set(agents.map((agent) => agent.assignedModel))
    .size;
  const maxWave = projects
    .flatMap((project) => project.tasks.map((task) => task.wave))
    .reduce((highest, wave) => Math.max(highest, wave), 0);
  const concurrencyCeiling =
    serverDeployStatus?.maxConcurrency ??
    Math.max(0, ...projects.map((project) => project.concurrencyLimit));
  const fastBuildTargetSeconds =
    serverDeployStatus?.fastBuildTargetSeconds ??
    PLATFORM_CONFIG.fastBuildTargetSeconds;

  const finishedProjects = projects.filter(
    (project) => project.status !== 'running'
  );
  const measuredFinishedProjects = finishedProjects.filter(
    (project) => project.elapsedSeconds !== null
  );
  const withinFastBuildTargetCount = measuredFinishedProjects.filter(
    (project) => project.metFastBuildTarget === true
  ).length;

  // Quick-build timings come from measured projects only, not a benchmark suite
  // this view never ran.
  const quickProjects = projects.filter(
    (project) => project.profile === 'quick' && project.elapsedSeconds !== null
  );
  const quickDurations = quickProjects.map(
    (project) => project.elapsedSeconds as number
  );
  const quickWithinTargetCount = quickProjects.filter(
    (project) => project.metFastBuildTarget === true
  ).length;
  const quickDurationRange =
    quickDurations.length > 0
      ? `${Math.min(...quickDurations)}s–${Math.max(...quickDurations)}s`
      : 'no measured runs recorded';
  const advancedBuildCount = projects.filter(
    (project) => project.profile === 'advanced'
  ).length;

  const readinessChecklist: Array<{
    item: string;
    status: string;
    tone: ReadinessTone;
  }> = [
    {
      item: 'Verification checks',
      status:
        allChecks.length === 0
          ? 'No checks recorded'
          : ranChecks.length === 0
            ? `No checks ran · ${notRunCheckCount} did not run`
            : `${passedCheckCount}/${ranChecks.length} passed${
                failedCheckCount > 0 ? ` · ${failedCheckCount} failed` : ''
              }${notRunCheckCount > 0 ? ` · ${notRunCheckCount} did not run` : ''}`,
      tone: toneFor(passedCheckCount, ranChecks.length, failedCheckCount),
    },
    {
      item: 'Secret scan of generated files',
      status:
        allFiles.length === 0
          ? 'No generated files yet'
          : `${cleanFileCount}/${allFiles.length} clean`,
      tone: toneFor(
        cleanFileCount,
        allFiles.length,
        allFiles.length - cleanFileCount
      ),
    },
    {
      item: 'Auto-repair ledger',
      status:
        allRepairs.length === 0
          ? 'No repairs recorded'
          : `${resolvedRepairCount}/${allRepairs.length} resolved`,
      tone: toneFor(
        resolvedRepairCount,
        allRepairs.length,
        allRepairs.length - resolvedRepairCount
      ),
    },
    {
      item: 'Saved per-agent model and prompt settings',
      status:
        agents.length === 0
          ? 'No agents configured'
          : `${agents.length} agent(s) · ${distinctModelCount} distinct model(s) · used by builds and agent runs`,
      tone: agents.length > 0 && distinctModelCount > 0 ? 'ok' : 'pending',
    },
    {
      item: 'DAG waves & recorded slots',
      status:
        maxWave === 0
          ? 'No orchestration runs recorded'
          : `${maxWave}-wave DAG · ${concurrencyCeiling} recorded slot(s)`,
      tone: maxWave > 0 ? 'ok' : 'pending',
    },
    {
      item: `Fast-build target (${fastBuildTargetSeconds}s)`,
      status:
        measuredFinishedProjects.length === 0
          ? 'No measured finished builds yet'
          : `${withinFastBuildTargetCount}/${measuredFinishedProjects.length} measured finished build(s) within target`,
      tone:
        measuredFinishedProjects.length === 0
          ? 'pending'
          : toneFor(
              withinFastBuildTargetCount,
              measuredFinishedProjects.length,
              measuredFinishedProjects.length - withinFastBuildTargetCount
            ),
    },
    {
      item: `Server-side Ollama Cloud (${PLATFORM_CONFIG.ollamaBaseUrl})`,
      status: !serverDeployStatus
        ? 'Server status unavailable'
        : serverDeployStatus.ollamaConfigured
          ? 'Configured on server'
          : 'Not configured on server',
      tone: !serverDeployStatus
        ? 'pending'
        : serverDeployStatus.ollamaConfigured
          ? 'ok'
          : 'bad',
    },
    {
      item: 'Preview sandbox, source bundle export & gated deployment',
      status: gateStatus.status,
      tone: gateStatus.tone,
    },
  ];

  const okRowCount = readinessChecklist.filter(
    (row) => row.tone === 'ok'
  ).length;
  const headerToneClass = readinessChecklist.some(
    (row) => row.tone === 'bad'
  )
    ? 'text-red-700'
    : okRowCount === readinessChecklist.length
      ? 'text-emerald-700'
      : 'text-amber-700';

  return (
    <div className="space-y-8">
      <div className="border-b border-line pb-5">
        <p className="text-xs font-medium text-muted">
          Phase 9 Final Product Readiness · Launch Audit
        </p>
        <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
          Final Product Readiness Report
        </h1>
      </div>

      {/* Readiness Audit Report */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        <div className="surface p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-line pb-3">
            <h2 className="text-base font-semibold text-text">
              Pre-Launch Verification Checklist
            </h2>
            <span
              data-testid="readiness-header-state"
              className={`font-mono text-xs font-semibold ${headerToneClass}`}
            >
              {okRowCount}/{readinessChecklist.length} verified
            </span>
          </div>

          <ul className="divide-y divide-slate-100 text-xs">
            {readinessChecklist.map((row, idx) => (
              <li
                key={idx}
                className="py-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1"
              >
                <span className="text-text min-w-0 break-words">{row.item}</span>
                <span
                  data-testid={`readiness-status-${idx}`}
                  className={`ml-auto font-mono font-semibold min-w-0 break-words text-right ${
                    row.tone === 'bad'
                      ? 'text-red-700'
                      : row.tone === 'pending'
                        ? 'text-amber-700'
                        : 'text-emerald-700'
                  }`}
                >
                  {row.status}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="surface p-6 space-y-4">
          <div className="border-b border-line pb-3">
            <h2 className="text-base font-semibold text-text">
              Readiness Audit Summary & Remaining Launch Blockers
            </h2>
            <p className="text-xs text-muted mt-0.5">
              Honest reporting of verified capabilities and external environment requirements
            </p>
          </div>

          <div className="space-y-3 text-xs">
            <div className="p-3.5 rounded-lg bg-surface-2 border border-line">
              <div className="font-semibold text-text">
                1. Repository & Product Boundary
              </div>
              <p className="text-muted mt-0.5">
                Boundary Token:{' '}
                <code className="font-mono text-text">
                  {PLATFORM_CONFIG.repositoryBoundary}
                </code>
                . Recorded as the boundary marker for this build; the app does not verify isolation from any other project.
              </p>
            </div>

            <div className="p-3.5 rounded-lg bg-surface-2 border border-line">
              <div className="font-semibold text-text">
                2. Performance & Security Findings
              </div>
              <p className="text-muted mt-0.5">
                {quickWithinTargetCount}/{quickProjects.length} measured Quick Build(s) met the {fastBuildTargetSeconds}s target ({quickDurationRange}). {advancedBuildCount} Advanced Build(s) recorded. Secret scan: {cleanFileCount}/{allFiles.length} generated file(s) clean across {projects.length} project(s) and {agents.length} agent configuration(s).
              </p>
            </div>

            <div className="p-3.5 rounded-lg bg-surface border border-line border-l-4 border-l-amber-500">
              <div className="font-semibold text-text">
                3. External Credential Requirements (Non-Fabricated)
              </div>
              <p className="mt-0.5 text-text">
                • Configure <code className="font-mono text-text">OLLAMA_API_KEY</code> in server environment variables to enable live Ollama Cloud model responses at <code className="font-mono text-text">{PLATFORM_CONFIG.ollamaBaseUrl}</code>.<br />
                • Configure <code className="font-mono text-text">CLOUDFLARE_API_TOKEN</code> (and <code className="font-mono text-text">CLOUDFLARE_ACCOUNT_ID</code>) on the server before promoting preview builds to the Cloudflare Worker.
              </p>
            </div>
          </div>
        </div>
      </div>

      <BillingPanel role={account?.role} />

      <AccountSecurityPanel />

      {account && <TeamPanel account={account} onUserChanged={onUserChanged} />}

      <AccountDeletionPanel account={account} />

      <div className="surface p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-line pb-3">
          <div>
            <h2 className="text-base font-semibold text-text">
              Workspace &amp; Activity Audit
            </h2>
            <p className="text-xs text-muted mt-0.5">
              Every build, agent and setting is scoped to your workspace; changes are recorded server-side.
            </p>
          </div>
          {account && (
            <div className="text-xs text-muted shrink-0">
              <span className="font-mono text-text">{account.email}</span>
              {' · '}
              <span className="text-text">{account.workspaceName}</span>
              {account.role ? ` · ${account.role}` : ''}
            </div>
          )}
        </div>

        {auditState === 'loading' && (
          <p className="text-xs text-muted">Loading audit log…</p>
        )}
        {auditState === 'error' && (
          <p className="text-xs text-text">
            Could not load the audit log. Reload the page to retry.
          </p>
        )}
        {auditState === 'ready' && auditRows.length === 0 && (
          <p className="text-xs text-muted">No recorded changes yet.</p>
        )}
        {auditState === 'ready' && auditRows.length > 0 && (
          <ul className="divide-y divide-slate-100 text-xs">
            {auditRows.map((row) => (
              <li
                key={row.id}
                className="py-2.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1"
              >
                <span className="text-text">{describeAuditDetail(row)}</span>
                <span className="font-mono text-muted shrink-0">
                  {row.action} · {new Date(row.createdAt).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
