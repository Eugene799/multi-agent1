'use client';

import React from 'react';
import {
  buttonDanger,
  buttonSecondary,
  type PushResult,
} from './github-panel-shared';

export function GitHubPushCleanup({
  pushResult,
  pendingOldBranchDelete,
  oldBranchBusy,
  oldBranchError,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  pushResult: PushResult;
  pendingOldBranchDelete: boolean;
  oldBranchBusy: boolean;
  oldBranchError: string;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: (branch: string) => void | Promise<void>;
}) {
  const previousBranch = pushResult.previousBranch;

  return (
    <>
      <div
        role="status"
        className="space-y-2 rounded-lg border border-line bg-surface-2 p-4 text-xs"
      >
        {pushResult.noChanges ? (
          <p className="font-semibold text-text">
            {previousBranch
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
      {previousBranch && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
          <p className="font-semibold">
            Old branch <code>{previousBranch}</code> is still on GitHub.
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
                Delete branch {previousBranch}?
              </p>
              <p className="mt-1">
                This permanently deletes the old branch on GitHub. This cannot be undone.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={buttonDanger}
                  disabled={oldBranchBusy}
                  onClick={() => void onConfirmDelete(previousBranch)}
                >
                  {oldBranchBusy ? 'Deleting…' : 'Confirm delete old branch'}
                </button>
                <button
                  type="button"
                  className={buttonSecondary}
                  disabled={oldBranchBusy}
                  onClick={onCancelDelete}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className={`${buttonDanger} mt-2`}
              onClick={onRequestDelete}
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
  );
}
