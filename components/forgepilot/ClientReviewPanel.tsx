'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Link2,
  Loader2,
  MessageSquare,
  RefreshCw,
} from 'lucide-react';
import type {
  ClientReviewLinkSummary,
  ClientReviewState,
} from '@/lib/forgepilot/client-review';

interface ClientReviewPanelProps {
  projectId: string;
  checkpointVersion: number;
  role?: string;
  /** Tells the deploy form whether the current build has client approval. */
  onApprovalChange: (approved: boolean) => void;
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; review: ClientReviewState };

type Busy = '' | 'load' | 'create' | 'revoke';

function formatWhen(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function commentsLabel(count: number): string {
  return `${count} comment${count === 1 ? '' : 's'}`;
}

async function fetchReviewState(projectId: string): Promise<ClientReviewState> {
  const response = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/review-links`,
    { cache: 'no-store' }
  );
  const payload = (await response.json().catch(() => null)) as
    | (ClientReviewState & { error?: string })
    | null;
  if (
    !response.ok ||
    !payload ||
    typeof payload.approved !== 'boolean' ||
    !('link' in payload)
  ) {
    throw new Error(
      payload?.error ||
        `Could not load the client review status (HTTP ${response.status}).`
    );
  }
  return {
    checkpointVersion: payload.checkpointVersion,
    currentBuildKey: payload.currentBuildKey,
    approved: payload.approved,
    link: payload.link,
    linkIsCurrent: payload.linkIsCurrent,
  };
}

/**
 * Shares one frozen checkpoint as a read-only preview link. The client can
 * comment and approve on the public page; this panel shows the status,
 * comments and the link once it is created, and lets a writer revoke it.
 */
export function ClientReviewPanel({
  projectId,
  checkpointVersion,
  role,
  onApprovalChange,
}: ClientReviewPanelProps) {
  const [state, setState] = useState<PanelState>({ kind: 'loading' });
  const [busy, setBusy] = useState<Busy>('');
  const [notice, setNotice] = useState('');
  const [reviewUrl, setReviewUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const canEdit = role !== 'viewer';

  const refresh = useCallback(async (): Promise<boolean> => {
    try {
      const review = await fetchReviewState(projectId);
      setState({ kind: 'ready', review });
      onApprovalChange(review.approved);
      return true;
    } catch (error) {
      setState({
        kind: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Could not load the client review status.',
      });
      onApprovalChange(false);
      return false;
    }
  }, [projectId, onApprovalChange]);

  useEffect(() => {
    let active = true;
    void fetchReviewState(projectId)
      .then((review) => {
        if (!active) return;
        setState({ kind: 'ready', review });
        onApprovalChange(review.approved);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setState({
          kind: 'error',
          message:
            error instanceof Error
              ? error.message
              : 'Could not load the client review status.',
        });
        onApprovalChange(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, checkpointVersion, onApprovalChange]);

  // An owner often keeps the Deployment view open while the client reviews,
  // so refresh when the tab regains focus and every 15 seconds while visible.
  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = window.setInterval(refreshIfVisible, 15000);
    window.addEventListener('focus', refreshIfVisible);
    document.addEventListener('visibilitychange', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshIfVisible);
      document.removeEventListener('visibilitychange', refreshIfVisible);
    };
  }, [refresh]);

  const handleRefresh = async () => {
    setBusy('load');
    setNotice('');
    const refreshed = await refresh();
    setNotice(
      refreshed ? 'Review status refreshed.' : 'Could not refresh the review status.'
    );
    setBusy('');
  };

  const handleCreate = async () => {
    setBusy('create');
    setNotice('');
    setCopied(false);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/review-links`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        reviewUrl?: string;
        message?: string;
        error?: string;
      } | null;
      if (!response.ok || typeof payload?.reviewUrl !== 'string') {
        setNotice(payload?.error || 'Could not create the review link.');
        return;
      }
      setReviewUrl(payload.reviewUrl);
      const refreshed = await refresh();
      setNotice(
        refreshed
          ? payload.message ||
            'Review link created. Copy it now; it is shown only once.'
          : 'Review link created. Copy it now; it is shown only once. The review status could not be refreshed yet.'
      );
    } catch {
      setNotice('Could not reach the server. The review link was not created.');
    } finally {
      setBusy('');
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(reviewUrl);
      setCopied(true);
    } catch {
      setNotice('Copy did not work. Select the link and copy it.');
    }
  };

  const handleRevoke = async (link: ClientReviewLinkSummary) => {
    setBusy('revoke');
    setNotice('');
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/review-links`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ linkId: link.id }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        error?: string;
      } | null;
      if (!response.ok || payload?.ok !== true) {
        setNotice(payload?.error || 'Could not revoke the review link.');
        return;
      }
      setReviewUrl('');
      setCopied(false);
      const refreshed = await refresh();
      setNotice(
        refreshed
          ? payload.message ||
            'The review link was revoked. Publishing now waits for a new approval.'
          : 'The review link was revoked, but the review status could not be refreshed yet.'
      );
    } catch {
      setNotice('Could not reach the server. The review link was not revoked.');
    } finally {
      setBusy('');
    }
  };

  const review = state.kind === 'ready' ? state.review : null;
  const link = review?.link ?? null;
  const approved = Boolean(review?.approved);
  const linkApproved = Boolean(link?.approvedAt);

  return (
    <section className="surface p-6 space-y-4" data-testid="client-review-panel">
      <div className="flex flex-col gap-3 border-b border-line pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow">Stakeholder sign-off</p>
          <h2 className="mt-1 text-base font-semibold text-text">
            4. Client review link
          </h2>
          <p className="mt-0.5 max-w-2xl text-xs text-muted">
            Share a read-only preview of this exact build. The client can add
            comments and approve it. Publishing waits for that approval.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={busy !== ''}
            className="btn-secondary px-3 py-1.5 text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy === 'load' ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {canEdit && (
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={busy !== ''}
              className="btn-primary px-3 py-1.5 text-xs"
              data-testid="create-review-link"
            >
              {busy === 'create' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Link2 className="h-3.5 w-3.5" />
              )}
              {busy === 'create'
                ? 'Creating…'
                : link
                  ? 'Create new link'
                  : 'Create review link'}
            </button>
          )}
        </div>
      </div>

      {notice && (
        <p
          role="status"
          className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-medium text-blue-900"
        >
          {notice}
        </p>
      )}

      {!canEdit && (
        <p className="text-[11px] text-muted">
          Read-only accounts can view review links and comments, but cannot
          create or revoke them.
        </p>
      )}

      {state.kind === 'loading' && (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-3 py-3 text-xs text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading client review status…
        </div>
      )}

      {state.kind === 'error' && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900"
        >
          {state.message}
        </div>
      )}

      {reviewUrl && (
        <div className="space-y-2 rounded-lg border border-blue-200 bg-blue-50 p-3">
          <div className="text-xs font-semibold text-blue-900">
            Share this review link
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              readOnly
              aria-label="Client review link"
              value={reviewUrl}
              onFocus={(event) => event.currentTarget.select()}
              className="min-w-0 flex-1 rounded border border-blue-200 bg-white px-2.5 py-2 font-mono text-[11px] text-blue-950"
            />
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center justify-center gap-1.5 rounded border border-blue-300 bg-white px-3 py-2 text-xs font-semibold text-blue-900 hover:bg-blue-100"
            >
              <Copy className="h-3.5 w-3.5" />
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
          <p className="text-[11px] text-blue-800">
            Copy this link now. For safety, it is shown only once. Anyone with
            the link can view the read-only preview, comment, and approve this
            build.
          </p>
        </div>
      )}

      {review && (
        <>
          <div
            data-testid="client-review-status"
            className={`rounded-lg border p-3.5 text-xs ${
              approved
                ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
                : 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {approved ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              ) : (
                <Link2 className="mt-0.5 h-4 w-4 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="font-semibold">
                  {approved
                    ? `Client approved checkpoint v${link?.checkpointVersion ?? review.checkpointVersion}`
                    : link && !review.linkIsCurrent
                      ? linkApproved
                        ? 'The shared link is an older approved build'
                        : `Review link is for checkpoint v${link.checkpointVersion}`
                      : 'Waiting for client approval'}
                </div>
                <div className="mt-0.5">
                  {approved && link
                    ? `${link.approvedByName || 'A client'} approved this exact build on ${formatWhen(
                        link.approvedAt
                      )}. Publishing is unlocked once the verification and authorization checks pass.`
                    : link && !review.linkIsCurrent
                      ? linkApproved
                        ? `The client approved an earlier build of checkpoint v${link.checkpointVersion}. Create a new link so the client can review and approve the current build.`
                        : `This link shows checkpoint v${link.checkpointVersion}; the current build has changed. Create a new link for the current build.`
                      : link
                        ? `The link was created on ${formatWhen(
                            link.createdAt
                          )}. The client must approve this exact build before it can be published.`
                        : 'Create a review link to share a read-only preview. The client can comment and approve, and publishing waits for that approval.'}
                </div>
                {approved && link?.approvalNote && (
                  <p className="mt-2 whitespace-pre-wrap rounded border border-[#a7f3d0] bg-white/60 px-2.5 py-2 text-[11px] text-[#065f46]">
                    <span className="font-semibold">Approval note:</span>{' '}
                    {link.approvalNote}
                  </p>
                )}
              </div>
            </div>
          </div>

          {link && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>Checkpoint v{link.checkpointVersion}</span>
                <span>Link created {formatWhen(link.createdAt)}</span>
                <span>{commentsLabel(link.comments.length)}</span>
              </div>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => void handleRevoke(link)}
                  disabled={busy !== ''}
                  className="rounded border border-red-200 px-2.5 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                >
                  {busy === 'revoke' ? 'Revoking…' : 'Revoke link'}
                </button>
              )}
            </div>
          )}

          {link && (
            <div className="border-t border-line pt-3">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-text">
                <MessageSquare className="h-3.5 w-3.5" />
                Client comments ({link.comments.length})
              </h3>
              {link.comments.length === 0 ? (
                <p className="mt-1 text-xs text-muted">
                  No client comments yet.
                </p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {link.comments.map((comment) => (
                    <li
                      key={comment.id}
                      className="rounded-lg border border-line bg-surface-2 p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-semibold text-text">
                          {comment.authorName}
                        </span>
                        <span className="text-[11px] text-muted">
                          {formatWhen(comment.createdAt)}
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-text">
                        {comment.body}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
