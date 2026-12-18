'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BuildProject } from '@/lib/forgepilot/types';
import type {
  GithubChecksState,
  GithubPullCheckItem,
  GithubPullFeedbackCheck,
  GithubPullFeedbackComment,
  GithubPullRequestDetails,
  GithubReviewState,
} from '@/lib/forgepilot/github-api';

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
  previousBranch?: string;
  previousPrNumber?: number;
  previousPrState?: 'merged' | 'closed';
  filesChanged?: string[];
  warnings?: string[];
  skippedFiles?: string[];
}

type PullRequestStatus = 'open' | 'merged' | 'closed';
type PullRequestAction =
  | 'merge'
  | 'close'
  | 'reopen'
  | 'update_branch'
  | 'rerun_checks'
  | 'delete_branch';
type PullRequestDetails = Omit<GithubPullRequestDetails, 'state'>;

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

// Poll an open pull request while the tab is visible so new checks and merge
// problems show without a manual refresh. Hidden tabs and closed pull requests
// stop the polling.
const PULL_REQUEST_REFRESH_INTERVAL_MS = 20_000;

const REVIEW_LABELS: Record<GithubReviewState, string> = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  review_requested: 'Review requested',
  commented: 'Commented',
  none: 'No reviews',
  unknown: 'Unavailable',
};

const REVIEW_CLASSES: Record<GithubReviewState, string> = {
  approved: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  changes_requested: 'border-red-200 bg-red-50 text-red-800',
  review_requested: 'border-amber-200 bg-amber-50 text-amber-800',
  commented: 'border-line bg-surface text-text',
  none: 'border-line bg-surface text-muted',
  unknown: 'border-line bg-surface text-muted',
};

const CHECK_LABELS: Record<GithubChecksState, string> = {
  success: 'Checks passed',
  failure: 'Checks failed',
  pending: 'Checks running',
  none: 'No checks',
  unknown: 'Checks unavailable',
};

const CHECK_CLASSES: Record<GithubChecksState, string> = {
  success: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  failure: 'border-red-200 bg-red-50 text-red-800',
  pending: 'border-amber-200 bg-amber-50 text-amber-800',
  none: 'border-line bg-surface text-muted',
  unknown: 'border-line bg-surface text-muted',
};

const CHECK_STATES: readonly GithubChecksState[] = [
  'success',
  'failure',
  'pending',
  'none',
  'unknown',
];
const REVIEW_STATES: readonly GithubReviewState[] = [
  'approved',
  'changes_requested',
  'review_requested',
  'commented',
  'none',
  'unknown',
];

function pickOption<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readPullRequestDetails(data: Record<string, unknown>): PullRequestDetails {
  const rawChecks = asRecord(data.checks);
  const rawFeedback = asRecord(data.feedback);
  const rawItems = rawChecks && Array.isArray(rawChecks.items) ? rawChecks.items : [];
  const items: GithubPullCheckItem[] = rawItems
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    )
    .map((item) => ({
      name: typeof item.name === 'string' ? item.name : 'Check',
      status: pickOption(
        item.status,
        ['queued', 'in_progress', 'completed', 'unknown'] as const,
        'unknown'
      ),
      conclusion: typeof item.conclusion === 'string' ? item.conclusion : '',
      ...(typeof item.url === 'string' ? { url: item.url } : {}),
    }));
  const rawComments =
    rawFeedback && Array.isArray(rawFeedback.reviewComments) ? rawFeedback.reviewComments : [];
  const reviewComments: GithubPullFeedbackComment[] = rawComments
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      author: typeof item.author === 'string' ? item.author : 'reviewer',
      body: typeof item.body === 'string' ? item.body : '',
      kind: item.kind === 'review' ? ('review' as const) : ('review_comment' as const),
      ...(typeof item.state === 'string' ? { state: item.state } : {}),
      ...(typeof item.path === 'string' ? { path: item.path } : {}),
      ...(typeof item.line === 'number' && Number.isFinite(item.line)
        ? { line: item.line }
        : {}),
      ...(typeof item.url === 'string' ? { url: item.url } : {}),
    }))
    .filter((comment) => comment.body.length > 0);
  const rawFailedChecks =
    rawFeedback && Array.isArray(rawFeedback.failedChecks) ? rawFeedback.failedChecks : [];
  const failedChecks: GithubPullFeedbackCheck[] = rawFailedChecks
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      name: typeof item.name === 'string' ? item.name : 'Check',
      conclusion: typeof item.conclusion === 'string' ? item.conclusion : '',
      ...(typeof item.details === 'string' ? { details: item.details } : {}),
      ...(typeof item.url === 'string' ? { url: item.url } : {}),
    }));
  const readCount = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return {
    draft: data.draft === true,
    mergeable: data.mergeable === true ? true : data.mergeable === false ? false : null,
    mergeableState:
      typeof data.mergeableState === 'string' && data.mergeableState
        ? data.mergeableState
        : 'unknown',
    conflicts: data.conflicts === true ? true : data.conflicts === false ? false : null,
    reviewState: pickOption(data.reviewState, REVIEW_STATES, 'unknown'),
    requestedReviewers: Array.isArray(data.requestedReviewers)
      ? data.requestedReviewers.filter((item): item is string => typeof item === 'string')
      : [],
    checks: {
      state: pickOption(rawChecks?.state, CHECK_STATES, 'unknown'),
      total: readCount(rawChecks?.total),
      passed: readCount(rawChecks?.passed),
      failed: readCount(rawChecks?.failed),
      pending: readCount(rawChecks?.pending),
      items,
    },
    feedback: {
      reviewComments,
      failedChecks,
      prompt: typeof rawFeedback?.prompt === 'string' ? rawFeedback.prompt : '',
    },
  };
}

