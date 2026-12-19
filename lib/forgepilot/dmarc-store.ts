import { createHash } from 'node:crypto';

import { all, run } from './db';
import {
  DMARC_REPORT_DOMAIN,
  DmarcParseError,
  extractDmarcReportsFromEmail,
  extractDmarcReportsFromFile,
  parseDmarcXml,
  type DmarcRecord,
  type DmarcReport,
  type ExtractedDmarcReport,
} from './dmarc';

export interface DmarcSourceMeta {
  source: string;
  subject?: string | null;
  fromAddress?: string | null;
  messageId?: string | null;
  receivedAt?: string;
  expectedDomain?: string;
}

export interface StoreDmarcResult {
  status: 'stored' | 'duplicate' | 'ignored';
  id?: string;
  reason?: string;
  report: DmarcReport;
}

export interface DmarcIngestResult {
  total: number;
  stored: number;
  duplicates: number;
  ignored: number;
  ids: string[];
  errors: string[];
}

export interface DmarcReportSummary {
  id: string;
  reportId: string;
  orgName: string;
  orgEmail: string | null;
  domain: string;
  dateBegin: number;
  dateEnd: number;
  receivedAt: string;
  source: string;
  subject: string | null;
  fromAddress: string | null;
  totalCount: number;
  passCount: number;
  failCount: number;
  policyP: string | null;
  policySp: string | null;
  recordCount: number;
  records: DmarcRecord[];
}

export interface DmarcSourceSummary {
  sourceIp: string;
  headerFrom: string;
  envelopeFrom: string | null;
  messages: number;
  passMessages: number;
  failMessages: number;
  reportCount: number;
  dispositions: string[];
  dkimDomains: string[];
  spfDomains: string[];
  dkimResults: string[];
  spfResults: string[];
  firstSeen: number;
  lastSeen: number;
}

export interface DmarcReportsPayload {
  domain: string;
  generatedAt: string;
  summary: {
    reportCount: number;
    totalMessages: number;
    passMessages: number;
    failMessages: number;
    passRate: number | null;
    sourceCount: number;
    failingSourceCount: number;
    windowStart: number | null;
    windowEnd: number | null;
    lastReceivedAt: string | null;
    policyP: string | null;
    policySp: string | null;
  };
  sources: DmarcSourceSummary[];
  reports: DmarcReportSummary[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseRecords(raw: unknown): DmarcRecord[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as DmarcRecord[]) : [];
  } catch {
    return [];
  }
}

function recordPassed(record: DmarcRecord): boolean {
  return record.dkim === 'pass' || record.spf === 'pass';
}

/**
 * Stores one parsed DMARC report. The hash of the raw XML makes repeated
 * delivery of the same report harmless. Reports for another domain are ignored
 * unless the caller explicitly permits them.
 */
export async function storeDmarcXml(
  xml: string,
  meta: DmarcSourceMeta
): Promise<StoreDmarcResult> {
  const report = parseDmarcXml(xml);
  const expectedDomain = (meta.expectedDomain ?? DMARC_REPORT_DOMAIN).toLowerCase();
  if (expectedDomain && report.domain !== expectedDomain) {
    return {
      status: 'ignored',
      reason: `domain_mismatch:${report.domain}`,
      report,
    };
  }

  const rawSha256 = createHash('sha256').update(xml, 'utf8').digest('hex');
  const existing = await all<{ id: string }>(
    'SELECT id FROM dmarc_reports WHERE raw_sha256 = ? LIMIT 1',
    [rawSha256]
  );
  if (existing[0]) {
    return { status: 'duplicate', id: String(existing[0].id), report };
  }

  const records = report.records;
  const totalCount = records.reduce((sum, record) => sum + record.count, 0);
  const passCount = records
    .filter(recordPassed)
    .reduce((sum, record) => sum + record.count, 0);
  const failCount = totalCount - passCount;
  const id = `dmarc_${rawSha256.slice(0, 32)}`;
  const receivedAt = meta.receivedAt ?? new Date().toISOString();

  await run(
    `INSERT INTO dmarc_reports
       (id, report_id, org_name, org_email, domain, date_begin, date_end, received_at,
        source, subject, from_address, message_id, raw_sha256, total_count, pass_count,
        fail_count, policy_p, policy_sp, records_json, raw_xml)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (raw_sha256) DO NOTHING`,
    [
      id,
      report.reportId,
      report.orgName,
      report.orgEmail,
      report.domain,
      report.dateBegin,
      report.dateEnd,
      receivedAt,
      meta.source,
      meta.subject ?? null,
      meta.fromAddress ?? null,
      meta.messageId ?? null,
      rawSha256,
      totalCount,
      passCount,
      failCount,
      report.policy.p,
      report.policy.sp,
      JSON.stringify(records),
      xml,
    ]
  );

  return { status: 'stored', id, report };
}

