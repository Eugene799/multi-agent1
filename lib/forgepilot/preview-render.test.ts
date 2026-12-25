import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  countRuleMatches,
  renderProbeCode,
  runBrowserScript,
  verifyRenderedPreview,
} from './preview-render';

type Call = { url: string; method: string; body?: unknown };

function stubFetch(
  reply: (url: string, init?: RequestInit) => Response
): { impl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    return reply(url, init);
  }) as typeof fetch;
  return { impl, calls };
}

function renderReply(
  body: unknown,
  status = 200,
  sessionId?: string
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (sessionId) headers['cf-browser-session-id'] = sessionId;
  return new Response(JSON.stringify(body), { status, headers });
}

test('the probe script loads the published URL and reads the mounted DOM', () => {
  const code = renderProbeCode('https://preview.example.workers.dev');

  assert.match(code, /^async \(\{ page \}\) =>/);
  assert.ok(
    code.includes('"https://preview.example.workers.dev"'),
    'the script navigates to the published page'
  );
  assert.match(code, /getElementById\('root'\)/);
  assert.match(code, /root\.querySelectorAll\(selector\)/);
  assert.match(code, /page\.evaluate/);
});

test('the render check posts a Playwright script and closes its session', async () => {
  const { impl, calls } = stubFetch(() =>
    renderReply(
      {
        success: true,
        result: { elements: 6, text: 'SLA Portal', rules: 9, matched: 4, blanket: 2 },
      },
      200,
      'sess-1'
    )
  );

  const evidence = await verifyRenderedPreview(
    'https://preview.example.workers.dev',
    { token: 'tkn', accountId: 'acct' },
    impl
  );

  assert.equal(evidence.ran, true);
  assert.equal(evidence.rootElements, 6);
  assert.equal(evidence.rootText, 'SLA Portal');
  assert.equal(evidence.rules, 9);
  assert.equal(evidence.matchedRules, 4);
  assert.equal(evidence.blanketRules, 2);

  const posted = calls.find((call) => call.method === 'POST');
  assert.ok(posted, 'the check asks Browser Run to render the page');
  assert.match(
    posted.url,
    /\/accounts\/acct\/browser-run\/script\?keep_alive=10000$/,
    'the shortest keep-alive keeps the billed browser time small'
  );
  const body = JSON.parse(String(posted.body)) as {
    code?: string;
    library?: string;
  };
  assert.equal(body.library, 'playwright');
  assert.ok(
    String(body.code).includes('https://preview.example.workers.dev'),
    'the script the browser runs is the one that loads this preview'
  );

  const closed = calls.find((call) => call.method === 'DELETE');
  assert.ok(closed, 'the session is closed instead of idling to its timeout');
  assert.match(closed.url, /\/browser-run\/devtools\/browser\/sess-1$/);
});

test('the probe counts rules inside the page, where the script scope is gone', async () => {
  // Playwright runs the evaluate callback in the page with only its own source,
  // so a fresh context reproduces what the probe can actually see there.
  const elements = new Set(['.card']);
  const document = {
    getElementById: (id: string) =>
      id === 'root'
        ? {
            querySelectorAll: (selector: string) =>
              selector === '*' ? [{}, {}, {}] : elements.has(selector) ? [{}] : [],
            textContent: 'SLA Portal',
          }
        : null,
    styleSheets: [
      {
        cssRules: ['*, ::before', ':root', '.card', '.missing'].map(
          (selectorText) => ({ selectorText, style: {} })
        ),
      },
    ],
  };
  const page = {
    goto: async () => undefined,
    evaluate: async (callback: () => unknown) =>
      vm.runInContext(`(${callback.toString()})()`, vm.createContext({ document })),
  };

  const probe = vm.runInThisContext(
    `(${renderProbeCode('https://preview.example.workers.dev')})`
  ) as (context: { page: unknown }) => Promise<{
    elements: number;
    text: string;
    rules: number;
    matched: number;
    blanket: number;
  }>;
  const seen = await probe({ page });

  assert.equal(seen.elements, 3);
  assert.equal(seen.text, 'SLA Portal');
  assert.equal(seen.blanket, 2);
  assert.equal(seen.rules, 2);
  assert.equal(seen.matched, 1);
});

