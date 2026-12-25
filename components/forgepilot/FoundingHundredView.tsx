'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, KeyRound, RefreshCw, Search } from 'lucide-react';
import { PROJECT_TYPE_CATALOG } from '@/lib/forgepilot/config';
import type { BuildProject, ProjectType } from '@/lib/forgepilot/types';

interface FoundingIntegrationView {
  envVar: string;
  label: string;
  setupUrl: string;
}

interface FoundingAppView {
  id: string;
  number: number;
  name: string;
  category: string;
  tagline: string;
  projectType: ProjectType;
  integrations: FoundingIntegrationView[];
  claimed: boolean;
  claimedByYou: boolean;
}

interface FoundingClaimView {
  slot: number;
  appId: string;
  appName: string;
  status: 'building' | 'ready';
  projectId: string | null;
  claimedAt: string;
}

interface FoundingPayload {
  limit: number;
  claimed: number;
  remaining: number;
  eligible: boolean;
  apps: FoundingAppView[];
  claim: FoundingClaimView | null;
}

interface FoundingHundredViewProps {
  role?: string;
  projectIds: string[];
  onOpenProject: (projectId: string) => void;
  onProjectClaimed: (project: BuildProject) => void;
}

export function FoundingHundredView({
  role,
  projectIds,
  onOpenProject,
  onProjectClaimed,
}: FoundingHundredViewProps) {
  const [data, setData] = useState<FoundingPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('All');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [notice, setNotice] = useState('');

  const canClaim = role !== 'viewer' && Boolean(data?.eligible);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/founding', { cache: 'no-store' })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | (FoundingPayload & { error?: string })
          | null;
        if (!response.ok) {
          throw new Error(body?.error || `Could not load the Founding 100 catalog (HTTP ${response.status}).`);
        }
        if (!body || !Array.isArray(body.apps)) {
          throw new Error('The Founding 100 catalog returned an unexpected response.');
        }
        if (!cancelled) {
          setData(body);
          setSelectedId(null);
          setKeys({});
          setSubmitError('');
          setLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(
            error instanceof Error && error.message
              ? error.message
              : 'Could not load the Founding 100 catalog.'
          );
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const reloadCatalog = () => {
    setLoading(true);
    setLoadError('');
    setNotice('');
    setReloadToken((token) => token + 1);
  };

  const refreshCatalogInBackground = async () => {
    try {
      const response = await fetch('/api/founding', { cache: 'no-store' });
      if (!response.ok) return;
      const body = (await response.json().catch(() => null)) as FoundingPayload | null;
      if (!body || !Array.isArray(body.apps)) return;
      setData(body);
      setSelectedId(null);
      setKeys({});
      setSubmitError('');
    } catch {
      // Keep the current catalog; the next reload can try again.
    }
  };

  const categories = useMemo(() => {
    const values = new Set((data?.apps ?? []).map((app) => app.category));
    return ['All', ...Array.from(values).sort((a, b) => a.localeCompare(b))];
  }, [data]);

  const filteredApps = useMemo(() => {
    const term = query.trim().toLowerCase();
    return (data?.apps ?? []).filter((app) => {
      if (category !== 'All' && app.category !== category) return false;
      if (!term) return true;
      return (
        app.name.toLowerCase().includes(term) ||
        app.tagline.toLowerCase().includes(term) ||
        app.category.toLowerCase().includes(term) ||
        app.integrations.some(
          (integration) =>
            integration.label.toLowerCase().includes(term) ||
            integration.envVar.toLowerCase().includes(term)
        )
      );
    });
  }, [data, query, category]);

  const selectedApp =
    data && !data.claim && data.remaining > 0
      ? (data.apps.find((app) => app.id === selectedId && !app.claimed) ?? null)
      : null;
  const ownClaim = data?.claim ?? null;
  const canSubmit =
    !submitting &&
    Boolean(selectedApp) &&
    Boolean(selectedApp?.integrations.every((integration) => (keys[integration.envVar] ?? '').trim().length > 0));

  const closeClaimForm = () => {
    if (submitting) return;
    setSelectedId(null);
    setKeys({});
    setSubmitError('');
  };

  const handleClaim = async () => {
    if (!selectedApp || !canSubmit) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      const response = await fetch('/api/founding/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: selectedApp.id,
          keys: Object.fromEntries(
            selectedApp.integrations.map((integration) => [
              integration.envVar,
              keys[integration.envVar] ?? '',
            ])
          ),
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        project?: BuildProject;
        error?: string | { message?: string };
        code?: string;
        message?: string;
      } | null;
      if (!response.ok) {
        const message =
          typeof body?.error === 'string'
            ? body.error
            : body?.error?.message ||
              body?.message ||
              `Could not claim this app (HTTP ${response.status}).`;
        const error = new Error(message) as Error & { code?: string };
        error.code = typeof body?.code === 'string' ? body.code : '';
        throw error;
      }
      const project = body?.project;
      if (
        !project ||
        !Array.isArray(project.files) ||
        !Array.isArray(project.tasks) ||
        !Array.isArray(project.checks)
      ) {
        throw new Error('The build service returned an unexpected response. Try again.');
      }
      setSubmitting(false);
      onProjectClaimed(project);
    } catch (error) {
      setSubmitting(false);
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Could not claim this app. Please try again.';
      setSubmitError(message);
      const code = (error as { code?: string }).code ?? '';
      if (code === 'app_claimed' || code === 'limit_reached' || code === 'already_claimed') {
        setNotice(message);
        void refreshCatalogInBackground();
      }
    }
  };

  if (loading) {
    return (
      <div className="surface p-6 text-xs text-muted" role="status">
        Loading the Founding 100 catalog…
      </div>
    );
  }

  if (loadError || !data) {
    return (
      <div className="surface space-y-3 p-6">
        <p className="text-xs text-text">{loadError || 'Could not load the Founding 100 catalog.'}</p>
        <button
          type="button"
          onClick={reloadCatalog}
          className="inline-flex items-center gap-2 rounded-lg border border-line-strong px-3 py-2 text-xs font-medium"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Try again
        </button>
      </div>
    );
  }

  const progress = Math.min(100, Math.round((data.claimed / Math.max(1, data.limit)) * 100));

  return (
    <div className="space-y-6">
      <header className="border-b border-line pb-5">
        <p className="text-xs font-medium text-muted">Founding 100 · first 100 subscribers</p>
        <h1 className="mt-1 text-2xl font-bold tracking-tight text-text">
          One free app with any paid plan.
        </h1>
        <p className="mt-1 max-w-3xl text-xs text-muted">
          The first 100 customers to subscribe to any paid tier can claim one working app at no
          additional build charge. Choose a paid plan in Billing first; there is no free subscription
          plan. You must bring your own keys for each integration. Keys are encrypted when stored
          and are never shown again after submission.
        </p>
      </header>

      <section className="surface space-y-3 p-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-text">Founding 100 slots</h2>
            <p className="mt-1 text-xs text-muted">
              {data.remaining} of {data.limit} free app slots left. One free app per subscriber.
            </p>
          </div>
          <p className="font-mono text-xs font-semibold text-text tabular-nums">
            {data.claimed}/{data.limit} claimed
          </p>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
          <div className="h-full rounded-full bg-accent" style={{ width: `${progress}%` }} />
        </div>
        {!data.eligible && !data.claim && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
            Subscribe to any paid plan to claim one free app build. Your plan subscription is still
            charged normally; the app build itself is included at no extra charge.{' '}
            <Link href="/?tab=account" className="font-semibold underline">View paid plans</Link>.
          </p>
        )}
        {notice && (
          <p
            role="status"
            className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950"
          >
            {notice}
          </p>
        )}
        {ownClaim && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-950">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
              <div>
                <p className="font-semibold">
                  {ownClaim.status === 'ready' ? 'Your free app is ready' : 'Your free app is building'}:
                  #{String(ownClaim.slot).padStart(3, '0')} {ownClaim.appName}
                </p>
                <p className="mt-0.5 text-emerald-900/80">
                  {ownClaim.status === 'ready'
                    ? 'It is saved in your workspace with your own encrypted integration keys.'
                    : 'ForgePilot is building it now. Refresh this status in a moment.'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {ownClaim.status === 'ready' && ownClaim.projectId && projectIds.includes(ownClaim.projectId) && (
                <button
                  type="button"
                  onClick={() => onOpenProject(ownClaim.projectId!)}
                  className="rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white"
                >
                  Open app in workspace
                </button>
              )}
              {ownClaim.status === 'building' && (
                <button
                  type="button"
                  onClick={reloadCatalog}
                  className="inline-flex items-center gap-2 rounded-lg border border-emerald-700/30 px-3 py-2 text-xs font-medium"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh status
                </button>
              )}
            </div>
          </div>
        )}
        {!canClaim && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
            This account has read-only access. Ask a workspace owner or admin to claim a Founding 100 app.
          </p>
        )}
      </section>

      <section className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <label className="relative block w-full sm:max-w-sm">
            <span className="sr-only">Search Founding 100 apps</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search apps, categories, or key names"
              className="w-full rounded-lg border border-line bg-surface py-2 pl-9 pr-3 text-xs text-text"
            />
          </label>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label htmlFor="founding-category" className="font-medium text-muted">
              Category
            </label>
            <select
              id="founding-category"
              value={category}
              onChange={(event) => setCategory(event.target.value)}
              className="rounded-lg border border-line bg-surface px-2.5 py-2 text-xs text-text"
            >
              {categories.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
            <span className="text-[11px] text-muted">
              {filteredApps.length} of {data.apps.length} apps
            </span>
          </div>
        </div>

        {filteredApps.length === 0 ? (
          <div className="surface p-6 text-xs text-muted">
            No apps match this search. Try a different name or category.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {filteredApps.map((app) => {
              const selected = selectedApp?.id === app.id;
              const unavailable =
                !canClaim || Boolean(ownClaim) || app.claimed || data.remaining === 0;
              const buttonLabel = app.claimed
                ? app.claimedByYou
                  ? 'Yours'
                  : 'Claimed'
                : ownClaim
                  ? 'You already claimed an app'
                  : data.remaining === 0
                    ? 'All 100 claimed'
                    : !canClaim
                      ? 'Read-only account'
                      : selected
                        ? 'Close'
                        : 'Claim free app';

              return (
                <article
                  key={app.id}
                  className={`surface flex flex-col gap-3 p-5 ${
                    selected ? 'ring-2 ring-accent/40' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-mono text-[10px] text-muted">
                      #{String(app.number).padStart(3, '0')}
                    </span>
                    <span className="rounded-full border border-line px-2 py-0.5 text-[10px] font-medium text-muted">
                      {app.category}
                    </span>
                  </div>

                  <div>
                    <h2 className="text-sm font-semibold text-text">{app.name}</h2>
                    <p className="mt-1 text-xs text-muted">{app.tagline}</p>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {app.integrations.map((integration) => (
                      <span
                        key={integration.envVar}
                        title={`Bring your own ${integration.label} key`}
                        className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted"
                      >
                        {integration.envVar}
                      </span>
                    ))}
                  </div>

                  <p className="text-[11px] text-muted">
                    {PROJECT_TYPE_CATALOG[app.projectType]?.label ?? app.projectType} · BYOK
                    integrations
                  </p>

                  <button
                    type="button"
                    disabled={unavailable && !selected}
                    onClick={() => {
                      if (selected) {
                        closeClaimForm();
                        return;
                      }
                      setNotice('');
                      setSelectedId(app.id);
                      setKeys({});
                      setSubmitError('');
                    }}
                    className="mt-auto w-full rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-text transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {buttonLabel}
                  </button>

                  {selected && selectedApp && (
                    <form
                      className="space-y-3 border-t border-line pt-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleClaim();
                      }}
                    >
                      <div className="flex items-start gap-2">
                        <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
                        <p className="text-xs font-medium text-text">
                          Bring your own keys for {selectedApp.name}
                        </p>
                      </div>
                      <p className="text-[11px] text-muted">
                        You need your own account with each service. Keys are encrypted before
                        storage and are not returned to the browser.
                      </p>

                      {selectedApp.integrations.map((integration) => (
                        <label
                          key={integration.envVar}
                          className="block text-xs font-medium text-text"
                        >
                          {integration.label} key{' '}
                          <code className="font-mono text-[10px] font-normal text-muted">
                            {integration.envVar}
                          </code>{' '}
                          <a
                            href={integration.setupUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[10px] font-normal text-accent underline"
                          >
                            Get key
                          </a>
                          <input
                            type="password"
                            required
                            autoComplete="off"
                            spellCheck={false}
                            disabled={submitting}
                            value={keys[integration.envVar] ?? ''}
                            onChange={(event) =>
                              setKeys((current) => ({
                                ...current,
                                [integration.envVar]: event.target.value,
                              }))
                            }
                            placeholder={`Paste your ${integration.label} key`}
                            className="mt-1 block w-full rounded-lg border border-line bg-surface px-2.5 py-2 text-xs text-text"
                          />
                        </label>
                      ))}

                      {submitError && (
                        <p role="alert" className="text-xs text-danger">
                          {submitError}
                        </p>
                      )}

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="submit"
                          disabled={!canSubmit}
                          className="rounded-lg bg-ink px-3 py-2 text-xs font-medium text-white disabled:opacity-50"
                        >
                          {submitting ? 'Building your app with ForgePilot…' : 'Build my free app'}
                        </button>
                        <button
                          type="button"
                          onClick={closeClaimForm}
                          disabled={submitting}
                          className="rounded-lg border border-line-strong px-3 py-2 text-xs font-medium disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                      {submitting && (
                        <p className="text-[11px] text-muted" role="status">
                          ForgePilot is building and checking your app with its own workspace,
                          records and integration key checks. Keep this page open.
                        </p>
                      )}
                    </form>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
