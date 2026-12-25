'use client';

import React from 'react';
import type {
  GithubChecksState,
  GithubPullCheckItem,
  GithubReviewState,
} from '@/lib/forgepilot/github-api';
import {
  buttonPrimary,
  type PullRequestDetails,
  type PullRequestStatus,
} from './github-panel-shared';

const BADGE_GREEN = 'border-emerald-200 bg-emerald-50 text-emerald-800';
const BADGE_AMBER = 'border-amber-200 bg-amber-50 text-amber-800';
const BADGE_RED = 'border-red-200 bg-red-50 text-red-800';
const BADGE_NEUTRAL = 'border-line bg-surface text-text';
const BADGE_MUTED = 'border-line bg-surface text-muted';

const PULL_REQUEST_LABELS: Record<PullRequestStatus, string> = {
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
};

const PULL_REQUEST_CLASSES: Record<PullRequestStatus, string> = {
  open: BADGE_GREEN,
  merged: 'border-violet-200 bg-violet-50 text-violet-800',
  closed: BADGE_RED,
};

const REVIEW_LABELS: Record<GithubReviewState, string> = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  review_requested: 'Review requested',
  commented: 'Commented',
  none: 'No reviews',
  unknown: 'Unavailable',
};

const REVIEW_CLASSES: Record<GithubReviewState, string> = {
  approved: BADGE_GREEN,
  changes_requested: BADGE_RED,
  review_requested: BADGE_AMBER,
  commented: BADGE_NEUTRAL,
  none: BADGE_MUTED,
  unknown: BADGE_MUTED,
};

const CHECK_LABELS: Record<GithubChecksState, string> = {
  success: 'Checks passed',
  failure: 'Checks failed',
  pending: 'Checks running',
  none: 'No checks',
  unknown: 'Checks unavailable',
};

const CHECK_CLASSES: Record<GithubChecksState, string> = {
  success: BADGE_GREEN,
  failure: BADGE_RED,
  pending: BADGE_AMBER,
  none: BADGE_MUTED,
  unknown: BADGE_MUTED,
};

function hasMergeConflict(details: PullRequestDetails): boolean {
  return (
    details.conflicts === true ||
    details.mergeable === false ||
    details.mergeableState === 'dirty'
  );
}

function isDraft(details: PullRequestDetails): boolean {
  return details.draft || details.mergeableState === 'draft';
}

function pullRequestMergeBadge(details: PullRequestDetails): {
  label: string;
  className: string;
} {
  if (hasMergeConflict(details)) {
    return { label: 'Merge conflict', className: BADGE_RED };
  }
  if (isDraft(details)) {
    return { label: 'Draft', className: BADGE_AMBER };
  }
  if (details.mergeableState === 'blocked') {
    return { label: 'Blocked', className: BADGE_AMBER };
  }
  if (details.mergeableState === 'behind') {
    return { label: 'Behind base', className: BADGE_AMBER };
  }
  if (details.mergeableState === 'unstable') {
    return { label: 'Unstable checks', className: BADGE_AMBER };
  }
  if (details.mergeable === true) {
    return { label: 'No conflicts', className: BADGE_GREEN };
  }
  if (details.mergeable === null) {
    return { label: 'Checking merge status', className: BADGE_MUTED };
  }
  return { label: 'Merge status unknown', className: BADGE_MUTED };
}

function pullRequestBlockers(details: PullRequestDetails): string[] {
  const blockers: string[] = [];
  const hasConflict = hasMergeConflict(details);
  if (hasConflict) {
    blockers.push('This pull request has merge conflicts with the default branch. Resolve them before merge.');
  }
  if (isDraft(details)) {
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
    return { label, className: BADGE_AMBER };
  }
  const conclusion = item.conclusion.toLowerCase();
  if (['success', 'neutral', 'skipped'].includes(conclusion)) {
    const label =
      conclusion === 'skipped' ? 'Skipped' : conclusion === 'neutral' ? 'Neutral' : 'Passed';
    return { label, className: BADGE_GREEN };
  }
  if (!conclusion) {
    return { label: 'Pending', className: BADGE_AMBER };
  }
  return {
    label: conclusion.replace(/_/g, ' '),
    className: BADGE_RED,
  };
}

export function GitHubPullRequestStatus({
  prNumber,
  prStatus,
  prDetails,
  prStatusError,
  prStatusLoading,
  onRefresh,
  onFixFeedback,
  fixFeedbackBusy,
  fixFeedbackError,
}: {
  prNumber?: number;
  prStatus: PullRequestStatus | null;
  prDetails: PullRequestDetails | null;
  prStatusError: string;
  prStatusLoading: boolean;
  onRefresh: () => void | Promise<void>;
  onFixFeedback?: () => void | Promise<void>;
  fixFeedbackBusy: boolean;
  fixFeedbackError: string;
}) {
  const prMergeBadge =
    prStatus === 'open' && prDetails ? pullRequestMergeBadge(prDetails) : null;
  const prBlockers = prStatus === 'open' && prDetails ? pullRequestBlockers(prDetails) : [];

  return (
    <>
      {prNumber && (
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
            onClick={() => void onRefresh()}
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
              {onFixFeedback && (
                <>
                  <button
                    type="button"
                    className={buttonPrimary}
                    disabled={fixFeedbackBusy}
                    onClick={() => void onFixFeedback()}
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
    </>
  );
}
