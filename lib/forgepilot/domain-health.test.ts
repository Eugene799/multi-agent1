import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DomainHealthTarget } from './domain-health';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}
for (const key of ['RESEND_API_KEY', 'ALERT_EMAIL_TO', 'ALERT_EMAIL_FROM']) {
  delete process.env[key];
}

const {
  DOMAIN_HEALTH_DOH_ENDPOINT,
  checkDomainHealth,
  runDomainHealthChecks,
} = await import('./domain-health');
const { all, run } = await import('./db');
const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

let dbDir = '';
const T0 = Date.parse('2026-12-21T12:00:00.000Z');
const T0_ISO = new Date(T0).toISOString();
const MAIL_ENV = {
  RESEND_API_KEY: 're_test_key',
  ALERT_EMAIL_TO: 'ops@example.test',
};

const CNAME_TARGET: DomainHealthTarget = {
  hostname: 'app.example.test',
  connectionMode: 'cname',
  zoneName: 'example.test',
  nameServers: [],
  cnameTarget: 'customers.saas.test',
};

const NAMESERVER_TARGET: DomainHealthTarget = {
  hostname: 'www.example.test',
  connectionMode: 'nameservers',
  zoneName: 'example.test',
  nameServers: ['anna.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
  cnameTarget: null,
};

function doh(status: number, answers: Array<{ type: number; data: string }> = []): Response {
  return new Response(JSON.stringify({ Status: status, Answer: answers }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function tlsError(code: string, message: string): Error {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(message), { code }),
  });
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>
) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function mailSender(initialStatus = 200) {
  let status = initialStatus;
  const mails: Array<{
    to: string[];
    from: string;
    subject: string;
    text: string;
    authorization: string;
  }> = [];
  const send = (async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    assert.equal(String(input), 'https://api.resend.com/emails');
    const body = JSON.parse(String(init?.body)) as {
      to: string[];
      from: string;
      subject: string;
      text: string;
    };
    const headers = (init?.headers ?? {}) as Record<string, string>;
    mails.push({
      ...body,
      authorization: headers.Authorization ?? '',
    });
    return new Response(JSON.stringify({ id: `mail-${mails.length}` }), {
      status,
    });
  }) as unknown as typeof fetch;
  return {
    mails,
    send,
    setStatus: (next: number) => {
      status = next;
    },
  };
}

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-domain-health-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

test('a published CNAME address with a matching record and a 200 answer is healthy', async () => {
  const { calls, fetchImpl } = fakeFetch((url) => {
    if (url.origin + url.pathname === DOMAIN_HEALTH_DOH_ENDPOINT) {
      assert.equal(url.searchParams.get('name'), 'app.example.test');
      assert.equal(url.searchParams.get('type'), 'CNAME');
      return doh(0, [{ type: 5, data: 'customers.saas.test.' }]);
    }
    assert.equal(url.toString(), 'https://app.example.test/');
    return new Response('<html>ok</html>', { status: 200 });
  });

  const result = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    now: T0,
    timeoutMs: 500,
  });

  assert.equal(result.status, 'healthy');
  assert.equal(result.dns, 'ok');
  assert.equal(result.https, 'ok');
  assert.equal(result.uptime, 'ok');
  assert.equal(result.detail, null);
  assert.deepEqual(result.issues, []);
  assert.equal(result.checkedAt, T0_ISO);
  assert.equal(calls.length, 2, 'one DNS lookup and one HTTPS request');
  const dohCall = calls.find((call) => call.url.startsWith(DOMAIN_HEALTH_DOH_ENDPOINT));
  const headers = dohCall?.init?.headers as Record<string, string>;
  assert.equal(headers.Accept, 'application/dns-json');
});

