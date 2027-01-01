'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  CreditCard,
  Database,
  Globe,
  Layers,
  Plug,
  RefreshCw,
  Rocket,
  Server,
  ShieldCheck,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import type { AdminFoundingClaim, AdminOverview } from '@/lib/forgepilot/admin-overview';
import type {
  BillingHealthCheckResult,
  BillingHealthSnapshot,
} from '@/lib/forgepilot/billing-health';

function money(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function number(value: number): string {
  return new Intl.NumberFormat('en-US').format(value);
}

function when(value: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value || '—';
  return new Date(time).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function statusTone(status: string): string {
  const value = status.toLowerCase();
  if (value === 'deployed' || value === 'completed' || value === 'active' || value === 'verified') {
    return 'bg-emerald-50 text-emerald-800 border-emerald-200';
  }
  if (value === 'failed' || value === 'cancelled' || value === 'blocked-missing-credentials') {
    return 'bg-red-50 text-red-800 border-red-200';
  }
  return 'bg-amber-50 text-amber-900 border-amber-200';
}

function KpiCard({
  label,
  value,
  hint,
  icon: Icon,
}: {
  label: string;
  value: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
}) {
  return (
    <div className="surface p-4">
      <div className="flex items-start justify-between gap-2">
        <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">{label}</p>
        <Icon className="h-4 w-4 shrink-0 text-muted" />
      </div>
      <p className="mt-2 font-display text-2xl font-semibold tracking-tight text-text tabular-nums">
        {value}
      </p>
      <p className="mt-1 text-[11px] leading-relaxed text-muted">{hint}</p>
    </div>
  );
}

function ConfigRow({ label, ok, detail }: { label: string; ok: boolean; detail?: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line py-2 text-xs last:border-b-0">
      <div className="min-w-0">
        <p className="font-medium text-text">{label}</p>
        {detail && <p className="mt-0.5 text-[11px] text-muted">{detail}</p>}
      </div>
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
          ok
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
            : 'border-amber-200 bg-amber-50 text-amber-900'
        }`}
      >
        {ok ? <CheckCircle2 className="h-3 w-3" /> : <AlertCircle className="h-3 w-3" />}
        {ok ? 'Ready' : 'Missing'}
      </span>
    </div>
  );
}

type BillingHealthPayload = {
  result: BillingHealthCheckResult | null;
  health: BillingHealthSnapshot;
};

function billingHealthTone(state: BillingHealthSnapshot['state']): string {
  if (state === 'ok') return 'border-emerald-200 bg-emerald-50 text-emerald-800';
  if (state === 'failed') return 'border-red-200 bg-red-50 text-red-800';
  if (state === 'not_configured') return 'border-line bg-surface-2 text-muted';
  return 'border-amber-200 bg-amber-50 text-amber-900';
}

function billingHealthLabel(state: BillingHealthSnapshot['state']): string {
  switch (state) {
    case 'ok':
      return 'Passed';
    case 'failed':
      return 'Failed';
    case 'stale':
      return 'Stale';
    case 'not_checked':
      return 'Not checked';
    default:
      return 'Not configured';
  }
}

function BillingCheckRow({
  label,
  ok,
  detail,
  stale = false,
}: {
  label: string;
  ok: boolean | null;
  detail: string;
  stale?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line py-2 text-xs last:border-b-0">
      <div className="min-w-0">
        <p className="font-medium text-text">{label}</p>
        <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
          {stale ? `Previous result: ${detail}` : detail}
        </p>
      </div>
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
          stale
            ? 'border-amber-200 bg-amber-50 text-amber-900'
            : ok === true
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : ok === false
                ? 'border-red-200 bg-red-50 text-red-800'
                : 'border-line bg-surface-2 text-muted'
        }`}
      >
        {stale || ok === false ? (
          <AlertCircle className="h-3 w-3" />
        ) : ok === true ? (
          <CheckCircle2 className="h-3 w-3" />
        ) : null}
        {stale ? 'Stale' : ok === true ? 'Passed' : ok === false ? 'Failed' : 'Not checked'}
      </span>
    </div>
  );
}

