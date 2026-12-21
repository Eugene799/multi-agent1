'use client';

import React, { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Check,
  Copy,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import type { AuthUser } from './AuthScreen';

type Role = 'owner' | 'admin' | 'member' | 'viewer';

function readError(body: unknown, status: number): string {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'string' && error ? error : `The server responded with HTTP ${status}.`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function Notice({ tone, text }: { tone: 'ok' | 'error'; text: string }) {
  return (
    <p
      role={tone === 'error' ? 'alert' : 'status'}
      className={
        tone === 'error'
          ? 'rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800'
          : 'rounded-control border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900'
      }
    >
      {text}
    </p>
  );
}

interface TwoFactorStatus {
  enabled: boolean;
  recoveryCodesRemaining: number;
}

interface TwoFactorSetup {
  secret: string;
  otpauthUri: string;
  account: string;
}

/**
 * Account security: turn two-step sign-in on or off with an authenticator app.
 * Recovery codes are shown once, right after setup.
 */
export function AccountSecurityPanel() {
  const [status, setStatus] = useState<TwoFactorStatus | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<'codes' | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/account/two-factor', { cache: 'no-store' })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | (TwoFactorStatus & { error?: string })
          | null;
        if (cancelled) return;
        if (!res.ok || !data) {
          setLoadState('error');
          return;
        }
        setStatus({
          enabled: Boolean(data.enabled),
          recoveryCodesRemaining: Number(data.recoveryCodesRemaining ?? 0),
        });
        setLoadState('ready');
      })
      .catch(() => {
        if (!cancelled) setLoadState('error');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const startSetup = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/account/two-factor/setup', { method: 'POST' });
      const data = (await response.json().catch(() => null)) as
        | (TwoFactorSetup & { error?: string })
        | null;
      if (!response.ok || !data?.secret) {
        setError(readError(data, response.status));
        return;
      }
      setSetup({ secret: data.secret, otpauthUri: data.otpauthUri, account: data.account });
      setCode('');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const enable = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/account/two-factor/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; recoveryCodes?: string[]; message?: string; error?: string }
        | null;
      if (!response.ok || !data?.recoveryCodes) {
        setError(readError(data, response.status));
        return;
      }
      setRecoveryCodes(data.recoveryCodes);
      setStatus({ enabled: true, recoveryCodesRemaining: data.recoveryCodes.length });
      setSetup(null);
      setCode('');
      setNotice(data.message || 'Two-step sign-in is on.');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const disable = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/account/two-factor/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string; error?: string }
        | null;
      if (!response.ok) {
        setError(readError(data, response.status));
        return;
      }
      setStatus({ enabled: false, recoveryCodesRemaining: 0 });
      setRecoveryCodes(null);
      setConfirmDisable(false);
      setPassword('');
      setNotice(data?.message || 'Two-step sign-in is off for this account.');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const copyCodes = async () => {
    if (!recoveryCodes) return;
    if (await copyToClipboard(recoveryCodes.join('\n'))) {
      setCopied('codes');
      setError(null);
      window.setTimeout(() => setCopied(null), 2000);
    } else {
      setError('Could not copy. Select the codes and copy them yourself.');
    }
  };

  const enabled = Boolean(status?.enabled);

  return (
    <section aria-labelledby="account-security-heading" className="surface p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
        <div>
          <h2 id="account-security-heading" className="text-base font-semibold text-text">
            Two-step sign-in
          </h2>
          <p className="text-xs text-muted mt-0.5 max-w-2xl">
            Ask for a 6-digit code from your authenticator app after your password when you sign in.
            Recovery codes let you sign in if you lose the app.
          </p>
        </div>
        {loadState === 'ready' && (
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide ${
              enabled
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-line bg-surface-2 text-muted'
            }`}
          >
            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
            {enabled ? 'On' : 'Off'}
          </span>
        )}
      </div>

      {loadState === 'loading' && <p className="text-xs text-muted">Loading two-step sign-in…</p>}
      {loadState === 'error' && (
        <p className="text-xs text-text">
          Could not load two-step sign-in settings. Reload the page to retry.
        </p>
      )}

      {error && <Notice tone="error" text={error} />}
      {notice && !error && <Notice tone="ok" text={notice} />}

      {recoveryCodes && (
        <div className="rounded-card border border-amber-300 bg-amber-50 p-3.5 space-y-2.5 text-xs text-amber-950">
          <p className="font-semibold">Save these recovery codes now</p>
          <p>
            Each code signs you in once if you lose your authenticator app. They are shown only
            this once.
          </p>
          <ul className="grid grid-cols-2 gap-1 font-mono text-[13px] sm:grid-cols-5">
            {recoveryCodes.map((recoveryCode) => (
              <li key={recoveryCode}>{recoveryCode}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={copyCodes}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2"
            >
              {copied === 'codes' ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {copied === 'codes' ? 'Copied' : 'Copy codes'}
            </button>
            <button
              type="button"
              onClick={() => setRecoveryCodes(null)}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2"
            >
              I saved these codes
            </button>
          </div>
        </div>
      )}

      {loadState === 'ready' && status && !enabled && !setup && (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-muted">
            Two-step sign-in is off. Turn it on to protect this account with an authenticator app
            such as Google Authenticator, 1Password or Authy.
          </p>
          <button
            type="button"
            onClick={startSetup}
            disabled={busy}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-semibold text-text hover:bg-surface-2 disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            Set up two-step sign-in
          </button>
        </div>
      )}

      {setup && (
        <form onSubmit={enable} className="space-y-3 rounded-card border border-line bg-surface-2 p-3.5 text-xs">
          <p className="font-semibold text-text">Add this key to your authenticator app</p>
          <ol className="list-decimal space-y-1 pl-4 text-muted">
            <li>Open your authenticator app and choose to add an account with a setup key.</li>
            <li>Paste the key below for {setup.account}. Keep the time-based option on.</li>
            <li>Enter the 6-digit code the app shows to finish.</li>
          </ol>
          <div>
            <span className="mb-1 block font-semibold text-text">Setup key</span>
            <code
              data-testid="two-factor-setup-secret"
              className="block select-all break-all rounded-control border border-line bg-surface px-3 py-2 font-mono text-sm tracking-wider text-text"
            >
              {setup.secret}
            </code>
          </div>
          <a
            href={setup.otpauthUri}
            className="inline-block text-xs font-medium text-muted underline hover:text-text"
          >
            Open in your authenticator app
          </a>
          <div>
            <label htmlFor="two-factor-enable-code" className="mb-1 block font-semibold text-text">
              6-digit code
            </label>
            <input
              id="two-factor-enable-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              value={code}
              onChange={(event) => setCode(event.target.value)}
              className="field w-full font-mono"
              placeholder="123456"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={busy}
              className="btn-primary !min-h-9 text-xs"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Turn on two-step sign-in
            </button>
            <button
              type="button"
              onClick={() => {
                setSetup(null);
                setCode('');
                setError(null);
              }}
              disabled={busy}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {loadState === 'ready' && status && enabled && (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-muted">
            Two-step sign-in is on. Recovery codes left:{' '}
            <span className="font-medium text-text">
              {status.recoveryCodesRemaining} of 10
            </span>
            .
            {status.recoveryCodesRemaining === 0
              ? ' All recovery codes are used. Turn two-step sign-in off and on again to get new codes.'
              : ''}
          </p>
          {!confirmDisable ? (
            <button
              type="button"
              onClick={() => {
                setConfirmDisable(true);
                setPassword('');
                setError(null);
                setNotice(null);
              }}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2"
            >
              Turn off two-step sign-in
            </button>
          ) : (
            <form onSubmit={disable} className="space-y-2.5 rounded-card border border-line bg-surface-2 p-3.5">
              <p className="text-xs text-text">
                Enter your password to turn off two-step sign-in for this account.
              </p>
              <div>
                <label htmlFor="two-factor-disable-password" className="mb-1 block text-xs font-semibold text-text">
                  Password
                </label>
                <input
                  id="two-factor-disable-password"
                  type="password"
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="field w-full"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-red-300 bg-red-50 px-3 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  Turn off two-step sign-in
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDisable(false);
                    setPassword('');
                  }}
                  disabled={busy}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-60"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}

interface TeamMemberRow {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  isYou: boolean;
}

interface TeamInviteRow {
  id: string;
  email: string;
  role: Role;
  expiresAt: number;
  createdAt: string;
  invitedByEmail: string | null;
  invitedByName: string | null;
}

interface UserWorkspaceRow {
  id: string;
  name: string;
  role: Role;
}

interface TeamPayload {
  workspace: { id: string; name: string };
  role: Role;
  canManage: boolean;
  members: TeamMemberRow[];
  invites: TeamInviteRow[];
  workspaces: UserWorkspaceRow[];
}

const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
  viewer: 'Viewer',
};

const ROLE_OPTIONS: Array<{ value: 'admin' | 'member' | 'viewer'; label: string; help: string }> = [
  { value: 'member', label: 'Member', help: 'Can build and change the workspace.' },
  { value: 'admin', label: 'Admin', help: 'Can invite people and manage the workspace.' },
  { value: 'viewer', label: 'Viewer', help: 'Can read the workspace but cannot change it.' },
];

function formatDay(value: number | string): string {
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(time)) return '';
  return new Date(time).toISOString().slice(0, 10);
}

export interface TeamPanelProps {
  account?: {
    email: string;
    workspaceName: string;
    role?: Role;
    workspaceId?: string;
  };
  onUserChanged?: (user: AuthUser) => void;
}

/**
 * Workspace team: members, pending invites, a copyable invite link, and a
 * switcher when the account belongs to more than one workspace.
 */
export function TeamPanel({ account, onUserChanged }: TeamPanelProps) {
  const [team, setTeam] = useState<TeamPayload | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'member' | 'viewer'>('member');
  const [busy, setBusy] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [switchingId, setSwitchingId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [createdInvite, setCreatedInvite] = useState<{
    url: string;
    email: string;
    mailOutcome: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const workspaceKey = account?.workspaceId ?? account?.workspaceName ?? '';

  useEffect(() => {
    let cancelled = false;
    fetch('/api/team', { cache: 'no-store' })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | (TeamPayload & { error?: string })
          | null;
        if (cancelled) return;
        if (!res.ok || !data?.workspace) {
          setLoadState('error');
          return;
        }
        setTeam(data);
        setLoadState('ready');
      })
      .catch(() => {
        if (!cancelled) setLoadState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceKey, reloadKey]);

  const createInvite = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setCopied(false);
    try {
      const response = await fetch('/api/team/invites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
      });
      const data = (await response.json().catch(() => null)) as
        | {
            invite?: { id: string; email: string; role: Role; expiresAt: number };
            inviteUrl?: string;
            mail?: { outcome?: string };
            message?: string;
            error?: string;
          }
        | null;
      if (!response.ok || !data?.invite || !data.inviteUrl) {
        setError(readError(data, response.status));
        return;
      }
      setCreatedInvite({
        url: data.inviteUrl,
        email: data.invite.email,
        mailOutcome: data.mail?.outcome ?? 'failed',
      });
      setNotice(data.message || `Invite created for ${data.invite.email}.`);
      setInviteEmail('');
      setInviteRole('member');
      setReloadKey((key) => key + 1);
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const revokeInvite = async (invite: TeamInviteRow) => {
    if (revokingId) return;
    setRevokingId(invite.id);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/team/invites/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: invite.id }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string; error?: string }
        | null;
      if (!response.ok) {
        setError(readError(data, response.status));
        return;
      }
      if (createdInvite?.email === invite.email) setCreatedInvite(null);
      setNotice(data?.message || `Invite for ${invite.email} revoked.`);
      setReloadKey((key) => key + 1);
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setRevokingId('');
    }
  };

  const switchWorkspace = async (workspace: UserWorkspaceRow) => {
    if (switchingId) return;
    setSwitchingId(workspace.id);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/team/workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspace.id }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; user?: AuthUser; error?: string }
        | null;
      if (!response.ok || !data?.user) {
        setError(readError(data, response.status));
        return;
      }
      if (onUserChanged) {
        onUserChanged(data.user);
      } else {
        window.location.reload();
      }
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setSwitchingId('');
    }
  };

  const copyInvite = async () => {
    if (!createdInvite) return;
    if (await copyToClipboard(createdInvite.url)) {
      setCopied(true);
      setError(null);
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      setError('Could not copy. Select the link and copy it yourself.');
    }
  };

  const roleHelp = ROLE_OPTIONS.find((option) => option.value === inviteRole)?.help ?? '';

  return (
    <section aria-labelledby="team-heading" className="surface p-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
        <div>
          <h2 id="team-heading" className="text-base font-semibold text-text">
            Team
          </h2>
          <p className="text-xs text-muted mt-0.5 max-w-2xl">
            Use this workspace on your own, or invite people when you want to work together.
            Pending invites expire after 7 days.
          </p>
        </div>
        {account && (
          <div className="text-xs text-muted shrink-0">
            <span className="text-text">{account.workspaceName}</span>
            {account.role ? ` · ${ROLE_LABEL[account.role]}` : ''}
          </div>
        )}
      </div>

      {error && <Notice tone="error" text={error} />}
      {notice && !error && <Notice tone="ok" text={notice} />}

      {loadState === 'loading' && !team && <p className="text-xs text-muted">Loading team…</p>}
      {loadState === 'error' && (
        <p className="text-xs text-text">Could not load the team. Reload the page to retry.</p>
      )}

      {team && team.workspaces.length > 1 && (
        <div className="rounded-card border border-line bg-surface-2 p-3.5 space-y-2">
          <p className="text-xs font-semibold text-text">Your workspaces</p>
          <ul className="space-y-1.5">
            {team.workspaces.map((workspace) => {
              const current = workspace.id === team.workspace.id;
              return (
                <li
                  key={workspace.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="text-text">
                    {workspace.name}{' '}
                    <span className="text-muted">· {ROLE_LABEL[workspace.role]}</span>
                    {current ? <span className="ml-2 text-[10px] font-semibold uppercase text-muted">Current</span> : null}
                  </span>
                  {!current && (
                    <button
                      type="button"
                      onClick={() => switchWorkspace(workspace)}
                      disabled={Boolean(switchingId)}
                      className="inline-flex min-h-8 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-2.5 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-60"
                    >
                      {switchingId === workspace.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      Switch
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {team && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
            Members ({team.members.length})
          </h3>
          <ul className="divide-y divide-slate-100 text-xs">
            {team.members.map((member) => (
              <li
                key={member.userId}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="text-text">
                  {member.email}
                  {member.name ? <span className="text-muted"> · {member.name}</span> : null}
                  {member.isYou ? <span className="ml-2 text-[10px] font-semibold uppercase text-muted">You</span> : null}
                </span>
                <span className="rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">
                  {ROLE_LABEL[member.role] ?? member.role}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {team?.canManage && (
        <div className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
            Pending invites ({team.invites.length})
          </h3>
          {team.invites.length === 0 ? (
            <p className="text-xs text-muted">No pending invites.</p>
          ) : (
            <ul className="divide-y divide-slate-100 text-xs">
              {team.invites.map((invite) => (
                <li
                  key={invite.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <span className="text-text">
                    {invite.email}
                    <span className="text-muted">
                      {' '}
                      · {ROLE_LABEL[invite.role] ?? invite.role} · expires {formatDay(invite.expiresAt)}
                      {invite.invitedByEmail ? ` · invited by ${invite.invitedByEmail}` : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => revokeInvite(invite)}
                    disabled={Boolean(revokingId)}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-2.5 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-60"
                  >
                    {revokingId === invite.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}

          <form
            onSubmit={createInvite}
            className="space-y-2.5 rounded-card border border-line bg-surface-2 p-3.5"
          >
            <p className="text-xs font-semibold text-text">Invite someone</p>
            <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_160px_auto] sm:items-end">
              <div>
                <label htmlFor="team-invite-email" className="mb-1 block text-xs font-semibold text-text">
                  Email
                </label>
                <input
                  id="team-invite-email"
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(event) => setInviteEmail(event.target.value)}
                  autoComplete="off"
                  className="field w-full"
                  placeholder="name@example.com"
                />
              </div>
              <div>
                <label htmlFor="team-invite-role" className="mb-1 block text-xs font-semibold text-text">
                  Role
                </label>
                <select
                  id="team-invite-role"
                  value={inviteRole}
                  onChange={(event) =>
                    setInviteRole(event.target.value as 'admin' | 'member' | 'viewer')
                  }
                  className="field w-full"
                >
                  {ROLE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="submit"
                disabled={busy || !inviteEmail.trim()}
                className="btn-primary !min-h-9 justify-center text-xs"
              >
                {busy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Send invite
              </button>
            </div>
            <p className="text-xs text-muted">
              {ROLE_OPTIONS.find((option) => option.value === inviteRole)?.label}: {roleHelp}
            </p>
          </form>

          {createdInvite && (
            <div className="rounded-card border border-line border-l-4 border-l-amber-500 bg-surface p-3.5 space-y-2 text-xs">
              <p className="font-semibold text-text">
                Invite link for {createdInvite.email}
              </p>
              <p className="text-muted">
                {createdInvite.mailOutcome === 'sent'
                  ? 'The email was sent. You can also share this link directly.'
                  : 'Share this link with the person you invited. It works once and expires after 7 days.'}
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  readOnly
                  value={createdInvite.url}
                  aria-label="Invite link"
                  onFocus={(event) => event.currentTarget.select()}
                  className="field min-w-0 flex-1 font-mono text-[11px]"
                />
                <button
                  type="button"
                  onClick={copyInvite}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copied ? 'Copied' : 'Copy link'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {team && !team.canManage && (
        <p className="text-xs leading-relaxed text-muted flex items-start gap-1.5">
          <Users className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Only the workspace owner or an admin can invite people.
        </p>
      )}

      {team && loadState === 'ready' && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setReloadKey((key) => key + 1)}
            className="inline-flex min-h-8 items-center gap-1.5 text-xs font-medium text-muted hover:text-text"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh team
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * Self-serve account deletion. Password and a typed DELETE are required.
 * Deletion cancels owned Stripe billing and removes or anonymizes data on
 * the server before the browser returns to the sign-in screen.
 */
export function AccountDeletionPanel({
  account,
}: {
  account?: {
    email: string;
    workspaceName: string;
    role?: Role;
    workspaceId?: string;
  };
}) {
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canDelete = !busy && password.length > 0 && confirmText.trim() === 'DELETE';

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, confirm: confirmText.trim() }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; message?: string; error?: string; code?: string }
        | null;
      if (!response.ok) {
        if (response.status === 401 && data?.code === 'unauthenticated') {
          window.location.assign('/');
          return;
        }
        setError(readError(data, response.status));
        return;
      }
      try {
        window.localStorage.removeItem('forgepilot:pending-save');
      } catch {
        // Storage may be disabled; deletion already succeeded on the server.
      }
      window.location.assign('/?account_deleted=1');
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="account-deletion-heading"
      className="surface p-6 space-y-4 border-red-200"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
        <div>
          <h2 id="account-deletion-heading" className="text-base font-semibold text-text">
            Delete account
          </h2>
          <p className="text-xs text-muted mt-0.5 max-w-2xl">
            Permanently delete {account?.email ? account.email : 'your account'} and personal data.
            You must confirm with your password.
          </p>
        </div>
      </div>

      {error && <Notice tone="error" text={error} />}

      {!confirming ? (
        <div className="space-y-3">
          <ul className="list-disc space-y-1.5 pl-5 text-xs leading-relaxed text-muted">
            <li>
              Workspaces where you are the only member are deleted with their projects, agents,
              settings, checkpoints and credits. Other workspaces stay with their members.
            </li>
            <li>
              If you solely own a workspace that has other members, ownership passes to another
              member and any active paid plan on that workspace is canceled now.
            </li>
            <li>
              Published preview Workers for workspaces that are deleted are removed when
              Cloudflare can be reached. Code pushed to GitHub, exported copies, and previews on
              workspaces that stay with other members are not removed automatically.
            </li>
            <li>
              Read the{' '}
              <a href="/privacy" className="underline hover:text-text">
                Privacy Policy
              </a>{' '}
              and{' '}
              <a href="/refunds" className="underline hover:text-text">
                Refund and Cancellation Policy
              </a>{' '}
              for what is removed, canceled or kept.
            </li>
          </ul>
          <button
            type="button"
            onClick={() => {
              setConfirming(true);
              setPassword('');
              setConfirmText('');
              setError(null);
            }}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-red-300 bg-red-50 px-3 text-xs font-semibold text-red-700 hover:bg-red-100"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Delete account
          </button>
        </div>
      ) : (
        <form
          onSubmit={submit}
          className="space-y-3 rounded-card border border-red-200 bg-red-50/50 p-3.5"
        >
          <p className="text-xs leading-relaxed text-text">
            This cannot be undone. Enter your password and type{' '}
            <span className="font-mono font-semibold">DELETE</span> to confirm.
          </p>
          <div>
            <label
              htmlFor="account-delete-password"
              className="mb-1 block text-xs font-semibold text-text"
            >
              Password
            </label>
            <input
              id="account-delete-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="field w-full"
            />
          </div>
          <div>
            <label
              htmlFor="account-delete-confirm"
              className="mb-1 block text-xs font-semibold text-text"
            >
              Type DELETE to confirm
            </label>
            <input
              id="account-delete-confirm"
              type="text"
              required
              autoComplete="off"
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              className="field w-full font-mono"
              placeholder="DELETE"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={!canDelete}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-red-300 bg-red-600 px-3 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              Delete my account
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
                setPassword('');
                setConfirmText('');
                setError(null);
              }}
              disabled={busy}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