test('wrong CNAME, proxied A records and HTTP 5xx are each reported as broken', async () => {
  let dnsReply = () => doh(0, [{ type: 5, data: 'other.saas.test.' }]);
  let siteStatus = 503;
  const { fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') return dnsReply();
    return new Response('down', { status: siteStatus });
  });

  const wrongTarget = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(wrongTarget.status, 'unhealthy');
  assert.equal(wrongTarget.dns, 'broken');
  assert.equal(wrongTarget.https, 'ok');
  assert.equal(wrongTarget.uptime, 'broken');
  assert.match(wrongTarget.detail ?? '', /CNAME record for app\.example\.test points to other\.saas\.test/);
  assert.match(wrongTarget.detail ?? '', /not customers\.saas\.test/);
  assert.match(wrongTarget.detail ?? '', /Uptime: The site answered HTTP 503 over HTTPS/);

  dnsReply = () => doh(0, [{ type: 1, data: '203.0.113.10' }]);
  siteStatus = 200;
  const proxied = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(proxied.status, 'unhealthy');
  assert.equal(proxied.dns, 'broken');
  assert.match(proxied.detail ?? '', /A record\(s\) instead of a CNAME/);
  assert.equal(proxied.uptime, 'ok');
});

test('missing CNAME, NXDOMAIN and unreadable DNS lookups stay distinct', async () => {
  let dnsReply = () => doh(0, []);
  const { calls, fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') return dnsReply();
    return new Response('ok', { status: 200 });
  });

  const missing = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(missing.status, 'unhealthy');
  assert.equal(missing.dns, 'broken');
  assert.match(missing.detail ?? '', /No CNAME record was found for app\.example\.test/);

  dnsReply = () => doh(3, []);
  const nxdomain = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(nxdomain.dns, 'broken');
  assert.match(nxdomain.detail ?? '', /does not exist/);

  dnsReply = () => doh(2, []);
  const servfail = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(servfail.status, 'unhealthy', 'SERVFAIL is a DNS break');
  assert.equal(servfail.dns, 'broken');
  assert.match(servfail.detail ?? '', /SERVFAIL \(status 2\)/);

  dnsReply = () => doh(5, []);
  const refused = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(refused.status, 'unhealthy', 'REFUSED is a DNS break');
  assert.equal(refused.dns, 'broken');
  assert.match(refused.detail ?? '', /REFUSED \(status 5\)/);

  dnsReply = () => new Response('server error', { status: 500 });
  const dnsDown = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(dnsDown.status, 'unknown', 'a resolver outage sends no DNS alarm');
  assert.equal(dnsDown.dns, 'unknown');
  assert.equal(dnsDown.https, 'ok');
  assert.equal(dnsDown.uptime, 'ok');
  assert.match(dnsDown.detail ?? '', /DNS lookup for app\.example\.test answered HTTP 500/);

  dnsReply = () => new Response('not json', { status: 200 });
  const unreadable = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(unreadable.status, 'unknown');
  assert.equal(unreadable.dns, 'unknown');
  assert.match(unreadable.detail ?? '', /gave no readable answer/);

  const dohCalls = calls.filter((call) => call.url.startsWith(DOMAIN_HEALTH_DOH_ENDPOINT));
  assert.equal(dohCalls.length, 6);
});

test('name-server rows check every saved name server through an NS lookup', async () => {
  let nsAnswers = [
    { type: 2, data: 'ANNA.NS.CLOUDFLARE.COM.' },
    { type: 2, data: 'bob.ns.cloudflare.com.' },
  ];
  const { calls, fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') {
      assert.equal(url.searchParams.get('name'), 'example.test');
      assert.equal(url.searchParams.get('type'), 'NS');
      return doh(0, nsAnswers);
    }
    return new Response('ok', { status: 200 });
  });

  const healthy = await checkDomainHealth(NAMESERVER_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.dns, 'ok');

  nsAnswers = [{ type: 2, data: 'anna.ns.cloudflare.com.' }];
  const missingOne = await checkDomainHealth(NAMESERVER_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(missingOne.status, 'unhealthy');
  assert.equal(missingOne.dns, 'broken');
  assert.match(missingOne.detail ?? '', /name servers for example\.test are anna\.ns\.cloudflare\.com/);
  assert.match(missingOne.detail ?? '', /expected anna\.ns\.cloudflare\.com, bob\.ns\.cloudflare\.com/);

  const callsBefore = calls.length;
  const noSaved = await checkDomainHealth(
    { ...NAMESERVER_TARGET, nameServers: [] },
    { fetchImpl, timeoutMs: 500 }
  );
  assert.equal(noSaved.status, 'unknown');
  assert.equal(noSaved.dns, 'unknown');
  assert.match(noSaved.detail ?? '', /No name servers are saved/);
  assert.equal(
    calls.slice(callsBefore).some((call) => call.url.startsWith(DOMAIN_HEALTH_DOH_ENDPOINT)),
    false,
    'no lookup runs without saved name servers'
  );
});

