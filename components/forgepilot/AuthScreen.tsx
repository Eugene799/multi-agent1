'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  ShieldCheck,
  Sparkles,
  User,
} from 'lucide-react';
import { CREDIT_PACKS, PAID_PLAN_IDS, PLANS } from '@/lib/forgepilot/plans';
import { TURNSTILE_ACTIONS } from '@/lib/forgepilot/turnstile-actions';
import { TurnstileWidget } from './TurnstileWidget';

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  workspaceId: string;
  workspaceName: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  /** True for platform owner/operator accounts that can open the admin dashboard. */
  isAdmin?: boolean;
}

const ATOM_DOMAIN_URL = 'https://www.atom.com/rm/0AIWo64LAP';
const CONTACT_EMAIL = 'dmarc@network-x-ai.win';

function AtomPromoSection() {
  const highlights = [
    'Explore premium and brandable domains',
    'Discover names for AI and technology startups',
    'Find unique business and website names',
    'Explore AI-powered naming tools',
    'Build a stronger digital brand',
  ];
  return (
    <aside
      className="surface overflow-hidden border border-[#1c2856] bg-[#07102b] text-white shadow-pop"
      aria-labelledby="atom-promo-title"
    >
      <div className="relative h-44 w-full sm:h-56 lg:h-64">
        <div
          className="absolute inset-0 bg-cover bg-center"
          style={{ backgroundImage: "url('/atom-domains-hero.webp')" }}
          role="img"
          aria-label="A creator with a laptop overlooking a futuristic city and a glowing holographic globe"
        />
        <div className="absolute inset-0 bg-gradient-to-r from-[#050b22] via-[#050b22]/55 to-transparent" />
        <div className="absolute left-4 top-4 flex items-center gap-2 rounded-full border border-white/20 bg-[#070f2d]/80 px-3 py-1.5 backdrop-blur-sm sm:left-5 sm:top-5">
          <span className="grid h-5 w-5 place-items-center rounded-full bg-gradient-to-br from-[#8b5cf6] to-[#4f46e5] text-[11px] font-bold text-white">
            A
          </span>
          <span className="text-xs font-semibold tracking-wide">atom.com</span>
        </div>
        <div className="absolute bottom-4 left-4 right-4 sm:bottom-5 sm:left-5 sm:right-5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#ffd978]">
            Premium domain names
          </p>
          <h2
            id="atom-promo-title"
            className="mt-1 max-w-md font-display text-xl font-semibold leading-tight tracking-tight text-white sm:text-2xl"
          >
            💎 Big ideas deserve powerful domain names!
          </h2>
        </div>
      </div>
      <div className="space-y-4 p-5 sm:p-6">
        <div>
          <p className="text-sm font-semibold text-white">
            Your next big idea starts with the perfect domain.
          </p>
          <p className="mt-1.5 text-xs leading-relaxed text-white/70">
            Every successful online business starts somewhere. Yours starts with the
            right name. Whether you&apos;re launching an AI startup, building an online
            store, creating a personal brand, or investing in digital assets, your domain
            name is part of your digital identity.
          </p>
        </div>
        <div className="rounded-control border border-white/10 bg-white/[0.04] p-3.5">
          <p className="flex items-start gap-2 text-xs leading-relaxed text-white/80">
            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#ffd978]" />
            <span>
              <span className="font-semibold text-white">Discover Atom</span>, your
              destination for premium domain names and branding solutions.
            </span>
          </p>
          <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
            {highlights.map((item) => (
              <li
                key={item}
                className="flex items-start gap-2 text-[11px] leading-relaxed text-white/75"
              >
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-xs italic leading-relaxed text-white/75">
          💡 Don&apos;t just launch a business. Build a brand people remember.
        </p>
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <a
            href={ATOM_DOMAIN_URL}
            target="_blank"
            rel="noreferrer sponsored"
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-full bg-gradient-to-r from-[#f3b63f] via-[#ffd978] to-[#e7a92b] px-5 text-sm font-bold text-[#10162e] shadow-[0_0_24px_rgba(255,205,100,0.25)] transition hover:brightness-105"
          >
            Discover premium domains today
            <ArrowRight className="h-4 w-4" />
          </a>
          <a
            href={ATOM_DOMAIN_URL}
            target="_blank"
            rel="noreferrer sponsored"
            className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-full border border-white/20 px-4 font-mono text-[11px] text-white/80 transition hover:border-white/40 hover:text-white"
          >
            atom.com/rm/0AIWo64LAP
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
        <p className="text-[10px] leading-relaxed text-white/50">
          #DomainNames #AIStartup #DigitalBusiness #Entrepreneurship #BrandBuilding
          #Startup2027 #AtomDomains
        </p>
      </div>
    </aside>
  );
}

const PAID_PLANS = PAID_PLAN_IDS.map((id) => PLANS[id]);
const CREDIT_PRICE_USD = CREDIT_PACKS.credits_10.priceUsd / CREDIT_PACKS.credits_10.credits;

function focusPricingTarget() {
  requestAnimationFrame(() => {
    document.getElementById('forgepilot-pricing')?.focus({ preventScroll: true });
  });
}

function focusFirstAuthField() {
  document
    .querySelector<HTMLElement>('#auth-card form input:not([type="hidden"]):not([disabled])')
    ?.focus({ preventScroll: true });
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const PROMO_FEATURES = [
  {
    title: '55 agents, one pipeline',
    body: 'Product planner, architect, frontend, backend, database, security, QA and more. Each agent owns its files. No collisions.',
  },
  {
    title: 'See the build as it runs',
    body: 'A live task graph shows every step, every agent and the critical path.',
  },
  {
    title: 'Verification before release',
    body: 'Security probes, automated tests and a repair loop run before you deploy.',
  },
  {
    title: 'Client approval built in',
    body: 'Share a read-only preview link. Your client comments and approves. You release the exact build they saw.',
  },
  {
    title: 'Live in minutes, with your own domain',
    body: 'Publish to Cloudflare Workers and connect a custom domain with HTTPS. Health checks watch your site and email you if something breaks.',
  },
  {
    title: 'Build more than websites',
    body: 'Apps, blogs, funnels, online stores, automations and AI agents.',
  },
];

function ForgePilotPromoSection({ onStart }: { onStart: () => void }) {
  return (
    <section
      aria-labelledby="forgepilot-promo-title"
      className="surface overflow-hidden border border-line shadow-pop"
    >
      <div className="space-y-6 p-5 sm:p-7">
        <div>
          <h1
            id="forgepilot-promo-title"
            className="max-w-xl font-display text-2xl font-semibold leading-tight tracking-tight text-text sm:text-3xl"
          >
            From one prompt to a live product.
          </h1>
          <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted">
            ForgePilot is an AI software factory. It plans, builds, tests and deploys your
            app with a team of 55 AI agents. You stay in control at every gate.
          </p>
        </div>

        <div className="flex flex-col gap-2.5 sm:flex-row">
          <button
            type="button"
            onClick={onStart}
            className="btn-primary justify-center"
          >
            Start building
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
          <a
            href="#forgepilot-features"
            className="inline-flex min-h-9 items-center justify-center rounded-control border border-line-strong px-4 text-sm font-medium text-text transition-colors hover:bg-surface-2"
          >
            See how it works
          </a>
        </div>

        <p className="text-xs text-muted">
          Built for solo founders and small engineering teams. Creating an account is free and
          needs no card; paid plans start at ${PLANS.basic.priceMonthlyUsd}/month.{' '}
          <a
            href="#forgepilot-pricing"
            onClick={focusPricingTarget}
            className="font-medium text-text underline hover:text-accent"
          >
            See pricing
          </a>
        </p>

        <ul id="forgepilot-features" className="grid scroll-mt-4 gap-3 sm:grid-cols-2">
          {PROMO_FEATURES.map((feature) => (
            <li
              key={feature.title}
              className="rounded-control border border-line bg-surface-2 p-3.5"
            >
              <p className="flex items-start gap-2 text-sm font-semibold text-text">
                <CheckCircle2
                  className="mt-0.5 h-4 w-4 shrink-0 text-accent"
                  aria-hidden="true"
                />
                {feature.title}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-muted">{feature.body}</p>
            </li>
          ))}
        </ul>

        <div className="rounded-control border border-line bg-surface-2 p-4">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-accent">
            Live example
          </h2>
          <p className="mt-1.5 text-sm font-semibold text-text">SLA Compliance Portal</p>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            Try a working app that ForgePilot built from one prompt. Add a record and filter
            the list. No sign-up needed; the demo resets on reload.
          </p>
          <a
            href="/demo"
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex min-h-9 items-center justify-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-text transition-colors hover:bg-surface-2"
          >
            Open the live demo
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </div>

        <div
          id="forgepilot-pricing"
          tabIndex={-1}
          className="scroll-mt-4 rounded-control border border-line bg-surface-2 p-4"
        >
          <h2 className="text-xs font-semibold uppercase tracking-wide text-accent">
            Pricing
          </h2>
          <p className="mt-1.5 text-sm leading-relaxed text-text">
            Creating an account is free. Builds need a paid plan or a Founding 100 slot. Paid
            plans start at{' '}
            <span className="font-semibold">${PLANS.basic.priceMonthlyUsd}/month</span>, and
            each app build costs one credit.
          </p>
          <ul className="mt-3 grid gap-2 sm:grid-cols-2">
            {PAID_PLANS.map((plan) => (
              <li
                key={plan.id}
                className="rounded-control border border-line bg-surface px-3 py-2.5"
              >
                <p className="flex items-baseline justify-between gap-2 text-sm font-semibold text-text">
                  <span>{plan.name}</span>
                  <span className="font-mono text-xs font-medium text-muted">
                    ${plan.priceMonthlyUsd}/month
                  </span>
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-muted">
                  {plan.creditsPerMonth} builds a month and up to {plan.livePreviews} live
                  previews at a time
                </p>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[11px] leading-relaxed text-muted">
            Extra credits cost ${CREDIT_PRICE_USD} each on a paid plan. Monthly credits reset
            each billing period. Cancel any time; the plan ends at the end of the paid month.
            Payments are processed by Stripe; prices are in US dollars.
          </p>
        </div>

        <div className="rounded-control border border-line bg-surface-2 p-4">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-accent">
            Founding 100
          </h2>
          <p className="mt-1.5 text-sm leading-relaxed text-text">
            The first 100 subscribers can each claim one ready-made app and have ForgePilot
            build it for free. You bring your own integration keys.
          </p>
        </div>

        <p className="text-xs leading-relaxed text-muted">
          Questions about plans, refunds or setup before you sign up?{' '}
          <a
            href={`mailto:${CONTACT_EMAIL}`}
            className="font-medium text-text underline hover:text-accent"
          >
            Email {CONTACT_EMAIL}
          </a>
          .
        </p>

        <div className="border-t border-line pt-5">
          <h2 className="font-display text-lg font-semibold leading-tight tracking-tight text-text">
            You bring the idea. ForgePilot builds the rest.
          </h2>
          <button
            type="button"
            onClick={onStart}
            className="btn-primary mt-3 justify-center"
          >
            Start building
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}

type Mode =
  | 'signin'
  | 'signup'
  | 'forgot'
  | 'reset'
  | 'verify'
  | 'verify-new-link'
  | 'verify-pending'
  | 'twofactor';

export interface AuthScreenProps {
  onSignedIn: (user: AuthUser) => void;
  initialMode?: Mode;
  resetToken?: string;
  verifyToken?: string;
  inviteToken?: string;
  initialNotice?: string | null;
  turnstileSiteKey?: string;
}

interface InvitePreview {
  email: string;
  role: string;
  workspaceName: string;
  expiresAt: number;
}

export function AuthScreen({
  onSignedIn,
  initialMode = 'signup',
  resetToken = '',
  verifyToken = '',
  inviteToken = '',
  initialNotice = null,
  turnstileSiteKey = '',
}: AuthScreenProps) {
  const [mode, setMode] = useState<Mode>(
    initialMode === 'reset' && !resetToken
      ? 'signin'
      : initialMode === 'verify' && !verifyToken
        ? 'signin'
        : initialMode
  );
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice);
  const [busy, setBusy] = useState(false);
  const [canResend, setCanResend] = useState(false);
  const [challengeToken, setChallengeToken] = useState('');
  const [code, setCode] = useState('');
  const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [inviteLookupFailed, setInviteLookupFailed] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileReset, setTurnstileReset] = useState(0);
  const [pendingFromVerifyLink, setPendingFromVerifyLink] = useState(false);
  const modeRef = useRef(mode);

  const siteKey = turnstileSiteKey.trim();
  const turnstileRequired = Boolean(siteKey);
  const changeMode = (next: Mode) => {
    modeRef.current = next;
    setMode(next);
  };
  const resetTurnstile = () => {
    setTurnstileToken('');
    setTurnstileReset((count) => count + 1);
  };
  const openNewVerificationLinkForm = () => {
    resetTurnstile();
    changeMode('verify-new-link');
    requestAnimationFrame(() => document.getElementById('auth-email')?.focus());
  };
  const clearVerifyTokenFromUrl = () => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('verify_email_token')) return;
    url.searchParams.delete('verify_email_token');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
  };

  useEffect(() => {
    if (!inviteToken) return;
    let cancelled = false;
    fetch(`/api/team/invites/lookup?token=${encodeURIComponent(inviteToken)}`, {
      cache: 'no-store',
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as
          | { invite?: InvitePreview }
          | null;
        if (cancelled) return;
        if (!res.ok || !data?.invite) {
          setInviteLookupFailed(true);
          return;
        }
        setInvite(data.invite);
        setInviteLookupFailed(false);
        setEmail((current) => current || data.invite!.email);
      })
      .catch(() => {
        if (!cancelled) setInviteLookupFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [inviteToken]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (mode === 'verify-new-link') {
      await resendVerification();
      return;
    }

    if (mode === 'reset') {
      if (!resetToken) {
        setError('This reset link is incomplete. Request a new link.');
        return;
      }
      if (password !== confirmPassword) {
        setError('The two passwords do not match.');
        return;
      }
    }
    if (mode === 'verify' && !verifyToken) {
      setError('This verification link is incomplete. Request a new link.');
      return;
    }
    if (mode === 'twofactor' && !challengeToken) {
      setError('This sign-in attempt expired. Sign in with your password again.');
      changeMode('signin');
      return;
    }
    if ((mode === 'signup' || mode === 'forgot') && turnstileRequired && !turnstileToken) {
      setError('Complete the bot check and try again.');
      return;
    }

    setBusy(true);
    setError(null);
    setNotice(null);

    try {
      if (mode === 'verify') {
        const response = await fetch('/api/auth/verify-email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: verifyToken }),
        });
        const data = (await response.json().catch(() => null)) as
          | { message?: string; error?: string; code?: string }
          | null;
        if (!response.ok) {
          if (modeRef.current !== 'verify') return;
          setError(data?.error || `The server responded with HTTP ${response.status}.`);
          if (data?.code === 'invalid_verification_token') openNewVerificationLinkForm();
          return;
        }
        const next = new URLSearchParams({ verified: 'done' });
        if (inviteToken) next.set('invite_token', inviteToken);
        window.location.assign(`/?${next.toString()}`);
        return;
      }

      if (mode === 'twofactor') {
        const response = await fetch('/api/auth/login/2fa', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challengeToken, code }),
        });
        const data = (await response.json().catch(() => null)) as
          | { user?: AuthUser; error?: string; code?: string }
          | null;
        if (!response.ok || !data?.user) {
          setError(data?.error || `The server responded with HTTP ${response.status}.`);
          if (data?.code === 'invalid_challenge' || data?.code === 'too_many_attempts') {
            setChallengeToken('');
            setCode('');
            changeMode('signin');
          }
          return;
        }
        setCode('');
        setChallengeToken('');
        onSignedIn(data.user);
        return;
      }

      if (mode === 'forgot') {
        const response = await fetch('/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, turnstileToken: turnstileToken || undefined }),
        });
        const data = (await response.json().catch(() => null)) as
          | { message?: string; error?: string }
          | null;
        if (!response.ok) {
          setError(data?.error || `The server responded with HTTP ${response.status}.`);
          return;
        }
        setNotice(
          data?.message ||
            'If an account exists for that email, we sent a password reset link.'
        );
        return;
      }

      if (mode === 'reset') {
        const response = await fetch('/api/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: resetToken, password }),
        });
        const data = (await response.json().catch(() => null)) as
          | { message?: string; error?: string }
          | null;
        if (!response.ok) {
          setError(data?.error || `The server responded with HTTP ${response.status}.`);
          return;
        }
        window.location.assign('/?reset=done');
        return;
      }

      if (mode === 'signup') {
        const response = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            password,
            name: name || undefined,
            inviteToken: inviteToken || undefined,
            turnstileToken: turnstileToken || undefined,
          }),
        });
        const data = (await response.json().catch(() => null)) as
          | {
              user?: AuthUser;
              message?: string;
              error?: string;
              code?: string;
              verificationSent?: boolean;
            }
          | null;
        if (!response.ok) {
          setError(data?.error || `The server responded with HTTP ${response.status}.`);
          return;
        }
        if (data?.user) {
          onSignedIn(data.user);
          return;
        }
        setCanResend(false);
        setPassword('');
        setConfirmPassword('');
        if (data?.verificationSent === false) {
          setNotice(
            data.message ||
              'The account is created, but the verification email was not sent. Ask the site operator to check mail settings, then use Resend verification email.'
          );
        }
        setPendingFromVerifyLink(false);
        changeMode('verify-pending');
        return;
      }

      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = (await response.json().catch(() => null)) as
        | {
            user?: AuthUser;
            message?: string;
            error?: string;
            code?: string;
            twoFactorRequired?: boolean;
            challengeToken?: string;
          }
        | null;

      if (!response.ok) {
        setError(data?.error || `The server responded with HTTP ${response.status}.`);
        const nextCanResend = response.status === 403 && data?.code === 'email_not_verified';
        if (nextCanResend !== canResend) resetTurnstile();
        setCanResend(nextCanResend);
        return;
      }
      if (data?.twoFactorRequired) {
        if (!data.challengeToken) {
          setError('Could not start two-step sign-in. Please retry.');
          return;
        }
        setCanResend(false);
        setChallengeToken(data.challengeToken);
        setCode('');
        changeMode('twofactor');
        setError(null);
        setNotice(null);
        return;
      }
      if (!data?.user) {
        setError(data?.error || `The server responded with HTTP ${response.status}.`);
        return;
      }
      onSignedIn(data.user);
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      if (mode === 'signup' || mode === 'forgot') resetTurnstile();
      setBusy(false);
    }
  };

  const resendVerification = async () => {
    if (busy) return;
    if (!email.trim()) {
      setError('Enter the email for your account first.');
      return;
    }
    if (turnstileRequired && !turnstileToken) {
      setError('Complete the bot check and try again.');
      return;
    }
    const requestMode = modeRef.current;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          inviteToken: inviteToken || undefined,
          turnstileToken: turnstileToken || undefined,
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | { message?: string; error?: string; verificationSent?: boolean }
        | null;
      if (modeRef.current !== requestMode) return;
      if (!response.ok) {
        setError(data?.error || `The server responded with HTTP ${response.status}.`);
        return;
      }
      const nextNotice =
        data?.verificationSent === false
          ? 'The email was not sent. Ask the site operator to check mail settings, then retry.'
          : data?.message ||
            'If an account exists for that email, we sent an email with the next step.';
      if (requestMode === 'verify-new-link') {
        if (data?.verificationSent === false) setNotice(nextNotice);
        setCanResend(false);
        setPendingFromVerifyLink(true);
        changeMode('verify-pending');
        clearVerifyTokenFromUrl();
        return;
      }
      setNotice(nextNotice);
    } catch {
      if (modeRef.current === requestMode) {
        setError('Could not reach the server. Check your connection and try again.');
      }
    } finally {
      resetTurnstile();
      setBusy(false);
    }
  };

  const switchMode = (next: Mode) => {
    changeMode(next);
    resetTurnstile();
    setError(null);
    setNotice(null);
    setConfirmPassword('');
    setCanResend(false);
    setPendingFromVerifyLink(false);
    if (next !== 'twofactor') {
      setChallengeToken('');
      setCode('');
    }
  };

  const handlePromoStart = () => {
    // Focus an existing field inside the click so mobile keyboards open on the tap.
    focusFirstAuthField();
    switchMode('signup');
    // Wait for the create-account form to render before scrolling and focusing.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        focusFirstAuthField();
        document.getElementById('auth-card')?.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'start',
        });
      });
    });
  };

  const showTabs = mode === 'signin' || mode === 'signup';
  const showEmail = mode !== 'reset' && mode !== 'verify' && mode !== 'twofactor';
  const showPassword = mode === 'signin' || mode === 'signup' || mode === 'reset';
  const showConfirm = mode === 'reset';
  const formTurnstileAction =
    mode === 'signup'
      ? TURNSTILE_ACTIONS.signup
      : mode === 'forgot'
        ? TURNSTILE_ACTIONS.forgotPassword
        : mode === 'verify-new-link' || (mode === 'signin' && canResend)
          ? TURNSTILE_ACTIONS.resendVerification
          : null;
  const submitNeedsTurnstile =
    mode === 'signup' || mode === 'forgot' || mode === 'verify-new-link';
  const turnstileBlocked = submitNeedsTurnstile && turnstileRequired && !turnstileToken;

  const submitLabel =
    mode === 'twofactor'
      ? 'Verify and sign in'
      : mode === 'forgot'
        ? 'Send reset link'
        : mode === 'reset'
          ? 'Set new password'
          : mode === 'verify-new-link'
            ? 'Send new verification link'
            : mode === 'verify'
              ? 'Verify email'
              : mode === 'signin'
                ? 'Sign in to workspace'
                : 'Create workspace';

  const errorBox = error && (
    <p
      role="alert"
      className="rounded-control border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
    >
      {error}
    </p>
  );

  const noticeBox = notice && !error && (
    <p
      role="status"
      className="rounded-control border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800"
    >
      {notice}
    </p>
  );

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-10">
      <div className="grid w-full max-w-6xl items-center gap-8 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <div className="w-full max-w-md justify-self-center lg:justify-self-end">
        <div className="mb-6 flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-control bg-ink text-white">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <p className="font-display text-lg font-semibold tracking-tight text-text">ForgePilot</p>
            <p className="text-xs text-muted">Your own AI software factory</p>
          </div>
        </div>

        <div id="auth-card" className="surface scroll-mt-4 p-6">
          {inviteToken && mode !== 'twofactor' && mode !== 'verify-pending' && (
            <div className="mb-4 rounded-control border border-blue-200 bg-blue-50 px-3 py-2 text-xs leading-relaxed text-blue-900">
              {invite ? (
                <>
                  You are invited to join{' '}
                  <span className="font-semibold">{invite.workspaceName}</span> as{' '}
                  <span className="font-semibold">{invite.role}</span>. Sign in or create an
                  account with <span className="font-medium">{invite.email}</span> to accept.
                </>
              ) : inviteLookupFailed ? (
                'This invite link is invalid or has expired. Ask the workspace owner for a new invite.'
              ) : (
                'Checking your invite link…'
              )}
            </div>
          )}

          {mode === 'verify-pending' ? (
            <div className="space-y-4">
              <div>
                <h2 className="font-display text-lg font-semibold text-text">Check your email</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted">
                  If this address is new or not verified yet, we sent a verification link to{' '}
                  <span className="font-medium text-text">{email || 'your email'}</span>. If
                  you already have an account, we sent sign-in help and a password reset link.
                  Check your inbox to continue.
                  {inviteToken
                    ? ' The verification link brings you back to this invite.'
                    : ''}
                </p>
              </div>

              {errorBox}
              {noticeBox}

              <div className="space-y-2 rounded-control border border-line bg-surface-2 p-3 text-[11px] leading-relaxed text-muted">
                <p>
                  <span className="font-medium text-text">No email after a minute?</span> Check
                  Spam or Junk and make sure the address is correct. Then use the resend button
                  below. Links work once; verification links expire after 24 hours and reset
                  links after 30 minutes.
                </p>
                <p>
                  <span className="font-medium text-text">Already have an account?</span> Sign
                  in with your password instead. If you forgot it, use Forgot password? on the
                  sign-in screen.
                </p>
              </div>

              <TurnstileWidget
                siteKey={siteKey}
                action={TURNSTILE_ACTIONS.resendVerification}
                resetKey={turnstileReset}
                onToken={setTurnstileToken}
              />

              <button
                type="button"
                onClick={resendVerification}
                disabled={busy || (turnstileRequired && !turnstileToken)}
                className="btn-primary w-full justify-center"
              >
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Mail className="h-4 w-4" aria-hidden="true" />
                )}
                {busy ? 'Working…' : 'Resend verification email'}
              </button>

              <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
                <button
                  type="button"
                  onClick={() => switchMode('signin')}
                  className="rounded px-2 py-1.5 font-medium text-muted underline hover:text-text"
                >
                  Sign in instead
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEmail('');
                    switchMode(pendingFromVerifyLink ? 'verify-new-link' : 'signup');
                    requestAnimationFrame(() => document.getElementById('auth-email')?.focus());
                  }}
                  className="rounded px-2 py-1.5 text-muted underline hover:text-text"
                >
                  Use a different email
                </button>
              </div>
            </div>
          ) : (
            <>
              {showTabs && (
                <div className="mb-5 rounded-control border border-line bg-surface-2 px-3 py-2 text-[11px] leading-relaxed text-muted">
                  <span className="font-medium text-text">Free to create an account.</span>{' '}
                  Builds need a paid plan or a Founding 100 slot; plans start at $
                  {PLANS.basic.priceMonthlyUsd}/month.{' '}
                  <a
                    href="#forgepilot-pricing"
                    onClick={focusPricingTarget}
                    className="whitespace-nowrap font-medium text-text underline hover:text-accent"
                  >
                    See pricing
                  </a>
                  {' · '}
                  <a
                    href={`mailto:${CONTACT_EMAIL}`}
                    className="whitespace-nowrap font-medium text-text underline hover:text-accent"
                  >
                    Contact
                  </a>
                </div>
              )}

              {showTabs && (
                <div className="mb-5 flex rounded-control border border-line bg-surface-2 p-1">
                  <button
                    type="button"
                    onClick={() => switchMode('signin')}
                    aria-pressed={mode === 'signin'}
                    className={`flex-1 rounded-[6px] px-3 py-2 text-sm font-medium transition-colors ${
                      mode === 'signin'
                        ? 'bg-surface text-text shadow-sm'
                        : 'text-muted hover:text-text'
                    }`}
                  >
                    Sign in
                  </button>
                  <button
                    type="button"
                    onClick={() => switchMode('signup')}
                    aria-pressed={mode === 'signup'}
                    className={`flex-1 rounded-[6px] px-3 py-2 text-sm font-medium transition-colors ${
                      mode === 'signup'
                        ? 'bg-surface text-text shadow-sm'
                        : 'text-muted hover:text-text'
                    }`}
                  >
                    Create account
                  </button>
                </div>
              )}

              {mode === 'forgot' && (
                <div className="mb-5">
                  <h2 className="font-display text-lg font-semibold text-text">Reset your password</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted">
                    Enter the email for your account. We will send a one-time reset link.
                  </p>
                </div>
              )}

              {mode === 'reset' && (
                <div className="mb-5">
                  <h2 className="font-display text-lg font-semibold text-text">
                    Choose a new password
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted">
                    Reset links work once and expire after 30 minutes.
                  </p>
                </div>
              )}

              {(mode === 'verify' || mode === 'verify-new-link') && (
                <div className="mb-5">
                  <h2 className="font-display text-lg font-semibold text-text">
                    {mode === 'verify-new-link'
                      ? 'Request a new verification link'
                      : 'Verify your email'}
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted">
                    {mode === 'verify-new-link'
                      ? 'Enter the email for your account. We will email the next step to verify it or reset your password.'
                      : 'Use the button below to prove this email address belongs to you.'}
                  </p>
                </div>
              )}

              {mode === 'twofactor' && (
                <div className="mb-5">
                  <h2 className="font-display text-lg font-semibold text-text">
                    Two-step sign-in
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted">
                    Enter the 6-digit code from your authenticator app. You can also enter one of
                    your recovery codes.
                  </p>
                </div>
              )}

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

                {showEmail && (
                  <div>
                    <label
                      htmlFor="auth-email"
                      className="mb-1 block text-xs font-semibold text-text"
                    >
                      Email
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
                        placeholder="name@example.com"
                        aria-describedby={
                          mode === 'signup'
                            ? 'auth-email-note auth-email-existing'
                            : mode === 'verify-new-link'
                              ? 'auth-verify-email-note'
                              : undefined
                        }
                      />
                    </div>
                    {mode === 'verify-new-link' && (
                      <p
                        id="auth-verify-email-note"
                        className="mt-1 text-[11px] leading-relaxed text-muted"
                      >
                        Check Spam or Junk if the new link does not arrive after a minute.
                      </p>
                    )}
                    {mode === 'signup' && (
                      <>
                        <p
                          id="auth-email-note"
                          className="mt-1 text-[11px] leading-relaxed text-muted"
                        >
                          Any email address works, including Gmail, Outlook, Yahoo and other
                          personal email.
                        </p>
                        <p
                          id="auth-email-existing"
                          className="mt-1 text-[11px] leading-relaxed text-muted"
                        >
                          Already have an account?{' '}
                          <button
                            type="button"
                            onClick={() => switchMode('signin')}
                            className="font-medium text-text underline hover:text-accent"
                          >
                            Sign in
                          </button>{' '}
                          instead. If you forgot your password,{' '}
                          <button
                            type="button"
                            onClick={() => switchMode('forgot')}
                            className="font-medium text-text underline hover:text-accent"
                          >
                            reset it
                          </button>
                          .
                        </p>
                      </>
                    )}
                  </div>
                )}

                {showPassword && (
                  <div>
                    <label
                      htmlFor="auth-password"
                      className="mb-1 block text-xs font-semibold text-text"
                    >
                      {mode === 'reset' ? 'New password' : 'Password'}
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
                        minLength={mode === 'signin' ? undefined : 8}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                        className="field w-full pl-9"
                        placeholder={
                          mode === 'signin' ? 'Your password' : 'At least 8 characters'
                        }
                      />
                    </div>
                    {mode === 'signin' && (
                      <div className="mt-1.5 flex justify-end">
                        <button
                          type="button"
                          onClick={() => switchMode('forgot')}
                          className="text-xs font-medium text-muted underline hover:text-text"
                        >
                          Forgot password?
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {showConfirm && (
                  <div>
                    <label
                      htmlFor="auth-confirm-password"
                      className="mb-1 block text-xs font-semibold text-text"
                    >
                      Confirm new password
                    </label>
                    <div className="relative">
                      <Lock
                        className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                        aria-hidden="true"
                      />
                      <input
                        id="auth-confirm-password"
                        type="password"
                        required
                        minLength={8}
                        value={confirmPassword}
                        onChange={(event) => setConfirmPassword(event.target.value)}
                        autoComplete="new-password"
                        className="field w-full pl-9"
                        placeholder="Repeat your new password"
                      />
                    </div>
                  </div>
                )}

                {mode === 'twofactor' && (
                  <div>
                    <label
                      htmlFor="auth-twofactor-code"
                      className="mb-1 block text-xs font-semibold text-text"
                    >
                      Code
                    </label>
                    <div className="relative">
                      <KeyRound
                        className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                        aria-hidden="true"
                      />
                      <input
                        id="auth-twofactor-code"
                        type="text"
                        required
                        value={code}
                        onChange={(event) => setCode(event.target.value)}
                        autoComplete="one-time-code"
                        autoFocus
                        className="field w-full pl-9 font-mono"
                        placeholder="123456 or recovery code"
                      />
                    </div>
                  </div>
                )}

                {errorBox}
                {noticeBox}

                {formTurnstileAction && (
                  <TurnstileWidget
                    siteKey={siteKey}
                    action={formTurnstileAction}
                    resetKey={turnstileReset}
                    onToken={setTurnstileToken}
                  />
                )}

                {canResend && mode === 'signin' && (
                  <button
                    type="button"
                    onClick={resendVerification}
                    disabled={busy || (turnstileRequired && !turnstileToken)}
                    className="w-full text-center text-xs font-medium text-muted underline hover:text-text"
                  >
                    Resend verification email
                  </button>
                )}

                {mode === 'signup' && (
                  <div
                    id="auth-signup-verification-note"
                    className="rounded-control border border-line bg-surface-2 px-3 py-2 text-[11px] leading-relaxed text-muted"
                  >
                    <span className="font-medium text-text">
                      We email you a verification link.
                    </span>{' '}
                    Open the link before you sign in. If it does not arrive, check Spam or Junk
                    and use Resend verification email on the next screen.
                  </div>
                )}

                {mode === 'signup' && (
                  <p className="text-[11px] leading-relaxed text-muted">
                    By creating an account, you agree to our{' '}
                    <a
                      href="/terms"
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-text underline hover:text-accent"
                    >
                      Terms of Service
                    </a>{' '}
                    and{' '}
                    <a
                      href="/privacy"
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-text underline hover:text-accent"
                    >
                      Privacy Policy
                    </a>
                    . See our{' '}
                    <a
                      href="/refunds"
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-text underline hover:text-accent"
                    >
                      Refund and Cancellation Policy
                    </a>
                    .
                  </p>
                )}

                <button
                  type="submit"
                  disabled={busy || turnstileBlocked}
                  aria-describedby={mode === 'signup' ? 'auth-signup-verification-note' : undefined}
                  className="btn-primary w-full justify-center"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : mode === 'verify-new-link' ? (
                    <Mail className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  )}
                  {busy ? 'Working…' : submitLabel}
                </button>
              </form>

              {(mode === 'forgot' || mode === 'reset') && (
                <button
                  type="button"
                  onClick={() => switchMode('signin')}
                  className="mt-4 w-full text-center text-xs font-medium text-muted underline hover:text-text"
                >
                  Back to sign in
                </button>
              )}

              {(mode === 'verify' || mode === 'verify-new-link') && (
                <div className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
                  {mode === 'verify' ? (
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setNotice(null);
                        openNewVerificationLinkForm();
                      }}
                      className="rounded px-2 py-1.5 font-medium text-muted underline hover:text-text"
                    >
                      Request a new link
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setNotice(null);
                        resetTurnstile();
                        changeMode('verify');
                      }}
                      className="rounded px-2 py-1.5 font-medium text-muted underline hover:text-text"
                    >
                      Verify this link instead
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => switchMode('signin')}
                    className="rounded px-2 py-1.5 font-medium text-muted underline hover:text-text"
                  >
                    Back to sign in
                  </button>
                </div>
              )}

              {mode === 'twofactor' && (
                <button
                  type="button"
                  onClick={() => switchMode('signin')}
                  className="mt-4 w-full text-center text-xs font-medium text-muted underline hover:text-text"
                >
                  Use a different account
                </button>
              )}

              <p className="mt-4 text-xs leading-relaxed text-muted">
                {mode === 'signup'
                  ? 'Each account gets its own workspace after you verify your email: builds, agent settings and history stay private to it.'
                  : mode === 'forgot'
                    ? 'We give the same reply for every address so nobody can test which emails have accounts.'
                    : mode === 'reset'
                      ? 'After the change, every old session is signed out.'
                      : mode === 'verify-new-link'
                        ? 'The new link works once and expires after 24 hours. After it works, sign in with your password.'
                        : mode === 'verify'
                          ? 'This link works once and expires after 24 hours. After it works, sign in with your password. If the link is invalid or expired, use Request a new link.'
                          : mode === 'twofactor'
                            ? 'An authenticator code works once. Recovery codes work once each.'
                            : 'Sessions stay signed in for 30 days on this device.'}
              </p>

              <nav
                aria-label="Policies"
                className="mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] text-muted"
              >
                <a href="/terms" className="underline hover:text-text">
                  Terms
                </a>
                <span aria-hidden="true">·</span>
                <a href="/privacy" className="underline hover:text-text">
                  Privacy
                </a>
                <span aria-hidden="true">·</span>
                <a href="/refunds" className="underline hover:text-text">
                  Refund &amp; cancellation
                </a>
                <span aria-hidden="true">·</span>
                <a href={`mailto:${CONTACT_EMAIL}`} className="underline hover:text-text">
                  Contact
                </a>
              </nav>
            </>
          )}
        </div>
        </div>
        <div className="space-y-6">
          <ForgePilotPromoSection
            onStart={handlePromoStart}
          />
          <AtomPromoSection />
        </div>
      </div>
    </main>
  );
}
