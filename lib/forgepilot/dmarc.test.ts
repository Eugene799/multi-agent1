import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  DmarcParseError,
  extractDmarcReportsFromEmail,
  extractDmarcReportsFromFile,
  parseDmarcXml,
} from './dmarc';

let dbDir = '';
// Project settings inject DATABASE_URL into every command. Tests keep their
// isolated temp SQLite database unless they explicitly opt into Postgres.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { all } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const {
  getDmarcRawXml,
  ingestDmarcEmail,
  ingestDmarcFile,
  listDmarcReports,
  storeDmarcXml,
} = await import('./dmarc-store');
const { handleDmarcEmail } = await import('./dmarc-inbound');

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-dmarc-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const GOOGLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>google.com</org_name>
    <email>noreply-dmarc-support@google.com</email>
    <report_id>report-1</report_id>
    <date_range>
      <begin>1766016000</begin>
      <end>1766102400</end>
    </date_range>
  </report_metadata>
  <policy_published>
    <domain>network-x-ai.win</domain>
    <adkim>r</adkim>
    <aspf>r</aspf>
    <p>none</p>
    <sp>none</sp>
    <pct>100</pct>
  </policy_published>
  <record>
    <row>
      <source_ip>209.85.220.41</source_ip>
      <count>4</count>
      <policy_evaluated>
        <disposition>none</disposition>
        <dkim>pass</dkim>
        <spf>pass</spf>
      </policy_evaluated>
    </row>
    <identifiers>
      <header_from>network-x-ai.win</header_from>
      <envelope_from>send.network-x-ai.win</envelope_from>
    </identifiers>
    <auth_results>
      <dkim>
        <domain>network-x-ai.win</domain>
        <selector>resend</selector>
        <result>pass</result>
      </dkim>
      <spf>
        <domain>send.network-x-ai.win</domain>
        <scope>mfrom</scope>
        <result>pass</result>
      </spf>
    </auth_results>
  </record>
  <record>
    <row>
      <source_ip>203.0.113.9</source_ip>
      <count>2</count>
      <policy_evaluated>
        <disposition>quarantine</disposition>
        <dkim>fail</dkim>
        <spf>fail</spf>
        <reason>
          <type>forwarded</type>
          <comment>mailing list</comment>
        </reason>
      </policy_evaluated>
    </row>
    <identifiers>
      <header_from>network-x-ai.win</header_from>
    </identifiers>
    <auth_results>
      <spf>
        <domain>unknown.example</domain>
        <scope>mfrom</scope>
        <result>softfail</result>
      </spf>
    </auth_results>
  </record>
</feedback>`;

function mimeMessage(attachment: Buffer, filename: string, mimeType: string, encoding = 'base64'): Uint8Array {
  const body =
    encoding === 'base64'
      ? attachment.toString('base64')
      : attachment.toString('utf8').replace(/=/g, '=3D');
  const raw = [
    'From: Google DMARC <noreply-dmarc-support@google.com>',
    'To: dmarc@network-x-ai.win',
    'Subject: Report domain: network-x-ai.win Submitter: google.com',
    'Message-ID: <dmarc-test@google.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Your aggregate report is attached.',
    '--b1',
    `Content-Type: ${mimeType}; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    `Content-Transfer-Encoding: ${encoding}`,
    '',
    body,
    '--b1--',
    '',
  ].join('\r\n');
  return new Uint8Array(Buffer.from(raw, 'utf8'));
}

