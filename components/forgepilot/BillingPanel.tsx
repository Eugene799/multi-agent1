'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { ArrowLeftRight, Check, CreditCard, ExternalLink, RefreshCw } from 'lucide-react';

import {
  PLANS,
  type BillingStatusPayload,
  type PaidPlanId,
} from '@/lib/forgepilot/plans';

type Role = 'owner' | 'admin' | 'member' | 'viewer';
type Notice = { tone: 'ok' | 'warn' | 'error'; text: string } | null;

function formatPrice(amount: number): string {
  return amount === 0 ? '$0' : `$${amount} / month`;
}

function formatDate(value: string | null): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString().slice(0, 10);
}

function noticeClass(tone: 'ok' | 'warn' | 'error'): string {
  if (tone === 'ok') {
    return 'rounded-card border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-950';
  }
  if (tone === 'warn') {
    return 'rounded-card border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-950';
  }
  return 'rounded-card border border-danger/25 bg-danger-soft p-3.5 text-xs text-danger';
}

async function readError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  return typeof body.error === 'string' && body.error
    ? body.error
    : `The server responded with HTTP ${response.status}.`;
}

function statusLine(
  status: BillingStatusPayload,
  renewDate: string | null
): { text: string; tone: 'plain' | 'warn' } {
  if (status.status === 'past_due') {
    return {
      text: 'Payment is past due. Stripe is retrying the card. Update the payment method in the billing portal to keep the paid plan.',
      tone: 'warn',
    };
  }
  if (status.plan !== 'free') {
    const name = PLANS[status.plan].name;
    if (status.cancelAtPeriodEnd) {
      return {
        text: `The ${name} plan cancels at the end of the current period${
          renewDate ? ` on ${renewDate}` : ''
        }.`,
        tone: 'warn',
      };
    }
    if (status.status === 'trialing') {
      return {
        text: `Trial ends ${renewDate ? `on ${renewDate}` : 'soon'}.`,
        tone: 'plain',
      };
    }
    return {
      text: `Active${renewDate ? ` · renews ${renewDate}` : ''}.`,
      tone: 'plain',
    };
  }
  if (status.subscribedPlan !== 'free' && status.status !== 'inactive') {
    return {
      text: `The ${PLANS[status.subscribedPlan].name} plan is ${status.status}. This workspace is on the Free plan.`,
      tone: 'plain',
    };
  }
  return {
    text: 'No paid subscription yet. Choose a plan below to raise these limits.',
    tone: 'plain',
  };
}

