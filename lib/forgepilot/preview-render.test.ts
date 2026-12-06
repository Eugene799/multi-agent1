import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateProjectFileTree } from './engine';
import { compilePreviewApp } from './preview-build';
import { inspectServedPreview } from './preview-render';

/** The assets the published Worker actually serves for the built-in project. */
function served() {
  const files = generateProjectFileTree(
    'SLA Compliance Portal',
    'Track SLA compliance for platform operations',
    'fullstack-web-app'
  ).map((file) => ({ path: file.path, content: file.content }));
  const built = compilePreviewApp({ name: 'SLA Compliance Portal', files });
  if (!built.ok) throw new Error(built.error);
  return { script: built.app.js, stylesheet: built.app.css };
}

test('an empty stylesheet fails the check, whatever the page looks like', () => {
  const { script } = served();

  const inspection = inspectServedPreview(script, '   \n');

  assert.equal(inspection.ok, false);
  assert.match(inspection.detail, /empty stylesheet/);
});

test('a stylesheet holding only a comment is empty too', () => {
  const inspection = inspectServedPreview(
    'React.createElement(\'h1\', { className: "p-4" }, "Hi");',
    '/* generated */\n'
  );

  assert.equal(inspection.ok, false);
  assert.match(inspection.detail, /empty stylesheet/);
});

test("the published stylesheet's match with the heading is reported, not required", () => {
  const { script, stylesheet } = served();
  const inspection = inspectServedPreview(script, stylesheet);

  assert.equal(inspection.ok, true, inspection.detail);
  assert.match(inspection.detail, /<h1> via .*text-2xl/, 'the heading is named as styled');
});

test('a page whose heading classes are computed at runtime still passes', () => {
  // The bundle carries no literal class for this heading, so nothing in the
  // stylesheet can be matched to it; that is not evidence of a broken page.
  const script =
    'React.createElement(\'h1\', { className: "text-" + tone }, "Hi");';
  const stylesheet = '.text-brand { color: oklch(60% 0.2 250); }';

  const inspection = inspectServedPreview(script, stylesheet);

  assert.equal(inspection.ok, true, inspection.detail);
  assert.match(inspection.detail, /chosen at runtime|not empty/);
});

test('a page with no heading passes, because such a page can render fine', () => {
  const inspection = inspectServedPreview(
    'createRoot(document.getElementById("root"));',
    '.p-4 { padding: 1rem; }'
  );

  assert.equal(inspection.ok, true, inspection.detail);
  assert.match(inspection.detail, /builds no heading/);
});

test('a stylesheet that says nothing about the page is reported but not fatal', () => {
  const resetOnly = '*, *::before, *::after { box-sizing: border-box; }\nbody { margin: 0; }';
  const script = 'React.createElement(\'h1\', { className: "text-2xl" }, "Hi");';

  const inspection = inspectServedPreview(script, resetOnly);

  assert.equal(inspection.ok, true, inspection.detail);
  assert.match(inspection.detail, /does not mention the heading's classes/);
  assert.match(inspection.detail, /text-2xl/, 'the classes it does carry are reported');
});

test('an escaped class in the stylesheet matches the class on the heading', () => {
  const script = 'React.createElement(\'h1\', { className: "px-3.5 accent" }, "Hi");';
  const stylesheet = '.px-3\\.5 { padding-left: 0.875rem; }';

  const inspection = inspectServedPreview(script, stylesheet);

  assert.equal(inspection.ok, true, inspection.detail);
  assert.match(inspection.detail, /px-3\.5/);
});

test('a rule inside a media query still counts when matching the heading', () => {
  const script = 'React.createElement(\'h1\', { className: "md:flex" }, "Hi");';
  const stylesheet =
    '@media (min-width: 768px) { .md\\:flex { display: flex; } }';

  const inspection = inspectServedPreview(script, stylesheet);

  assert.equal(inspection.ok, true, inspection.detail);
  assert.match(inspection.detail, /md:flex/);
});
