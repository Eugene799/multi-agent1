import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PREVIEW_FRAME_READY,
  PREVIEW_FRAME_RENDER,
  PREVIEW_SANDBOX_ATTRS,
  bundlePreviewDocument,
  readPreviewMessage,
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
    'the frame must not fetch an asset the sandbox host does not serve'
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

test('only the two frame messages are read, whatever else is posted', () => {
  assert.deepEqual(readPreviewMessage({ type: PREVIEW_FRAME_READY }), {
    type: PREVIEW_FRAME_READY,
  });
  assert.deepEqual(
    readPreviewMessage({ type: PREVIEW_FRAME_RENDER, document: '<html></html>' }),
    { type: PREVIEW_FRAME_RENDER, document: '<html></html>' }
  );

  assert.equal(readPreviewMessage(null), null);
  assert.equal(readPreviewMessage('ready'), null);
  assert.equal(readPreviewMessage({ type: 'forgepilot-preview:other' }), null);
  assert.equal(
    readPreviewMessage({ type: PREVIEW_FRAME_RENDER, document: 42 }),
    null,
    'a render message without a document is not followed'
  );
});