function pullRequestMergeBadge(details: PullRequestDetails): {
  label: string;
  className: string;
} {
  if (
    details.conflicts === true ||
    details.mergeable === false ||
    details.mergeableState === 'dirty'
  ) {
    return { label: 'Merge conflict', className: 'border-red-200 bg-red-50 text-red-800' };
  }
  if (details.draft || details.mergeableState === 'draft') {
    return { label: 'Draft', className: 'border-amber-200 bg-amber-50 text-amber-800' };
  }
  if (details.mergeableState === 'blocked') {
    return { label: 'Blocked', className: 'border-amber-200 bg-amber-50 text-amber-800' };
  }
  if (details.mergeableState === 'behind') {
    return { label: 'Behind base', className: 'border-amber-200 bg-amber-50 text-amber-800' };
  }
  if (details.mergeableState === 'unstable') {
    return { label: 'Unstable checks', className: 'border-amber-200 bg-amber-50 text-amber-800' };
  }
  if (details.mergeable === true) {
    return { label: 'No conflicts', className: 'border-emerald-200 bg-emerald-50 text-emerald-800' };
  }
  if (details.mergeable === null) {
    return {
      label: 'Checking merge status',
      className: 'border-line bg-surface text-muted',
    };
  }
  return { label: 'Merge status unknown', className: 'border-line bg-surface text-muted' };
}

function pullRequestBlockers(details: PullRequestDetails): string[] {
  const blockers: string[] = [];
  const hasConflict =
    details.conflicts === true ||
    details.mergeable === false ||
    details.mergeableState === 'dirty';
  if (hasConflict) {
    blockers.push('This pull request has merge conflicts with the default branch. Resolve them before merge.');
  }
  if (details.draft || details.mergeableState === 'draft') {
    blockers.push('This pull request is a draft. Mark it ready for review before merge.');
  }
  if (details.reviewState === 'changes_requested') {
    blockers.push('A reviewer requested changes.');
  }
  if (details.checks.state === 'failure') {
    blockers.push(`Failed checks: ${details.checks.failed || details.checks.total}.`);
  } else if (details.checks.state === 'pending') {
    blockers.push(`Running checks: ${details.checks.pending || details.checks.total}.`);
  }
  if (details.mergeableState === 'blocked') {
    blockers.push('GitHub reports a merge block. Required reviews or checks may be missing.');
  }
  if (details.mergeableState === 'behind') {
    blockers.push('This branch is behind the default branch. Update the branch before merge.');
  }
  if (details.mergeableState === 'unstable' && details.checks.state !== 'failure') {
    blockers.push('GitHub reports unstable checks for this pull request.');
  }
  if (!hasConflict && details.mergeable === null && blockers.length === 0) {
    blockers.push('GitHub is still checking merge status. Refresh status in a moment.');
  }
  return blockers;
}

