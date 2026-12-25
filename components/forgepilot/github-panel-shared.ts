import type {
  GithubPullRequestDetails,
  GithubPullStatus,
} from '@/lib/forgepilot/github-api';

export interface PushResult {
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

export type PullRequestStatus = GithubPullStatus;
export type PullRequestAction =
  | 'merge'
  | 'close'
  | 'reopen'
  | 'update_branch'
  | 'rerun_checks'
  | 'delete_branch';
export type PullRequestDetails = Omit<GithubPullRequestDetails, 'state'>;

export const buttonPrimary =
  'rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white hover:bg-ink-2 disabled:opacity-50';
export const buttonSecondary =
  'rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-50';
export const buttonDanger =
  'rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800 hover:bg-red-100 disabled:opacity-50';
export const inputClass =
  'w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-xs text-text';
