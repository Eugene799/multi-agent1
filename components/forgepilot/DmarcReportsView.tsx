'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Mail, RefreshCw, Upload } from 'lucide-react';

import type {
  DmarcReportSummary,
  DmarcReportsPayload,
  DmarcSourceSummary,
} from '@/lib/forgepilot/dmarc-store';

function formatEpoch(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  return new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function formatTimestamp(value: string | null): string {
  if (!value) return '—';
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function resultTone(value: string): string {
  const normalized = value.toLowerCase();
  if (normalized === 'pass') return 'bg-success-soft text-success';
  if (normalized === 'fail') return 'bg-danger-soft text-danger';
  return 'bg-line/70 text-muted';
}

function authSummary(
  entries: Array<{ domain: string; result: string; selector?: string | null }>
): string {
  if (!entries || entries.length === 0) return '—';
  return entries
    .map((entry) => {
      const selector = entry.selector ? ` (${entry.selector})` : '';
      return `${entry.domain || 'unknown'} ${entry.result}${selector}`;
    })
    .join('; ');
}

function SenderRow({ source }: { source: DmarcSourceSummary }) {
  const failed = source.failMessages > 0;
  return (
    <tr>
      <td className="font-mono text-xs">
        {source.sourceIp}
        {failed && (
          <span className="ml-2 inline-flex rounded-full bg-danger-soft px-1.5 py-0.5 text-[10px] font-medium text-danger">
            fails DMARC
          </span>
        )}
      </td>
      <td className="font-mono text-[11px]">{source.headerFrom}</td>
      <td className="font-mono text-[11px] text-muted">{source.envelopeFrom ?? '—'}</td>
      <td className="text-right font-mono text-xs tabular-nums">{source.messages.toLocaleString()}</td>
      <td className="text-right font-mono text-xs tabular-nums text-success">
        {source.passMessages.toLocaleString()}
      </td>
      <td className={`text-right font-mono text-xs tabular-nums ${source.failMessages > 0 ? 'text-danger' : 'text-muted'}`}>
        {source.failMessages.toLocaleString()}
      </td>
      <td className="text-[11px]">
        <span>{source.dkimDomains.join(', ') || '—'}</span>
        {source.dkimResults.length > 0 && (
          <span className="mt-1 flex flex-wrap gap-1">
            {source.dkimResults.map((result) => (
              <span key={result} className={`status-pill ${resultTone(result)}`}>{result}</span>
            ))}
          </span>
        )}
      </td>
      <td className="text-[11px]">
        <span>{source.spfDomains.join(', ') || '—'}</span>
        {source.spfResults.length > 0 && (
          <span className="mt-1 flex flex-wrap gap-1">
            {source.spfResults.map((result) => (
              <span key={result} className={`status-pill ${resultTone(result)}`}>{result}</span>
            ))}
          </span>
        )}
      </td>
      <td className="font-mono text-[11px] text-muted">{formatEpoch(source.lastSeen)}</td>
    </tr>
  );
}

function ReportDetail({ report }: { report: DmarcReportSummary }) {
  return (
    <section className="surface overflow-hidden">
      <details>
        <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 px-5 py-4 [&::-webkit-details-marker]:hidden">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[13px] font-semibold">{report.orgName}</h3>
              <span className="status-pill bg-surface-2 text-muted">{report.policyP ? `p=${report.policyP}` : 'policy unknown'}</span>
              {report.failCount > 0 ? (
                <span className="status-pill bg-danger-soft text-danger">{report.failCount.toLocaleString()} failed</span>
              ) : (
                <span className="status-pill bg-success-soft text-success">all passed</span>
              )}
            </div>
            <p className="mt-1 text-[11px] text-muted">
              {report.orgEmail ?? 'No contact email'} · Report {report.reportId || 'unknown'} · Received {formatTimestamp(report.receivedAt)}
            </p>
          </div>
          <div className="flex items-center gap-4 font-mono text-[11px] tabular-nums text-muted">
            <span>{formatEpoch(report.dateBegin)} → {formatEpoch(report.dateEnd)}</span>
            <span>{report.totalCount.toLocaleString()} messages</span>
          </div>
        </summary>
        <div className="space-y-3 border-t border-line p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
            <span>
              Source: {report.source}
              {report.subject ? ` · ${report.subject}` : ''}
              {report.fromAddress ? ` · ${report.fromAddress}` : ''}
            </span>
            <a
              className="inline-flex items-center gap-1 text-accent underline"
              href={`/api/dmarc/reports/${report.id}/xml`}
            >
              <Download className="h-3.5 w-3.5" />
              Download original XML
            </a>
          </div>
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="data-table min-w-[980px]">
              <thead>
                <tr>
                  <th scope="col">Source IP</th>
                  <th scope="col" className="text-right">Count</th>
                  <th scope="col">Disposition</th>
                  <th scope="col">Aligned DKIM</th>
                  <th scope="col">Aligned SPF</th>
                  <th scope="col">Header From</th>
                  <th scope="col">Envelope From</th>
                  <th scope="col">DKIM auth</th>
                  <th scope="col">SPF auth</th>
                </tr>
              </thead>
              <tbody>
                {report.records.map((record, index) => (
                  <tr key={`${report.id}-${index}`}>
                    <td className="font-mono text-[11px]">{record.sourceIp}</td>
                    <td className="text-right font-mono text-xs tabular-nums">{record.count.toLocaleString()}</td>
                    <td className="text-[11px]">
                      {record.disposition}
                      {record.reasons.length > 0 && (
                        <span className="mt-1 block text-[10px] text-muted">{record.reasons.join(', ')}</span>
                      )}
                    </td>
                    <td><span className={`status-pill ${resultTone(record.dkim)}`}>{record.dkim}</span></td>
                    <td><span className={`status-pill ${resultTone(record.spf)}`}>{record.spf}</span></td>
                    <td className="font-mono text-[11px]">{record.headerFrom || '—'}</td>
                    <td className="font-mono text-[11px] text-muted">{record.envelopeFrom ?? '—'}</td>
                    <td className="text-[11px]">{authSummary(record.dkimAuth)}</td>
                    <td className="text-[11px]">{authSummary(record.spfAuth)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </details>
    </section>
  );
}

export function DmarcReportsView() {
  const [data, setData] = useState<DmarcReportsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadNotice, setUploadNotice] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fetchReports = useCallback(async (): Promise<DmarcReportsPayload> => {
    const response = await fetch('/api/dmarc/reports', { cache: 'no-store' });
    const body = (await response.json().catch(() => ({}))) as Partial<DmarcReportsPayload> & {
      error?: string;
    };
    if (!response.ok) {
      throw new Error(body.error || `The server responded with HTTP ${response.status}.`);
    }
    return body as DmarcReportsPayload;
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchReports()
      .then((body) => {
        if (cancelled) return;
        setData(body);
        setLoadError('');
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : 'Could not load DMARC reports.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchReports]);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      setData(await fetchReports());
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Could not load DMARC reports.');
    } finally {
      setLoading(false);
    }
  }, [fetchReports]);

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setUploadNotice('');
    const messages: string[] = [];
    for (const file of Array.from(files)) {
      const form = new FormData();
      form.append('file', file);
      try {
        const response = await fetch('/api/dmarc/import', {
          method: 'POST',
          body: form,
        });
        const body = (await response.json().catch(() => ({}))) as {
          stored?: number;
          duplicates?: number;
          ignored?: number;
          errors?: string[];
          error?: string;
        };
        if (!response.ok) {
          messages.push(`${file.name}: ${body.error || `HTTP ${response.status}`}`);
          continue;
        }
        const parts = [
          `${body.stored ?? 0} new`,
          `${body.duplicates ?? 0} duplicate`,
        ];
        if (body.ignored) parts.push(`${body.ignored} ignored`);
        if (body.errors?.length) parts.push(`${body.errors.length} error(s)`);
        messages.push(`${file.name}: ${parts.join(', ')}`);
      } catch (error) {
        messages.push(`${file.name}: ${error instanceof Error ? error.message : 'upload failed'}`);
      }
    }
    setUploadNotice(messages.join(' · '));
    if (fileInputRef.current) fileInputRef.current.value = '';
    await load();
    setUploading(false);
  };

  const summary = data?.summary;
  const hasReports = Boolean(summary && summary.reportCount > 0);
  const failing = Boolean(summary && summary.failMessages > 0);

  return (
    <div className="space-y-6">
      <header className="border-b border-line pb-5">
        <p className="eyebrow">Operations · mail authentication</p>
        <h1 className="mt-1 text-2xl font-bold tracking-tight text-text">DMARC reports</h1>
        <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted">
          Reports sent to <span className="font-mono">dmarc@network-x-ai.win</span> show who sends mail for{' '}
          <span className="font-mono">network-x-ai.win</span> and whether that mail passes DMARC. Use this view to
          review every sender before you change the policy from <span className="font-mono">p=none</span>.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-control border border-line-strong px-3 text-xs font-medium hover:bg-surface-2 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <label className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-control bg-ink px-3 text-xs font-medium text-white hover:bg-ink/90">
            <Upload className="h-3.5 w-3.5" />
            {uploading ? 'Importing…' : 'Import report file'}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              disabled={uploading}
              className="sr-only"
              accept=".eml,.xml,.gz,.zip,message/rfc822,application/xml,application/gzip,application/zip"
              onChange={(event) => void handleUpload(event.target.files)}
            />
          </label>
          <span className="text-[11px] text-muted">
            Accepts a saved report email (.eml), XML, .xml.gz, or .zip.
          </span>
        </div>
        {uploadNotice && (
          <p className="mt-2 text-[11px] text-text" role="status">{uploadNotice}</p>
        )}
      </header>

      {loadError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft p-4 text-xs text-danger"
        >
          <span>{loadError}</span>
          <button type="button" onClick={() => void load()} className="font-medium underline">
            Retry
          </button>
        </div>
      )}

      {loading && !data ? (
        <div className="surface p-8 text-center text-sm text-muted">Loading DMARC reports…</div>
      ) : !data ? null : !hasReports ? (
        <section className="surface p-8 text-center">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-muted">
            <Mail className="h-5 w-5" />
          </div>
          <h2 className="mt-3 text-sm font-semibold">No DMARC reports stored yet</h2>
          <p className="mx-auto mt-1 max-w-xl text-xs leading-relaxed text-muted">
            Report senders usually mail one aggregate report each day. Once Cloudflare Email Routing sends{' '}
            <span className="font-mono">dmarc@network-x-ai.win</span> to this app, new reports appear here
            automatically. You can import a saved report email now to review it.
          </p>
        </section>
      ) : (
        <>
          <section
            className={`rounded-card border p-4 text-xs leading-relaxed ${
              failing
                ? 'border-danger/25 bg-danger-soft text-danger'
                : 'border-emerald-200 bg-emerald-50 text-emerald-950'
            }`}
            role="status"
          >
            {failing ? (
              <>
                <strong>{summary?.failingSourceCount} sender(s) failed DMARC.</strong>{' '}
                {summary?.failMessages.toLocaleString()} message(s) failed. Review those senders before you tighten
                the policy.
              </>
            ) : (
              <>
                <strong>All {summary?.totalMessages.toLocaleString()} observed messages pass DMARC.</strong>{' '}
                Keep <span className="font-mono">p=none</span> until you have enough reports to cover normal sending.
              </>
            )}
          </section>

          <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="DMARC summary">
            <div className="surface p-5">
              <p className="eyebrow">Reports stored</p>
              <p className="mt-2 font-mono text-3xl tabular-nums">{summary?.reportCount}</p>
              <p className="mt-1 text-[11px] text-muted">Last received {formatTimestamp(summary?.lastReceivedAt ?? null)}</p>
            </div>
            <div className="surface p-5">
              <p className="eyebrow">Messages observed</p>
              <p className="mt-2 font-mono text-3xl tabular-nums">{summary?.totalMessages.toLocaleString()}</p>
              <p className="mt-1 text-[11px] text-muted">
                {summary?.windowStart && summary?.windowEnd
                  ? `${formatEpoch(summary.windowStart)} → ${formatEpoch(summary.windowEnd)}`
                  : 'No report window yet'}
              </p>
            </div>
            <div className="surface p-5">
              <p className="eyebrow">DMARC pass rate</p>
              <p className="mt-2 font-mono text-3xl tabular-nums">
                {summary?.passRate === null || summary?.passRate === undefined ? '—' : `${summary.passRate}%`}
              </p>
              <p className="mt-1 text-[11px] text-muted">
                {summary?.passMessages.toLocaleString()} pass · {summary?.failMessages.toLocaleString()} fail
              </p>
            </div>
            <div className="surface p-5">
              <p className="eyebrow">Sender sources</p>
              <p className="mt-2 font-mono text-3xl tabular-nums">{summary?.sourceCount}</p>
              <p className="mt-1 text-[11px] text-muted">
                {summary?.failingSourceCount === 0
                  ? 'No failing sources'
                  : `${summary?.failingSourceCount} failing source(s)`}
              </p>
            </div>
          </section>

          <section className="surface overflow-hidden" aria-label="Senders seen in DMARC reports">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-4">
              <div>
                <h2 className="text-[15px] font-semibold">Senders seen</h2>
                <p className="mt-0.5 text-xs text-muted">
                  Grouped by source IP, header From domain, and envelope From domain. Aligned DKIM or SPF means the
                  message passes DMARC.
                </p>
              </div>
              {summary?.policyP && (
                <span className="status-pill bg-surface-2 text-muted">
                  Latest published policy: p={summary.policyP}
                  {summary.policySp ? ` · sp=${summary.policySp}` : ''}
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="data-table min-w-[1080px]">
                <thead>
                  <tr>
                    <th scope="col">Source IP</th>
                    <th scope="col">Header From</th>
                    <th scope="col">Envelope From</th>
                    <th scope="col" className="text-right">Messages</th>
                    <th scope="col" className="text-right">Pass</th>
                    <th scope="col" className="text-right">Fail</th>
                    <th scope="col">DKIM domain / result</th>
                    <th scope="col">SPF domain / result</th>
                    <th scope="col">Last seen</th>
                  </tr>
                </thead>
                <tbody>
                  {data.sources.map((source) => (
                    <SenderRow key={`${source.sourceIp}|${source.headerFrom}|${source.envelopeFrom ?? ''}`} source={source} />
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="space-y-3" aria-label="Stored DMARC reports">
            <div>
              <h2 className="text-[15px] font-semibold">Reports</h2>
              <p className="mt-0.5 text-xs text-muted">
                Open a report to see each record and download the original XML.
              </p>
            </div>
            {data.reports.map((report) => (
              <ReportDetail key={report.id} report={report} />
            ))}
          </section>
        </>
      )}
    </div>
  );
}
