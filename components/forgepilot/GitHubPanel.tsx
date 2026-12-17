'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BuildProject } from '@/lib/forgepilot/types';

type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer';
type GithubReturnTab = 'integrations' | 'deployment';

interface GithubStatus {
  configured: boolean;
  connected: boolean;
  login: string | null;
  scopes: string[];
}

interface GithubLink {
  owner: string;
  name: string;
  defaultBranch: string;
  htmlUrl: string;
  privateRepo: boolean;
  linkedAt?: string;
  branchName?: string;
  lastCommitSha?: string;
  lastCommitUrl?: string;
  lastPrUrl?: string;
  lastPrNumber?: number;
  lastPushedAt?: string;
}

interface GithubRepoOption {
  id: string;
  fullName: string;
  defaultBranch: string;
  privateRepo: boolean;
}

interface PushResult {
  noChanges: boolean;
  branch: string;
  commitSha?: string;
  commitUrl?: string;
  prUrl?: string;
  prNumber?: number;
  filesChanged?: string[];
  warnings?: string[];
  skippedFiles?: string[];
}

type PullRequestStatus = 'open' | 'merged' | 'closed';

const PULL_REQUEST_LABELS: Record<PullRequestStatus, string> = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
};

const PULL_REQUEST_CLASSES: Record<PullRequestStatus, string> = {
  open: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  merged: 'border-violet-200 bg-violet-50 text-violet-800',
  closed: 'border-red-200 bg-red-50 text-red-800',
};

const buttonPrimary =
  'rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white hover:bg-ink-2 disabled:opacity-50';
const buttonSecondary =
  'rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-50';
const inputClass =
  'w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs text-text';

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data = await response.json().catch(() => null);
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

const OAUTH_ERROR_NOTICES: Record<string, string> = {
  denied: 'GitHub connection was cancelled.',
  sign_in: 'Sign in to ForgePilot before connecting GitHub.',
  read_only: 'Read-only accounts cannot connect GitHub.',
  not_configured: 'GitHub OAuth is not configured on the server.',
  invalid_state: 'The GitHub connection request expired. Start again.',
  missing_code: 'GitHub did not return a sign-in code. Try again.',
  connect_failed: 'GitHub could not be connected. Try again.',
};

function oauthNotice(result: string | null, error: string | null): string {
  if (result === 'connected') return 'GitHub connected.';
  if (!error) return '';
  return OAUTH_ERROR_NOTICES[error] ?? 'GitHub could not be connected. Try again.';
}

function formatWhen(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString();
}