async function ingestExtracted(
  extracted: ExtractedDmarcReport[],
  meta: DmarcSourceMeta
): Promise<DmarcIngestResult> {
  const result: DmarcIngestResult = {
    total: extracted.length,
    stored: 0,
    duplicates: 0,
    ignored: 0,
    ids: [],
    errors: [],
  };
  for (const item of extracted) {
    try {
      const stored = await storeDmarcXml(item.xml, meta);
      if (stored.status === 'stored') {
        result.stored += 1;
        if (stored.id) result.ids.push(stored.id);
      } else if (stored.status === 'duplicate') {
        result.duplicates += 1;
      } else {
        result.ignored += 1;
      }
    } catch (error) {
      const label = item.filename ?? 'report';
      result.errors.push(`${label}: ${errorMessage(error)}`);
    }
  }
  return result;
}

/** Parses a raw message and stores each DMARC report in it. */
export async function ingestDmarcEmail(
  raw: Uint8Array,
  meta: DmarcSourceMeta
): Promise<DmarcIngestResult> {
  const extracted = await extractDmarcReportsFromEmail(raw);
  return ingestExtracted(extracted, meta);
}

/** Parses an uploaded report file and stores each DMARC report in it. */
export async function ingestDmarcFile(
  filename: string,
  bytes: Uint8Array,
  meta: DmarcSourceMeta
): Promise<DmarcIngestResult> {
  const extracted = await extractDmarcReportsFromFile(filename, bytes);
  return ingestExtracted(extracted, meta);
}

interface DmarcReportRow {
  id: string;
  report_id: string;
  org_name: string;
  org_email: string | null;
  domain: string;
  date_begin: string | number;
  date_end: string | number;
  received_at: string;
  source: string;
  subject: string | null;
  from_address: string | null;
  total_count: string | number;
  pass_count: string | number;
  fail_count: string | number;
  policy_p: string | null;
  policy_sp: string | null;
  records_json: string;
}