test('an invalid certificate breaks HTTPS and reachability; a timeout is bounded', async () => {
  const { fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') {
      return doh(0, [{ type: 5, data: 'customers.saas.test.' }]);
    }
    throw tlsError(
      'CERT_HAS_EXPIRED',
      'certificate has expired\nFor more information, pass `verbose: true` to the fetch API.'
    );
  });

  const tls = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl,
    timeoutMs: 500,
  });
  assert.equal(tls.status, 'unhealthy');
  assert.equal(tls.dns, 'ok');
  assert.equal(tls.https, 'broken');
  assert.equal(tls.uptime, 'broken');
  assert.match(tls.detail ?? '', /HTTPS: The HTTPS certificate check failed/);
  assert.match(tls.detail ?? '', /certificate has expired/);
  assert.doesNotMatch(
    tls.detail ?? '',
    /For more information/,
    'runtime hints stay out of the domain detail'
  );

  const hanging = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
  const started = Date.now();
  const timedOut = await checkDomainHealth(CNAME_TARGET, {
    fetchImpl: hanging,
    timeoutMs: 25,
    now: T0,
  });
  const took = Date.now() - started;
  assert.ok(took < 1_000, `the check returns on time (waited ${took} ms)`);
  assert.equal(timedOut.status, 'unhealthy');
  assert.equal(timedOut.dns, 'unknown');
  assert.equal(timedOut.https, 'unknown');
  assert.equal(timedOut.uptime, 'broken');
  assert.match(timedOut.detail ?? '', /did not answer in 0\.025 s/);
});

async function clearDomains(): Promise<void> {
  await run('DELETE FROM project_domains');
}

interface SeedDomain {
  id: string;
  projectId: string;
  hostname: string;
  connectionMode?: 'cname' | 'nameservers';
  zoneName: string;
  nameServers?: string[];
  cnameTarget?: string | null;
  status?: string;
  healthAlerted?: string;
}

async function seedDomain(domain: SeedDomain): Promise<void> {
  const mode = domain.connectionMode ?? 'cname';
  const status = domain.status ?? 'active';
  await run(
    `INSERT INTO project_domains
       (id, workspace_id, project_id, hostname, zone_id, zone_name, zone_status,
        name_servers, worker_name, status, https_status, created_by, created_at,
        updated_at, verified_at, connection_mode, cname_target, health_alerted)
     VALUES (?, 'ws-default', ?, ?, '', ?, ?, ?, 'preview-worker', ?, ?, 'user-1',
             ?, ?, ?, ?, ?, ?)`,
    [
      domain.id,
      domain.projectId,
      domain.hostname,
      domain.zoneName,
      mode === 'cname' ? 'external' : 'active',
      JSON.stringify(domain.nameServers ?? []),
      status,
      status === 'active' ? 'active' : 'pending',
      T0_ISO,
      T0_ISO,
      status === 'active' ? T0_ISO : null,
      mode,
      domain.cnameTarget ?? null,
      domain.healthAlerted ?? '[]',
    ]
  );
}

interface StoredHealth {
  id: string;
  health_status: string | null;
  health_dns: string | null;
  health_https: string | null;
  health_uptime: string | null;
  health_detail: string | null;
  health_checked_at: string | null;
  health_alerted: string | null;
}