export function AdminDashboardView() {
  const [data, setData] = useState<AdminOverview | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [freeingSlot, setFreeingSlot] = useState<number | null>(null);
  const [foundingActionError, setFoundingActionError] = useState('');
  const [billingHealth, setBillingHealth] = useState<BillingHealthPayload | null>(null);
  const [billingHealthLoading, setBillingHealthLoading] = useState(true);
  const [billingHealthRunning, setBillingHealthRunning] = useState(false);
  const [billingHealthError, setBillingHealthError] = useState('');

  const requestOverview = useCallback(async (): Promise<AdminOverview> => {
    const response = await fetch('/api/admin/overview', { cache: 'no-store' });
    const body = (await response.json().catch(() => null)) as
      | AdminOverview
      | { error?: unknown }
      | null;
    if (!response.ok) {
      const message =
        body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
          ? body.error
          : `The server responded with HTTP ${response.status}.`;
      throw new Error(message);
    }
    return body as AdminOverview;
  }, []);

  const requestBillingHealth = useCallback(
    async (method: 'GET' | 'POST'): Promise<BillingHealthPayload> => {
      const response = await fetch('/api/admin/billing/health', {
        method,
        cache: 'no-store',
      });
      const body = (await response.json().catch(() => null)) as
        | {
            result?: BillingHealthCheckResult | null;
            health?: BillingHealthSnapshot | null;
            error?: unknown;
          }
        | null;
      if (!response.ok) {
        const message =
          body && typeof body === 'object' && typeof body.error === 'string'
            ? body.error
            : `The server responded with HTTP ${response.status}.`;
        throw new Error(message);
      }
      if (!body || typeof body !== 'object' || !body.health || typeof body.health !== 'object') {
        throw new Error('The billing health response was incomplete.');
      }
      return { result: body.result ?? null, health: body.health };
    },
    []
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setFoundingActionError('');
    setBillingHealthError('');
    setBillingHealthLoading(true);
    const [overviewResult, billingResult] = await Promise.allSettled([
      requestOverview(),
      requestBillingHealth('GET'),
    ]);
    if (overviewResult.status === 'fulfilled') {
      setData(overviewResult.value);
    } else {
      setError(
        overviewResult.reason instanceof Error
          ? overviewResult.reason.message
          : 'Could not load the admin overview.'
      );
    }
    if (billingResult.status === 'fulfilled') {
      setBillingHealth(billingResult.value);
    } else {
      setBillingHealthError(
        billingResult.reason instanceof Error
          ? billingResult.reason.message
          : 'Could not load the billing health result.'
      );
    }
    setLoading(false);
    setBillingHealthLoading(false);
  }, [requestBillingHealth, requestOverview]);

  const runBillingCheck = async () => {
    if (billingHealthRunning) return;
    setBillingHealthRunning(true);
    setBillingHealthError('');
    try {
      setBillingHealth(await requestBillingHealth('POST'));
    } catch (caught) {
      setBillingHealthError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'Could not run the live billing check.'
      );
    } finally {
      setBillingHealthRunning(false);
    }
  };

  const freeBuildingClaim = async (claim: AdminFoundingClaim) => {
    if (freeingSlot !== null) return;
    setFreeingSlot(claim.slot);
    setFoundingActionError('');
    try {
      const response = await fetch('/api/admin/founding/claims', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slot: claim.slot,
          userId: claim.userId,
          claimedAt: claim.claimedAt,
        }),
      });
      const body = (await response.json().catch(() => null)) as
        | { error?: unknown }
        | null;
      if (!response.ok) {
        if (response.status === 404 || response.status === 409) {
          try {
            setData(await requestOverview());
          } catch {
            // Keep the action error. A manual refresh can load the overview again.
          }
        }
        const message =
          body && typeof body === 'object' && typeof body.error === 'string'
            ? body.error
            : `Could not free slot ${claim.slot} (HTTP ${response.status}).`;
        throw new Error(message);
      }
      await load();
    } catch (caught) {
      setFoundingActionError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'Could not free this building claim. Please retry.'
      );
    } finally {
      setFreeingSlot(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [overviewResult, billingResult] = await Promise.allSettled([
        requestOverview(),
        requestBillingHealth('GET'),
      ]);
      if (cancelled) return;
      if (overviewResult.status === 'fulfilled') {
        setData(overviewResult.value);
        setError('');
      } else {
        setError(
          overviewResult.reason instanceof Error
            ? overviewResult.reason.message
            : 'Could not load the admin overview.'
        );
      }
      if (billingResult.status === 'fulfilled') {
        setBillingHealth(billingResult.value);
      } else {
        setBillingHealthError(
          billingResult.reason instanceof Error
            ? billingResult.reason.message
            : 'Could not load the billing health result.'
        );
      }
      setLoading(false);
      setBillingHealthLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [requestBillingHealth, requestOverview]);

  if (loading && !data) {
    return (
      <div className="mx-auto max-w-6xl space-y-4" aria-busy="true">
        <div className="surface p-6">
          <p className="text-sm font-medium text-text">Loading platform overview…</p>
          <p className="mt-1 text-xs text-muted">
            Reading revenue, accounts, workspaces, builds, deployments and system settings.
          </p>
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="mx-auto max-w-4xl space-y-4">
        <div
          role="alert"
          className="surface flex flex-col gap-3 border-danger/30 p-6 text-sm text-danger sm:flex-row sm:items-center sm:justify-between"
        >
          <span>{error || 'Could not load the admin overview.'}</span>
          <button type="button" onClick={() => void load()} className="btn-primary !min-h-9 shrink-0">
            Retry
          </button>
        </div>
      </div>
    );
  }

  const revenue = data.revenue;
  const planMax = Math.max(1, ...revenue.planBreakdown.map((plan) => plan.mrrCents));
  const deployCounts = new Map(data.deployments.byStatus.map((row) => [row.status, row.count]));
  const health = billingHealth?.health ?? null;
  const healthResult = billingHealth?.result ?? null;
  const priceTotal = healthResult?.checks.prices.total;
  const priceCount =
    typeof priceTotal === 'number' && priceTotal > 0 ? priceTotal : null;
  const pricesCheckLabel =
    priceCount !== null && healthResult?.checks.prices.ok === true
      ? `All ${priceCount} prices`
      : 'Stripe prices';
  const pricesCopy =
    priceCount !== null ? `all ${priceCount} prices` : 'the configured prices';
  const noResultDetail = health?.configured
    ? 'No live check result yet.'
    : 'Stripe billing is not configured here.';
  const billingRows = [
    {
      label: 'Stripe settings',
      ok: healthResult?.checks.config.ok ?? null,
      detail: healthResult?.checks.config.detail ?? noResultDetail,
    },
    {
      label: 'Stripe key',
      ok: healthResult?.checks.key.ok ?? null,
      detail: healthResult?.checks.key.detail ?? noResultDetail,
    },
    {
      label: pricesCheckLabel,
      ok: healthResult?.checks.prices.ok ?? null,
      detail:
        healthResult?.checks.prices.detail ??
        'Plan and credit-pack prices are not checked yet.',
    },
    {
      label: 'Customer portal',
      ok: healthResult?.checks.portal.ok ?? null,
      detail: healthResult?.checks.portal.detail ?? 'The portal is not checked yet.',
    },
    {
      label: 'Stripe notices',
      ok: healthResult?.checks.notices.ok ?? null,
      detail: healthResult?.checks.notices.detail ?? 'Webhook notices are not checked yet.',
    },
    {
      label: 'Safe Checkout test',
      ok: healthResult?.checks.checkout.ok ?? null,
      detail:
        healthResult?.checks.checkout.detail ??
        'The safe test has not run. It expires a Basic session without a charge.',
    },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <header className="flex flex-col gap-4 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="eyebrow">Platform owner console</p>
          <h1 className="mt-2 font-display text-[28px] font-semibold tracking-tight text-text">
            Admin dashboard
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-muted">
            Revenue, accounts, workspaces, projects, deployments, Founding 100 claims, audit
            activity and system status across the whole platform. Signed in as{' '}
            <span className="font-medium text-text">{data.adminEmail}</span>.
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex min-h-9 items-center gap-2 rounded-control border border-line-strong bg-surface px-3 text-xs font-semibold text-text hover:bg-surface-2 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Refreshing…' : 'Refresh data'}
          </button>
          <span className="text-[11px] text-muted">Updated {when(data.generatedAt)}</span>
        </div>
      </header>

      {error && (
        <div
          role="alert"
          className="rounded-card border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800"
        >
          {error}
        </div>
      )}

      <section aria-label="Key platform numbers" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Monthly recurring revenue"
          value={money(revenue.mrrCents)}
          hint={`${number(revenue.payingWorkspaces)} paying workspace(s) · ${revenue.stripeMode} Stripe mode`}
          icon={TrendingUp}
        />
        <KpiCard
          label="Annual run rate"
          value={money(revenue.arrCents)}
          hint="Active monthly subscriptions × 12"
          icon={Wallet}
        />
        <KpiCard
          label="Net credit pack sales"
          value={money(revenue.creditSales.netCents)}
          hint={`${number(revenue.creditSales.purchases)} purchase(s) · ${money(revenue.creditSales.refundedCents)} refunded`}
          icon={CreditCard}
        />
        <KpiCard
          label="MRR + net credit sales"
          value={money(revenue.mrrPlusNetCreditSalesCents)}
          hint="Run-rate subscriptions plus one-time pack sales to date"
          icon={Activity}
        />
        <KpiCard
          label="Accounts"
          value={number(data.users.total)}
          hint={`${number(data.users.verified)} verified · ${number(data.users.new7d)} new in 7 days`}
          icon={Users}
        />
        <KpiCard
          label="Workspaces"
          value={number(data.workspaces.total)}
          hint={`${number(data.workspaces.paid)} paid · ${number(data.workspaces.memberships)} membership(s) · ${number(data.workspaces.activeSessions)} active session(s)`}
          icon={Layers}
        />
        <KpiCard
          label="Active projects"
          value={number(data.projects.active)}
          hint={`${number(data.projects.deleted)} deleted · ${number(data.deployments.last30d)} deployment(s) in 30 days`}
          icon={Server}
        />
        <KpiCard
          label="Releases & domains"
          value={`${number(data.releases.active)} / ${number(data.domains.active)}`}
          hint={`Active production releases / live custom domains (${number(data.domains.total)} total)`}
          icon={Globe}
        />
      </section>

      <section className="surface min-w-0 p-5" aria-labelledby="admin-billing-health-title">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
          <div className="min-w-0">
            <h2 id="admin-billing-health-title" className="text-base font-semibold text-text">
              Live billing health
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Checks the Stripe key, {pricesCopy}, the customer portal and recent Stripe notices.
              The safe Checkout test creates and expires a Basic session without a card or a
              charge.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {health && (
              <span
                className={`inline-flex rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold uppercase ${billingHealthTone(health.state)}`}
              >
                {billingHealthLabel(health.state)}
              </span>
            )}
            <button
              type="button"
              onClick={() => void runBillingCheck()}
              disabled={billingHealthRunning || loading}
              className="inline-flex min-h-9 items-center gap-2 rounded-control border border-line-strong bg-surface px-3 text-xs font-semibold text-text hover:bg-surface-2 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${billingHealthRunning ? 'animate-spin' : ''}`} />
              {billingHealthRunning ? 'Running check…' : 'Run billing check'}
            </button>
          </div>
        </div>
        {billingHealthError && (
          <p
            role="alert"
            className="mt-3 rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
          >
            {billingHealthError}
          </p>
        )}
        {billingHealthLoading && !health ? (
          <p className="mt-3 text-xs text-muted">Loading the last live billing check…</p>
        ) : health ? (
          <>
            <p className="mt-3 text-[11px] text-muted">
              Last checked {health.lastCheckedAt ? when(health.lastCheckedAt) : 'never'} · Stripe mode:{' '}
              {health.mode} · Duration:{' '}
              {healthResult ? `${(healthResult.durationMs / 1000).toFixed(1)} s` : '—'} · Settings:{' '}
              {health.configured ? 'complete' : 'incomplete'}
            </p>
            {health.state === 'not_configured' && (
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                Stripe billing is not configured here. Set STRIPE_SECRET_KEY and the price settings
                to enable the live check.
              </p>
            )}
            {health.state === 'not_checked' && (
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                No live billing check has run yet. Run the check to test Stripe settings, prices,
                the portal, notices and a safe Checkout session.
              </p>
            )}
            {health.warnings.length > 0 && (
              <ul
                aria-label="Billing health warnings"
                className="mt-3 space-y-1.5 rounded-control border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900"
              >
                {health.warnings.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
            <div className="mt-3 grid gap-x-5 sm:grid-cols-2">
              {billingRows.map((row) => (
                <BillingCheckRow
                  key={row.label}
                  label={row.label}
                  ok={row.ok}
                  detail={row.detail}
                  stale={health.state === 'stale'}
                />
              ))}
            </div>
            <p className="mt-3 text-[10px] leading-relaxed text-muted">
              No Stripe keys, price IDs, portal IDs, endpoint IDs, session IDs or event IDs are
              shown or stored. The test session is expired at once and no card is charged.
            </p>
          </>
        ) : (
          <p className="mt-3 text-xs text-muted">
            {billingHealthError ? 'Billing health could not be loaded.' : 'No billing health data yet.'}
          </p>
        )}
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <section className="surface min-w-0 p-5" aria-labelledby="admin-revenue-title">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
            <div className="min-w-0">
              <h2 id="admin-revenue-title" className="text-base font-semibold text-text">
                Subscription revenue
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Active plans counted only from Stripe records that match the configured key mode.
              </p>
            </div>
            <span
              className={`shrink-0 rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold uppercase ${
                revenue.stripeMode === 'live'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : revenue.stripeMode === 'test'
                    ? 'border-amber-200 bg-amber-50 text-amber-900'
                    : 'border-line bg-surface-2 text-muted'
              }`}
            >
              Stripe: {revenue.stripeMode}
            </span>
          </div>
          {revenue.stripeMode !== 'live' && (
            <p className="mt-3 rounded-control border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900">
              {revenue.stripeMode === 'test'
                ? 'A Stripe test key is configured. These figures are test-mode data and do not represent real charges.'
                : 'Stripe is not configured here, so paid subscription revenue is unavailable. Set STRIPE_SECRET_KEY to read live billing rows.'}
            </p>
          )}
          <div className="mt-4 space-y-3">
            {revenue.planBreakdown.map((plan) => (
              <div key={plan.plan}>
                <div className="flex items-baseline justify-between gap-3 text-xs">
                  <span className="font-medium text-text">
                    {plan.name}{' '}
                    <span className="font-normal text-muted">· ${plan.priceMonthlyUsd}/month</span>
                  </span>
                  <span className="font-mono tabular-nums text-muted">
                    {number(plan.workspaces)} workspace(s) · {money(plan.mrrCents)}
                  </span>
                </div>
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-2">
                  <div
                    className="h-full rounded-full bg-accent"
                    style={{ width: `${Math.max(2, Math.round((plan.mrrCents / planMax) * 100))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
          <div className="mt-4 border-t border-line pt-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">
              Active subscription status
            </p>
            {revenue.subscriptionStatus.length === 0 ? (
              <p className="mt-1.5 text-xs text-muted">No active paid subscription in this mode.</p>
            ) : (
              <div className="mt-2 flex flex-wrap gap-2">
                {revenue.subscriptionStatus.map((row) => (
                  <span
                    key={row.status}
                    className="rounded-full border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-text"
                  >
                    {row.status}: <span className="font-mono">{row.count}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="surface min-w-0 p-5" aria-labelledby="admin-credits-title">
          <div className="border-b border-line pb-3">
            <h2 id="admin-credits-title" className="text-base font-semibold text-text">
              Credit pack sales
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              One-time purchases, refunds, revoked credits and open disputes in the current Stripe mode.
            </p>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Gross</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-text">
                {money(revenue.creditSales.grossCents)}
              </p>
            </div>
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Refunded</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-text">
                {money(revenue.creditSales.refundedCents)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted">
                {number(revenue.creditSales.refundedPurchases)} purchase(s)
              </p>
            </div>
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Net</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-text">
                {money(revenue.creditSales.netCents)}
              </p>
            </div>
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Credits sold</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-text">
                {number(revenue.creditSales.creditsSold)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted">
                {number(revenue.creditSales.revokedCredits)} revoked
              </p>
            </div>
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Open disputes</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-text">
                {number(revenue.creditSales.openDisputes)}
              </p>
            </div>
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Disputed amount</p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-text">
                {money(revenue.creditSales.openDisputeAmountCents)}
              </p>
            </div>
          </div>
          <div className="mt-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">
              Recent credit pack purchases
            </p>
            {revenue.recentPurchases.length === 0 ? (
              <p className="mt-2 text-xs text-muted">No credit pack purchases in this Stripe mode.</p>
            ) : (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[420px] text-left text-xs">
                  <thead className="text-[10px] uppercase tracking-wide text-muted">
                    <tr>
                      <th className="pb-1.5 font-medium">Workspace</th>
                      <th className="pb-1.5 font-medium">Pack</th>
                      <th className="pb-1.5 font-medium">Paid</th>
                      <th className="pb-1.5 font-medium">Date</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {revenue.recentPurchases.map((purchase) => (
                      <tr key={purchase.sessionId}>
                        <td className="max-w-[140px] truncate py-1.5 text-text" title={purchase.workspaceName}>
                          {purchase.workspaceName}
                        </td>
                        <td className="py-1.5 text-muted">
                          {purchase.packName}
                          {purchase.refundedCents > 0 ? (
                            <span className="ml-1 text-red-700">
                              (−{money(purchase.refundedCents)})
                            </span>
                          ) : null}
                          <span className="ml-1 font-mono text-[10px] text-muted">
                            {purchase.mode}
                          </span>
                        </td>
                        <td className="py-1.5 font-mono tabular-nums text-text">
                          {money(purchase.amountCents)}
                        </td>
                        <td className="whitespace-nowrap py-1.5 text-muted">{when(purchase.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="surface min-w-0 p-5" aria-labelledby="admin-founding-title">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
          <div className="min-w-0">
            <h2 id="admin-founding-title" className="text-base font-semibold text-text">
              Founding 100 claims
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {number(data.founding.claimed)} of {number(data.founding.limit)} claimed ·{' '}
              {number(data.founding.building)} building · {number(data.founding.ready)} ready
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-line bg-surface-2 px-2.5 py-1 font-mono text-[10px] font-semibold uppercase text-muted">
            {number(data.founding.remaining)} left
          </span>
        </div>
        {foundingActionError && (
          <p
            role="alert"
            className="mt-3 rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
          >
            {foundingActionError}
          </p>
        )}
        {data.founding.claims.length === 0 ? (
          <p className="mt-3 text-xs text-muted">
            No Founding 100 claims yet. All {number(data.founding.limit)} slots are open.
          </p>
        ) : (
          <div className="scroll-thin mt-3 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-xs">
              <thead>
                <tr className="border-b border-line text-[10px] uppercase tracking-wide text-muted">
                  <th className="py-2 pr-3 font-medium">Slot</th>
                  <th className="py-2 pr-3 font-medium">App</th>
                  <th className="py-2 pr-3 font-medium">Workspace</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium">Time</th>
                  <th className="py-2 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.founding.claims.map((claim) => (
                  <tr key={claim.slot}>
                    <td className="whitespace-nowrap py-2.5 pr-3 align-top font-mono tabular-nums text-text">
                      #{String(claim.slot).padStart(3, '0')}
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <p className="font-medium text-text">{claim.appName}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-muted">{claim.appId}</p>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <p className="truncate font-medium text-text">{claim.workspaceName}</p>
                      <p
                        className="mt-0.5 max-w-[180px] truncate font-mono text-[10px] text-muted"
                        title={claim.workspaceId}
                      >
                        {claim.workspaceId}
                      </p>
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-3 align-top">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                          claim.status === 'ready'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            : 'border-amber-200 bg-amber-50 text-amber-900'
                        }`}
                      >
                        {claim.status}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-3 align-top text-muted">
                      <p title={`Claimed ${claim.claimedAt}`}>{when(claim.claimedAt)}</p>
                      <p className="mt-0.5 text-[10px] text-muted">
                        {claim.completedAt ? `Ready ${when(claim.completedAt)}` : 'Claimed'}
                      </p>
                    </td>
                    <td className="whitespace-nowrap py-2.5 text-right align-top">
                      {claim.status === 'building' ? (
                        <button
                          type="button"
                          onClick={() => void freeBuildingClaim(claim)}
                          disabled={freeingSlot !== null}
                          aria-label={`Free building claim for slot ${claim.slot}`}
                          className="inline-flex min-h-8 items-center rounded-control border border-line-strong bg-surface px-2.5 text-[11px] font-semibold text-text hover:bg-surface-2 disabled:opacity-60"
                        >
                          {freeingSlot === claim.slot ? 'Freeing…' : 'Free slot'}
                        </button>
                      ) : (
                        <span className="text-[10px] text-muted">Delivered</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <section className="surface min-w-0 p-5" aria-labelledby="admin-accounts-title">
          <div className="border-b border-line pb-3">
            <h2 id="admin-accounts-title" className="text-base font-semibold text-text">
              Recent accounts
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              {number(data.users.total)} total · {number(data.users.new30d)} in the last 30 days ·{' '}
              {number(data.users.unverified)} unverified
            </p>
          </div>
          {data.users.recent.length === 0 ? (
            <p className="mt-3 text-xs text-muted">No accounts yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {data.users.recent.map((user) => (
                <li key={user.id} className="flex items-start justify-between gap-3 py-2.5 text-xs">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-text">{user.email}</p>
                    <p className="mt-0.5 truncate text-[11px] text-muted">
                      {user.name || 'No name'} · {user.workspaceName}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="whitespace-nowrap text-[11px] text-muted">{when(user.createdAt)}</p>
                    <span
                      className={`mt-1 inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${
                        user.verified
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-amber-200 bg-amber-50 text-amber-900'
                      }`}
                    >
                      {user.verified ? 'Verified' : 'Unverified'}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="surface min-w-0 p-5" aria-labelledby="admin-config-title">
          <div className="border-b border-line pb-3">
            <h2 id="admin-config-title" className="text-base font-semibold text-text">
              Platform services
            </h2>
            <p className="mt-0.5 text-xs text-muted">
              Presence checks only; secret values are never shown here.
            </p>
          </div>
          <div className="mt-1">
            <ConfigRow
              label="Stripe billing"
              ok={data.config.billingConfigured}
              detail={
                data.config.billingConfigured
                  ? `${data.config.stripeMode} mode · webhook ${data.config.webhookConfigured ? 'configured' : 'missing'}`
                  : data.config.missingStripeConfig.length > 0
                    ? `Missing: ${data.config.missingStripeConfig.join(', ')}`
                    : 'Not configured'
              }
            />
            <ConfigRow
              label="Credit packs"
              ok={data.config.creditPacksConfigured}
              detail="One-time credit pack prices and webhook"
            />
            <ConfigRow
              label="Platform Cloudflare deployment"
              ok={data.config.cloudflarePlatformConfigured && data.config.cloudflareAccountConfigured}
              detail={`Worker ${data.config.platformWorkerName} · account ${data.config.cloudflareAccountConfigured ? 'set' : 'missing'}`}
            />
            <ConfigRow
              label="Composio Cloudflare deployments for users"
              ok={data.config.composioConfigured && data.config.composioCloudflareAuthConfigured}
              detail={
                data.config.composioConfigured && data.config.composioCloudflareAuthConfigured
                  ? 'API key and Cloudflare auth config are set'
                  : data.config.composioConfigured
                    ? 'Cloudflare auth config COMPOSIO_AUTH_CONFIG_CLOUDFLARE is missing'
                    : data.config.composioCloudflareAuthConfigured
                      ? 'COMPOSIO_API_KEY is missing'
                      : 'COMPOSIO_API_KEY and COMPOSIO_AUTH_CONFIG_CLOUDFLARE are missing'
              }
            />
            <ConfigRow
              label="Ollama model builds"
              ok={data.config.ollamaConfigured}
              detail="Server-side OLLAMA_API_KEY"
            />
            <ConfigRow
              label="Database"
              ok={data.config.databaseConfigured}
              detail={data.config.databaseConfigured ? 'Hosted database URL is set' : 'Using the local SQLite fallback'}
            />
            <ConfigRow
              label="Account email"
              ok={data.config.emailConfigured}
              detail="RESEND_API_KEY for verification and reset mail"
            />
            <ConfigRow
              label="Public app URL"
              ok={data.config.appUrlConfigured}
              detail="APP_URL for links and published API fallback"
            />
          </div>
          <div className="mt-3 rounded-control border border-line bg-surface-2 p-3">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-muted">
              Platform admin accounts
            </p>
            <p className="mt-1 break-all font-mono text-[11px] text-text">
              {data.config.adminEmails.join(', ') || 'None configured'}
            </p>
          </div>
        </section>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <section className="surface min-w-0 p-5" aria-labelledby="admin-projects-title">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
            <div className="min-w-0">
              <h2 id="admin-projects-title" className="text-base font-semibold text-text">
                Recent projects
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                {number(data.projects.total)} total rows · {number(data.projects.active)} active ·{' '}
                {number(data.projects.deleted)} deleted
              </p>
            </div>
            <div className="flex flex-wrap justify-end gap-1">
              {data.projects.byStatus.slice(0, 4).map((row) => (
                <span
                  key={row.status}
                  className="rounded-full border border-line bg-surface-2 px-2 py-0.5 text-[10px] text-muted"
                >
                  {row.status}: {row.count}
                </span>
              ))}
            </div>
          </div>
          {data.projects.recent.length === 0 ? (
            <p className="mt-3 text-xs text-muted">No projects yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {data.projects.recent.map((project) => (
                <li key={project.id} className="flex items-start justify-between gap-3 py-2.5 text-xs">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-text">
                      {project.name}
                      {project.deleted && (
                        <span className="ml-1.5 text-[10px] font-normal text-red-700">deleted</span>
                      )}
                    </p>
                    <p className="mt-0.5 truncate text-[11px] text-muted">
                      {project.workspaceName} · <span className="font-mono">{project.id}</span>
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusTone(project.status)}`}>
                      {project.status}
                    </span>
                    <p className="mt-1 whitespace-nowrap text-[10px] text-muted">{when(project.updatedAt)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="surface min-w-0 p-5" aria-labelledby="admin-deployments-title">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
            <div className="min-w-0">
              <h2 id="admin-deployments-title" className="text-base font-semibold text-text">
                Deployments
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                {number(data.deployments.total)} recorded publishes ·{' '}
                {number(data.deployments.verified)} verified · {number(data.deployments.last30d)} in 30 days
              </p>
            </div>
            <div className="flex flex-wrap justify-end gap-1">
              {[...deployCounts.entries()].slice(0, 4).map(([status, count]) => (
                <span
                  key={status}
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusTone(status)}`}
                >
                  {status}: {count}
                </span>
              ))}
            </div>
          </div>
          {data.deployments.recent.length === 0 ? (
            <p className="mt-3 text-xs text-muted">No deployments recorded yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {data.deployments.recent.map((deployment) => (
                <li
                  key={`${deployment.projectId}:${deployment.id}`}
                  className="flex items-start justify-between gap-3 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium text-text">
                      {deployment.projectName}{' '}
                      <span className="font-normal text-muted">· {deployment.environment}</span>
                    </p>
                    <p className="mt-0.5 truncate text-[11px] text-muted">
                      {deployment.workspaceName} · {deployment.provider}
                    </p>
                    {deployment.url && (
                      <a
                        href={deployment.url}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-0.5 block truncate font-mono text-[10px] text-accent underline"
                      >
                        {deployment.url}
                      </a>
                    )}
                  </div>
                  <div className="shrink-0 text-right">
                    <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusTone(deployment.status)}`}>
                      {deployment.status}
                    </span>
                    <p className="mt-1 whitespace-nowrap text-[10px] text-muted">
                      {when(deployment.timestamp)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <section className="surface min-w-0 p-5" aria-labelledby="admin-releases-title">
          <h2 id="admin-releases-title" className="text-base font-semibold text-text">
            Production releases &amp; custom domains
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            Active releases stay on each app&apos;s stable production Worker; custom domains route to them.
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted">
                <Rocket className="h-3.5 w-3.5" /> Production releases
              </p>
              <p className="mt-1 font-display text-xl font-semibold text-text tabular-nums">
                {number(data.releases.active)}{' '}
                <span className="text-xs font-normal text-muted">active / {number(data.releases.total)} stored</span>
              </p>
            </div>
            <div className="rounded-control border border-line bg-surface-2 p-3">
              <p className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted">
                <Globe className="h-3.5 w-3.5" /> Custom domains
              </p>
              <p className="mt-1 font-display text-xl font-semibold text-text tabular-nums">
                {number(data.domains.active)}{' '}
                <span className="text-xs font-normal text-muted">active / {number(data.domains.total)} total</span>
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {data.domains.byStatus.map((row) => (
                  <span key={row.status} className="text-[10px] text-muted">
                    {row.status}: {row.count}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        <section className="surface min-w-0 p-5" aria-labelledby="admin-audit-title">
          <h2 id="admin-audit-title" className="text-base font-semibold text-text">
            Recent audit activity
          </h2>
          <p className="mt-0.5 text-xs text-muted">The newest 25 workspace audit entries.</p>
          {data.audit.length === 0 ? (
            <p className="mt-3 text-xs text-muted">No audit entries yet.</p>
          ) : (
            <ul className="scroll-thin mt-2 max-h-[360px] space-y-2 overflow-y-auto pr-1">
              {data.audit.map((entry) => (
                <li key={entry.id} className="rounded-control border border-line px-3 py-2 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 break-words font-mono text-[11px] font-medium text-text">{entry.action}</span>
                    <span className="shrink-0 whitespace-nowrap text-[10px] text-muted">
                      {when(entry.createdAt)}
                    </span>
                  </div>
                  <p className="mt-1 break-words text-[11px] text-muted">{entry.detail}</p>
                  <p className="mt-1 truncate text-[10px] text-muted">
                    {entry.userEmail} · {entry.workspaceName}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <footer className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-4 text-[11px] text-muted">
        <span className="inline-flex items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5" /> Admin access is checked on the server for every request.
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Plug className="h-3.5 w-3.5" /> Composio Cloudflare deployments and platform credentials are tracked separately.
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Database className="h-3.5 w-3.5" /> Values are read live from the database.
        </span>
      </footer>
    </div>
  );
}
