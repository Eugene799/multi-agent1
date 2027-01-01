'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { gateCheckStatusLabel } from '@/lib/forgepilot/build-gates';
import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';

interface ReleaseSummary {
  id: string;
  checkpointVersion: number;
  buildKey: string;
  workerName: string;
  workerUrl: string;
  status: 'active' | 'superseded';
  isActive: boolean;
  createdAt: string;
  activatedAt: string;
  supersededAt: string | null;
  notes: string;
}

interface ReleaseApiState {
  releases: ReleaseSummary[];
  activeRelease: ReleaseSummary | null;
  productionWorkerName: string;
  currentBuild: {
    checkpointVersion: number;
    buildKey: string;
    isActive: boolean;
  };
  gates: {
    verification: {
      open: boolean;
      reason: string;
      blockingChecks: Array<{ id: string; name: string; status: string }>;
    };
    clientApproved: boolean;
  };
  canWrite: boolean;
}

interface ProductionReleasePanelProps {
  projectId: string;
  projectName: string;
  checkpointVersion: number;
  role?: string;
  /** Changes when the client approval state is refreshed, so gates reload. */
  approvalSignal?: string;
  onReloadProjects?: () => Promise<void>;
  onReleaseChanged?: () => void;
  onActiveReleaseChange?: (active: boolean) => void;
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: ReleaseApiState };

type Busy = '' | 'refresh' | 'release' | 'rollback';

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

async function fetchReleaseState(projectId: string): Promise<ReleaseApiState> {
  const response = await fetch(
    `/api/deploy/releases?projectId=${encodeURIComponent(projectId)}`,
    { cache: 'no-store' }
  );
  const payload = (await response.json().catch(() => null)) as
    | (ReleaseApiState & { ok?: boolean; error?: string })
    | null;
  if (!response.ok || !payload || !Array.isArray(payload.releases)) {
    throw new Error(
      payload?.error ||
        `Could not load production releases (HTTP ${response.status}).`
    );
  }
  return payload;
}

/**
 * Releases an approved build to its own production Worker and keeps earlier
 * releases for one-click rollback. Custom web addresses serve the active
 * release because the production Worker name never changes.
 */