async function storedHealth(): Promise<Map<string, StoredHealth>> {
  const rows = await all<StoredHealth>(
    `SELECT id, health_status, health_dns, health_https, health_uptime,
            health_detail, health_checked_at, health_alerted
       FROM project_domains`
  );
  return new Map(rows.map((row) => [String(row.id), row]));
}

test('a health run saves live results, batches new problems into one email, and skips pending rows', async () => {
  await clearDomains();
  await seedDomain({
    id: 'dom-alpha',
    projectId: 'proj-alpha',
    hostname: 'app.alpha.test',
    zoneName: 'alpha.test',
    cnameTarget: 'customers.saas.test',
  });
  await seedDomain({
    id: 'dom-beta',
    projectId: 'proj-beta',
    hostname: 'www.beta.test',
    connectionMode: 'nameservers',
    zoneName: 'beta.test',
    nameServers: ['anna.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
  });
  await seedDomain({
    id: 'dom-gamma',
    projectId: 'proj-gamma',
    hostname: 'down.gamma.test',
    zoneName: 'gamma.test',
    cnameTarget: 'customers.saas.test',
  });
  await seedDomain({
    id: 'dom-delta',
    projectId: 'proj-delta',
    hostname: 'pending.delta.test',
    zoneName: 'delta.test',
    cnameTarget: 'customers.saas.test',
    status: 'pending_dns',
  });

  const siteStatus: Record<string, number> = {
    'app.alpha.test': 200,
    'www.beta.test': 200,
    'down.gamma.test': 503,
  };
  const { calls, fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') {
      const name = url.searchParams.get('name') ?? '';
      const type = url.searchParams.get('type');
      if (name === 'down.gamma.test') return doh(0, []);
      if (type === 'NS') {
        return doh(0, [
          { type: 2, data: 'anna.ns.cloudflare.com.' },
          { type: 2, data: 'bob.ns.cloudflare.com.' },
        ]);
      }
      return doh(0, [{ type: 5, data: 'customers.saas.test.' }]);
    }
    return new Response('body', { status: siteStatus[url.hostname] ?? 500 });
  });
  const mail = mailSender();

  const result = await runDomainHealthChecks({
    env: MAIL_ENV,
    fetchImpl,
    send: mail.send,
    now: T0,
    concurrency: 2,
  });

  assert.deepEqual(result, {
    checked: 3,
    healthy: 2,
    unhealthy: 1,
    unknown: 0,
    alertsSent: 1,
  });
  assert.equal(
    calls.some((call) => call.url.includes('pending.delta.test')),
    false,
    'a pending address is not checked'
  );

  const rows = await storedHealth();
  for (const id of ['dom-alpha', 'dom-beta']) {
    const row = rows.get(id);
    assert.equal(row?.health_status, 'healthy', `${id} is healthy`);
    assert.equal(row?.health_dns, 'ok');
    assert.equal(row?.health_https, 'ok');
    assert.equal(row?.health_uptime, 'ok');
    assert.equal(row?.health_detail, null);
    assert.equal(row?.health_checked_at, T0_ISO);
    assert.equal(row?.health_alerted, '[]');
  }
  const down = rows.get('dom-gamma');
  assert.equal(down?.health_status, 'unhealthy');
  assert.equal(down?.health_dns, 'broken');
  assert.equal(down?.health_https, 'ok');
  assert.equal(down?.health_uptime, 'broken');
  assert.match(down?.health_detail ?? '', /DNS: No CNAME record was found for down\.gamma\.test/);
  assert.match(down?.health_detail ?? '', /Uptime: The site answered HTTP 503 over HTTPS/);
  assert.equal(down?.health_checked_at, T0_ISO);
  assert.deepEqual(JSON.parse(down?.health_alerted ?? '[]'), ['dns', 'uptime']);
  const pending = rows.get('dom-delta');
  assert.equal(pending?.health_status, null);
  assert.equal(pending?.health_checked_at, null);

  assert.equal(mail.mails.length, 1, 'one email covers the broken domain');
  const sent = mail.mails[0];
  assert.deepEqual(sent?.to, ['ops@example.test']);
  assert.match(sent?.subject ?? '', /down\.gamma\.test/);
  assert.match(sent?.subject ?? '', /DNS, Uptime/);
  assert.match(sent?.text ?? '', /No CNAME record was found for down\.gamma\.test/);
  assert.match(sent?.text ?? '', /The site answered HTTP 503 over HTTPS/);
  assert.match(sent?.text ?? '', /proj-gamma/);
  assert.equal(sent?.authorization, 'Bearer re_test_key');
});