export function GitHubPanel({
  project,
  role,
  returnTo = 'integrations',
  onRepoLinkChange,
}: {
  project?: BuildProject;
  role?: WorkspaceRole;
  returnTo?: GithubReturnTab;
  onRepoLinkChange?: (url: string) => void;
}) {
  const projectId = project?.id;
  const canWrite = role ? role !== 'viewer' : true;

  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [notice, setNotice] = useState('');
  const [link, setLink] = useState<GithubLink | null>(null);
  const [linkLoaded, setLinkLoaded] = useState(!projectId);
  const [linkError, setLinkError] = useState('');

  const [showPicker, setShowPicker] = useState(false);
  const [repos, setRepos] = useState<GithubRepoOption[]>([]);
  const [reposLoaded, setReposLoaded] = useState(false);
  const [reposLoading, setReposLoading] = useState(false);
  const [repoPage, setRepoPage] = useState(1);
  const [hasMoreRepos, setHasMoreRepos] = useState(false);
  const [repoQuery, setRepoQuery] = useState('');
  const [selectedRepo, setSelectedRepo] = useState('');
  const [manualRepo, setManualRepo] = useState('');
  const [pickerError, setPickerError] = useState('');

  const [commitMessage, setCommitMessage] = useState('');
  const [openPr, setOpenPr] = useState(true);
  const [allowOverwrite, setAllowOverwrite] = useState(false);
  const [overwriteRequired, setOverwriteRequired] = useState(false);
  const [collisions, setCollisions] = useState<string[]>([]);
  const [pushError, setPushError] = useState('');
  const [pushResult, setPushResult] = useState<PushResult | null>(null);
  const [prStatus, setPrStatus] = useState<PullRequestStatus | null>(null);
  const [prStatusError, setPrStatusError] = useState('');
  const [prStatusLoading, setPrStatusLoading] = useState(false);
  const prRequestRef = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);

  const clearCollisionState = useCallback(() => {
    setOverwriteRequired(false);
    setCollisions([]);
    setAllowOverwrite(false);
  }, []);

  const resetPushFeedback = useCallback(() => {
    setPushResult(null);
    setPushError('');
    clearCollisionState();
  }, [clearCollisionState]);

  const resetPicker = useCallback(() => {
    setShowPicker(false);
    setPickerError('');
    setSelectedRepo('');
    setManualRepo('');
    setRepoQuery('');
  }, []);

  const loadStatus = useCallback(async () => {
    setStatusError('');
    try {
      const response = await fetch('/api/github/status', { cache: 'no-store' });
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error(
          typeof data.error === 'string' ? data.error : 'Could not read GitHub status.'
        );
      }
      setStatus(data as unknown as GithubStatus);
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : 'Could not read GitHub status.');
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadStatus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadStatus]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams(window.location.search);
      const result = params.get('github');
      const error = params.get('github_error');
      const message = oauthNotice(result, error);
      if (!message) return;
      setNotice(message);
      params.delete('github');
      params.delete('github_error');
      const query = params.toString();
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${query ? `?${query}` : ''}`
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const loadLink = useCallback(async () => {
    if (!projectId) {
      setLink(null);
      setLinkLoaded(true);
      onRepoLinkChange?.('');
      return;
    }
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/github`, {
        cache: 'no-store',
      });
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error(
          typeof data.error === 'string' ? data.error : 'Could not load the linked repository.'
        );
      }
      const next = (data.link as GithubLink | null) ?? null;
      setLink(next);
      setLinkError('');
      onRepoLinkChange?.(next?.htmlUrl ?? '');
    } catch (error) {
      setLinkError(
        error instanceof Error ? error.message : 'Could not load the linked repository.'
      );
    } finally {
      setLinkLoaded(true);
    }
  }, [projectId, onRepoLinkChange]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setLink(null);
      setLinkLoaded(!projectId);
      setLinkError('');
      setReposLoaded(false);
      setRepos([]);
      resetPicker();
      resetPushFeedback();
      void loadLink();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadLink, projectId, resetPicker, resetPushFeedback]);

  const loadPullRequest = useCallback(async () => {
    if (!projectId || !link?.lastPrNumber) return;
    const requestId = ++prRequestRef.current;
    setPrStatusLoading(true);
    setPrStatusError('');
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/github/pr`,
        { cache: 'no-store' }
      );
      const data = await readJson(response);
      if (requestId !== prRequestRef.current) return;
      if (!response.ok) {
        const message =
          typeof data.error === 'string'
            ? data.error
            : 'Could not read the pull request status.';
        if (data.code === 'github_reconnect_required') {
          setStatus((current) =>
            current ? { ...current, connected: false, login: null } : current
          );
          setConnectionError(message);
          return;
        }
        throw new Error(message);
      }
      const state = data.state;
      if (typeof state !== 'string' || !['open', 'merged', 'closed'].includes(state)) {
        throw new Error('GitHub returned an incomplete pull request status.');
      }
      setPrStatus(state as PullRequestStatus);
    } catch (error) {
      if (requestId !== prRequestRef.current) return;
      setPrStatusError(
        error instanceof Error ? error.message : 'Could not read the pull request status.'
      );
    } finally {
      if (requestId === prRequestRef.current) setPrStatusLoading(false);
    }
  }, [projectId, link?.lastPrNumber]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPrStatus(null);
      setPrStatusError('');
      setPrStatusLoading(false);
      if (!projectId || !link?.lastPrNumber || !status?.connected) return;
      void loadPullRequest();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      prRequestRef.current += 1;
    };
  }, [projectId, link?.lastPrNumber, status?.connected, loadPullRequest]);

  const loadRepos = useCallback(
    async (pageToLoad: number, append: boolean) => {
      setReposLoading(true);
      setPickerError('');
      try {
        const response = await fetch(`/api/github/repos?page=${pageToLoad}`, {
          cache: 'no-store',
        });
        const data = await readJson(response);
        if (!response.ok) {
          const message =
            typeof data.error === 'string' ? data.error : 'Could not load GitHub repositories.';
          if (data.code === 'github_reconnect_required') {
            setStatus((current) =>
              current ? { ...current, connected: false, login: null } : current
            );
            setConnectionError(message);
            return;
          }
          throw new Error(message);
        }
        const next = Array.isArray(data.repos) ? (data.repos as GithubRepoOption[]) : [];
        setRepos((current) => {
          if (!append) return next;
          const seen = new Set(current.map((repo) => repo.id));
          return [...current, ...next.filter((repo) => !seen.has(repo.id))];
        });
        setRepoPage(typeof data.page === 'number' ? data.page : pageToLoad);
        setHasMoreRepos(Boolean(data.hasMore));
        setReposLoaded(true);
      } catch (error) {
        setPickerError(
          error instanceof Error ? error.message : 'Could not load GitHub repositories.'
        );
        setReposLoaded(true);
      } finally {
        setReposLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!projectId || !linkLoaded || !status?.configured || !status.connected || !canWrite) {
      return;
    }
    if (!(!link || showPicker) || reposLoaded || reposLoading) return;
    const timer = window.setTimeout(() => {
      void loadRepos(1, false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    projectId,
    linkLoaded,
    status?.configured,
    status?.connected,
    canWrite,
    link,
    showPicker,
    reposLoaded,
    reposLoading,
    loadRepos,
  ]);

  const handleDisconnect = async () => {
    setBusy('disconnect');
    setNotice('');
    setConnectionError('');
    try {
      const response = await fetch('/api/github/disconnect', { method: 'POST' });
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error(
          typeof data.error === 'string' ? data.error : 'Could not disconnect GitHub.'
        );
      }
      setStatus((current) =>
        current ? { ...current, connected: false, login: null } : current
      );
      setNotice('GitHub disconnected.');
      setStatusError('');
      setConnectionError('');
      setLinkError('');
      resetPushFeedback();
      resetPicker();
    } catch (error) {
      setConnectionError(
        error instanceof Error ? error.message : 'Could not disconnect GitHub.'
      );
    } finally {
      setBusy(null);
    }
  };

  const handleLinkRepo = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!projectId) return;
    const repository = manualRepo.trim() || selectedRepo;
    if (!repository) {
      setLinkError('Choose a repository or enter owner/repository.');
      return;
    }
    setBusy('link');
    setLinkError('');
    setConnectionError('');
    setNotice('');
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/github`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repository }),
      });
      const data = await readJson(response);
      if (!response.ok) {
        if (data.code === 'github_reconnect_required') {
          setStatus((current) =>
            current ? { ...current, connected: false, login: null } : current
          );
        }
        throw new Error(
          typeof data.error === 'string' ? data.error : 'Could not link that repository.'
        );
      }
      const linked = data.link as GithubLink;
      setLink(linked);
      setLinkError('');
      resetPushFeedback();
      resetPicker();
      setNotice(`Linked ${linked.owner}/${linked.name}.`);
      onRepoLinkChange?.(linked.htmlUrl);
    } catch (error) {
      setLinkError(error instanceof Error ? error.message : 'Could not link that repository.');
    } finally {
      setBusy(null);
    }
  };

  const handleUnlink = async () => {
    if (!projectId) return;
    setBusy('unlink');
    setLinkError('');
    setConnectionError('');
    setNotice('');
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/github`, {
        method: 'DELETE',
      });
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error(
          typeof data.error === 'string' ? data.error : 'Could not unlink the repository.'
        );
      }
      setLink(null);
      resetPushFeedback();
      resetPicker();
      setShowPicker(true);
      setNotice('Repository unlinked.');
      onRepoLinkChange?.('');
    } catch (error) {
      setLinkError(error instanceof Error ? error.message : 'Could not unlink the repository.');
    } finally {
      setBusy(null);
    }
  };

  const handlePush = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!projectId) return;
    setBusy('push');
    resetPushFeedback();
    setConnectionError('');
    setNotice('');
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/github/push`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            commitMessage: commitMessage.trim() || undefined,
            openPullRequest: openPr,
            allowOverwrite,
          }),
        }
      );
      const data = await readJson(response);
      if (!response.ok) {
        if (
          data.code === 'github_overwrite_confirmation_required' &&
          Array.isArray(data.collisions)
        ) {
          setCollisions(
            data.collisions.filter((item): item is string => typeof item === 'string')
          );
          setOverwriteRequired(true);
          setAllowOverwrite(false);
          return;
        }
        if (data.code === 'github_reconnect_required') {
          setStatus((current) =>
            current ? { ...current, connected: false, login: null } : current
          );
        }
        throw new Error(
          typeof data.error === 'string' ? data.error : `Push failed (HTTP ${response.status}).`
        );
      }
      setPushResult(data as unknown as PushResult);
      clearCollisionState();
      if (data.pushed === true) {
        setCommitMessage('');
        await loadLink();
      }
    } catch (error) {
      clearCollisionState();
      setPushError(error instanceof Error ? error.message : 'Push failed.');
    } finally {
      setBusy(null);
    }
  };

  const filteredRepos = repos.filter((repo) => {
    const query = repoQuery.trim().toLowerCase();
    if (!query) return true;
    return (
      repo.fullName.toLowerCase().includes(query) ||
      repo.defaultBranch.toLowerCase().includes(query)
    );
  });

  const showRepoPicker = Boolean(projectId && (!link || showPicker));

  return (
    <section className="surface space-y-4 p-5" aria-labelledby="github-panel-title">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="eyebrow">Code delivery</p>
          <h2 id="github-panel-title" className="mt-1 text-base font-semibold text-text">
            GitHub code push
          </h2>
          <p className="mt-1 text-xs text-muted">
            Connect your GitHub account, link a repository, and push a branch or pull request.
            Tokens stay encrypted on the server.
          </p>
        </div>
        <span
          className={`w-fit shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
            status?.connected
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : status?.configured
                ? 'border-amber-200 bg-amber-50 text-amber-800'
                : 'border-line bg-surface-2 text-muted'
          }`}
        >
          {statusError
            ? 'Status unavailable'
            : !status
              ? 'Checking…'
              : !status.configured
                ? 'Server setup needed'
                : status.connected
                  ? 'Connected'
                  : 'Not connected'}
        </span>
      </div>

      {notice && (
        <p
          role="status"
          className="rounded-lg border border-line bg-surface-2 p-3 text-xs text-text"
        >
          {notice}
        </p>
      )}
      {statusError && (
        <div className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 sm:flex-row sm:items-center sm:justify-between">
          <p role="alert">{statusError}</p>
          <button
            type="button"
            className={buttonSecondary}
            onClick={() => void loadStatus()}
          >
            Retry
          </button>
        </div>
      )}
      {connectionError && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
        >
          {connectionError}
        </p>
      )}
      {projectId && linkError && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
        >
          {linkError}
        </p>
      )}
      {pushError && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
        >
          {pushError}
        </p>
      )}

      {status && !status.configured && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
          GitHub OAuth is not configured on the server. Set the GitHub OAuth client id and
          client secret as Worker secrets, then reload.
        </div>
      )}

      {status?.configured && (
        <div className="flex flex-col gap-3 rounded-lg border border-line p-3 text-xs sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            {status.connected ? (
              <>
                <p className="font-semibold text-text">Connected as @{status.login}</p>
                <p className="mt-0.5 text-muted">
                  Access: {status.scopes.length > 0 ? status.scopes.join(', ') : 'repo'}. Each
                  signed-in user connects their own GitHub account.
                </p>
              </>
            ) : (
              <p className="text-muted">
                Connect your GitHub account to list repositories and push code.
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {!canWrite ? (
              <span className="text-muted">Read-only accounts cannot change GitHub.</span>
            ) : status.connected ? (
              <>
                <a
                  className={buttonSecondary}
                  href={`/api/github/oauth/start?returnTo=${returnTo}`}
                >
                  Reconnect
                </a>
                <button
                  type="button"
                  className={buttonSecondary}
                  disabled={busy === 'disconnect'}
                  onClick={() => void handleDisconnect()}
                >
                  {busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}
                </button>
              </>
            ) : (
              <a
                className={buttonPrimary}
                href={`/api/github/oauth/start?returnTo=${returnTo}`}
              >
                Connect GitHub
              </a>
            )}
          </div>
        </div>
      )}

      {projectId && status?.configured && status.connected && !canWrite && (
        <p className="text-xs text-muted">
          Read-only accounts can see the linked repository, but cannot link, unlink, or push.
        </p>
      )}

      {projectId && status?.configured && status.connected && (
        <div className="space-y-4 border-t border-line pt-4">
          {!linkLoaded && <p className="text-xs text-muted">Loading repository link…</p>}

          {link && (
            <div className="rounded-lg border border-line p-4 text-xs">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="font-semibold text-text">
                    {link.owner}/{link.name}{' '}
                    <span className="ml-1 rounded border border-line px-1.5 py-0.5 font-mono text-[10px] font-normal text-muted">
                      {link.privateRepo ? 'Private' : 'Public'}
                    </span>
                  </p>
                  <a
                    href={link.htmlUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 block break-all font-mono text-[11px] text-accent underline"
                  >
                    {link.htmlUrl}
                  </a>
                  <p className="mt-1 text-muted">
                    Default branch <code>{link.defaultBranch}</code>
                    {link.linkedAt ? ` · linked ${formatWhen(link.linkedAt)}` : ''}
                  </p>
                </div>
                {canWrite && (
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <button
                      type="button"
                      className={buttonSecondary}
                      onClick={() => {
                        setShowPicker((value) => !value);
                        setLinkError('');
                      }}
                    >
                      {showPicker ? 'Cancel change' : 'Change repository'}
                    </button>
                    <button
                      type="button"
                      className={buttonSecondary}
                      disabled={busy === 'unlink'}
                      onClick={() => void handleUnlink()}
                    >
                      {busy === 'unlink' ? 'Unlinking…' : 'Unlink'}
                    </button>
                  </div>
                )}
              </div>

              {link.branchName && (
                <div className="mt-3 border-t border-line pt-3">
                  <p className="font-medium text-text">
                    Last push: branch <code>{link.branchName}</code>
                  </p>
                  <p className="mt-0.5 text-muted">
                    {link.lastCommitSha ? `Commit ${link.lastCommitSha.slice(0, 12)}` : 'Commit recorded'}
                    {link.lastPushedAt ? ` · ${formatWhen(link.lastPushedAt)}` : ''}
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-3">
                    {link.lastCommitUrl && (
                      <a
                        href={link.lastCommitUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-accent underline"
                      >
                        View commit
                      </a>
                    )}
                    {link.lastPrUrl && (
                      <a
                        href={link.lastPrUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-accent underline"
                      >
                        Pull request{link.lastPrNumber ? ` #${link.lastPrNumber}` : ''}
                      </a>
                    )}
                  </div>
                  {link.lastPrNumber && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="text-muted">Pull request status:</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          prStatus
                            ? PULL_REQUEST_CLASSES[prStatus]
                            : 'border-line bg-surface-2 text-muted'
                        }`}
                      >
                        {prStatus
                          ? PULL_REQUEST_LABELS[prStatus]
                          : prStatusLoading
                            ? 'Checking…'
                            : prStatusError
                              ? 'Unavailable'
                              : 'Not checked'}
                      </span>
                      <button
                        type="button"
                        className="text-accent underline disabled:opacity-50"
                        disabled={prStatusLoading}
                        onClick={() => void loadPullRequest()}
                      >
                        {prStatusLoading ? 'Refreshing…' : 'Refresh status'}
                      </button>
                    </div>
                  )}
                  {prStatusError && (
                    <p role="alert" className="mt-1 text-red-700">
                      {prStatusError}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {!link && linkLoaded && !linkError && !canWrite && (
            <p className="text-xs text-muted">No repository is linked to this project.</p>
          )}

          {canWrite && showRepoPicker && (
            <form
              onSubmit={(event) => void handleLinkRepo(event)}
              className="space-y-3 rounded-lg border border-line p-4"
            >
              <div>
                <h3 className="text-xs font-semibold text-text">
                  {link ? 'Choose a different repository' : 'Link a repository'}
                </h3>
                <p className="mt-1 text-[11px] text-muted">
                  Only repositories where your GitHub account can push are listed.
                </p>
              </div>

              {reposLoading && repos.length === 0 ? (
                <p className="text-xs text-muted">Loading repositories…</p>
              ) : (
                <>
                  <label className="block text-xs font-medium text-text" htmlFor="github-repo-search">
                    Search loaded repositories
                    <input
                      id="github-repo-search"
                      type="search"
                      className={`${inputClass} mt-1`}
                      placeholder="owner/repository"
                      value={repoQuery}
                      onChange={(event) => {
                        const value = event.target.value;
                        setRepoQuery(value);
                        const query = value.trim().toLowerCase();
                        const selected = repos.find((repo) => repo.fullName === selectedRepo);
                        if (
                          selected &&
                          query &&
                          !selected.fullName.toLowerCase().includes(query) &&
                          !selected.defaultBranch.toLowerCase().includes(query)
                        ) {
                          setSelectedRepo('');
                        }
                      }}
                    />
                  </label>
                  <label className="block text-xs font-medium text-text" htmlFor="github-repo-select">
                    Repository
                    <select
                      id="github-repo-select"
                      className={`${inputClass} mt-1`}
                      value={selectedRepo}
                      onChange={(event) => {
                        const value = event.target.value;
                        setSelectedRepo(value);
                        if (value) setManualRepo('');
                      }}
                    >
                      <option value="">
                        {repos.length === 0
                          ? 'No repositories loaded'
                          : filteredRepos.length === 0
                            ? 'No matching repositories'
                            : 'Choose a repository'}
                      </option>
                      {filteredRepos.map((repo) => (
                        <option key={repo.id} value={repo.fullName}>
                          {repo.fullName} · {repo.privateRepo ? 'private' : 'public'} ·{' '}
                          {repo.defaultBranch}
                        </option>
                      ))}
                    </select>
                  </label>
                  {hasMoreRepos && (
                    <button
                      type="button"
                      className={buttonSecondary}
                      disabled={reposLoading}
                      onClick={() => void loadRepos(repoPage + 1, true)}
                    >
                      {reposLoading ? 'Loading…' : 'Load more repositories'}
                    </button>
                  )}
                </>
              )}

              {pickerError && (
                <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-950">
                  <p role="alert">{pickerError}</p>
                  <button
                    type="button"
                    className={buttonSecondary}
                    disabled={reposLoading}
                    onClick={() => void loadRepos(1, false)}
                  >
                    {reposLoading ? 'Reloading…' : 'Reload repositories'}
                  </button>
                </div>
              )}

              <label className="block text-xs font-medium text-text" htmlFor="github-manual-repo">
                Or enter a repository
                <input
                  id="github-manual-repo"
                  type="text"
                  className={`${inputClass} mt-1`}
                  placeholder="owner/repository or https://github.com/owner/repository"
                  value={manualRepo}
                  onChange={(event) => {
                    const value = event.target.value;
                    setManualRepo(value);
                    if (value.trim()) setSelectedRepo('');
                  }}
                />
              </label>

              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className={buttonPrimary}
                  disabled={busy === 'link' || (!selectedRepo && !manualRepo.trim())}
                >
                  {busy === 'link' ? 'Linking…' : 'Link repository'}
                </button>
                {link && (
                  <button
                    type="button"
                    className={buttonSecondary}
                    onClick={() => resetPicker()}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </form>
          )}

          {canWrite && link && (
            <form
              onSubmit={(event) => void handlePush(event)}
              className="space-y-3 rounded-lg border border-line p-4"
            >
              <div>
                <h3 className="text-xs font-semibold text-text">
                  Push checkpoint v{project.checkpointVersion}
                </h3>
                <p className="mt-1 text-[11px] text-muted">
                  Files are pushed to a ForgePilot branch as one commit. Existing repository
                  files stay unless the same path is replaced. Files marked by the secret scan
                  are blocked.
                </p>
              </div>

              <label className="block text-xs font-medium text-text" htmlFor="github-commit-message">
                Commit message
                <input
                  id="github-commit-message"
                  type="text"
                  maxLength={200}
                  className={`${inputClass} mt-1`}
                  placeholder={`ForgePilot: ${project.name} checkpoint v${project.checkpointVersion}`}
                  value={commitMessage}
                  onChange={(event) => setCommitMessage(event.target.value)}
                />
              </label>

              <label className="flex items-start gap-2 text-xs text-text">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={openPr}
                  onChange={(event) => setOpenPr(event.target.checked)}
                />
                <span>
                  Open a pull request against the default branch. An empty repository receives
                  its first commit on the default branch instead.
                </span>
              </label>

              {overwriteRequired && collisions.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  <p className="font-semibold">
                    Existing files in the repository use the same paths
                  </p>
                  <ul className="mt-1 list-disc pl-4 font-mono text-[11px]">
                    {collisions.map((path) => (
                      <li key={path}>{path}</li>
                    ))}
                  </ul>
                  <label className="mt-2 flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={allowOverwrite}
                      onChange={(event) => setAllowOverwrite(event.target.checked)}
                    />
                    <span>I understand these existing files will be replaced in the new branch.</span>
                  </label>
                </div>
              )}

              <button
                type="submit"
                className={buttonPrimary}
                disabled={
                  busy === 'push' || (overwriteRequired && !allowOverwrite)
                }
              >
                {busy === 'push'
                  ? 'Pushing…'
                  : openPr
                    ? 'Push branch and open pull request'
                    : 'Push branch'}
              </button>
            </form>
          )}

          {canWrite && pushResult && (
            <div
              role="status"
              className="space-y-2 rounded-lg border border-line bg-surface-2 p-4 text-xs"
            >
              {pushResult.noChanges ? (
                <p className="font-semibold text-text">
                  No file changes to push. The linked branch is up to date.
                </p>
              ) : (
                <p className="font-semibold text-text">
                  Pushed {pushResult.filesChanged?.length ?? 0} file(s) to{' '}
                  <code>{pushResult.branch}</code>.
                </p>
              )}
              {pushResult.commitSha && (
                <p className="text-muted">
                  Commit <code>{pushResult.commitSha.slice(0, 12)}</code>
                </p>
              )}
              <div className="flex flex-wrap gap-3">
                {pushResult.commitUrl && (
                  <a
                    href={pushResult.commitUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-accent underline"
                  >
                    View commit on GitHub
                  </a>
                )}
                {pushResult.prUrl && (
                  <a
                    href={pushResult.prUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-accent underline"
                  >
                    Open pull request{pushResult.prNumber ? ` #${pushResult.prNumber}` : ''}
                  </a>
                )}
              </div>
              {pushResult.skippedFiles && pushResult.skippedFiles.length > 0 && (
                <p className="text-muted">
                  Skipped: {pushResult.skippedFiles.join(', ')}
                </p>
              )}
              {pushResult.warnings && pushResult.warnings.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-amber-800">
                  {pushResult.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