function pullRequestCheckBadge(item: GithubPullCheckItem): {
  label: string;
  className: string;
} {
  if (item.status !== 'completed') {
    const label =
      item.status === 'in_progress' ? 'Running' : item.status === 'queued' ? 'Queued' : 'Pending';
    return { label, className: 'border-amber-200 bg-amber-50 text-amber-800' };
  }
  const conclusion = item.conclusion.toLowerCase();
  if (['success', 'neutral', 'skipped'].includes(conclusion)) {
    const label =
      conclusion === 'skipped' ? 'Skipped' : conclusion === 'neutral' ? 'Neutral' : 'Passed';
    return { label, className: 'border-emerald-200 bg-emerald-50 text-emerald-800' };
  }
  if (!conclusion) {
    return { label: 'Pending', className: 'border-amber-200 bg-amber-50 text-amber-800' };
  }
  return {
    label: conclusion.replace(/_/g, ' '),
    className: 'border-red-200 bg-red-50 text-red-800',
  };
}

const buttonPrimary =
  'rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white hover:bg-ink-2 disabled:opacity-50';
const buttonSecondary =
  'rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-50';
const buttonDanger =
  'rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800 hover:bg-red-100 disabled:opacity-50';
const inputClass =
  'w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs text-text';

function pullRequestActionCopy(
  action: PullRequestAction,
  prNumber: number,
  branch?: string
): { title: string; detail: string; confirm: string } {
  if (action === 'merge') {
    return {
      title: `Merge pull request #${prNumber}?`,
      detail: 'This merges the pull request into the repository default branch on GitHub.',
      confirm: 'Confirm merge',
    };
  }
  if (action === 'close') {
    return {
      title: `Close pull request #${prNumber}?`,
      detail: 'This closes the pull request without merging its changes. You can reopen it later.',
      confirm: 'Confirm close',
    };
  }
  if (action === 'reopen') {
    return {
      title: `Reopen pull request #${prNumber}?`,
      detail: 'This reopens the closed pull request on GitHub.',
      confirm: 'Confirm reopen',
    };
  }
  if (action === 'update_branch') {
    return {
      title: `Update branch for pull request #${prNumber}?`,
      detail: 'This merges the latest default branch changes into the pull request branch on GitHub.',
      confirm: 'Confirm update branch',
    };
  }
  if (action === 'rerun_checks') {
    return {
      title: `Rerun failed checks for pull request #${prNumber}?`,
      detail:
        'This asks GitHub Actions to rerun the failed jobs for the latest commit on this pull request.',
      confirm: 'Confirm rerun checks',
    };
  }
  return {
    title: `Delete branch${branch ? ` ${branch}` : ''}?`,
    detail: 'This permanently deletes the pull request branch on GitHub. This cannot be undone.',
    confirm: 'Confirm delete branch',
  };
}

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
  onFixGithubFeedback,
}: {
  project?: BuildProject;
  role?: WorkspaceRole;
  returnTo?: GithubReturnTab;
  onRepoLinkChange?: (url: string) => void;
  onFixGithubFeedback?: (
    feedback: string
  ) => Promise<{ ok: boolean; checkpointVersion?: number; error?: string } | void>;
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
  const [prDetails, setPrDetails] = useState<PullRequestDetails | null>(null);
  const [prStatusError, setPrStatusError] = useState('');
  const [prStatusLoading, setPrStatusLoading] = useState(false);
  const [pendingPrAction, setPendingPrAction] = useState<PullRequestAction | null>(null);
  const [prActionError, setPrActionError] = useState('');
  const [prActionBusy, setPrActionBusy] = useState<PullRequestAction | null>(null);
  const [prUpdateConflict, setPrUpdateConflict] = useState(false);
  const [freshBranchPush, setFreshBranchPush] = useState(false);
  const [pendingOldBranchDelete, setPendingOldBranchDelete] = useState(false);
  const [oldBranchError, setOldBranchError] = useState('');
  const [oldBranchBusy, setOldBranchBusy] = useState(false);
  const [fixFeedbackBusy, setFixFeedbackBusy] = useState(false);
  const [fixFeedbackError, setFixFeedbackError] = useState('');
  const prRequestRef = useRef(0);
  const prLoadingRef = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);

  const clearCollisionState = useCallback(() => {
    setOverwriteRequired(false);
    setCollisions([]);
    setAllowOverwrite(false);
  }, []);

  const resetPushFeedback = useCallback(() => {
    setPushResult(null);
    setPushError('');
    setPendingOldBranchDelete(false);
    setOldBranchError('');
    setOldBranchBusy(false);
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

  const loadPullRequest = useCallback(
    async (options?: { background?: boolean }) => {
      if (!projectId || !link?.lastPrNumber) return;
      const background = options?.background === true;
      if (background && (prLoadingRef.current || document.visibilityState === 'hidden')) {
        return;
      }
      const requestId = ++prRequestRef.current;
      prLoadingRef.current = true;
      if (!background) {
        setPrStatusLoading(true);
        setPrStatusError('');
      }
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
        setPrDetails(readPullRequestDetails(data));
        setPrStatusError('');
      } catch (error) {
        if (requestId !== prRequestRef.current) return;
        if (!background) setPrDetails(null);
        setPrStatusError(
          error instanceof Error ? error.message : 'Could not read the pull request status.'
        );
      } finally {
        if (requestId === prRequestRef.current) {
          prLoadingRef.current = false;
          if (!background) setPrStatusLoading(false);
        }
      }
    },
    [projectId, link?.lastPrNumber]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPrStatus(null);
      setPrDetails(null);
      setPrStatusError('');
      setPrStatusLoading(false);
      setPendingPrAction(null);
      setPrActionError('');
      setPrUpdateConflict(false);
      setFreshBranchPush(false);
      setFixFeedbackError('');
      if (!projectId || !link?.lastPrNumber || !status?.connected) return;
      void loadPullRequest();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      prRequestRef.current += 1;
      prLoadingRef.current = false;
    };
  }, [projectId, link?.lastPrNumber, status?.connected, loadPullRequest]);

  useEffect(() => {
    if (!projectId || !link?.lastPrNumber || !status?.connected || prStatus !== 'open') {
      return;
    }
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadPullRequest({ background: true });
      }
    };
    const timer = window.setInterval(refreshIfVisible, PULL_REQUEST_REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [projectId, link?.lastPrNumber, status?.connected, prStatus, loadPullRequest]);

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

  const handlePullRequestAction = async (action: PullRequestAction) => {
    if (!projectId || !link?.lastPrNumber) return;
    setPrActionBusy(action);
    setPrActionError('');
    setPrUpdateConflict(false);
    setNotice('');
    setConnectionError('');
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/github/pr`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, confirm: true }),
        }
      );
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === 'string'
            ? data.error
            : 'Could not complete the pull request action.';
        if (data.code === 'github_reconnect_required') {
          setStatus((current) =>
            current ? { ...current, connected: false, login: null } : current
          );
          setConnectionError(message);
          return;
        }
        if (data.code === 'github_pull_update_conflict') {
          setPendingPrAction(null);
          setPrUpdateConflict(true);
        }
        throw new Error(message);
      }
      const nextState = data.state;
      if (typeof nextState === 'string' && ['open', 'merged', 'closed'].includes(nextState)) {
        setPrStatus(nextState as PullRequestStatus);
      }
      if (action !== 'delete_branch') {
        void loadPullRequest();
      }
      setPendingPrAction(null);
      if (action === 'delete_branch' && typeof data.branch === 'string') {
        setNotice(`Deleted branch ${data.branch}.`);
      } else if (action === 'merge') {
        setNotice(`Pull request #${link.lastPrNumber} merged.`);
      } else if (action === 'close') {
        setNotice(`Pull request #${link.lastPrNumber} closed.`);
      } else if (action === 'update_branch') {
        setNotice(
          data.updated === false
            ? `Pull request #${link.lastPrNumber} branch is already up to date.`
            : `Pull request #${link.lastPrNumber} branch updated.`
        );
      } else if (action === 'rerun_checks') {
        const skipped =
          typeof data.skipped === 'number' && data.skipped > 0 ? data.skipped : 0;
        if (typeof data.refusal === 'string' && data.refusal) {
          setPrActionError(data.refusal);
        }
        setNotice(
          skipped > 0
            ? `GitHub is rerunning the failed checks it can rerun for pull request #${link.lastPrNumber}. ${skipped} failed check(s) cannot be rerun and stay as they are.`
            : `GitHub is rerunning the failed checks for pull request #${link.lastPrNumber}.`
        );
      } else {
        setNotice(`Pull request #${link.lastPrNumber} reopened.`);
      }
    } catch (error) {
      if (action === 'update_branch' || action === 'rerun_checks') {
        void loadPullRequest();
      }
      setPrActionError(
        error instanceof Error
          ? error.message
          : 'Could not complete the pull request action.'
      );
    } finally {
      setPrActionBusy(null);
    }
  };

  const handleDeleteOldBranch = async (branch: string) => {
    if (!projectId || !branch) return;
    setOldBranchBusy(true);
    setOldBranchError('');
    setNotice('');
    setConnectionError('');
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/github/pr`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'delete_branch', confirm: true, branch }),
        }
      );
      const data = await readJson(response);
      if (!response.ok) {
        const message =
          typeof data.error === 'string'
            ? data.error
            : 'Could not delete the old branch.';
        if (data.code === 'github_reconnect_required') {
          setStatus((current) =>
            current ? { ...current, connected: false, login: null } : current
          );
          setConnectionError(message);
          return;
        }
        throw new Error(message);
      }
      setPendingOldBranchDelete(false);
      setPushResult((current) =>
        current && current.previousBranch === branch
          ? {
              ...current,
              previousBranch: undefined,
              previousPrNumber: undefined,
              previousPrState: undefined,
            }
          : current
      );
      setNotice(`Deleted old branch ${branch}.`);
    } catch (error) {
      setOldBranchError(
        error instanceof Error ? error.message : 'Could not delete the old branch.'
      );
    } finally {
      setOldBranchBusy(false);
    }
  };

  const handleFixGithubFeedback = async () => {
    if (!onFixGithubFeedback || !prDetails?.feedback.prompt) return;
    setFixFeedbackBusy(true);
    setFixFeedbackError('');
    setNotice('');
    setConnectionError('');
    try {
      const result = await onFixGithubFeedback(prDetails.feedback.prompt);
      if (result && result.ok === false) {
        setFixFeedbackError(result.error || 'Could not start the build.');
        return;
      }
      const version =
        result && typeof result.checkpointVersion === 'number'
          ? `Checkpoint v${result.checkpointVersion}`
          : 'A new checkpoint';
      setNotice(
        `${version} built with GitHub feedback. Push it from this panel when the build finishes.`
      );
    } catch (error) {
      setFixFeedbackError(
        error instanceof Error ? error.message : 'Could not start the build.'
      );
    } finally {
      setFixFeedbackBusy(false);
    }
  };

  const pushCheckpoint = async (options: { freshBranch?: boolean } = {}) => {
    if (!projectId) return;
    const useFreshBranch = options.freshBranch === true || freshBranchPush;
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
            openPullRequest: useFreshBranch ? true : openPr,
            allowOverwrite,
            ...(useFreshBranch ? { freshBranch: true } : {}),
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
        setFreshBranchPush(false);
        setPrUpdateConflict(false);
        await loadLink();
      } else if (data.noChanges === true) {
        setFreshBranchPush(false);
      }
    } catch (error) {
      clearCollisionState();
      setPushError(error instanceof Error ? error.message : 'Push failed.');
    } finally {
      setBusy(null);
    }
  };

  const handlePush = async (event: React.FormEvent) => {
    event.preventDefault();
    await pushCheckpoint();
  };

  const handleFreshBranchPush = async () => {
    setFreshBranchPush(true);
    await pushCheckpoint({ freshBranch: true });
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
  const prActionCopy =
    pendingPrAction && link?.lastPrNumber
      ? pullRequestActionCopy(pendingPrAction, link.lastPrNumber, link.branchName)
      : null;
  const prMergeBadge =
    prStatus === 'open' && prDetails ? pullRequestMergeBadge(prDetails) : null;
  const prBlockers = prStatus === 'open' && prDetails ? pullRequestBlockers(prDetails) : [];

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
                      {prStatus === 'open' && (
                        <span className="text-muted">Auto-refresh on</span>
                      )}
                    </div>
                  )}
                  {prStatusError && (
                    <p role="alert" className="mt-1 text-red-700">
                      {prStatusError}
                    </p>
                  )}
                  {prStatus === 'open' && prDetails && prMergeBadge && (
                    <div className="mt-2 space-y-2 rounded-lg border border-line bg-surface-2 p-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${prMergeBadge.className}`}
                        >
                          {prMergeBadge.label}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                            REVIEW_CLASSES[prDetails.reviewState]
                          }`}
                        >
                          Review: {REVIEW_LABELS[prDetails.reviewState]}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                            CHECK_CLASSES[prDetails.checks.state]
                          }`}
                        >
                          {CHECK_LABELS[prDetails.checks.state]}
                        </span>
                      </div>
                      {prDetails.requestedReviewers.length > 0 && (
                        <p className="text-muted">
                          Requested reviewers: {prDetails.requestedReviewers.join(', ')}
                        </p>
                      )}
                      {prDetails.checks.total > 0 && (
                        <p className="text-muted">
                          Checks: {prDetails.checks.passed} passed · {prDetails.checks.failed}{' '}
                          failed · {prDetails.checks.pending} pending
                        </p>
                      )}
                      {prBlockers.length > 0 ? (
                        <div
                          role="alert"
                          className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-red-900"
                        >
                          <p className="font-semibold">Cannot merge yet</p>
                          <ul className="mt-1 list-disc space-y-0.5 pl-4">
                            {prBlockers.map((blocker) => (
                              <li key={blocker}>{blocker}</li>
                            ))}
                          </ul>
                        </div>
                      ) : (
                        <p className="text-emerald-800">
                          GitHub reports no merge blocks right now.
                        </p>
                      )}
                      {prDetails.checks.items.length > 0 && (
                        <div className="space-y-1">
                          <p className="font-medium text-text">Check results</p>
                          <ul className="max-h-40 space-y-1 overflow-y-auto">
                            {prDetails.checks.items.map((item, index) => {
                              const badge = pullRequestCheckBadge(item);
                              return (
                                <li
                                  key={`${item.name}-${index}`}
                                  className="flex flex-wrap items-center gap-2"
                                >
                                  <span
                                    className={`rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${badge.className}`}
                                  >
                                    {badge.label}
                                  </span>
                                  {item.url ? (
                                    <a
                                      href={item.url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-accent underline"
                                    >
                                      {item.name}
                                    </a>
                                  ) : (
                                    <span className="text-text">{item.name}</span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}
                      {prDetails.feedback.prompt && (
                        <div className="space-y-2 border-t border-line pt-2">
                          <p className="font-medium text-text">
                            GitHub feedback for the next build
                          </p>
                          {prDetails.feedback.reviewComments.length > 0 && (
                            <ul className="max-h-40 space-y-1 overflow-y-auto">
                              {prDetails.feedback.reviewComments.map((comment, index) => (
                                <li
                                  key={`${comment.author}-${index}`}
                                  className="whitespace-pre-wrap text-muted"
                                >
                                  <span className="font-medium text-text">
                                    @{comment.author}
                                  </span>
                                  {comment.kind === 'review_comment'
                                    ? ` on ${comment.path ?? 'pull request'}${
                                        comment.line ? `:${comment.line}` : ''
                                      }`
                                    : comment.state
                                      ? ` (${comment.state.replace(/_/g, ' ')})`
                                      : ' (review)'}
                                  : {comment.body}
                                  {comment.url && (
                                    <>
                                      {' '}
                                      <a
                                        href={comment.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="text-accent underline"
                                      >
                                        View comment
                                      </a>
                                    </>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {prDetails.feedback.failedChecks.length > 0 && (
                            <ul className="max-h-40 space-y-1 overflow-y-auto">
                              {prDetails.feedback.failedChecks.map((check, index) => (
                                <li
                                  key={`${check.name}-${index}`}
                                  className="whitespace-pre-wrap text-muted"
                                >
                                  <span className="font-medium text-red-800">
                                    {check.name}
                                  </span>{' '}
                                  ({check.conclusion.replace(/_/g, ' ')})
                                  {check.details ? `: ${check.details}` : ''}
                                  {check.url && (
                                    <>
                                      {' '}
                                      <a
                                        href={check.url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="text-accent underline"
                                      >
                                        View check
                                      </a>
                                    </>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {onFixGithubFeedback && (
                            <>
                              <button
                                type="button"
                                className={buttonPrimary}
                                disabled={fixFeedbackBusy}
                                onClick={() => void handleFixGithubFeedback()}
                              >
                                {fixFeedbackBusy
                                  ? 'Building with feedback…'
                                  : 'Fix feedback in next build'}
                              </button>
                              <p className="text-muted">
                                ForgePilot will build a new checkpoint with these comments and
                                failed checks. Push the new checkpoint from this panel when the
                                build finishes.
                              </p>
                              {fixFeedbackError && (
                                <p role="alert" className="text-red-700">
                                  {fixFeedbackError}
                                </p>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {canWrite && prStatus && (
                    <div className="mt-2 space-y-2">
                      <div className="flex flex-wrap gap-2">
                        {prStatus === 'open' && (
                          <>
                            <button
                              type="button"
                              className={buttonSecondary}
                              disabled={Boolean(prActionBusy)}
                              onClick={() => {
                                setPendingPrAction('update_branch');
                                setPrActionError('');
                              }}
                            >
                              Update branch
                            </button>
                            {prDetails && prDetails.checks.failed > 0 && (
                              <button
                                  type="button"
                                  className={buttonSecondary}
                                  disabled={Boolean(prActionBusy)}
                                  onClick={() => {
                                    setPendingPrAction('rerun_checks');
                                    setPrActionError('');
                                  }}
                                >
                                  Rerun failed checks
                                </button>
                              )}
                            <button
                              type="button"
                              className={buttonSecondary}
                              disabled={Boolean(prActionBusy)}
                              onClick={() => {
                                setPendingPrAction('merge');
                                setPrActionError('');
                              }}
                            >
                              Merge pull request
                            </button>
                            <button
                              type="button"
                              className={buttonSecondary}
                              disabled={Boolean(prActionBusy)}
                              onClick={() => {
                                setPendingPrAction('close');
                                setPrActionError('');
                              }}
                            >
                              Close pull request
                            </button>
                          </>
                        )}
                        {prStatus === 'closed' && (
                          <button
                            type="button"
                            className={buttonSecondary}
                            disabled={Boolean(prActionBusy)}
                            onClick={() => {
                              setPendingPrAction('reopen');
                              setPrActionError('');
                            }}
                          >
                            Reopen pull request
                          </button>
                        )}
                        <button
                          type="button"
                          className={buttonDanger}
                          disabled={Boolean(prActionBusy)}
                          onClick={() => {
                            setPendingPrAction('delete_branch');
                            setPrActionError('');
                          }}
                        >
                          Delete branch
                        </button>
                      </div>
                      {pendingPrAction && prActionCopy && (
                        <div
                          role="alertdialog"
                          aria-labelledby="github-pr-confirm-title"
                          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-950"
                        >
                          <p id="github-pr-confirm-title" className="font-semibold">
                            {prActionCopy.title}
                          </p>
                          <p className="mt-1">{prActionCopy.detail}</p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <button
                              type="button"
                              className={buttonPrimary}
                              disabled={Boolean(prActionBusy)}
                              onClick={() => void handlePullRequestAction(pendingPrAction)}
                            >
                              {prActionBusy === pendingPrAction
                                ? 'Working…'
                                : prActionCopy.confirm}
                            </button>
                            <button
                              type="button"
                              className={buttonSecondary}
                              disabled={Boolean(prActionBusy)}
                              onClick={() => {
                                setPendingPrAction(null);
                                setPrActionError('');
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                      {prActionError && (
                        <p role="alert" className="text-red-700">
                          {prActionError}
                        </p>
                      )}
                      {prStatus === 'open' && prUpdateConflict && (
                        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                          <p className="font-semibold">
                            Merge conflicts blocked the branch update.
                          </p>
                          <p className="mt-1">
                            Push checkpoint v{project.checkpointVersion} to a fresh branch and open
                            a new pull request instead. Pull request #{link.lastPrNumber} stays open
                            on GitHub.
                          </p>
                          <button
                            type="button"
                            className={`${buttonPrimary} mt-2`}
                            disabled={busy === 'push'}
                            onClick={() => void handleFreshBranchPush()}
                          >
                            {busy === 'push' ? 'Pushing…' : 'Push to a fresh branch'}
                          </button>
                        </div>
                      )}
                    </div>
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
                  checked={freshBranchPush ? true : openPr}
                  disabled={freshBranchPush}
                  onChange={(event) => setOpenPr(event.target.checked)}
                />
                <span>
                  Open a pull request against the default branch. An empty repository receives
                  its first commit on the default branch instead.
                </span>
              </label>

              {freshBranchPush && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  <p className="font-semibold">Fresh branch push is on.</p>
                  <p className="mt-1">
                    This push starts a new branch and opens a new pull request. The old open pull
                    request stays open.
                  </p>
                  <button
                    type="button"
                    className={`${buttonSecondary} mt-2`}
                    disabled={busy === 'push'}
                    onClick={() => setFreshBranchPush(false)}
                  >
                    Cancel fresh branch push
                  </button>
                </div>
              )}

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
                  : freshBranchPush
                    ? 'Push fresh branch and open pull request'
                    : openPr
                      ? 'Push branch and open pull request'
                      : 'Push branch'}
              </button>
            </form>
          )}

          {canWrite && pushResult && (
            <>
              <div
                role="status"
                className="space-y-2 rounded-lg border border-line bg-surface-2 p-4 text-xs"
              >
                {pushResult.noChanges ? (
                  <p className="font-semibold text-text">
                    {pushResult.previousBranch
                      ? `No file changes to push. Pull request${
                          pushResult.previousPrNumber
                            ? ` #${pushResult.previousPrNumber}`
                            : ''
                        } was ${pushResult.previousPrState ?? 'closed'}, so no new branch was created.`
                      : 'No file changes to push. The linked branch is up to date.'}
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
              {pushResult.previousBranch && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  <p className="font-semibold">
                    Old branch <code>{pushResult.previousBranch}</code> is still on GitHub.
                  </p>
                  <p className="mt-1">
                    Pull request
                    {pushResult.previousPrNumber
                      ? ` #${pushResult.previousPrNumber}`
                      : ''}{' '}
                    was {pushResult.previousPrState === 'merged' ? 'merged' : 'closed'}.
                    {pushResult.noChanges
                      ? ' No file changes were pushed, so no new branch was created.'
                      : ` This push started a fresh branch${
                          pushResult.prNumber
                            ? ` and pull request #${pushResult.prNumber}`
                            : ''
                        }.`}
                  </p>
                  {pendingOldBranchDelete ? (
                    <div
                      role="alertdialog"
                      aria-labelledby="github-old-branch-confirm-title"
                      className="mt-2 rounded-lg border border-amber-300 bg-white/70 p-2.5"
                    >
                      <p id="github-old-branch-confirm-title" className="font-semibold">
                        Delete branch {pushResult.previousBranch}?
                      </p>
                      <p className="mt-1">
                        This permanently deletes the old branch on GitHub. This cannot be undone.
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button
                          type="button"
                          className={buttonDanger}
                          disabled={oldBranchBusy}
                          onClick={() => void handleDeleteOldBranch(pushResult.previousBranch!)}
                        >
                          {oldBranchBusy ? 'Deleting…' : 'Confirm delete old branch'}
                        </button>
                        <button
                          type="button"
                          className={buttonSecondary}
                          disabled={oldBranchBusy}
                          onClick={() => {
                            setPendingOldBranchDelete(false);
                            setOldBranchError('');
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`${buttonDanger} mt-2`}
                      onClick={() => {
                        setPendingOldBranchDelete(true);
                        setOldBranchError('');
                      }}
                    >
                      Delete old branch
                    </button>
                  )}
                  {oldBranchError && (
                    <p role="alert" className="mt-1 text-red-700">
                      {oldBranchError}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