test('a problem alerts once, a new broken check alerts again, and recovery resets the alert', async () => {
  await clearDomains();
  await seedDomain({
    id: 'dom-recover',
    projectId: 'proj-recover',
    hostname: 'app.recover.test',
    zoneName: 'recover.test',
    cnameTarget: 'customers.saas.test',
  });
  const state = { dns: 'ok' as 'ok' | 'none', tls: false, status: 200 };
  const { fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') {
      return state.dns === 'ok'
        ? doh(0, [{ type: 5, data: 'customers.saas.test.' }])
        : doh(0, []);
    }
    if (state.tls) throw tlsError('CERT_HAS_EXPIRED', 'certificate has expired');
    return new Response('body', { status: state.status });
  });
  const mail = mailSender();
  const runAt = (offsetMinutes: number) =>
    runDomainHealthChecks({
      env: MAIL_ENV,
      fetchImpl,
      send: mail.send,
      now: T0 + offsetMinutes * 60_000,
    });

  const healthy = await runAt(0);
  assert.equal(healthy.healthy, 1);
  assert.equal(healthy.alertsSent, 0);
  assert.equal(mail.mails.length, 0);

  state.dns = 'none';
  const dnsBreak = await runAt(15);
  assert.equal(dnsBreak.unhealthy, 1);
  assert.equal(dnsBreak.alertsSent, 1);
  assert.equal(mail.mails.length, 1);
  assert.match(mail.mails[0]?.subject ?? '', /\(DNS\)/);
  let row = (await storedHealth()).get('dom-recover');
  assert.deepEqual(JSON.parse(row?.health_alerted ?? '[]'), ['dns']);

  const stillBroken = await runAt(30);
  assert.equal(stillBroken.unhealthy, 1);
  assert.equal(stillBroken.alertsSent, 0);
  assert.equal(mail.mails.length, 1, 'the same outage sends no second mail');
  row = (await storedHealth()).get('dom-recover');
  assert.deepEqual(JSON.parse(row?.health_alerted ?? '[]'), ['dns']);
  assert.equal(row?.health_checked_at, new Date(T0 + 30 * 60_000).toISOString());

  state.tls = true;
  const moreBroken = await runAt(45);
  assert.equal(moreBroken.unhealthy, 1);
  assert.equal(moreBroken.alertsSent, 1);
  assert.equal(mail.mails.length, 2);
  assert.match(mail.mails[1]?.subject ?? '', /DNS, HTTPS, Uptime/);
  assert.match(mail.mails[1]?.text ?? '', /certificate has expired/);
  row = (await storedHealth()).get('dom-recover');
  assert.deepEqual(JSON.parse(row?.health_alerted ?? '[]'), ['dns', 'https', 'uptime']);

  state.dns = 'ok';
  state.tls = false;
  const fixed = await runAt(60);
  assert.equal(fixed.healthy, 1);
  assert.equal(fixed.alertsSent, 0);
  row = (await storedHealth()).get('dom-recover');
  assert.equal(row?.health_status, 'healthy');
  assert.equal(row?.health_alerted, '[]');

  state.status = 502;
  const uptimeBreak = await runAt(75);
  assert.equal(uptimeBreak.unhealthy, 1);
  assert.equal(uptimeBreak.alertsSent, 1);
  assert.equal(mail.mails.length, 3);
  assert.match(mail.mails[2]?.subject ?? '', /\(Uptime\)/);
  assert.match(mail.mails[2]?.text ?? '', /HTTP 502/);
  row = (await storedHealth()).get('dom-recover');
  assert.deepEqual(JSON.parse(row?.health_alerted ?? '[]'), ['uptime']);
});

