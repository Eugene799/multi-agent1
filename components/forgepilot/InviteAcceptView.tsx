'use client';

import React, { useEffect, useState } from 'react';
import { ArrowRight, Loader2, LogOut, ShieldCheck } from 'lucide-react';
import type { AuthUser } from './AuthScreen';

interface InvitePreview {
  email: string;
  role: string;
  workspaceName: string;
  expiresAt: number;
}

export interface InviteAcceptViewProps {
  token: string;
  user: AuthUser;
  onAccepted: (user: AuthUser) => void;
  onDismiss: () => void;
  onSignOut: () => void | Promise<void>;
}

const ROLE_HELP: Record<string, string> = {
  admin: 'Admins can invite people and manage workspace settings.',
  member: 'Members can start builds and change workspace content.',
  viewer: 'Viewers can read the workspace but cannot change it.',
};

/**
 * Shown after sign-in when the URL carries an invite link. The signed-in
 * account must use the invited email address before the invite is consumed.
 */
export function InviteAcceptView({
  token,
  user,
  onAccepted,
  onDismiss,
  onSignOut,
}: InviteAcceptViewProps) {
  const [loading, setLoading] = useState(true);
  const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/team/invites/lookup?token=${encodeURIComponent(token)}`, { cache: 'no-store' })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | { invite?: InvitePreview; error?: string }
          | null;
        if (cancelled) return;
        if (!res.ok || !data?.invite) {
          setLoadError(
            data?.error ||
              'This invite link is invalid or has expired. Ask the workspace owner for a new invite.'
          );
          return;
        }
        setInvite(data.invite);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError('Could not check the invite link. Check your connection and try again.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const emailMatches = Boolean(
    invite && invite.email.trim().toLowerCase() === user.email.trim().toLowerCase()
  );

  const accept = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const response = await fetch('/api/team/invites/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = (await response.json().catch(() => null)) as
        | { user?: AuthUser; error?: string }
        | null;
      if (!response.ok || !data?.user) {
        setActionError(data?.error || `The server responded with HTTP ${response.status}.`);
        return;
      }
      onAccepted(data.user);
    } catch {
      setActionError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-control bg-ink text-white">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <p className="font-display text-lg font-semibold tracking-tight text-text">ForgePilot</p>
            <p className="text-xs text-muted">Team invite</p>
          </div>
        </div>

        <div className="surface p-6">
          {loading && (
            <div className="flex items-center gap-2 text-sm text-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Checking your invite…
            </div>
          )}

          {!loading && loadError && (
            <div className="space-y-4">
              <h1 className="font-display text-lg font-semibold text-text">Invite unavailable</h1>
              <p role="alert" className="rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                {loadError}
              </p>
              <button type="button" onClick={onDismiss} className="btn-primary w-full justify-center">
                Go to your workspace
              </button>
            </div>
          )}

          {!loading && invite && !emailMatches && (
            <div className="space-y-4">
              <h1 className="font-display text-lg font-semibold text-text">
                This invite is for another email
              </h1>
              <p className="text-xs leading-relaxed text-muted">
                The invite to join <span className="font-medium text-text">{invite.workspaceName}</span>{' '}
                was sent to <span className="font-medium text-text">{invite.email}</span>. You are
                signed in as <span className="font-medium text-text">{user.email}</span>.
              </p>
              <p className="text-xs leading-relaxed text-muted">
                Sign out, then sign in or create an account with {invite.email}. Your invite link
                stays open in this browser.
              </p>
              <button
                type="button"
                onClick={() => {
                  void onSignOut();
                }}
                className="btn-primary w-full justify-center"
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                Sign out
              </button>
              <button
                type="button"
                onClick={onDismiss}
                className="w-full text-center text-xs font-medium text-muted underline hover:text-text"
              >
                Go to my workspace instead
              </button>
            </div>
          )}

          {!loading && invite && emailMatches && (
            <div className="space-y-4">
              <div>
                <h1 className="font-display text-lg font-semibold text-text">
                  Join {invite.workspaceName}
                </h1>
                <p className="mt-1 text-xs leading-relaxed text-muted">
                  <span className="font-medium text-text">{invite.email}</span> was invited to join
                  this workspace as <span className="font-medium text-text">{invite.role}</span>.{' '}
                  {ROLE_HELP[invite.role] ?? ''}
                </p>
              </div>
              <p className="rounded-control border border-line bg-surface-2 px-3 py-2 text-xs leading-relaxed text-muted">
                After you join, the workspace opens on this account. You can switch between this
                workspace and any workspace you own from the Account page.
              </p>
              {actionError && (
                <p role="alert" className="rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                  {actionError}
                </p>
              )}
              <button
                type="button"
                onClick={accept}
                disabled={busy}
                className="btn-primary w-full justify-center"
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                )}
                {busy ? 'Joining…' : `Join ${invite.workspaceName}`}
              </button>
              <button
                type="button"
                onClick={onDismiss}
                disabled={busy}
                className="w-full text-center text-xs font-medium text-muted underline hover:text-text"
              >
                Not now
              </button>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
