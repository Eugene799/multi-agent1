import React from 'react';
import Link from 'next/link';

export const LEGAL_CONTACT_EMAIL = 'dmarc@network-x-ai.win';
export const LEGAL_LAST_UPDATED = 'December 21, 2026';

const POLICY_LINKS = [
  { href: '/terms', label: 'Terms of Service' },
  { href: '/privacy', label: 'Privacy Policy' },
  { href: '/refunds', label: 'Refund and Cancellation Policy' },
] as const;

export function LegalPage({
  title,
  summary,
  current,
  children,
}: {
  title: string;
  summary: string;
  current: '/terms' | '/privacy' | '/refunds';
  children: React.ReactNode;
}) {
  return (
    <main className="min-h-screen bg-canvas text-text">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-5 py-4">
          <Link href="/" className="font-display text-base font-semibold text-text">
            ForgePilot
          </Link>
          <nav
            aria-label="Policies"
            className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-medium text-muted"
          >
            {POLICY_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                aria-current={link.href === current ? 'page' : undefined}
                className={
                  link.href === current
                    ? 'text-text underline underline-offset-4'
                    : 'hover:text-text hover:underline'
                }
              >
                {link.label}
              </Link>
            ))}
          </nav>
        </div>
      </header>

      <div className="mx-auto max-w-4xl px-5 py-10">
        <p className="eyebrow">Legal</p>
        <h1 className="mt-2 font-display text-3xl font-semibold tracking-tight text-text sm:text-4xl">
          {title}
        </h1>
        <p className="mt-3 max-w-3xl text-sm leading-relaxed text-muted">{summary}</p>
        <p className="mt-2 text-xs text-muted">Last updated: {LEGAL_LAST_UPDATED}</p>

        <article className="mt-8 space-y-8">{children}</article>

        <footer className="mt-10 border-t border-line pt-5 text-xs leading-relaxed text-muted">
          <p>
            Questions about this policy? Email{' '}
            <a
              href={`mailto:${LEGAL_CONTACT_EMAIL}`}
              className="font-medium text-text underline hover:text-accent"
            >
              {LEGAL_CONTACT_EMAIL}
            </a>
            .
          </p>
          <p className="mt-2">
            <Link href="/" className="underline hover:text-text">
              Back to ForgePilot
            </Link>
          </p>
        </footer>
      </div>
    </main>
  );
}

export function LegalSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-2.5">
      <h2 className="font-display text-lg font-semibold text-text">{title}</h2>
      <div className="legal-copy">{children}</div>
    </section>
  );
}