test('universal resets are counted apart from the rules that style the page', () => {
  const root = {
    querySelectorAll: (selector: string) =>
      selector === '.card' ? [{}] : [],
  };
  const rules = ['*, ::after, ::before, ::backdrop', ':root', '.card', '.missing', 'h1'];
  const evidence = countRuleMatches(
    [{ cssRules: rules.map((selectorText) => ({ selectorText, style: {} })) }],
    root
  );

  assert.equal(evidence.blanket, 2, 'the reset and :root match every page');
  assert.equal(evidence.rules, 3, 'only the page-facing rules are counted');
  assert.equal(
    evidence.matched,
    1,
    'a matched reset is not reported as the sheet styling the page'
  );
});

test('only a universal selector is treated as a reset', () => {
  const counted = (selectors: string[]) =>
    countRuleMatches(
      [{ cssRules: selectors.map((selectorText) => ({ selectorText })) }],
      { querySelectorAll: () => [] }
    );

  for (const blanket of ['*', '*::before', '::after', ':root', ':where(*)']) {
    const evidence = counted([blanket]);
    assert.equal(evidence.blanket, 1, `${blanket} matches every page`);
    assert.equal(evidence.rules, 0, `${blanket} is not counted as styling the page`);
  }
  for (const specific of ['.card', 'h1', '#root', '[data-slot]', 'div::after']) {
    const evidence = counted([specific]);
    assert.equal(evidence.blanket, 0, `${specific} is not a reset`);
    assert.equal(evidence.rules, 1, `${specific} only reaches elements the page chose`);
  }
  assert.equal(
    counted(['*', '.card']).rules,
    1,
    'a selector list matching something specific is not a reset'
  );
});

test('a sheet the browser will not expose is skipped instead of failing the count', () => {
  const secret = {
    get cssRules(): never {
      throw new Error('cross-origin');
    },
  };
  const evidence = countRuleMatches(
    [secret, { cssRules: [{ selectorText: '.card', style: {} }] }],
    { querySelectorAll: () => [{}] }
  );

  assert.equal(evidence.rules, 1);
  assert.equal(evidence.matched, 1);
  assert.equal(evidence.blanket, 0);
});

test('a refused render is reported as not run, not as a failed page', async () => {
  const { impl, calls } = stubFetch(() =>
    renderReply(
      { success: false, errors: [{ code: 9109, message: 'Unauthorized' }] },
      403
    )
  );

  const evidence = await verifyRenderedPreview(
    'https://preview.example.workers.dev',
    { token: 'tkn', accountId: 'acct' },
    impl
  );

  assert.equal(evidence.ran, false);
  assert.match(evidence.reason ?? '', /Unauthorized/);
  assert.equal(
    calls.some((call) => call.method === 'DELETE'),
    false,
    'a session Cloudflare never opened has nothing to close'
  );
});

test('a reply without page evidence counts as a check that did not run', async () => {
  const { impl } = stubFetch(() => renderReply({ success: true, result: 'ok' }));

  const evidence = await verifyRenderedPreview(
    'https://preview.example.workers.dev',
    { token: 'tkn', accountId: 'acct' },
    impl
  );

  assert.equal(evidence.ran, false);
  assert.match(evidence.reason ?? '', /no page evidence/);
});

test('a browser that cannot be reached is reported, not thrown', async () => {
  const impl = (async () => {
    throw new Error('connect ECONNREFUSED');
  }) as unknown as typeof fetch;

  const evidence = await verifyRenderedPreview(
    'https://preview.example.workers.dev',
    { token: 'tkn', accountId: 'acct' },
    impl
  );

  assert.equal(evidence.ran, false);
  assert.match(evidence.reason ?? '', /ECONNREFUSED/);
});

test('a custom browser script returns its result and closes its session', async () => {
  const { impl, calls } = stubFetch(() =>
    renderReply({ success: true, result: { live: 'ok' } }, 200, 'sess-2')
  );

  const outcome = await runBrowserScript(
    'async ({ page }) => page.goto("https://preview.example.workers.dev")',
    { token: 'tkn', accountId: 'acct' },
    impl
  );

  assert.deepEqual(outcome, { ok: true, result: { live: 'ok' } });
  const posted = calls.find((call) => call.method === 'POST');
  assert.ok(posted, 'the custom script is posted to Browser Run');
  const body = JSON.parse(String(posted.body)) as { code?: string };
  assert.match(body.code ?? '', /page\.goto/);
  assert.ok(
    calls.some(
      (call) =>
        call.method === 'DELETE' &&
        call.url.endsWith('/browser-run/devtools/browser/sess-2')
    ),
    'the session is closed after the script runs'
  );
});
