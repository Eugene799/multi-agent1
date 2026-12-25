'use client';

import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Loader2,
  MessageSquare,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { PREVIEW_SANDBOX_ATTRS } from '@/lib/forgepilot/preview-frame';

interface ReviewComment {
  id: string;
  authorName: string;
  body: string;
  createdAt: string;
}

interface ReviewPreview {
  document: string;
  styleNote: string;
}

interface ReviewData {
  projectName: string;
  checkpointVersion: number;
  createdAt: string;
  approvedAt: string | null;
  approvedByName: string | null;
  approvalNote: string | null;
  comments: ReviewComment[];
  preview: ReviewPreview;
}

type ReviewState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; review: ReviewData };

type LoadResult = { ok: true; review: ReviewData } | { ok: false; message: string };

function formatWhen(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

async function fetchReview(token: string): Promise<LoadResult> {
  try {
    const response = await fetch(
      `/api/review/${encodeURIComponent(token)}`,
      { cache: 'no-store' }
    );
    const body = (await response.json().catch(() => null)) as
      | (ReviewData & { error?: string })
      | null;
    if (
      !response.ok ||
      !body ||
      typeof body.preview?.document !== 'string' ||
      !Array.isArray(body.comments)
    ) {
      return {
        ok: false,
        message:
          body?.error ||
          `Could not load this review link (HTTP ${response.status}).`,
      };
    }
    return { ok: true, review: body };
  } catch {
    return {
      ok: false,
      message: 'Could not reach the review page. Check your connection and retry.',
    };
  }
}

/**
 * Public, read-only review page reached with a share token. The generated app
 * runs in a sandboxed frame with an opaque origin; this page can only add
 * comments and record the client's approval for the frozen checkpoint.
 */
export function ClientReviewView({ token }: { token: string }) {
  const [state, setState] = useState<ReviewState>({ kind: 'loading' });
  const [commentName, setCommentName] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [commentError, setCommentError] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [reviewerName, setReviewerName] = useState('');
  const [approvalNote, setApprovalNote] = useState('');
  const [approveError, setApproveError] = useState('');
  const [approveBusy, setApproveBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchReview(token).then((result) => {
      if (!active) return;
      if (result.ok) setState({ kind: 'ready', review: result.review });
      else setState({ kind: 'error', message: result.message });
    });
    return () => {
      active = false;
    };
  }, [token]);

  const handleCommentSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (commentBusy) return;
    setCommentError('');
    setCommentBusy(true);
    try {
      const response = await fetch(
        `/api/review/${encodeURIComponent(token)}/comments`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authorName: commentName, body: commentBody }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        comment?: ReviewComment;
        error?: string;
      } | null;
      if (!response.ok || !payload?.comment) {
        setCommentError(
          payload?.error || `Could not post the comment (HTTP ${response.status}).`
        );
        return;
      }
      const added = payload.comment;
      setState((current) =>
        current.kind === 'ready'
          ? {
              kind: 'ready',
              review: {
                ...current.review,
                comments: [...current.review.comments, added],
              },
            }
          : current
      );
      setCommentBody('');
    } catch {
      setCommentError('Could not reach the server. Retry.');
    } finally {
      setCommentBusy(false);
    }
  };

  const handleApprove = async (event: React.FormEvent) => {
    event.preventDefault();
    if (approveBusy) return;
    setApproveError('');
    setApproveBusy(true);
    try {
      const response = await fetch(
        `/api/review/${encodeURIComponent(token)}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reviewerName,
            note: approvalNote,
          }),
        }
      );
      const payload = (await response.json().catch(() => null)) as {
        approvedAt?: string;
        approvedByName?: string;
        approvalNote?: string | null;
        comments?: ReviewComment[];
        error?: string;
      } | null;
      if (!response.ok || !payload?.approvedAt) {
        if (response.status === 409) {
          const refreshed = await fetchReview(token);
          if (refreshed.ok) {
            setState({ kind: 'ready', review: refreshed.review });
            return;
          }
        }
        setApproveError(
          payload?.error || `Could not save the approval (HTTP ${response.status}).`
        );
        return;
      }
      const approvedAt = payload.approvedAt;
      const approvedByName = payload.approvedByName ?? reviewerName.trim();
      const approvalNoteValue = payload.approvalNote ?? null;
      const comments = Array.isArray(payload.comments) ? payload.comments : null;
      setState((current) =>
        current.kind === 'ready'
          ? {
              kind: 'ready',
              review: {
                ...current.review,
                approvedAt,
                approvedByName,
                approvalNote: approvalNoteValue,
                comments: comments ?? current.review.comments,
              },
            }
          : current
      );
      setApprovalNote('');
    } catch {
      setApproveError('Could not reach the server. Retry.');
    } finally {
      setApproveBusy(false);
    }
  };

  if (state.kind === 'loading') {
    return (
      <main className="flex min-h-screen items-center justify-center bg-canvas px-4">
        <div className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading the shared preview…
        </div>
      </main>
    );
  }

  if (state.kind === 'error') {
    return (
      <main className="flex min-h-screen items-center justify-center bg-canvas px-4">
        <div className="surface max-w-lg p-6 text-center">
          <h1 className="text-lg font-semibold text-text">
            Review link unavailable
          </h1>
          <p className="mt-2 text-sm text-muted">{state.message}</p>
        </div>
      </main>
    );
  }

  const review = state.review;
  const approved = Boolean(review.approvedAt);

  return (
    <main className="min-h-screen bg-canvas pb-10">
      <header className="border-b border-line bg-ink text-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6">
          <div>
            <div className="text-sm font-semibold tracking-tight">ForgePilot</div>
            <div className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.16em] text-white/55">
              Client review
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-2.5 py-1 text-[11px] font-medium text-white/90">
            <ShieldCheck className="h-3.5 w-3.5" />
            Read-only preview
          </span>
        </div>
      </header>

      <div className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6">
        <section className="surface overflow-hidden">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line p-5">
            <div className="min-w-0">
              <p className="eyebrow">
                Shared build · Checkpoint v{review.checkpointVersion}
              </p>
              <h1 className="mt-1 text-2xl font-bold tracking-tight text-text">
                {review.projectName}
              </h1>
              <p className="mt-1 max-w-2xl text-xs text-muted">
                This is a read-only preview. The app runs in a sandbox and
                cannot reach this page or the workspace.
              </p>
            </div>
            <span
              data-testid="review-approval-badge"
              className={`status-pill border ${
                approved
                  ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
                  : 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]'
              }`}
            >
              {approved ? 'Approved' : 'Waiting for approval'}
            </span>
          </div>

          <div className="space-y-3 bg-[#f1f5f9] p-4 sm:p-5">
            <iframe
              title={`Read-only preview of ${review.projectName}`}
              sandbox={PREVIEW_SANDBOX_ATTRS}
              referrerPolicy="no-referrer"
              srcDoc={review.preview.document}
              className="h-[560px] w-full rounded-lg border border-line bg-white"
            />
            {review.preview.styleNote && (
              <p className="text-[11px] leading-relaxed text-amber-800">
                {review.preview.styleNote}
              </p>
            )}
          </div>
        </section>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <section className="surface space-y-4 p-5">
            <div>
              <h2 className="flex items-center gap-2 text-base font-semibold text-text">
                <MessageSquare className="h-4 w-4" />
                Comments ({review.comments.length})
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Ask a question or note a change for the team. Comments stay on
                this review link.
              </p>
            </div>

            {review.comments.length === 0 ? (
              <p className="rounded-lg border border-dashed border-line-strong bg-surface-2 px-3 py-4 text-xs text-muted">
                No comments yet.
              </p>
            ) : (
              <ul className="space-y-2.5" data-testid="review-comments">
                {review.comments.map((comment) => (
                  <li
                    key={comment.id}
                    className="rounded-lg border border-line bg-surface-2 p-3"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-xs font-semibold text-text">
                        {comment.authorName}
                      </span>
                      <span className="text-[11px] text-muted">
                        {formatWhen(comment.createdAt)}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm text-text">
                      {comment.body}
                    </p>
                  </li>
                ))}
              </ul>
            )}

            <form onSubmit={handleCommentSubmit} className="space-y-3 border-t border-line pt-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="field-label">Your name</span>
                  <input
                    type="text"
                    value={commentName}
                    onChange={(event) => setCommentName(event.target.value)}
                    maxLength={80}
                    required
                    placeholder="Alex Rivera"
                    className="field"
                    data-testid="review-comment-name"
                  />
                </label>
              </div>
              <label className="block">
                <span className="field-label">Comment</span>
                <textarea
                  value={commentBody}
                  onChange={(event) => setCommentBody(event.target.value)}
                  maxLength={2000}
                  required
                  rows={3}
                  placeholder="What should the team change or check?"
                  className="field min-h-24 resize-y"
                  data-testid="review-comment-body"
                />
              </label>
              {commentError && (
                <p role="alert" className="text-xs text-danger">
                  {commentError}
                </p>
              )}
              <button
                type="submit"
                disabled={commentBusy}
                className="btn-primary text-xs"
                data-testid="review-comment-submit"
              >
                {commentBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                {commentBusy ? 'Posting…' : 'Post comment'}
              </button>
            </form>
          </section>

          <aside className="surface h-fit space-y-4 p-5">
            <div>
              <p className="eyebrow">Sign-off</p>
              <h2 className="mt-1 text-base font-semibold text-text">
                {approved ? 'Build approved' : 'Approve this build'}
              </h2>
            </div>

            {approved ? (
              <div
                data-testid="review-approved"
                className="space-y-2 rounded-lg border border-[#a7f3d0] bg-[#ecfdf5] p-3.5 text-xs text-[#065f46]"
              >
                <div className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="h-4 w-4" />
                  Approved by {review.approvedByName || 'client reviewer'}
                </div>
                <div>Approved on {formatWhen(review.approvedAt)}.</div>
                {review.approvalNote && (
                  <p className="whitespace-pre-wrap rounded border border-[#a7f3d0] bg-white/60 px-2.5 py-2 text-[11px]">
                    <span className="font-semibold">Note:</span>{' '}
                    {review.approvalNote}
                  </p>
                )}
                <p className="text-[11px] text-[#047857]">
                  The workspace can now publish this checkpoint after its own
                  checks pass. You can still add comments.
                </p>
              </div>
            ) : (
              <form onSubmit={handleApprove} className="space-y-3">
                <p className="text-xs text-muted">
                  Approving tells the workspace this exact checkpoint is ready
                  to publish. Publishing stays blocked until you approve.
                </p>
                <label className="block">
                  <span className="field-label">Your name</span>
                  <input
                    type="text"
                    value={reviewerName}
                    onChange={(event) => setReviewerName(event.target.value)}
                    maxLength={80}
                    required
                    placeholder="Alex Rivera"
                    className="field"
                    data-testid="review-approver-name"
                  />
                </label>
                <label className="block">
                  <span className="field-label">Approval note (optional)</span>
                  <textarea
                    value={approvalNote}
                    onChange={(event) => setApprovalNote(event.target.value)}
                    maxLength={1000}
                    rows={3}
                    placeholder="Looks good to publish."
                    className="field min-h-20 resize-y"
                    data-testid="review-approval-note"
                  />
                </label>
                {approveError && (
                  <p role="alert" className="text-xs text-danger">
                    {approveError}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={approveBusy}
                  className="btn-primary w-full text-xs"
                  data-testid="review-approve-button"
                >
                  {approveBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  {approveBusy ? 'Approving…' : 'Approve build'}
                </button>
              </form>
            )}
          </aside>
        </div>
      </div>
    </main>
  );
}