/** Returns the stored reports and the sender summary shown on the DMARC view. */
export async function listDmarcReports(limit = 200): Promise<DmarcReportsPayload> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 200, 1), 500);
  const rows = await all<DmarcReportRow>(
    `SELECT id, report_id, org_name, org_email, domain, date_begin, date_end,
            received_at, source, subject, from_address, total_count, pass_count,
            fail_count, policy_p, policy_sp, records_json
       FROM dmarc_reports
      WHERE domain = ?
      ORDER BY date_end DESC, received_at DESC
      LIMIT ?`,
    [DMARC_REPORT_DOMAIN, safeLimit]
  );

  const reports: DmarcReportSummary[] = rows.map((row) => ({
    id: String(row.id),
    reportId: String(row.report_id),
    orgName: String(row.org_name),
    orgEmail: row.org_email === null || row.org_email === undefined ? null : String(row.org_email),
    domain: String(row.domain),
    dateBegin: Number(row.date_begin),
    dateEnd: Number(row.date_end),
    receivedAt: String(row.received_at),
    source: String(row.source),
    subject: row.subject === null || row.subject === undefined ? null : String(row.subject),
    fromAddress:
      row.from_address === null || row.from_address === undefined
        ? null
        : String(row.from_address),
    totalCount: Number(row.total_count),
    passCount: Number(row.pass_count),
    failCount: Number(row.fail_count),
    policyP: row.policy_p === null || row.policy_p === undefined ? null : String(row.policy_p),
    policySp: row.policy_sp === null || row.policy_sp === undefined ? null : String(row.policy_sp),
    recordCount: parseRecords(row.records_json).length,
    records: parseRecords(row.records_json),
  }));

  interface SourceAccumulator {
    sourceIp: string;
    headerFrom: string;
    envelopeFrom: string | null;
    messages: number;
    passMessages: number;
    failMessages: number;
    reportIds: Set<string>;
    dispositions: Set<string>;
    dkimDomains: Set<string>;
    spfDomains: Set<string>;
    dkimResults: Set<string>;
    spfResults: Set<string>;
    firstSeen: number;
    lastSeen: number;
  }
  const sourceMap = new Map<string, SourceAccumulator>();

  let totalMessages = 0;
  let passMessages = 0;
  let windowStart: number | null = null;
  let windowEnd: number | null = null;
  let lastReceivedAt: string | null = null;

  for (const report of reports) {
    totalMessages += report.totalCount;
    passMessages += report.passCount;
    windowStart = windowStart === null ? report.dateBegin : Math.min(windowStart, report.dateBegin);
    windowEnd = windowEnd === null ? report.dateEnd : Math.max(windowEnd, report.dateEnd);
    if (lastReceivedAt === null || report.receivedAt > lastReceivedAt) {
      lastReceivedAt = report.receivedAt;
    }

    for (const record of report.records) {
      const sourceIp = record.sourceIp || 'unknown';
      const headerFrom = record.headerFrom || 'unknown';
      const envelopeFrom = record.envelopeFrom || null;
      const key = `${sourceIp.toLowerCase()}|${headerFrom}|${envelopeFrom ?? ''}`;
      let entry = sourceMap.get(key);
      if (!entry) {
        entry = {
          sourceIp,
          headerFrom,
          envelopeFrom,
          messages: 0,
          passMessages: 0,
          failMessages: 0,
          reportIds: new Set<string>(),
          dispositions: new Set<string>(),
          dkimDomains: new Set<string>(),
          spfDomains: new Set<string>(),
          dkimResults: new Set<string>(),
          spfResults: new Set<string>(),
          firstSeen: report.dateBegin,
          lastSeen: report.dateEnd,
        };
        sourceMap.set(key, entry);
      }
      entry.messages += record.count;
      if (recordPassed(record)) entry.passMessages += record.count;
      else entry.failMessages += record.count;
      entry.reportIds.add(report.id);
      if (record.disposition) entry.dispositions.add(record.disposition);
      for (const dkim of record.dkimAuth ?? []) {
        if (dkim.domain) entry.dkimDomains.add(dkim.domain);
        if (dkim.result) entry.dkimResults.add(dkim.result);
      }
      for (const spf of record.spfAuth ?? []) {
        if (spf.domain) entry.spfDomains.add(spf.domain);
        if (spf.result) entry.spfResults.add(spf.result);
      }
      entry.firstSeen = Math.min(entry.firstSeen, report.dateBegin);
      entry.lastSeen = Math.max(entry.lastSeen, report.dateEnd);
    }
  }

  const sources: DmarcSourceSummary[] = [...sourceMap.values()]
    .map((entry) => ({
      sourceIp: entry.sourceIp,
      headerFrom: entry.headerFrom,
      envelopeFrom: entry.envelopeFrom,
      messages: entry.messages,
      passMessages: entry.passMessages,
      failMessages: entry.failMessages,
      reportCount: entry.reportIds.size,
      dispositions: [...entry.dispositions].sort(),
      dkimDomains: [...entry.dkimDomains].sort(),
      spfDomains: [...entry.spfDomains].sort(),
      dkimResults: [...entry.dkimResults].sort(),
      spfResults: [...entry.spfResults].sort(),
      firstSeen: entry.firstSeen,
      lastSeen: entry.lastSeen,
    }))
    .sort((left, right) => right.messages - left.messages || left.sourceIp.localeCompare(right.sourceIp));

  const latest = reports[0];
  const failMessages = totalMessages - passMessages;
  return {
    domain: DMARC_REPORT_DOMAIN,
    generatedAt: new Date().toISOString(),
    summary: {
      reportCount: reports.length,
      totalMessages,
      passMessages,
      failMessages,
      passRate: totalMessages > 0 ? Math.round((passMessages / totalMessages) * 1000) / 10 : null,
      sourceCount: sources.length,
      failingSourceCount: sources.filter((source) => source.failMessages > 0).length,
      windowStart,
      windowEnd,
      lastReceivedAt,
      policyP: latest?.policyP ?? null,
      policySp: latest?.policySp ?? null,
    },
    sources,
    reports,
  };
}

export async function getDmarcRawXml(id: string): Promise<string | null> {
  const rows = await all<{ raw_xml: string }>(
    'SELECT raw_xml FROM dmarc_reports WHERE id = ? LIMIT 1',
    [id]
  );
  return rows[0]?.raw_xml ? String(rows[0].raw_xml) : null;
}

export { DmarcParseError };
