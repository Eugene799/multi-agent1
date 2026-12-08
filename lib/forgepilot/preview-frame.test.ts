import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PREVIEW_SANDBOX_ATTRS,
  bundlePreviewDocument,
  parsePreviewResponse,
} from './preview-frame';

const SHELL = [
  '<!doctype html><html><head><title>Acme</title>',
  '<link rel="stylesheet" href="/assets/app.css">',
  '</head><body><div id="root"></div>',
  '<script src="/assets/app.js" defer></script>',
  '</body></html>',
].join('');

test('the frame document inlines the assets the Worker would have served', () => {
  const document = bundlePreviewDocument({
    html: SHELL,
    js: 'createRoot(document.getElementById("root"));',
    css: '.p-4 { padding: 1rem; }',
  });

  assert.match(document, /<style>\.p-4 \{ padding: 1rem; \}<\/style>/);
  assert.match(document, /<script>createRoot/);
  assert.equal(
    document.includes('/assets/app.js'),
    false,
    'both assets are inlined, so the frame fetches nothing'
  );
  assert.equal(document.includes('/assets/app.css'), false);
  assert.match(document, /<div id="root"><\/div>/, 'the mount point survives');
});

test('a closing script tag inside the app cannot end the inline script early', () => {
  const document = bundlePreviewDocument({
    html: SHELL,
    js: 'const markup = "</script><img onerror=alert(1)>";',
    css: '',
  });

  assert.equal(
    /<\/script><img/.test(document),
    false,
    'the app string is escaped, so the inline script stays one script'
  );
  assert.match(document, /<\\\/script><img/, 'the escaped form is what ships');
});

test('a dollar pattern in the app is copied, not expanded as a replacement', () => {
  const document = bundlePreviewDocument({
    html: SHELL,
    js: 'text.replace(p0, "$&/");',
    css: 'a::after { content: "$&"; }',
  });

  assert.match(
    document,
    /\$&\//,
    'the app keeps its own $& instead of the shell being pasted over it'
  );
  assert.match(document, /content: "\$&"/);
});

test('a shell without the asset tags is refused instead of shipping broken', () => {
  assert.throws(
    () =>
      bundlePreviewDocument({
        html: '<!doctype html><div id="root"></div>',
        js: '',
        css: '',
      }),
    /did not carry the asset tags/
  );
});

test('the frame may run scripts but never share an origin with the app', () => {
  assert.match(PREVIEW_SANDBOX_ATTRS, /allow-scripts/);
  for (const granted of [
    'allow-same-origin',
    'allow-top-navigation',
    'allow-popups',
    'allow-downloads',
  ]) {
    assert.equal(
      PREVIEW_SANDBOX_ATTRS.includes(granted),
      false,
      `${granted} would widen what the generated app can reach`
    );
  }
});

test('a response is read only when it carries a document or an error', () => {
  assert.deepEqual(
    parsePreviewResponse({ document: '<html></html>', styleNote: 'gaps' }),
    { document: '<html></html>', styleNote: 'gaps' }
  );
  assert.deepEqual(
    parsePreviewResponse({ document: '<html></html>' }),
    { document: '<html></html>', styleNote: '' },
    'a missing note reads as no note, not as an error'
  );
  assert.deepEqual(
    parsePreviewResponse({ error: { code: 'not_found', message: 'gone' } }),
    { error: { code: 'not_found', message: 'gone' } }
  );

  assert.equal(parsePreviewResponse(null), null);
  assert.equal(parsePreviewResponse('<html></html>'), null);
  assert.equal(
    parsePreviewResponse({ document: 42 }),
    null,
    'a body without a document is not drawn'
  );
});
