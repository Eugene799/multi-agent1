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
    const name = `bg-${match[1]}-${match[2]}`;
    expected.set(name, `.${name} { background-color: ${match[3]}; }`);
  }

  assert.equal(
    expected.size,
    242,
    'the installed Tailwind still ships 22 families in shades 50-950; update the palette when it changes'
  );

  const { css, gaps } = compilePreviewStyles(expected.keys());
  assert.deepEqual(gaps, [], 'every default colour is expressible');
  for (const [name, rule] of expected) {
    assert.ok(css.includes(rule), `expected ${name} to be ${rule}`);
  }
});

test('the 950 shade and the opacity suffix resolve to Tailwind colours', () => {
  const { css, gaps } = compilePreviewStyles([
    'bg-slate-950',
    'bg-red-900/50',
    'text-white/70',
    'bg-black/50',
    'border-slate-200/[0.35]',
  ]);

  assert.deepEqual(gaps, []);
  assert.ok(
    css.includes('.bg-slate-950 { background-color: oklch(12.9% 0.042 264.695); }')
  );
  assert.ok(
    css.includes(
      '.bg-red-900\\/50 { background-color: color-mix(in oklab, oklch(39.6% 0.141 25.723) 50%, transparent); }'
    )
  );
  assert.ok(
    css.includes(
      '.text-white\\/70 { color: color-mix(in oklab, #ffffff 70%, transparent); }'
    )
  );
  assert.ok(
    css.includes(
      '.bg-black\\/50 { background-color: color-mix(in oklab, #000000 50%, transparent); }'
    )
  );
  assert.ok(
    css.includes(
      'border-color: color-mix(in oklab, oklch(92.9% 0.013 255.508) 35%, transparent);'
    )
  );
});

test('outline and placeholder colours compile', () => {
  const { css, gaps } = compilePreviewStyles([
    'outline-none',
    'focus:outline-none',
    'outline-2',
    'outline-slate-400',
    'placeholder-slate-500',
    'placeholder:text-slate-400',
    'placeholder-slate-999',
  ]);

  assert.ok(css.includes('.outline-none { outline-style: none; }'));
  assert.ok(css.includes('.focus\\:outline-none:focus { outline-style: none; }'));
  assert.ok(css.includes('.outline-2 { outline-width: 2px; }'));
  assert.ok(css.includes('.outline-slate-400 { outline-color: oklch(70.4% 0.04 256.788); }'));
  assert.ok(
    css.includes(
      '.placeholder-slate-500::placeholder { color: oklch(55.4% 0.046 257.417); }'
    )
  );
  assert.ok(
    css.includes(
      '.placeholder\\:text-slate-400::placeholder { color: oklch(70.4% 0.04 256.788); }'
    )
  );
  assert.deepEqual(gaps, ['placeholder-slate-999'], 'a shade Tailwind does not ship is a gap');
});

test('ring width, colour and inset compose through Tailwind variables', () => {
  const { css, gaps } = compilePreviewStyles([
    'ring-1',
    'ring-slate-800',
    'ring-inset',
    'ring',
    'shadow-sm',
  ]);

  assert.deepEqual(gaps, []);
  assert.ok(css.includes('--tw-ring-width: 1px;'));
  assert.ok(css.includes('--tw-ring-color: oklch(27.9% 0.041 260.031);'));
  assert.ok(css.includes('.ring-inset { --tw-ring-inset: inset; }'));
  assert.ok(
    css.includes('var(--tw-ring-inset,) 0 0 0 var(--tw-ring-width) var(--tw-ring-color, currentColor)'),
    'a ring paints a shadow ring that a shadow class can share'
  );
  assert.ok(css.includes('--tw-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);'));
});

test('transitions, easing and underline offsets compile', () => {
  const { css, gaps } = compilePreviewStyles([
    'transition',
    'transition-colors',
    'duration-200',
    'ease-in-out',
    'underline-offset-4',
    'focus:transition-colors',
  ]);

  assert.deepEqual(gaps, []);
  assert.ok(css.includes('.transition { transition-property:'));
  assert.ok(css.includes('.transition-colors { transition-property: color, background-color'));
  assert.ok(css.includes('.duration-200 { transition-duration: 200ms; }'));
  assert.ok(
    css.includes('.ease-in-out { transition-timing-function: cubic-bezier(0.4, 0, 0.2, 1); }')
  );
  assert.ok(css.includes('.underline-offset-4 { text-underline-offset: 4px; }'));
  assert.ok(css.includes('.focus\\:transition-colors:focus { transition-property:'));
});

test('project CSS styles custom classes and keeps unknown classes as gaps', () => {
  const { css, gaps } = compilePreviewStyles(
    ['container', 'form', 'item', 'missing'],
    [
      '@import "tailwindcss";\n' +
        '.container { max-width: 48rem; }\n' +
        '@media (min-width: 640px) { .form { display: flex; } }\n' +
        '.item:hover { color: red; }\n',
    ]
  );

  assert.deepEqual(gaps, ['missing']);
  assert.match(css, /\.container \{ max-width: 48rem; \}/);
  assert.match(css, /@media \(min-width: 640px\) \{ \.form \{ display: flex; \} \}/);
  assert.match(css, /\.item:hover \{ color: red; \}/);
  assert.equal(css.includes('@import "tailwindcss"'), false);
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
