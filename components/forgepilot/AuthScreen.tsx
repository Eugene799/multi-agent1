'use client';

import React, { useState } from 'react';
import { ArrowRight, Loader2, Lock, Mail, ShieldCheck, User } from 'lucide-react';

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  workspaceId: string;
  workspaceName: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
}

type Mode = 'signin' | 'signup';

export function AuthScreen({ onSignedIn }: { onSignedIn: (user: AuthUser) => void }) {
  const [mode, setMode] = useState<Mode>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);

    try {
      const response = await fetch(mode === 'signin' ? '/api/auth/login' : '/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, name: name || undefined }),
      });
      const data = (await response.json().catch(() => null)) as
        | { user?: AuthUser; error?: string }
        | null;

      if (!response.ok || !data?.user) {
        setError(data?.error || `The server responded with HTTP ${response.status}.`);
        return;
      }
      onSignedIn(data.user);
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (next: Mode) => {
    setMode(next);
    setError(null);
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
            <p className="text-xs text-muted">Your team&apos;s AI software factory</p>
          </div>
        </div>

        <div className="surface p-6">
          <div className="mb-5 flex rounded-control border border-line bg-surface-2 p-1">
            <button
              type="button"
              onClick={() => switchMode('signin')}
              aria-pressed={mode === 'signin'}
              className={`flex-1 rounded-[6px] px-3 py-2 text-sm font-medium transition-colors ${
                mode === 'signin' ? 'bg-surface text-text shadow-sm' : 'text-muted hover:text-text'
              }`}
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={() => switchMode('signup')}
              aria-pressed={mode === 'signup'}
              className={`flex-1 rounded-[6px] px-3 py-2 text-sm font-medium transition-colors ${
                mode === 'signup' ? 'bg-surface text-text shadow-sm' : 'text-muted hover:text-text'
              }`}
            >
              Create account
            </button>
          </div>

          <form onSubmit={submit} className="space-y-4">
            {mode === 'signup' && (
              <div>
                <label htmlFor="auth-name" className="mb-1 block text-xs font-semibold text-text">
                  Name <span className="font-normal text-muted">(optional)</span>
                </label>
                <div className="relative">
                  <User
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                    aria-hidden="true"
                  />
                  <input
                    id="auth-name"
                    type="text"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    autoComplete="name"
                    className="field w-full pl-9"
                    placeholder="Ada Lovelace"
                  />
                </div>
              </div>
            )}

            <div>
              <label htmlFor="auth-email" className="mb-1 block text-xs font-semibold text-text">
                Work email
              </label>
              <div className="relative">
                <Mail
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                  aria-hidden="true"
                />
                <input
                  id="auth-email"
                  type="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoComplete="email"
                  className="field w-full pl-9"
                  placeholder="you@team.dev"
                />
              </div>
            </div>

            <div>
              <label htmlFor="auth-password" className="mb-1 block text-xs font-semibold text-text">
                Password
              </label>
              <div className="relative">
                <Lock
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                  aria-hidden="true"
                />
                <input
                  id="auth-password"
                  type="password"
                  required
                  minLength={mode === 'signup' ? 8 : undefined}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  className="field w-full pl-9"
                  placeholder={mode === 'signup' ? 'At least 8 characters' : 'Your password'}
                />
              </div>
            </div>

            {error && (
              <p role="alert" className="rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                {error}
              </p>
            )}

            <button type="submit" disabled={busy} className="btn-primary w-full justify-center">
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              )}
              {busy
                ? 'Working…'
                : mode === 'signin'
                  ? 'Sign in to workspace'
                  : 'Create workspace'}
            </button>
          </form>

          <p className="mt-4 text-xs leading-relaxed text-muted">
            {mode === 'signup'
              ? 'Creating an account is free and does not start a subscription. ForgePilot has no free subscription plan; paid plans and checkout are not available yet. Each account gets its own private workspace.'
              : 'Sessions stay signed in for 30 days on this device.'}
          </p>
        </div>
      </div>
    </main>
  );
}