export function ProductionReleasePanel({
  projectId,
  projectName,
  checkpointVersion,
  role,
  approvalSignal,
  onReloadProjects,
  onReleaseChanged,
  onActiveReleaseChange,
}: ProductionReleasePanelProps) {
  const [state, setState] = useState<PanelState>({ kind: 'loading' });
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState<Busy>('');
  const [rollbackId, setRollbackId] = useState('');
  const [notice, setNotice] = useState('');
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void fetchReleaseState(projectId)
      .then((data) => {
        if (!active) return;
        setState({ kind: 'ready', data });
        onActiveReleaseChange?.(Boolean(data.activeRelease));
      })
      .catch((loadError: unknown) => {
        if (!active) return;
        setState({
          kind: 'error',
          message:
            loadError instanceof Error
              ? loadError.message
              : 'Could not load production releases.',
        });
      });
    return () => {
      active = false;
    };
  }, [projectId, checkpointVersion, approvalSignal, onActiveReleaseChange]);

  const reloadState = useCallback(async (): Promise<boolean> => {
    try {
      const data = await fetchReleaseState(projectId);
      setState({ kind: 'ready', data });
      onActiveReleaseChange?.(Boolean(data.activeRelease));
      return true;
    } catch (loadError) {
      setState({
        kind: 'error',
        message:
          loadError instanceof Error
            ? loadError.message
            : 'Could not load production releases.',
      });
      return false;
    }
  }, [projectId, onActiveReleaseChange]);

  const handleRefresh = async () => {
    setError('');
    setBusy('refresh');
    try {
      await reloadState();
    } finally {
      setBusy('');
    }
  };

  const handleRelease = async (event: React.FormEvent) => {
    event.preventDefault();
    setNotice('');
    setWarning('');
    setError('');
    if (!authorized) {
      setError(
        'Check the authorization box to confirm you may release this build to production.'
      );
      return;
    }
    setBusy('release');
    try {
      const response = await fetch('/api/deploy/releases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, userAuthorized: true }),
      });
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        warning?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not create the production release (HTTP ${response.status}).`
        );
        await reloadState();
        return;
      }
      setNotice(payload?.message || 'Production release created.');
      if (payload?.warning) setWarning(payload.warning);
      setAuthorized(false);
      await reloadState();
      try {
        if (onReloadProjects) await onReloadProjects();
      } catch {
        // The release response and reload already updated this panel.
      }
      try {
        onReleaseChanged?.();
      } catch {
        // A refresh failure must not hide a release that already succeeded.
      }
    } catch {
      setError('Could not reach the server. No production release was created.');
    } finally {
      setBusy('');
    }
  };

  const handleRollback = async (release: ReleaseSummary) => {
    setNotice('');
    setWarning('');
    setError('');
    setBusy('rollback');
    setRollbackId(release.id);
    try {
      const response = await fetch(
        `/api/deploy/releases/${encodeURIComponent(release.id)}/rollback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        warning?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not roll back the production release (HTTP ${response.status}).`
        );
        await reloadState();
        return;
      }
      setNotice(payload?.message || 'Rollback completed.');
      if (payload?.warning) setWarning(payload.warning);
      await reloadState();
      try {
        if (onReloadProjects) await onReloadProjects();
      } catch {
        // The rollback response and reload already updated this panel.
      }
      try {
        onReleaseChanged?.();
      } catch {
        // A refresh failure must not hide a rollback that already succeeded.
      }
    } catch {
      setError(
        'Could not reach the server. The active production release did not change.'
      );
    } finally {
      setBusy('');
      setRollbackId('');
    }
  };

  const data = state.kind === 'ready' ? state.data : null;
  const canEdit = role !== 'viewer' && Boolean(data?.canWrite);
  const activeRelease = data?.activeRelease ?? null;
  const verificationOpen = Boolean(data?.gates.verification.open);
  const clientApproved = Boolean(data?.gates.clientApproved);
  const currentIsActive = Boolean(data?.currentBuild.isActive);
  const releaseGateDescribedBy =
    [
      !verificationOpen ? 'release-verification-gate' : '',
      !clientApproved ? 'release-client-approval-gate' : '',
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <section className="surface p-6 space-y-4" data-testid="production-release-panel">
      <div className="flex flex-col gap-3 border-b border-line pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow">Live app</p>
          <h2 className="mt-1 text-base font-semibold text-text">
            4. Release and rollback
          </h2>
          <p className="mt-0.5 max-w-2xl text-xs text-muted">
            Publish an approved version of {projectName} to its live address. If
            something goes wrong, restore one of the last 10 releases.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={busy !== ''}
          className="btn-secondary px-3 py-1.5 text-xs"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${busy === 'refresh' || state.kind === 'loading' ? 'animate-spin' : ''}`}
          />
          Refresh
        </button>
      </div>

      {notice && (
        <p
          role="status"
          data-testid="production-release-notice"
          className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-medium text-blue-900"
        >
          {notice}
        </p>
      )}
      {warning && (
        <p
          role="status"
          data-testid="production-release-warning"
          className="rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-xs font-medium text-[#92400e]"
        >
          {warning}
        </p>
      )}
      {error && (
        <p
          role="alert"
          data-testid="production-release-error"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900"
        >
          {error}
        </p>
      )}

      {state.kind === 'loading' && (
        <p className="flex items-center gap-2 text-xs text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Loading production releases...
        </p>
      )}

      {state.kind === 'error' && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-xs text-red-900">
          <p>{state.message}</p>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={busy !== ''}
            className="btn-secondary mt-2 px-3 py-1.5 text-xs"
          >
            Try again
          </button>
        </div>
      )}

      {data && (
        <>
          <div
            data-testid="active-production-release"
            className={`rounded-lg border p-4 text-xs ${
              activeRelease
                ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
                : 'border-line bg-surface-2 text-muted'
            }`}
          >
            {activeRelease ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="font-semibold text-[#064e3b]">
                    Active production release: Checkpoint v
                    {activeRelease.checkpointVersion}
                  </span>
                </div>
                <div>
                  Custom web addresses serve this release through the production
                  Worker{' '}
                  <code className="font-mono break-all">
                    {activeRelease.workerName}
                  </code>
                  .
                </div>
                <div className="text-[11px]">
                  Activated {formatTime(activeRelease.activatedAt)}
                </div>
                {activeRelease.workerUrl && (
                  <a
                    href={activeRelease.workerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-[#1d4ed8] underline"
                  >
                    {activeRelease.workerUrl}
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                )}
              </div>
            ) : (
              <div className="space-y-1">
                <div className="font-semibold text-text">
                  No production release yet
                </div>
                <div>
                  Custom web addresses keep serving the preview Worker until you
                  release a build. Production Worker name:{' '}
                  <code className="font-mono break-all">
                    {data.productionWorkerName}
                  </code>
                  .
                </div>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div
              id="release-verification-gate"
              data-testid="release-verification-gate"
              role="status"
              aria-live="polite"
              className={`rounded-lg border p-3 text-xs ${
                verificationOpen
                  ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
                  : 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]'
              }`}
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                {verificationOpen
                  ? 'Production checks passed'
                  : 'Production checks are not ready'}
              </div>
              <div className="mt-0.5">
                {verificationOpen
                  ? 'The full verification gate is open for this build, including the full-stack check.'
                  : data.gates.verification.reason}
              </div>
              {!verificationOpen &&
                data.gates.verification.blockingChecks.length > 0 && (
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    {data.gates.verification.blockingChecks.map((check) => (
                      <li key={check.id}>
                        {check.name} ({gateCheckStatusLabel(check.status)})
                      </li>
                    ))}
                  </ul>
                )}
            </div>

            <div
              id="release-client-approval-gate"
              data-testid="release-client-approval-gate"
              role="status"
              aria-live="polite"
              className={`rounded-lg border p-3 text-xs ${
                clientApproved
                  ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
                  : 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]'
              }`}
            >
              <div className="font-semibold">
                {clientApproved
                  ? 'Client approved this build'
                  : 'Waiting for client approval'}
              </div>
              <div className="mt-0.5">
                {clientApproved
                  ? 'The client approved this exact build through an active review link.'
                  : 'Create a client review link in step 2 and wait for the client to approve this exact build. A release stays blocked until then.'}
              </div>
            </div>
          </div>

          {role === 'viewer' || !data.canWrite ? (
            <p className="text-[11px] text-muted">
              Read-only accounts can view production releases, but cannot create
              or roll back them.
            </p>
          ) : currentIsActive ? (
            <p
              data-testid="release-current-active"
              className="rounded-lg border border-[#a7f3d0] bg-[#ecfdf5] px-3 py-2 text-xs font-medium text-[#065f46]"
            >
              Checkpoint v{data.currentBuild.checkpointVersion} is already the
              active production release. Edit the build to create a new release.
            </p>
          ) : (
            <form onSubmit={handleRelease} className="space-y-3">
              <h3 className="text-xs font-semibold text-text">
                Release checkpoint v{data.currentBuild.checkpointVersion}
              </h3>
              <label className="flex cursor-pointer items-start gap-2.5 text-xs text-text">
                <input
                  id="release-authorized-checkbox"
                  data-testid="release-authorized-checkbox"
                  type="checkbox"
                  checked={authorized}
                  onChange={(event) => setAuthorized(event.target.checked)}
                  className="mt-0.5 rounded border-line-strong accent-blue-600"
                />
                <span>
                  I approve publishing <strong>{projectName}</strong>, version{' '}
                  <code className="font-mono">
                    v{data.currentBuild.checkpointVersion}
                  </code>{' '}
                  to the live app on <strong>Cloudflare Workers</strong>.
                </span>
              </label>
              <button
                type="submit"
                data-testid="create-production-release"
                aria-describedby={releaseGateDescribedBy}
                disabled={
                  busy !== '' ||
                  !authorized ||
                  !verificationOpen ||
                  !clientApproved
                }
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-ink px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-ink-2 disabled:opacity-50 sm:w-auto"
              >
                {busy === 'release' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Rocket className="h-3.5 w-3.5" />
                )}
                {busy === 'release'
                  ? 'Releasing to production...'
                  : !verificationOpen
                    ? 'Verification gate not ready'
                    : !clientApproved
                      ? 'Waiting for client approval'
                      : `Release checkpoint v${data.currentBuild.checkpointVersion} to production`}
              </button>
            </form>
          )}

          <div className="border-t border-line pt-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-text">
                Release history ({data.releases.length})
              </h3>
              <span className="text-[11px] text-muted">
                The last 10 releases are kept for rollback.
              </span>
            </div>
            {data.releases.length === 0 ? (
              <p className="text-xs text-muted">
                No production releases yet. Release an approved build to keep a
                rollback point.
              </p>
            ) : (
              <div
                data-testid="production-release-history"
                className="space-y-2"
              >
                {data.releases.map((release) => (
                  <article
                    key={release.id}
                    data-testid="production-release-row"
                    data-release-id={release.id}
                    className={`rounded-lg border p-3 text-xs ${
                      release.isActive
                        ? 'border-[#a7f3d0] bg-[#ecfdf5]'
                        : 'border-line bg-white'
                    }`}
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-text">
                            Checkpoint v{release.checkpointVersion}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                              release.isActive
                                ? 'border-[#a7f3d0] bg-white text-[#065f46]'
                                : 'border-line bg-surface-2 text-muted'
                            }`}
                          >
                            {release.isActive ? 'Active' : 'Earlier release'}
                          </span>
                        </div>
                        <div className="text-[11px] text-muted">
                          Released {formatTime(release.createdAt)}
                          {release.isActive &&
                          release.activatedAt !== release.createdAt
                            ? ` · Activated ${formatTime(release.activatedAt)}`
                            : ''}
                        </div>
                        {release.workerUrl && (
                          <a
                            href={release.workerUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex max-w-full items-center gap-1 break-all font-mono text-[11px] text-[#1d4ed8] underline"
                          >
                            {release.workerUrl}
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        )}
                        {release.notes && (
                          <p className="text-[11px] text-muted">
                            {release.notes}
                          </p>
                        )}
                      </div>
                      {!release.isActive && canEdit && (
                        <button
                          type="button"
                          data-testid={`rollback-production-release-${release.id}`}
                          onClick={() => void handleRollback(release)}
                          disabled={busy !== ''}
                          className="btn-secondary shrink-0 px-3 py-1.5 text-xs"
                        >
                          {rollbackId === release.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3.5 w-3.5" />
                          )}
                          {rollbackId === release.id
                            ? 'Rolling back...'
                            : 'Roll back to this release'}
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
            <p className="mt-2 text-[11px] text-muted">
              Rollback restores the app code from an earlier release. Database
              changes are not reversed.
            </p>
          </div>
        </>
      )}
    </section>
  );
}
