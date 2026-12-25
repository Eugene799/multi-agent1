'use client';

import React from 'react';
import {
  buttonDanger,
  buttonPrimary,
  buttonSecondary,
  type PullRequestAction,
  type PullRequestDetails,
  type PullRequestStatus,
} from './github-panel-shared';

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

export function GitHubPullRequestActions({
  prStatus,
  prDetails,
  prNumber,
  branchName,
  checkpointVersion,
  busy,
  pendingAction,
  actionBusy,
  actionError,
  updateConflict,
  onRequestAction,
  onConfirmAction,
  onCancelAction,
  onFreshBranchPush,
}: {
  prStatus: PullRequestStatus;
  prDetails: PullRequestDetails | null;
  prNumber?: number;
  branchName?: string;
  checkpointVersion: number;
  busy: string | null;
  pendingAction: PullRequestAction | null;
  actionBusy: PullRequestAction | null;
  actionError: string;
  updateConflict: boolean;
  onRequestAction: (action: PullRequestAction) => void;
  onConfirmAction: (action: PullRequestAction) => void;
  onCancelAction: () => void;
  onFreshBranchPush: () => void | Promise<void>;
}) {
  const actionCopy =
    pendingAction && prNumber
      ? pullRequestActionCopy(pendingAction, prNumber, branchName)
      : null;

  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap gap-2">
        {prStatus === 'open' && (
          <>
            <button
              type="button"
              className={buttonSecondary}
              disabled={Boolean(actionBusy)}
              onClick={() => onRequestAction('update_branch')}
            >
              Update branch
            </button>
            {prDetails && prDetails.checks.failed > 0 && (
              <button
                type="button"
                className={buttonSecondary}
                disabled={Boolean(actionBusy)}
                onClick={() => onRequestAction('rerun_checks')}
              >
                Rerun failed checks
              </button>
            )}
            <button
              type="button"
              className={buttonSecondary}
              disabled={Boolean(actionBusy)}
              onClick={() => onRequestAction('merge')}
            >
              Merge pull request
            </button>
            <button
              type="button"
              className={buttonSecondary}
              disabled={Boolean(actionBusy)}
              onClick={() => onRequestAction('close')}
            >
              Close pull request
            </button>
          </>
        )}
        {prStatus === 'closed' && (
          <button
            type="button"
            className={buttonSecondary}
            disabled={Boolean(actionBusy)}
            onClick={() => onRequestAction('reopen')}
          >
            Reopen pull request
          </button>
        )}
        <button
          type="button"
          className={buttonDanger}
          disabled={Boolean(actionBusy)}
          onClick={() => onRequestAction('delete_branch')}
        >
          Delete branch
        </button>
      </div>
      {pendingAction && actionCopy && (
        <div
          role="alertdialog"
          aria-labelledby="github-pr-confirm-title"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-950"
        >
          <p id="github-pr-confirm-title" className="font-semibold">
            {actionCopy.title}
          </p>
          <p className="mt-1">{actionCopy.detail}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className={buttonPrimary}
              disabled={Boolean(actionBusy)}
              onClick={() => onConfirmAction(pendingAction)}
            >
              {actionBusy === pendingAction ? 'Working…' : actionCopy.confirm}
            </button>
            <button
              type="button"
              className={buttonSecondary}
              disabled={Boolean(actionBusy)}
              onClick={onCancelAction}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {actionError && (
        <p role="alert" className="text-red-700">
          {actionError}
        </p>
      )}
      {prStatus === 'open' && updateConflict && prNumber && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
          <p className="font-semibold">
            Merge conflicts blocked the branch update.
          </p>
          <p className="mt-1">
            Push checkpoint v{checkpointVersion} to a fresh branch and open a new
            pull request instead. Pull request #{prNumber} stays open on GitHub.
          </p>
          <button
            type="button"
            className={`${buttonPrimary} mt-2`}
            disabled={busy === 'push'}
            onClick={() => void onFreshBranchPush()}
          >
            {busy === 'push' ? 'Pushing…' : 'Push to a fresh branch'}
          </button>
        </div>
      )}
    </div>
  );
}