test('an unknown check keeps the alerted state until the component passes, and a new break keeps the union', async () => {
  await clearDomains();
  await seedDomain({
    id: 'dom-unknown',
    projectId: 'proj-unknown',
    hostname: 'app.unknown.test',
    zoneName: 'unknown.test',
    cnameTarget: 'customers.saas.test',
  });
  const state = { dns: 'broken' as 'broken' | 'unknown' | 'ok', status: 200 };
  const { fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') {
      if (state.dns === 'broken') return doh(0, []);
      if (state.dns === 'unknown') {
        return new Response('resolver down', { status: 500 });
      }
      return doh(0, [{ type: 5, data: 'customers.saas.test.' }]);
    }
    return new Response('body', { status: state.status });
  });
  const mail = mailSender();
  const runAt = (offsetMinutes: number) =>
    runDomainHealthChecks({
      env: MAIL_ENV,
      fetchImpl,
      send: mail.send,
      now: T0 + offsetMinutes * 60_000,
    });
  const alerted = async (): Promise<string[]> => {
    const row = (await storedHealth()).get('dom-unknown');
    return JSON.parse(row?.health_alerted ?? '[]') as string[];
  };

  const firstBreak = await runAt(0);
  assert.equal(firstBreak.alertsSent, 1);
  assert.equal(mail.mails.length, 1);
  assert.deepEqual(await alerted(), ['dns']);

  state.dns = 'unknown';
  const unreadable = await runAt(15);
  assert.equal(unreadable.unknown, 1);
  assert.equal(unreadable.alertsSent, 0);
  assert.equal(mail.mails.length, 1);
  assert.deepEqual(
    await alerted(),
    ['dns'],
    'an unreadable lookup does not count as a recovery'
  );

  state.status = 502;
  const newUptimeBreak = await runAt(30);
  assert.equal(newUptimeBreak.unhealthy, 1);
  assert.equal(newUptimeBreak.alertsSent, 1);
  assert.equal(mail.mails.length, 2);
  assert.match(mail.mails[1]?.subject ?? '', /\(Uptime\)/);
  assert.deepEqual(
    await alerted(),
    ['dns', 'uptime'],
    'the earlier alerted DNS check stays marked while unknown'
  );

  state.dns = 'broken';
  const sameBreaks = await runAt(45);
  assert.equal(sameBreaks.unhealthy, 1);
  assert.equal(sameBreaks.alertsSent, 0, 'DNS never recovered, so it sends no second mail');
  assert.equal(mail.mails.length, 2);
  assert.deepEqual(await alerted(), ['dns', 'uptime']);

  state.dns = 'ok';
  state.status = 200;
  const recovered = await runAt(60);
  assert.equal(recovered.healthy, 1);
  assert.deepEqual(await alerted(), [], 'a passing check clears the alerted state');

  state.dns = 'broken';
  const freshBreak = await runAt(75);
  assert.equal(freshBreak.alertsSent, 1);
  assert.equal(mail.mails.length, 3, 'a break after recovery alerts again');
  assert.deepEqual(await alerted(), ['dns']);
});

test('the deployed Worker enables the public fetch flag for same-zone custom hostnames', () => {
  const raw = fs.readFileSync(path.join(process.cwd(), 'wrangler.jsonc'), 'utf8');
  const text = raw.replace(/^\s*\/\/.*$/gm, '');
  const config = JSON.parse(text) as { compatibility_flags?: string[] };
  assert.equal(config.compatibility_flags?.includes('nodejs_compat'), true);
  assert.equal(
    config.compatibility_flags?.includes('global_fetch_strictly_public'),
    true,
    'the cron needs the public front door for custom hostname checks in its own zone'
  );
});

