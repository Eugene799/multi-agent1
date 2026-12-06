import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { compilePreviewStyles } from './preview-styles';

test("a generated page's utilities compile to CSS", () => {
  const { css, gaps } = compilePreviewStyles([
    'max-w-5xl',
    'mx-auto',
    'p-8',
    'grid',
    'grid-cols-2',
    'gap-4',
    'bg-indigo-600',
    'text-white',
    'text-sm',
    'font-semibold',
    'rounded-lg',
    'shadow-sm',
    'border',
    'border-slate-200',
  ]);

  assert.deepEqual(gaps, [], 'every utility is expressible');
  for (const rule of [
    '.max-w-5xl { max-width: 64rem; }',
    '.mx-auto { margin-left: auto; margin-right: auto; }',
    '.p-8 { padding-top: 2rem; padding-right: 2rem; padding-bottom: 2rem; padding-left: 2rem; }',
    '.grid { display: grid; }',
    '.grid-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
    '.gap-4 { gap: 1rem; }',
    '.bg-indigo-600 { background-color: oklch(51.1% 0.262 276.966); }',
    '.text-white { color: #ffffff; }',
    '.text-sm { font-size: 0.875rem; line-height: 1.25rem; }',
    '.font-semibold { font-weight: 600; }',
    '.rounded-lg { border-radius: 0.5rem; }',
    '.border-slate-200 { border-color: oklch(92.9% 0.013 255.508); }',
  ]) {
    assert.ok(css.includes(rule), `expected ${rule}`);
  }
});

test('decimals, slashes and variants are escaped and wrapped', () => {
  const { css, gaps } = compilePreviewStyles([
    'px-3.5',
    'w-1/2',
    'hover:bg-slate-900',
    'md:flex',
    'space-y-2',
    'divide-y',
    'divide-slate-200',
  ]);

  assert.deepEqual(gaps, []);
  assert.ok(
    css.includes(
      '.px-3\\.5 { padding-left: 0.875rem; padding-right: 0.875rem; }'
    )
  );
  assert.ok(css.includes('.w-1\\/2 { width: 50%; }'));
  assert.ok(
    css.includes(
      '.hover\\:bg-slate-900:hover { background-color: oklch(20.8% 0.042 265.755); }'
    )
  );
  assert.ok(
    css.includes('@media (min-width: 768px) { .md\\:flex { display: flex; } }')
  );
  assert.ok(css.includes('.space-y-2 > * + * { margin-top: 0.5rem; }'));
  assert.ok(
    css.includes(
      '.divide-y > * + * { border-top-width: 1px; border-top-style: solid; }'
    )
  );
});

test('a class is emitted once, however often the page repeats it', () => {
  const { css } = compilePreviewStyles(['p-4', 'p-4', 'flex']);
  assert.equal(css.match(/\.p-4 \{/g)?.length, 1);
});

test("the palette is Tailwind's own, colour for colour", () => {
  const themePath = new URL(
    '../../node_modules/tailwindcss/theme.css',
    import.meta.url
  );
  assert.ok(
    existsSync(themePath),
    `the palette is checked against the installed Tailwind: ${themePath.pathname}`
  );
  const theme = readFileSync(themePath, 'utf8');

  const expected = new Map<string, string>();
  for (const match of theme.matchAll(
    /--color-([a-z]+)-(\d+):\s*(oklch\([^)]*\))/g
  )) {
    if (Number(match[2]) > 900) continue;
    const name = `bg-${match[1]}-${match[2]}`;
    expected.set(name, `.${name} { background-color: ${match[3]}; }`);
  }

  assert.equal(
    expected.size,
    220,
    'the installed Tailwind still ships 22 families in shades 50-900; update the palette when it changes'
  );

  const { css, gaps } = compilePreviewStyles(expected.keys());
  assert.deepEqual(gaps, [], 'every default colour is expressible');
  for (const [name, rule] of expected) {
    assert.ok(css.includes(rule), `expected ${name} to be ${rule}`);
  }
});

test('what the compiler cannot express is reported, not dropped', () => {
  const { css, gaps } = compilePreviewStyles([
    'animate-pulse',
    'bg-gradient-to-r',
    'lg:md:flex',
    'text-brand',
  ]);

  assert.equal(css, '');
  assert.deepEqual(gaps, [
    'animate-pulse',
    'bg-gradient-to-r',
    'lg:md:flex',
    'text-brand',
  ]);
});
