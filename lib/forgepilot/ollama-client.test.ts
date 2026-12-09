import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_OLLAMA_CHAT_TIMEOUT_MS, chatWithOllamaCloud } from './ollama-client';

// No test may reach the network: every call below gets its own transport.
delete process.env.OLLAMA_API_KEY;

function hangingFetch(): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const abort = () => {
        const error = new Error('The operation was aborted.');
        error.name = 'AbortError';
        reject(error);
      };
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener('abort', abort, { once: true });
    })) as typeof fetch;
}

test('a model call that outlives its deadline answers with a 504', async () => {
  const startedAt = Date.now();
  const output = await chatWithOllamaCloud(
    { prompt: 'Build a small task app.' },
    { timeoutMs: 50, fetch: hangingFetch() }
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(output.connected, false);
  assert.equal(output.statusCode, 504);
  assert.match(output.errorReason ?? '', /504/);
  assert.match(output.errorReason ?? '', /did not answer/);
  assert.ok(
    elapsedMs < DEFAULT_OLLAMA_CHAT_TIMEOUT_MS,
    `the deadline returned after ${elapsedMs}ms, not the ${DEFAULT_OLLAMA_CHAT_TIMEOUT_MS}ms default`
  );
});

test('a JSON-constrained call sends format and think, and counts reasoning', async () => {
  let sent: Record<string, unknown> = {};
  const captureFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          model: 'glm-5.3-flash',
          message: { role: 'assistant', content: '', thinking: 'weigh the file list' },
          done: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
  }) as typeof fetch;

  const output = await chatWithOllamaCloud(
    { prompt: 'Plan the app.', format: 'json', think: false },
    { timeoutMs: 5_000, fetch: captureFetch }
  );

  assert.equal(sent.format, 'json');
  assert.equal(sent.think, false);
  assert.equal(output.connected, true);
  assert.equal(output.reply, '');
  assert.equal(output.thinkingCharacters, 'weigh the file list'.length);
});

test('a reply inside the deadline keeps its content', async () => {
  let sawSignal = false;
  const replyFetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    sawSignal = init?.signal instanceof AbortSignal;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          model: 'glm-5.3-flash',
          message: { role: 'assistant', content: '{"files":[]}' },
          done: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
  }) as typeof fetch;

  const output = await chatWithOllamaCloud(
    { prompt: 'Build a small task app.' },
    { timeoutMs: 5_000, fetch: replyFetch }
  );

  assert.equal(output.connected, true);
  assert.equal(output.statusCode, 200);
  assert.equal(output.reply, '{"files":[]}');
  assert.ok(sawSignal, 'the deadline signal reaches the request transport');
});
