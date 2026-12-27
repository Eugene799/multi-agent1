import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_UI_AGENT_ERROR_MESSAGE,
  LIVE_UI_PROJECT_NAME,
  LIVE_UI_USER,
  buildLiveUiWorkspace,
} from './live-ui-check';
import {
  REQUIRED_AGENT_EXECUTE_MOCKS,
  REQUIRED_MOCKED_WRITES,
  decideLiveUiRoute,
  evaluateLiveUiSafety,
  type LiveUiNetworkAudit,
} from './live-ui-safety';

const ORIGIN = 'https://network-x-ai.win';

function mockFor(method: string, url: string) {
  const decision = decideLiveUiRoute(method, new URL(url), ORIGIN);
  assert.equal(decision.kind, 'mock', `${method} ${url}`);
  if (decision.kind !== 'mock') throw new Error('unreachable');
  return decision;
}

function cleanAudit(overrides: Partial<LiveUiNetworkAudit> = {}): LiveUiNetworkAudit {
  return {
    mockedWrites: REQUIRED_MOCKED_WRITES,
    agentExecuteMocks: REQUIRED_AGENT_EXECUTE_MOCKS,
    blockedReads: [],
    blockedWrites: [],
    droppedTelemetry: [],
    blockedWebSockets: [],
    ...overrides,
  };
}

test('live UI mocks answer sign-in, workspace, save, and agent failure in the browser', () => {
  const login = mockFor('post', `${ORIGIN}/api/auth/login`);
  assert.equal(login.write, true);
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { user: LIVE_UI_USER });

  const projects = mockFor('GET', `${ORIGIN}/api/projects`);
  assert.equal(projects.write, false);
  const body = projects.body as ReturnType<typeof buildLiveUiWorkspace>;
  assert.equal(body.projects[0].name, LIVE_UI_PROJECT_NAME);

  const save = mockFor('POST', `${ORIGIN}/api/projects`);
  assert.equal(save.write, true);
  assert.equal(save.status, 200);

  const execute = mockFor('POST', `${ORIGIN}/api/agents/execute`);
  assert.equal(execute.write, true);
  assert.equal(execute.status, 503);
  assert.deepEqual(execute.body, { error: { message: LIVE_UI_AGENT_ERROR_MESSAGE } });

  const me = mockFor('GET', `${ORIGIN}/api/auth/me`);
  assert.equal(me.status, 401);
});

test('live UI route rules never forward a write request or an unmocked API read', () => {
  const writeCases = [
    ['POST', `${ORIGIN}/api/build`],
    ['POST', `${ORIGIN}/api/labs`],
    ['POST', `${ORIGIN}/api/ollama`],
    ['PUT', `${ORIGIN}/api/team/workspace`],
    ['PATCH', `${ORIGIN}/api/projects/proj-1`],
    ['DELETE', `${ORIGIN}/api/account/delete`],
    ['POST', `${ORIGIN}/`],
    ['POST', 'https://telemetry.example.test/collect'],
    ['POST', 'https://telemetry.example.test/cdn-cgi/rum'],
  ] as const;

  for (const [method, url] of writeCases) {
    const decision = decideLiveUiRoute(method, new URL(url), ORIGIN);
    assert.equal(decision.kind, 'block', `${method} ${url}`);
    if (decision.kind === 'block') {
      assert.equal(decision.write, true, `${method} ${url}`);
      assert.equal(decision.status, 403, `${method} ${url}`);
    }
  }

  for (const url of [
    `${ORIGIN}/`,
    `${ORIGIN}/_next/static/chunks/app.js`,
    'https://fonts.example.test/font.woff2',
  ]) {
    assert.deepEqual(decideLiveUiRoute('GET', new URL(url), ORIGIN), { kind: 'allow' }, url);
  }

  for (const url of [`${ORIGIN}/api/health`, `${ORIGIN}/api/composio`]) {
    const decision = decideLiveUiRoute('GET', new URL(url), ORIGIN);
    assert.equal(decision.kind, 'block', url);
    if (decision.kind === 'block') {
      assert.equal(decision.write, false, url);
      assert.equal(decision.status, 404, url);
    }
  }

  const telemetry = decideLiveUiRoute('POST', new URL(`${ORIGIN}/cdn-cgi/rum`), ORIGIN);
  assert.equal(telemetry.kind, 'drop');
  if (telemetry.kind === 'drop') assert.equal(telemetry.status, 204);
});

test('safety verdict passes with expected browser mocks and dropped telemetry', () => {
  const verdict = evaluateLiveUiSafety(
    cleanAudit({ droppedTelemetry: ['POST /cdn-cgi/rum telemetry beacon'] })
  );
  assert.equal(verdict.ok, true);
  assert.match(verdict.detail, /^3 write request\(s\) were answered by browser mocks; 0 write requests left the browser\./);
  assert.match(verdict.detail, /Dropped 1 telemetry beacon request\(s\) in the browser\./);
});

test('safety verdict fails when an unexpected write request was stopped', () => {
  const verdict = evaluateLiveUiSafety(
    cleanAudit({ blockedWrites: ['POST /api/build is not mocked'] })
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.detail, /Unexpected write request\(s\) were stopped in the browser/);
  assert.match(verdict.detail, /POST \/api\/build is not mocked/);
});

test('safety verdict fails when expected browser-only writes were not observed', () => {
  for (const audit of [
    cleanAudit({ mockedWrites: 1, agentExecuteMocks: 0 }),
    cleanAudit({ mockedWrites: REQUIRED_MOCKED_WRITES, agentExecuteMocks: 1 }),
  ]) {
    const verdict = evaluateLiveUiSafety(audit);
    assert.equal(verdict.ok, false);
    assert.match(verdict.detail, /Expected browser-only writes were not observed/);
  }
});

test('safety verdict notes blocked API reads and WebSocket connections', () => {
  const verdict = evaluateLiveUiSafety(
    cleanAudit({
      blockedReads: ['GET /api/health is not mocked'],
      blockedWebSockets: ['wss://network-x-ai.win/ws'],
    })
  );
  assert.equal(verdict.ok, true);
  assert.match(verdict.detail, /1 unmocked API read\(s\) were blocked in the browser\./);
  assert.match(verdict.detail, /Blocked 1 WebSocket connection\(s\) in the browser\./);
});
