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
type ConnectionMode = 'cname' | 'nameservers';

function statusLabel(domain: CustomDomainRecord): string {
  switch (domain.status) {
    case 'active':
      return 'Live';
    case 'pending_dns':
      return domain.connectionMode === 'cname'
        ? 'Waiting for CNAME'
        : 'Waiting for name servers';
    case 'pending_certificate':
      return domain.connectionMode === 'cname' ? 'Issuing HTTPS' : 'Connected';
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

function healthStateLabel(state: 'ok' | 'broken' | 'unknown' | null): string {
  if (state === 'ok') return 'OK';
  if (state === 'broken') return 'Broken';
  if (state === 'unknown') return 'Unknown';
  return 'Not checked';
}

function healthStateTone(state: 'ok' | 'broken' | 'unknown' | null): string {
  if (state === 'ok') return 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]';
  if (state === 'broken') return 'border-[#fecaca] bg-[#fef2f2] text-[#991b1b]';
  return 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]';
}

function healthSummaryLabel(domain: CustomDomainRecord): string {
  if (domain.healthStatus === 'healthy') return 'Health OK';
  if (domain.healthStatus === 'unhealthy') return 'Health issue';
  if (domain.healthStatus === 'unknown') return 'Health unknown';
  return 'Health';
}

function healthSummaryTone(domain: CustomDomainRecord): string {
  if (domain.healthStatus === 'healthy') {
    return 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]';
  }
  if (domain.healthStatus === 'unhealthy') {
    return 'border-[#fecaca] bg-[#fef2f2] text-[#991b1b]';
  }
  return 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]';
}

function statusDetail(domain: CustomDomainRecord): string {
  switch (domain.status) {
    case 'active':
      return 'This address serves the published app over secure HTTPS.';
    case 'pending_dns':
      return domain.connectionMode === 'cname'
        ? 'Add the CNAME record below at your DNS provider. Your name servers, email and other websites do not change.'
        : 'Your domain is saved in Cloudflare. It goes live after the name servers at your registrar point to Cloudflare.';
    case 'pending_certificate':
      return domain.connectionMode === 'cname'
        ? 'The CNAME record is saved. Cloudflare is validating it and issuing the HTTPS certificate, which can take a few minutes.'
        : 'The address is connected to the app. Cloudflare is issuing the HTTPS certificate, which can take a few minutes.';
    case 'error':
      return 'Cloudflare needs attention before this address can go live. Click Check status to try again.';
  }
}

async function fetchDomains(
  projectId: string
): Promise<{ domains: CustomDomainRecord[]; cnameAvailable: boolean | null }> {
  const response = await fetch(
    `/api/deploy/domains?projectId=${encodeURIComponent(projectId)}`,
    { cache: 'no-store' }
  );
  const payload = (await response.json().catch(() => null)) as {
    domains?: CustomDomainRecord[];
    cnameAvailable?: unknown;
    error?: string;
  } | null;
  if (!response.ok || !Array.isArray(payload?.domains)) {
    throw new Error(
      payload?.error ||
        `Could not load custom web addresses (HTTP ${response.status}).`
    );
  }
  return {
    domains: payload.domains,
    cnameAvailable:
      typeof payload.cnameAvailable === 'boolean'
        ? payload.cnameAvailable
        : null,
  };
}