export function BillingPanel({ role }: { role?: Role }) {
  const [status, setStatus] = useState<BillingStatusPayload | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirmPlan, setConfirmPlan] = useState<PaidPlanId | null>(null);
  const canManage = role === 'owner';

  const fetchStatus = useCallback(async (): Promise<BillingStatusPayload> => {
    const response = await fetch('/api/billing/status', { cache: 'no-store' });
    if (!response.ok) throw new Error(await readError(response));
    return (await response.json()) as BillingStatusPayload;
  }, []);

  // Confirm a Checkout Session on return, then read the plan. The webhook is
  // the main path; this keeps the page honest when a delivery is late.
  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const billingResult = params.get('billing');
    const sessionId = params.get('session_id');
    if (billingResult || sessionId) {
      const clean = new URL(window.location.href);
      clean.searchParams.delete('billing');
      clean.searchParams.delete('session_id');
      window.history.replaceState(null, '', clean.pathname + clean.search);
    }

    const load = async (): Promise<BillingStatusPayload> => {
      if (billingResult === 'success' && sessionId && role === 'owner') {
        await fetch('/api/billing/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        }).catch(() => null);
      }
      return fetchStatus();
    };

    load()
      .then((payload) => {
        if (cancelled) return;
        setStatus(payload);
        setLoadError('');
        setConfirmPlan(null);
        if (billingResult === 'success') {
          setNotice(
            payload.plan !== 'free'
              ? {
                  tone: 'ok',
                  text: `Payment received. Your ${PLANS[payload.plan].name} plan is active.`,
                }
              : {
                  tone: 'warn',
                  text: 'Payment received. Stripe is still confirming your plan. Use Refresh plan in a moment.',
                }
          );
        } else if (billingResult === 'cancelled') {
          setNotice({
            tone: 'warn',
            text: 'Checkout was cancelled. You were not charged.',
          });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(
          error instanceof Error ? error.message : 'Could not load billing.'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [fetchStatus, role]);

  const refresh = async () => {
    setBusy('refresh');
    try {
      const payload = await fetchStatus();
      setStatus(payload);
      setLoadError('');
      setConfirmPlan(null);
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not refresh billing.',
      });
    } finally {
      setBusy(null);
    }
  };

  const redirect = async (
    path: string,
    payload: Record<string, unknown>,
    key: string
  ) => {
    setBusy(key);
    setNotice(null);
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readError(response));
      const body = (await response.json().catch(() => ({}))) as { url?: unknown };
      if (typeof body.url !== 'string' || !body.url) {
        throw new Error('The server returned no checkout link.');
      }
      window.location.assign(body.url);
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not start checkout.',
      });
      setBusy(null);
    }
  };

  const startCheckout = (plan: PaidPlanId) =>
    redirect('/api/billing/checkout', { plan }, plan);
  const openPortal = () => redirect('/api/billing/portal', {}, 'portal');

  const changePlan = async (plan: PaidPlanId) => {
    setBusy(plan);
    setNotice(null);
    try {
      const response = await fetch('/api/billing/change-plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const result = (await response.json().catch(() => ({}))) as {
        proration?: unknown;
        resumed?: unknown;
      };
      const payload = await fetchStatus();
      setStatus(payload);
      setLoadError('');
      const name = PLANS[plan].name;
      let text =
        result.proration === 'charged'
          ? `Your plan is now ${name}. Stripe charged the prorated difference for this month.`
          : result.proration === 'credited'
            ? `Your plan is now ${name}. Stripe credits the unused time on your next invoice.`
            : `Your plan is now ${name}.`;
      if (result.resumed === true) {
        text += ' The scheduled cancellation was removed.';
      }
      setNotice({ tone: 'ok', text });
      setConfirmPlan(null);
    } catch (error) {
      setNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not change the plan.',
      });
    } finally {
      setBusy(null);
    }
  };

  const currentPlan = status ? PLANS[status.plan] : null;
  const renewDate = formatDate(status?.currentPeriodEnd ?? null);
  const line = status ? statusLine(status, renewDate) : null;
  const canPortal = Boolean(
    status &&
      status.hasCustomer &&
      canManage &&
      !status.missingConfig.includes('STRIPE_SECRET_KEY')
  );

  return (
    <section className="surface p-6 space-y-5" aria-labelledby="billing-heading">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 border-b border-line pb-4">
        <div>
          <h2 id="billing-heading" className="text-base font-semibold text-text">
            Billing &amp; plans
          </h2>
          <p className="text-xs text-muted mt-0.5">
            Your plan sets the build and preview limits for this workspace.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {currentPlan && (
            <span className="px-3 py-1.5 rounded bg-surface-2 border border-line font-mono text-xs text-text">
              Current plan: {currentPlan.name}
            </span>
          )}
          {status && (
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={busy !== null}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong px-3 text-xs font-medium hover:bg-surface-2 disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${busy === 'refresh' ? 'animate-spin' : ''}`}
              />
              Refresh plan
            </button>
          )}
          {canPortal && (
            <button
              type="button"
              onClick={() => void openPortal()}
              disabled={busy !== null}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong px-3 text-xs font-medium hover:bg-surface-2 disabled:opacity-60"
            >
              <CreditCard className="h-3.5 w-3.5" />
              {busy === 'portal' ? 'Opening portal…' : 'Manage billing'}
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div role="status" className={noticeClass(notice.tone)}>
          {notice.text}
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft p-4 text-xs text-danger"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={busy !== null}
            className="font-medium underline"
          >
            {busy === 'refresh' ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}

      {!status && !loadError && (
        <p className="text-xs text-muted">Loading billing…</p>
      )}

      {status && (
        <>
          {currentPlan && line && (
            <div className="rounded-lg bg-surface-2 border border-line p-3.5 text-xs text-text space-y-1">
              <p>
                <strong>{currentPlan.name}</strong> plan: {currentPlan.buildsPerHour}{' '}
                builds per hour and {currentPlan.livePreviews} live previews.
              </p>
              <p className={line.tone === 'warn' ? 'text-amber-800' : 'text-muted'}>
                {line.text}
              </p>
            </div>
          )}

          {status.testMode && (
            <div role="status" className={noticeClass('warn')}>
              <strong>Test mode is on.</strong>{' '}
              {canManage
                ? 'Payments use Stripe test cards and no real money is charged. Replace STRIPE_SECRET_KEY with a live key and run the billing setup with --live before charging users.'
                : 'Payments use Stripe test cards and no real money is charged. Ask the workspace owner to switch to a live Stripe key before charging users.'}
            </div>
          )}

          {!status.billingConfigured && (
            <div
              role="status"
              className={noticeClass('warn')}
            >
              <strong>Paid plans are not active yet.</strong>{' '}
              {canManage
                ? `Add these server settings to start charging: ${status.missingConfig.join(', ')}.`
                : 'Ask the workspace owner to finish the billing setup.'}
            </div>
          )}

          {!canManage && (
            <p className="text-[11px] text-muted">
              Only the workspace owner can change the plan or manage billing.
            </p>
          )}

          <div className="grid gap-3 md:grid-cols-3">
            {status.plans.map((plan) => {
              const isPaid = plan.id === 'starter' || plan.id === 'pro';
              const canCheckout = Boolean(
                isPaid &&
                  canManage &&
                  plan.checkoutReady &&
                  status.plan === 'free'
              );
              const buttonBusy = busy === plan.id;
              const canChange = Boolean(
                isPaid &&
                  canManage &&
                  plan.checkoutReady &&
                  status.plan !== 'free'
              );
              const willChargeNow =
                status.plan !== 'free' &&
                plan.priceMonthlyUsd > PLANS[status.plan].priceMonthlyUsd;
              return (
                <article
                  key={plan.id}
                  className={`rounded-card border p-4 flex flex-col gap-3 ${
                    plan.current
                      ? 'border-ink bg-surface-2'
                      : 'border-line bg-surface'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-text">
                        {plan.name}
                      </h3>
                      <p className="mt-0.5 font-mono text-xs text-muted">
                        {formatPrice(plan.priceMonthlyUsd)}
                      </p>
                    </div>
                    {plan.current && (
                      <span className="status-pill bg-success-soft text-success">
                        <Check className="h-3 w-3" /> Current
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted leading-relaxed">
                    {plan.description}
                  </p>
                  <ul className="space-y-1.5 text-xs text-text">
                    <li>{plan.buildsPerHour} builds per hour</li>
                    <li>{plan.livePreviews} live previews</li>
                    <li>Full source code export</li>
                  </ul>
                  <div className="mt-auto pt-1">
                    {plan.current ? (
                      <span className="inline-flex min-h-9 w-full items-center justify-center rounded-control border border-line px-3 text-xs font-medium text-muted">
                        Current plan
                      </span>
                    ) : !isPaid ? (
                      <span className="text-[11px] text-muted">
                        {status.plan !== 'free'
                          ? 'Cancel the paid plan in the billing portal to return to Free.'
                          : 'Included with every workspace.'}
                      </span>
                    ) : status.plan !== 'free' ? (
                      confirmPlan === plan.id ? (
                        <div className="space-y-2 rounded-control border border-line-strong bg-surface-2 p-2.5 text-[11px] text-text">
                          <p>
                            {willChargeNow
                              ? `Stripe will charge the prorated difference for the rest of this month now, then $${plan.priceMonthlyUsd} per month.`
                              : `Stripe will credit unused time on your next invoice, then $${plan.priceMonthlyUsd} per month.`}
                          </p>
                          {status.cancelAtPeriodEnd && (
                            <p className="text-amber-800">
                              This also removes the scheduled cancellation.
                            </p>
                          )}
                          <div className="flex flex-col gap-1.5">
                            <button
                              type="button"
                              onClick={() => void changePlan(plan.id as PaidPlanId)}
                              disabled={busy !== null}
                              className="inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-control bg-ink px-3 text-xs font-semibold text-white hover:bg-ink/90 disabled:opacity-50"
                            >
                              {buttonBusy
                                ? 'Switching plan…'
                                : `Confirm switch to ${plan.name}`}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmPlan(null)}
                              disabled={busy !== null}
                              className="inline-flex min-h-8 w-full items-center justify-center rounded-control border border-line-strong bg-surface px-3 text-xs font-medium text-text hover:bg-surface-2 disabled:opacity-50"
                            >
                              Keep {currentPlan?.name ?? 'current plan'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmPlan(plan.id as PaidPlanId);
                            setNotice(null);
                          }}
                          disabled={!canChange || busy !== null}
                          className="inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-control border border-line-strong bg-surface px-3 text-xs font-semibold text-text hover:bg-surface-2 disabled:opacity-50"
                        >
                          {buttonBusy
                            ? 'Switching plan…'
                            : !canManage
                              ? 'Owner only'
                              : !plan.checkoutReady
                                ? 'Not set up yet'
                                : `Switch to ${plan.name}`}
                          {canChange && !buttonBusy && (
                            <ArrowLeftRight className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        onClick={() => void startCheckout(plan.id as PaidPlanId)}
                        disabled={!canCheckout || busy !== null}
                        className="inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-control bg-ink px-3 text-xs font-semibold text-white hover:bg-ink/90 disabled:opacity-50"
                      >
                        {buttonBusy
                          ? 'Opening checkout…'
                          : !canManage
                            ? 'Owner only'
                            : !plan.checkoutReady
                              ? 'Not set up yet'
                              : `Upgrade to ${plan.name}`}
                        {canCheckout && !buttonBusy && (
                          <ExternalLink className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>

          <p className="text-[11px] text-muted">
            Payments are handled by Stripe. Plan changes take effect at once and
            Stripe charges or credits the prorated difference. Manage billing
            opens Stripe&apos;s secure page to change the card or cancel.
          </p>
        </>
      )}
    </section>
  );
}
