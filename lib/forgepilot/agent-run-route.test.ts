import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');
const { createAccount, createSession, sessionCookieName } = await import('./auth');
const { run } = await import('./db');
const { POST } = await import('@/app/api/agents/run/route');

let dbDir = '';
let ownerCookie = '';
let viewerCookie = '';
let savedApiKey: string | undefined;

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-agent-run-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  savedApiKey = process.env.OLLAMA_API_KEY;
  delete process.env.OLLAMA_API_KEY;
  await cleanUpTestRun();

  const owner = await createAccount({
    email: 'agent-run-owner@example.test',
    password: 'correct-horse-battery-staple',
    name: 'Agent Run Owner',
  });
  ownerCookie = `${sessionCookieName()}=${await createSession(owner.id)}`;

  const viewer = await createAccount({
    email: 'agent-run-viewer@example.test',
    password: 'correct-horse-battery-staple',
    name: 'Agent Run Viewer',
  });
  await run('UPDATE memberships SET role = ? WHERE user_id = ?', ['viewer', viewer.id]);
  viewerCookie = `${sessionCookieName()}=${await createSession(viewer.id)}`;
});

after(async () => {
  await dropTestSchema();
  if (savedApiKey === undefined) delete process.env.OLLAMA_API_KEY;
  else process.env.OLLAMA_API_KEY = savedApiKey;
  fs.rmSync(dbDir, { recursive: true, force: true });
});

const VALID_BODY = {
  agentId: 'frontend-engineer',
  directive: 'Review the project page for usability issues.',
  model: 'test-model',
  systemPrompt: 'You are a frontend specialist.',
  projectName: 'Test project',
  projectPrompt: 'A project used to verify the agent endpoint.',
};

function request(body: unknown, cookie?: string): Request {
  return new Request('http://localhost/api/agents/run', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code;
}

test('POST /api/agents/run requires a signed-in session', async () => {
  const response = await POST(request(VALID_BODY));
  assert.equal(response.status, 401);
  assert.equal(await errorCode(response), 'unauthenticated');
});

test('POST /api/agents/run refuses read-only viewers before model execution', async () => {
  const response = await POST(request(VALID_BODY, viewerCookie));
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), 'forbidden');
});

test('POST /api/agents/run rejects malformed JSON', async () => {
  const response = await POST(new Request('http://localhost/api/agents/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: ownerCookie },
    body: '{invalid',
  }));
  assert.equal(response.status, 400);
  assert.equal(await errorCode(response), 'invalid_json');
});

test('POST /api/agents/run validates agent IDs and directives', async () => {
  const cases: Array<{ body: unknown; code: string }> = [
    { body: { ...VALID_BODY, agentId: 'not-in-catalog' }, code: 'unknown_agent' },
    { body: { ...VALID_BODY, directive: '  ' }, code: 'invalid_directive' },
    { body: { ...VALID_BODY, directive: 'x'.repeat(4001) }, code: 'invalid_directive' },
  ];
  for (const testCase of cases) {
    const response = await POST(request(testCase.body, ownerCookie));
    assert.equal(response.status, 400, testCase.code);
    assert.equal(await errorCode(response), testCase.code);
  }
});

test('POST /api/agents/run refuses restricted specialists', async () => {
  const response = await POST(request({ ...VALID_BODY, agentId: 'red-team-agent' }, ownerCookie));
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), 'specialist_restricted');
});

test('POST /api/agents/run reports provider outages as failed calls', async () => {
  const previousFetch = globalThis.fetch;
  process.env.OLLAMA_API_KEY = 'test-key-not-a-real-secret';
  globalThis.fetch = (async () => {
    throw new Error('simulated Ollama outage');
  }) as typeof fetch;
  try {
    const response = await POST(request(VALID_BODY, ownerCookie));
    assert.equal(response.status, 503);
    const body = (await response.json()) as {
      success?: boolean;
      error?: string;
      agentId?: string;
    };
    assert.equal(body.success, false);
    assert.equal(body.agentId, VALID_BODY.agentId);
    assert.match(body.error ?? '', /simulated Ollama outage/);
  } finally {
    globalThis.fetch = previousFetch;
    delete process.env.OLLAMA_API_KEY;
  }
});