/**
 * Connects an address the user owns to the published app. A CNAME record keeps
 * the user's current DNS and email and uses Cloudflare for SaaS for HTTPS; the
 * name-server option moves the domain to Cloudflare instead.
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
  const [copiedCnameId, setCopiedCnameId] = useState('');
  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('cname');
  const [cnameAvailable, setCnameAvailable] = useState<boolean | null>(null);
  const canEdit = role !== 'viewer';

  const applyFetch = useCallback(
    (result: { domains: CustomDomainRecord[]; cnameAvailable: boolean | null }) => {
      setState({ kind: 'ready', domains: result.domains });
      setCnameAvailable(result.cnameAvailable);
      if (result.cnameAvailable === false) {
        setConnectionMode((current) =>
          current === 'cname' ? 'nameservers' : current
        );
      }
    },
    []
  );

  const load = useCallback(async (): Promise<boolean> => {
    setState({ kind: 'loading' });
    try {
      applyFetch(await fetchDomains(projectId));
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
  }, [projectId, applyFetch]);

  useEffect(() => {
    let active = true;
    void fetchDomains(projectId)
      .then((result) => {
        if (active) applyFetch(result);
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
  }, [projectId, applyFetch]);

  const handleConnect = async (event: React.FormEvent) => {
    event.preventDefault();
    setNotice('');
    setError('');
    if (!address.trim()) {
      setError('Enter the web address you own, for example app.example.com.');
      return;
    }
    if (!published) {
      setError('Publish or release this app first. After it has a live address, connect your own web address.');
      return;
    }
    if (connectionMode === 'cname' && cnameAvailable === false) {
      setError('CNAME connections are not set up on this server. Choose Cloudflare name servers, or ask the operator to set CLOUDFLARE_SAAS_ZONE.');
      return;
    }
    setBusy('create');
    try {
      const response = await fetch('/api/deploy/domains', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          hostname: address.trim(),
          connection: connectionMode,
        }),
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

  const copyCnameTarget = async (domain: CustomDomainRecord) => {
    if (!domain.cnameTarget) return;
    try {
      await navigator.clipboard.writeText(domain.cnameTarget);
      setCopiedCnameId(domain.id);
      window.setTimeout(() => {
        setCopiedCnameId((current) => (current === domain.id ? '' : current));
      }, 1800);
    } catch {
      setError('Could not copy the CNAME target. Select and copy it by hand.');
    }
  };

  const domains = state.kind === 'ready' ? state.domains : [];

  return (
    <section className="surface p-6 space-y-4" data-testid="custom-domain-panel">
      <div className="flex flex-col gap-3 border-b border-line pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow">Custom domain</p>
          <h2 className="mt-1 text-base font-semibold text-text">
            5. Custom web address &amp; HTTPS
          </h2>
          <p className="mt-0.5 max-w-2xl text-xs text-muted">
            Connect a web address you own to {projectName}. Add one CNAME
            record to keep your current name servers, email and other
            websites, or move the domain to Cloudflare name servers.
            ForgePilot connects the address to the published app and turns on
            HTTPS. After the first production release, the address serves the
            active release and follows rollbacks.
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
          Publish or release this app first. After it has a live address,
          connect your own web address here.
        </p>
      )}

      {role === 'viewer' && (
        <p className="text-[11px] text-muted">
          Read-only accounts can view custom web addresses, but cannot connect
          or disconnect them.
        </p>
      )}

      <form onSubmit={handleConnect} className="space-y-2">
        <fieldset className="space-y-1.5">
          <legend className="text-xs font-semibold text-text">
            How to connect your DNS
          </legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label
              className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs ${
                connectionMode === 'cname'
                  ? 'border-accent bg-[#eff6ff]'
                  : 'border-line bg-surface'
              } ${cnameAvailable === false ? 'cursor-not-allowed opacity-70' : ''}`}
            >
              <input
                type="radio"
                name="domain-connection"
                value="cname"
                data-testid="connection-cname"
                checked={connectionMode === 'cname'}
                onChange={() => setConnectionMode('cname')}
                disabled={
                  !canEdit ||
                  !published ||
                  busy !== '' ||
                  cnameAvailable === false
                }
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-1.5 font-semibold text-text">
                  CNAME record
                  <span className="rounded border border-[#a7f3d0] bg-[#ecfdf5] px-1.5 py-0.5 text-[10px] font-semibold text-[#065f46]">
                    Keeps email &amp; DNS
                  </span>
                </span>
                <span className="mt-0.5 block text-[11px] text-muted">
                  Keep your name servers. Add one CNAME record for this
                  subdomain. Email and other websites stay unchanged.
                </span>
                {cnameAvailable === false && (
                  <span className="mt-1 block text-[11px] font-medium text-[#92400e]">
                    Not set up on this server yet. Use Cloudflare name servers.
                  </span>
                )}
              </span>
            </label>
            <label
              className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs ${
                connectionMode === 'nameservers'
                  ? 'border-accent bg-[#eff6ff]'
                  : 'border-line bg-surface'
              }`}
            >
              <input
                type="radio"
                name="domain-connection"
                value="nameservers"
                data-testid="connection-nameservers"
                checked={connectionMode === 'nameservers'}
                onChange={() => setConnectionMode('nameservers')}
                disabled={!canEdit || !published || busy !== ''}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="block font-semibold text-text">
                  Cloudflare name servers
                </span>
                <span className="mt-0.5 block text-[11px] text-muted">
                  Move the whole domain to Cloudflare. DNS records such as
                  email must be set up again there.
                </span>
              </span>
            </label>
          </div>
        </fieldset>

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
          {connectionMode === 'cname'
            ? 'Enter a subdomain you own, such as app.example.com. The root domain (example.com) needs the name-server option. If your DNS provider is Cloudflare, set the CNAME record to DNS only, not Proxied.'
            : 'Enter the domain or subdomain you own, such as example.com or app.example.com. You keep control of the domain at your registrar.'}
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
                      <span className="rounded border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold text-muted">
                        {domain.connectionMode === 'cname'
                          ? 'CNAME'
                          : 'Name servers'}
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
                      {domain.status === 'active' && domain.healthStatus && (
                        <span
                          data-testid="custom-domain-health-badge"
                          className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${healthSummaryTone(domain)}`}
                        >
                          {healthSummaryLabel(domain)}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted">{statusDetail(domain)}</p>
                    {domain.status === 'active' && domain.healthStatus && (
                      <div
                        data-testid="custom-domain-health"
                        className={`space-y-1.5 rounded-lg border p-3 text-[11px] ${healthSummaryTone(domain)}`}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold">Health check</span>
                          <span
                            className={`rounded border px-1.5 py-0.5 font-semibold ${healthStateTone(domain.healthDns)}`}
                          >
                            DNS: {healthStateLabel(domain.healthDns)}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 font-semibold ${healthStateTone(domain.healthHttps)}`}
                          >
                            HTTPS: {healthStateLabel(domain.healthHttps)}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 font-semibold ${healthStateTone(domain.healthUptime)}`}
                          >
                            Uptime: {healthStateLabel(domain.healthUptime)}
                          </span>
                        </div>
                        {domain.healthDetail && (
                          <p className="break-words">{domain.healthDetail}</p>
                        )}
                        <p className="opacity-80">
                          {domain.healthCheckedAt
                            ? `Last checked ${new Date(domain.healthCheckedAt).toLocaleString()}. `
                            : ''}
                          Checks run every 15 minutes and email the configured
                          alert address when DNS, HTTPS or uptime breaks.
                        </p>
                      </div>
                    )}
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

                {domain.connectionMode === 'cname' &&
                  domain.cnameTarget &&
                  domain.status !== 'active' && (
                    <div
                      data-testid="cname-record-instructions"
                      className="space-y-2 rounded-lg border border-[#fde68a] bg-[#fffbeb] p-3 text-[#92400e]"
                    >
                      <div className="font-semibold">
                        Add this CNAME record at your DNS provider
                      </div>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] text-[#78350f]">
                        <dt className="font-semibold">Type</dt>
                        <dd className="font-mono">CNAME</dd>
                        <dt className="font-semibold">Name</dt>
                        <dd className="break-all font-mono">{domain.hostname}</dd>
                        <dt className="font-semibold">Target</dt>
                        <dd className="break-all font-mono">
                          {domain.cnameTarget}
                        </dd>
                      </dl>
                      <p className="text-[11px]">
                        Keep your current name servers and all other DNS
                        records. This changes only this web address. If this
                        address already has an A, AAAA or CNAME record, replace
                        that record with this CNAME. If your DNS provider is
                        Cloudflare, set the record to DNS only, not Proxied.
                      </p>
                      <p className="text-[11px]">
                        After the record is saved, click Check status.
                        Cloudflare validates the address and issues the HTTPS
                        certificate on its own.
                      </p>
                      <button
                        type="button"
                        onClick={() => void copyCnameTarget(domain)}
                        className="inline-flex items-center gap-1.5 rounded border border-[#fcd34d] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#92400e] hover:bg-[#fef3c7]"
                      >
                        {copiedCnameId === domain.id ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copiedCnameId === domain.id
                          ? 'Copied'
                          : 'Copy CNAME target'}
                      </button>
                    </div>
                  )}

                {domain.connectionMode === 'cname' &&
                  domain.cnameTarget &&
                  domain.status === 'active' && (
                    <p className="text-[11px] text-muted">
                      Connected by CNAME:{' '}
                      <span className="break-all font-mono text-text">
                        {domain.hostname}
                      </span>{' '}
                      →{' '}
                      <span className="break-all font-mono text-text">
                        {domain.cnameTarget}
                      </span>
                      . Your name servers and other DNS records are unchanged.
                    </p>
                  )}

                {domain.connectionMode !== 'cname' &&
                  domain.status === 'pending_dns' &&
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

                {domain.connectionMode !== 'cname' &&
                  domain.status === 'pending_dns' &&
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
