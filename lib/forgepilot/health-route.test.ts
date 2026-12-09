import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// One bun process runs every file, so this file points the store at its own
// database before the route opens one.
if (!process.env.FORGEPILOT_TEST_DATABASE_URL) {
  delete process.env.DATABASE_URL;
}

const { cleanUpTestRun, dropTestSchema } = await import('./test-run');

let dbDir = '';

before(async () => {
  dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgepilot-health-route-'));
  process.env.FORGEPILOT_DB_PATH = path.join(dbDir, 'test.db');
  await cleanUpTestRun();
});

after(async () => {
  await dropTestSchema();
  fs.rmSync(dbDir, { recursive: true, force: true });
});

// The health route reports whether model builds can run. Without the key every
// build falls back to the template tree, so the endpoint must say so.

async function health() {
  const { GET } = await import('@/app/api/health/route');
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

async function withKey<T>(key: string | undefined, run: () => Promise<T>): Promise<T> {
  const saved = process.env.OLLAMA_API_KEY;
  if (key === undefined) delete process.env.OLLAMA_API_KEY;
  else process.env.OLLAMA_API_KEY = key;
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.OLLAMA_API_KEY;
    else process.env.OLLAMA_API_KEY = saved;
  }
}

test('health reports a missing model key without failing the endpoint', async () => {
  const { status, body } = await withKey(undefined, health);

  assert.equal(status, 200, 'the app still serves builds from the template');
  assert.equal(body.status, 'ok');
  assert.equal(body.modelGeneration.configured, false);
  assert.equal(body.modelGeneration.defaultModel, 'glm-5.3-flash');
  assert.equal(body.modelGeneration.endpoint, 'https://ollama.com');
  assert.deepEqual(body.warnings, [
    'OLLAMA_API_KEY is not set, so builds fall back to the deterministic template tree.',
  ]);
});

test('health reports a configured model key with no warning', async () => {
  const { status, body } = await withKey('test-key-not-a-real-secret', health);

  assert.equal(status, 200);
  assert.equal(body.modelGeneration.configured, true);
  assert.deepEqual(body.warnings, []);
});

test('the placeholder key counts as missing, as it does for the build', async () => {
  const { body } = await withKey('MY_OLLAMA_API_KEY', health);

  assert.equal(body.modelGeneration.configured, false);
  assert.equal(body.warnings.length, 1);
});
