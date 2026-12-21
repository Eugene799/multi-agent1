'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { CustomDomainRecord } from '@/lib/forgepilot/custom-domain';

interface CustomDomainPanelProps {
  projectId: string;
  projectName: string;
  published: boolean;
  role?: string;
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; domains: CustomDomainRecord[] };

type Busy = '' | 'create' | 'check' | 'disconnect';

function statusLabel(domain: CustomDomainRecord): string {
  switch (domain.status) {
    case 'active':
      return 'Live';
    case 'pending_dns':
      return 'Waiting for name servers';
    case 'pending_certificate':
      return 'Connected';
    case 'error':
      return 'Needs attention';
  }
}

function statusTone(domain: CustomDomainRecord): string {
  switch (domain.status) {
    case 'active':
      return 'bg-[#ecfdf5] text-[#065f46] border-[#a7f3d0]';
    case 'error':
      return 'bg-[#fef2f2] text-[#991b1b] border-[#fecaca]';
    default:
      return 'bg-[#fffbeb] text-[#92400e] border-[#fde68a]';
  }
}

function statusDetail(domain: CustomDomainRecord): string {
  switch (domain.status) {
    case 'active':
      return 'This address serves the published app over secure HTTPS.';
    case 'pending_dns':
      return 'Your domain is saved in Cloudflare. It goes live after the name servers at your registrar point to Cloudflare.';
    case 'pending_certificate':
      return 'The address is connected to the app. Cloudflare is issuing the HTTPS certificate, which can take a few minutes.';
    case 'error':
      return 'Cloudflare needs attention before this address can go live. Click Check status to try again.';
  }
}

async function fetchDomains(projectId: string): Promise<CustomDomainRecord[]> {
  const response = await fetch(
    `/api/deploy/domains?projectId=${encodeURIComponent(projectId)}`,
    { cache: 'no-store' }
  );
  const payload = (await response.json().catch(() => null)) as {
    domains?: CustomDomainRecord[];
    error?: string;
  } | null;
  if (!response.ok || !Array.isArray(payload?.domains)) {
    throw new Error(
      payload?.error ||
        `Could not load custom web addresses (HTTP ${response.status}).`
    );
  }
  return payload.domains;
}

/**
 * Connects an address the user owns to the published app. Cloudflare issues
 * the HTTPS certificate when the Worker custom domain is attached.
 */