test('a failed or unconfigured alert send is retried on the next run', async () => {
  await clearDomains();
  await seedDomain({
    id: 'dom-retry',
    projectId: 'proj-retry',
    hostname: 'app.retry.test',
    zoneName: 'retry.test',
    cnameTarget: 'customers.saas.test',
  });
  const { fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') return doh(0, []);
    return new Response('ok', { status: 200 });
  });
  const mail = mailSender();
  const runAt = (offsetMinutes: number, env: Record<string, string | undefined>) =>
    runDomainHealthChecks({
      env,
      fetchImpl,
      send: mail.send,
      now: T0 + offsetMinutes * 60_000,
    });

  const noConfig = await runAt(0, {});
  assert.equal(noConfig.unhealthy, 1);
  assert.equal(noConfig.alertsSent, 0);
  assert.equal(mail.mails.length, 0);
  let row = (await storedHealth()).get('dom-retry');
  assert.equal(row?.health_status, 'unhealthy');
  assert.equal(row?.health_alerted, '[]', 'no mail left, so nothing is marked alerted');

  mail.setStatus(500);
  const failedSend = await runAt(15, MAIL_ENV);
  assert.equal(failedSend.unhealthy, 1);
  assert.equal(failedSend.alertsSent, 0);
  assert.equal(mail.mails.length, 1, 'the sender was tried');
  row = (await storedHealth()).get('dom-retry');
  assert.equal(row?.health_alerted, '[]');

  mail.setStatus(200);
  const retried = await runAt(30, MAIL_ENV);
  assert.equal(retried.alertsSent, 1);
  assert.equal(mail.mails.length, 2);
  row = (await storedHealth()).get('dom-retry');
  assert.deepEqual(JSON.parse(row?.health_alerted ?? '[]'), ['dns']);

  const quiet = await runAt(45, MAIL_ENV);
  assert.equal(quiet.alertsSent, 0);
  assert.equal(mail.mails.length, 2, 'the delivered alert is not repeated');
});

test('a bounded run rotates through the least recently checked live addresses', async () => {
  await clearDomains();
  await seedDomain({
    id: 'dom-rotate-one',
    projectId: 'proj-rotate-one',
    hostname: 'one.rotate.test',
    zoneName: 'rotate.test',
    cnameTarget: 'customers.saas.test',
  });
  await seedDomain({
    id: 'dom-rotate-two',
    projectId: 'proj-rotate-two',
    hostname: 'two.rotate.test',
    zoneName: 'rotate.test',
    cnameTarget: 'customers.saas.test',
  });
  const { calls, fetchImpl } = fakeFetch((url) => {
    if (url.hostname === 'cloudflare-dns.com') {
      return doh(0, [{ type: 5, data: 'customers.saas.test.' }]);
    }
    return new Response('ok', { status: 200 });
  });
  const mail = mailSender();

  const first = await runDomainHealthChecks({
    env: MAIL_ENV,
    fetchImpl,
    send: mail.send,
    now: T0,
    limit: 1,
  });
  assert.equal(first.checked, 1);
  assert.equal(first.healthy, 1);
  const afterFirst = await storedHealth();
  assert.equal(
    [...afterFirst.values()].filter((row) => row.health_checked_at === T0_ISO).length,
    1,
    'only one address is checked'
  );
  assert.equal(
    [...afterFirst.values()].filter((row) => row.health_checked_at === null).length,
    1
  );
  assert.equal(calls.length, 2);

  const T1 = T0 + 15 * 60_000;
  const second = await runDomainHealthChecks({
    env: MAIL_ENV,
    fetchImpl,
    send: mail.send,
    now: T1,
    limit: 1,
  });
  assert.equal(second.checked, 1);
  const afterSecond = await storedHealth();
  const checkedTimes = [...afterSecond.values()].map((row) => row.health_checked_at);
  assert.equal(checkedTimes.includes(new Date(T1).toISOString()), true);
  assert.equal(checkedTimes.includes(T0_ISO), true);
  assert.equal(calls.length, 4, 'the second run checks the other address');
});