function makeZip(filename: string, xml: string, deflate: boolean): Uint8Array {
  const name = Buffer.from(filename, 'utf8');
  const data = Buffer.from(xml, 'utf8');
  const stored = deflate ? zlib.deflateRawSync(data) : data;
  const method = deflate ? 8 : 0;
  const crc = 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(stored.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(stored.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralOffset = local.length + name.length + stored.length;
  const centralSize = central.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return new Uint8Array(
    Buffer.concat([local, name, stored, central, name, eocd])
  );
}

test('parseDmarcXml reads metadata, policy, records, and auth results', () => {
  const report = parseDmarcXml(GOOGLE_XML);
  assert.equal(report.orgName, 'google.com');
  assert.equal(report.reportId, 'report-1');
  assert.equal(report.domain, 'network-x-ai.win');
  assert.equal(report.dateBegin, 1766016000);
  assert.equal(report.policy.p, 'none');
  assert.equal(report.records.length, 2);

  const [passing, failing] = report.records;
  assert.equal(passing.sourceIp, '209.85.220.41');
  assert.equal(passing.count, 4);
  assert.equal(passing.dkim, 'pass');
  assert.equal(passing.spf, 'pass');
  assert.equal(passing.envelopeFrom, 'send.network-x-ai.win');
  assert.equal(passing.dkimAuth[0].domain, 'network-x-ai.win');
  assert.equal(passing.dkimAuth[0].selector, 'resend');
  assert.equal(failing.dkim, 'fail');
  assert.equal(failing.spf, 'fail');
  assert.deepEqual(failing.reasons, ['forwarded']);
  assert.equal(failing.spfAuth[0].result, 'softfail');
});

test('parseDmarcXml rejects non-reports, DTDs, and bad dates', () => {
  assert.throws(() => parseDmarcXml('<html><body>Hello</body></html>'), DmarcParseError);
  assert.throws(
    () => parseDmarcXml(`<!DOCTYPE feedback [<!ENTITY x "y">]>${GOOGLE_XML}`),
    DmarcParseError
  );
  assert.throws(
    () => parseDmarcXml(GOOGLE_XML.replace('<begin>1766016000</begin>', '<begin>today</begin>')),
    DmarcParseError
  );
  assert.throws(() => parseDmarcXml(' '), DmarcParseError);
});

test('extractDmarcReportsFromEmail reads gzip, plain XML, and quoted-printable attachments', async () => {
  const gzip = zlib.gzipSync(Buffer.from(GOOGLE_XML, 'utf8'));
  const gzipReports = await extractDmarcReportsFromEmail(
    mimeMessage(gzip, 'google.com!network-x-ai.win!report.xml.gz', 'application/gzip')
  );
  assert.equal(gzipReports.length, 1);
  assert.equal(gzipReports[0].filename, 'google.com!network-x-ai.win!report.xml.gz');
  assert.equal(parseDmarcXml(gzipReports[0].xml).reportId, 'report-1');

  const plainReports = await extractDmarcReportsFromEmail(
    mimeMessage(Buffer.from(GOOGLE_XML, 'utf8'), 'report.xml', 'application/xml', 'quoted-printable')
  );
  assert.equal(plainReports.length, 1);
  assert.equal(parseDmarcXml(plainReports[0].xml).orgName, 'google.com');
});

test('extractDmarcReportsFromFile reads plain XML and deflated ZIP reports', async () => {
  const xmlReports = await extractDmarcReportsFromFile(
    'report.xml',
    new Uint8Array(Buffer.from(GOOGLE_XML, 'utf8'))
  );
  assert.equal(xmlReports.length, 1);

  const zipReports = await extractDmarcReportsFromFile(
    'report.zip',
    makeZip('google.com!network-x-ai.win!report.xml', GOOGLE_XML, true)
  );
  assert.equal(zipReports.length, 1);
  assert.equal(parseDmarcXml(zipReports[0].xml).domain, 'network-x-ai.win');
});

test('stores reports once, summarizes senders, and forwards the email copy', async () => {
  const initial = await listDmarcReports();
  assert.equal(initial.summary.reportCount, 0);
  assert.equal(initial.sources.length, 0);

  const stored = await storeDmarcXml(GOOGLE_XML, {
    source: 'email',
    subject: 'Report domain: network-x-ai.win',
    receivedAt: '2026-12-19T04:00:00.000Z',
  });
  assert.equal(stored.status, 'stored');
  assert.ok(stored.id);
  const duplicate = await storeDmarcXml(GOOGLE_XML, { source: 'email' });
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.id, stored.id);

  const secondXml = GOOGLE_XML.replace('<report_id>report-1</report_id>', '<report_id>report-2</report_id>');
  const emailReport = await extractDmarcReportsFromFile(
    'report.eml',
    mimeMessage(zlib.gzipSync(Buffer.from(secondXml, 'utf8')), 'report.xml.gz', 'application/gzip')
  );
  assert.equal(emailReport.length, 1);

  const ingest = await ingestDmarcEmail(
    mimeMessage(zlib.gzipSync(Buffer.from(secondXml, 'utf8')), 'report.xml.gz', 'application/gzip'),
    { source: 'email', subject: 'Report domain: network-x-ai.win', receivedAt: '2026-12-19T04:05:00.000Z' }
  );
  assert.equal(ingest.stored, 1);
  assert.equal(ingest.duplicates, 0);

  const again = await ingestDmarcEmail(
    mimeMessage(zlib.gzipSync(Buffer.from(secondXml, 'utf8')), 'report.xml.gz', 'application/gzip'),
    { source: 'email' }
  );
  assert.equal(again.stored, 0);
  assert.equal(again.duplicates, 1);

  const mismatch = await storeDmarcXml(
    GOOGLE_XML.replaceAll('network-x-ai.win', 'other.example').replace('report-1', 'other-1'),
    { source: 'upload' }
  );
  assert.equal(mismatch.status, 'ignored');

  const payload = await listDmarcReports();
  assert.equal(payload.domain, 'network-x-ai.win');
  assert.equal(payload.summary.reportCount, 2);
  assert.equal(payload.summary.totalMessages, 12);
  assert.equal(payload.summary.passMessages, 8);
  assert.equal(payload.summary.failMessages, 4);
  assert.equal(payload.summary.passRate, 66.7);
  assert.equal(payload.summary.sourceCount, 2);
  assert.equal(payload.summary.failingSourceCount, 1);
  assert.equal(payload.summary.policyP, 'none');

  const passing = payload.sources.find((source) => source.sourceIp === '209.85.220.41');
  const failing = payload.sources.find((source) => source.sourceIp === '203.0.113.9');
  assert.ok(passing);
  assert.ok(failing);
  assert.equal(passing.messages, 8);
  assert.equal(passing.passMessages, 8);
  assert.equal(passing.failMessages, 0);
  assert.deepEqual(passing.dkimDomains, ['network-x-ai.win']);
  assert.equal(failing.messages, 4);
  assert.equal(failing.failMessages, 4);
  assert.deepEqual(failing.dispositions, ['quarantine']);

  const rows = await all<{ count: string | number }>('SELECT COUNT(*) AS count FROM dmarc_reports');
  assert.equal(Number(rows[0].count), 2);
  assert.equal(await getDmarcRawXml(stored.id!), GOOGLE_XML);
  assert.equal(await getDmarcRawXml('dmarc_missing'), null);

  const thirdXml = GOOGLE_XML.replace('<report_id>report-1</report_id>', '<report_id>report-3</report_id>');
  const thirdRaw = mimeMessage(
    zlib.gzipSync(Buffer.from(thirdXml, 'utf8')),
    'report.xml.gz',
    'application/gzip'
  );
  const forwarded: string[] = [];
  let rawRead = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(thirdRaw);
      controller.close();
    },
  });
  await handleDmarcEmail(
    {
      from: 'noreply-dmarc-support@google.com',
      to: 'dmarc@network-x-ai.win',
      headers: new Headers({
        from: 'Google DMARC <noreply-dmarc-support@google.com>',
        subject: 'Report domain: network-x-ai.win',
        'message-id': '<dmarc-third@google.com>',
      }),
      get raw() {
        rawRead = true;
        return stream;
      },
      rawSize: thirdRaw.byteLength,
      canBeForwarded: true,
      forward: async (to) => {
        forwarded.push(to);
      },
    },
    {}
  );
  assert.equal(rawRead, true);
  assert.deepEqual(forwarded, ['mcmillianeugene30@gmail.com']);
  const after = await listDmarcReports();
  assert.equal(after.summary.reportCount, 3);
  assert.equal(after.summary.totalMessages, 18);

  const directFile = await ingestDmarcFile(
    'report.zip',
    makeZip('report.xml', GOOGLE_XML.replace('report-1', 'report-zip'), false),
    { source: 'upload' }
  );
  assert.equal(directFile.stored, 1);
  assert.equal(directFile.total, 1);
});