export function CustomDomainPanel({
  projectId,
  projectName,
  published,
  role,
}: CustomDomainPanelProps) {
  const [state, setState] = useState<PanelState>({ kind: 'loading' });
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState<Busy>('');
  const [busyId, setBusyId] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const canEdit = role !== 'viewer';

  const load = useCallback(async (): Promise<boolean> => {
    setState({ kind: 'loading' });
    try {
      const domains = await fetchDomains(projectId);
      setState({ kind: 'ready', domains });
      return true;
    } catch (loadError) {
      setState({
        kind: 'error',
        message:
          loadError instanceof Error
            ? loadError.message
            : 'Could not load custom web addresses.',
      });
      return false;
    }
  }, [projectId]);

  useEffect(() => {
    let active = true;
    void fetchDomains(projectId)
      .then((domains) => {
        if (active) setState({ kind: 'ready', domains });
      })
      .catch((loadError: unknown) => {
        if (!active) return;
        setState({
          kind: 'error',
          message:
            loadError instanceof Error
              ? loadError.message
              : 'Could not load custom web addresses.',
        });
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  const handleConnect = async (event: React.FormEvent) => {
    event.preventDefault();
    setNotice('');
    setError('');
    if (!address.trim()) {
      setError('Enter the web address you own, for example app.example.com.');
      return;
    }
    if (!published) {
      setError('Publish this app first. After it has a live address, connect your own web address.');
      return;
    }
    setBusy('create');
    try {
      const response = await fetch('/api/deploy/domains', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, hostname: address.trim() }),
      });
      const payload = (await response.json().catch(() => null)) as {
        domain?: CustomDomainRecord;
        message?: string;
        warning?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not connect the web address (HTTP ${response.status}).`
        );
        await load();
        return;
      }
      setAddress('');
      setNotice(payload?.warning || payload?.message || 'Web address saved.');
      await load();
    } catch {
      setError('Could not reach the server. The web address was not connected.');
    } finally {
      setBusy('');
    }
  };

  const handleCheck = async (domain: CustomDomainRecord) => {
    setNotice('');
    setError('');
    setBusy('check');
    setBusyId(domain.id);
    try {
      const response = await fetch(
        `/api/deploy/domains/${encodeURIComponent(domain.id)}/check`,
        { method: 'POST' }
      );
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        warning?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not check the web address (HTTP ${response.status}).`
        );
        await load();
        return;
      }
      setNotice(
        payload?.warning ||
          payload?.message ||
          `${domain.hostname} status was checked.`
      );
      await load();
    } catch {
      setError('Could not reach the server. The web address status was not checked.');
    } finally {
      setBusy('');
      setBusyId('');
    }
  };

  const handleDisconnect = async (domain: CustomDomainRecord) => {
    setNotice('');
    setError('');
    setBusy('disconnect');
    setBusyId(domain.id);
    try {
      const response = await fetch(
        `/api/deploy/domains/${encodeURIComponent(domain.id)}`,
        { method: 'DELETE' }
      );
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not disconnect the web address (HTTP ${response.status}).`
        );
        await load();
        return;
      }
      setNotice(payload?.message || `${domain.hostname} was disconnected.`);
      await load();
    } catch {
      setError('Could not reach the server. The web address was not disconnected.');
    } finally {
      setBusy('');
      setBusyId('');
    }
  };

  const copyNameServers = async (domain: CustomDomainRecord) => {
    try {
      await navigator.clipboard.writeText(domain.nameServers.join('\n'));
      setCopiedId(domain.id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === domain.id ? '' : current));
      }, 1800);
    } catch {
      setError('Could not copy the name servers. Select and copy them by hand.');
    }
  };

  const domains = state.kind === 'ready' ? state.domains : [];

  return (
    <section className="surface p-6 space-y-4" data-testid="custom-domain-panel">
      <div className="flex flex-col gap-3 border-b border-line pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow">Custom domain</p>
          <h2 className="mt-1 text-base font-semibold text-text">
            3. Custom web address &amp; HTTPS
          </h2>
          <p className="mt-0.5 max-w-2xl text-xs text-muted">
            Connect a web address you own to {projectName}. ForgePilot adds the
            domain to Cloudflare, gives you name servers for your registrar,
            connects it to the published app and turns on HTTPS.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy !== ''}
          className="btn-secondary px-3 py-1.5 text-xs"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${state.kind === 'loading' ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {notice && (
        <p
          role="status"
          className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-medium text-blue-900"
        >
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900"
        >
          {error}
        </p>
      )}

      {!published && (
        <p
          data-testid="custom-domain-publish-first"
          className="rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-xs text-[#92400e]"
        >
          Publish this app first. After it has a live address, connect your own
          web address here.
        </p>
      )}

      {role === 'viewer' && (
        <p className="text-[11px] text-muted">
          Read-only accounts can view custom web addresses, but cannot connect
          or disconnect them.
        </p>
      )}

      <form onSubmit={handleConnect} className="space-y-2">
        <label
          htmlFor="custom-domain-address"
          className="block text-xs font-semibold text-text"
        >
          Your web address
        </label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="custom-domain-address"
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="app.example.com"
            disabled={!canEdit || !published || busy !== ''}
            className="min-w-0 flex-1 rounded-lg border border-line-strong bg-surface px-3 py-2 font-mono text-xs text-text disabled:opacity-60"
          />
          <button
            type="submit"
            data-testid="connect-custom-domain"
            disabled={!canEdit || !published || busy !== ''}
            className="btn-primary inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs disabled:opacity-50"
          >
            {busy === 'create' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5" />
            )}
            {busy === 'create'
              ? 'Connecting…'
              : 'Connect web address & turn on HTTPS'}
          </button>
        </div>
        <p className="text-[11px] text-muted">
          Enter the domain or subdomain you own, such as example.com or
          app.example.com. You keep control of the domain at your registrar.
        </p>
      </form>

      {state.kind === 'loading' && (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-3 py-3 text-xs text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading custom web addresses…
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

      {state.kind === 'ready' && domains.length === 0 && (
        <p className="text-xs text-muted">
          No custom web address is connected to this app yet.
        </p>
      )}

      {state.kind === 'ready' && domains.length > 0 && (
        <ul className="space-y-3">
          {domains.map((domain) => {
            const checking = busy === 'check' && busyId === domain.id;
            const disconnecting = busy === 'disconnect' && busyId === domain.id;
            const httpsOn =
              domain.status === 'active' && domain.httpsStatus === 'active';
            return (
              <li
                key={domain.id}
                data-testid="custom-domain-row"
                className="rounded-lg border border-line bg-surface-2 p-4 space-y-3 text-xs"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Globe className="h-4 w-4 shrink-0 text-muted" />
                      <span className="break-all font-mono text-sm font-semibold text-text">
                        {domain.hostname}
                      </span>
                      <span
                        className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${statusTone(domain)}`}
                      >
                        {statusLabel(domain)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${
                          httpsOn
                            ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
                            : 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]'
                        }`}
                      >
                        {httpsOn ? (
                          <Lock className="h-3 w-3" />
                        ) : (
                          <Loader2 className="h-3 w-3" />
                        )}
                        {httpsOn ? 'HTTPS on' : 'HTTPS pending'}
                      </span>
                    </div>
                    <p className="text-xs text-muted">{statusDetail(domain)}</p>
                    {domain.status === 'active' && (
                      <a
                        href={`https://${domain.hostname}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 break-all font-mono text-[11px] text-accent underline"
                      >
                        https://{domain.hostname}
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </a>
                    )}
                  </div>

                  {canEdit && (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCheck(domain)}
                        disabled={busy !== ''}
                        className="btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] disabled:opacity-50"
                      >
                        {checking ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        )}
                        {checking ? 'Checking…' : 'Check status'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDisconnect(domain)}
                        disabled={busy !== ''}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-line-strong px-2.5 py-1.5 text-[11px] font-semibold text-text hover:bg-line disabled:opacity-50"
                      >
                        {disconnecting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                        {disconnecting ? 'Disconnecting…' : 'Disconnect'}
                      </button>
                    </div>
                  )}
                </div>

                {domain.status === 'pending_dns' &&
                  domain.nameServers.length > 0 && (
                    <div className="space-y-2 rounded-lg border border-[#fde68a] bg-[#fffbeb] p-3 text-[#92400e]">
                      <div className="font-semibold">
                        Change your name servers at your domain registrar
                      </div>
                      <ul className="space-y-0.5 font-mono text-[11px] text-[#78350f]">
                        {domain.nameServers.map((nameServer) => (
                          <li key={nameServer}>{nameServer}</li>
                        ))}
                      </ul>
                      <p className="text-[11px]">
                        Replace the current name servers with these Cloudflare
                        name servers. After the change is saved, click Check status.
                        Cloudflare then connects the address and turns on HTTPS.
                      </p>
                      <button
                        type="button"
                        onClick={() => void copyNameServers(domain)}
                        className="inline-flex items-center gap-1.5 rounded border border-[#fcd34d] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#92400e] hover:bg-[#fef3c7]"
                      >
                        {copiedId === domain.id ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copiedId === domain.id
                          ? 'Copied'
                          : 'Copy name servers'}
                      </button>
                    </div>
                  )}

                {domain.status === 'pending_dns' &&
                  domain.nameServers.length === 0 && (
                    <p className="rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-[11px] text-[#92400e]">
                      Cloudflare did not return name servers yet. Click Check
                      status to read them again.
                    </p>
                  )}

                {domain.lastError && (
                  <p
                    role="alert"
                    className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[11px] text-[#991b1b]"
                  >
                    {domain.lastError}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
