import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatWithOllamaCloud } from './ollama-client';

// No test may reach the network: each call runs against a stub transport.
delete process.env.OLLAMA_API_KEY;

/** Swaps the global transport for one call, then puts the real one back. */
async function withFetch<T>(stub: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function replyFetch(body: unknown, onRequest?: (sent: Record<string, unknown>) => void): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => {
    onRequest?.(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
  }) as typeof fetch;
}

test('a call that outlives its deadline answers with a 504', async () => {
  const startedAt = Date.now();
  const output = await withFetch(
    ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })) as typeof fetch,
    () => chatWithOllamaCloud({ prompt: 'Build a small task app.' }, { timeoutMs: 50 })
  );

  assert.equal(output.connected, false);
  assert.equal(output.statusCode, 504);
  assert.match(output.errorReason ?? '', /did not answer/);
  assert.ok(Date.now() - startedAt < 2_000, 'the deadline, not the transport, ended the call');
});

test('a reply inside the deadline carries the JSON and reasoning flags it was given', async () => {
  let sent: Record<string, unknown> = {};
  let authorization = '';
  const output = await withFetch(
    (async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get('Authorization') ?? '';
      return replyFetch(
        { model: 'glm-5.3-flash', message: { role: 'assistant', content: '{"files":[]}' }, done: true },
        (body) => { sent = body; },
      )(_input, init);
    }) as typeof fetch,
    () =>
      chatWithOllamaCloud(
        { prompt: 'Plan the app.', format: 'json', think: false },
        { timeoutMs: 5_000, apiKey: 'runtime-binding-key' }
      )
  );

  assert.equal(sent.format, 'json');
  assert.equal(sent.think, false);
  assert.equal(output.connected, true);
  assert.equal(output.configured, true);
  assert.equal(authorization, 'Bearer runtime-binding-key');
  assert.equal(output.statusCode, 200);
  assert.equal(output.reply, '{"files":[]}');
});
