import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateProjectFileTree } from './engine';
import { PREVIEW_REACT_RUNTIME } from './preview-runtime.generated';
import { buildPreviewWorker } from './deploy-publish';
import {
  compilePreviewApp,
  describeRuntimeClasses,
  describeStyleGaps,
  type CompiledPreviewApp,
} from './preview-build';

const FILES = generateProjectFileTree(
  'SLA Portal',
  'Track SLA compliance for platform operations',
  'fullstack-web-app'
).map((file) => ({ path: file.path, content: file.content }));

function build(): CompiledPreviewApp {
  const built = compilePreviewApp({ name: 'SLA Portal', files: FILES });
  if (!built.ok) throw new Error(built.error);
  return built.app;
}

/** Runs the compiled CommonJS modules the way the published app does. */
function loadApp(modules: Record<string, string>, entry: string) {
  const factories = new Map<string, (...args: unknown[]) => void>();
  for (const [id, code] of Object.entries(modules)) {
    factories.set(
      id,
      new Function('module, exports, require, React', code) as (...args: unknown[]) => void
    );
  }
  const cache = new Map<string, { exports: Record<string, unknown> }>();

  const react = Object.assign({ __esModule: true, default: React }, React);

  const load = (id: string): Record<string, unknown> => {
    const cached = cache.get(id);
    if (cached) return cached.exports;
    const mod = { exports: {} as Record<string, unknown> };
    cache.set(id, mod);
    const factory = factories.get(id);
    if (!factory) throw new Error(`missing module ${id}`);
    factory(mod, mod.exports, (request: string) => {
      if (request === 'react') return react;
      throw new Error(`unexpected import ${request}`);
    }, React);
    return mod.exports;
  };

  return load(entry);
}

test('a checkpoint compiles into a runnable browser app', () => {
  const app = build();

  assert.equal(app.entry, '/src/app/page.tsx');
  assert.match(app.html, /<div id="root"><\/div>/);
  assert.match(app.html, /\/assets\/app\.js/);
  assert.match(app.html, /<title>SLA Portal<\/title>/);
  assert.match(app.css, /\.max-w-5xl/);
  assert.match(app.js, /__FORGEPILOT_PREVIEW_RUNTIME__/, 'the React runtime is inlined');
  assert.ok(app.js.length > 150_000, 'the app carries its own runtime');
});

test('TypeScript and JSX are gone from the modules that ship', () => {
  const page = build().modules['/src/app/page.tsx'];

  assert.doesNotMatch(page, /export default/, 'ESM is rewritten to CommonJS');
  assert.doesNotMatch(page, /<main/, 'JSX is compiled, never served as source');
  assert.doesNotMatch(page, /: WorkspaceItem/, 'type annotations are erased');
  assert.match(page, /createElement/, 'the page renders through React');
});

test('the compiled page renders the product, not a file listing', () => {
  const app = build();
  const exported = loadApp(app.modules, app.entry);
  const Page = exported.default as React.ComponentType;

  const markup = renderToStaticMarkup(React.createElement(Page));

  assert.match(markup, /<h1[^>]*>SLA Portal<\/h1>/, 'the project heading is rendered');
  assert.match(markup, /Primary SLA Compliance Queue/, 'the generated records are rendered');
  assert.match(markup, /Create Record/, 'the interactive form is rendered');
  assert.doesNotMatch(markup, /\.tsx/, 'the source tree is not what a visitor sees');
});

test('the inlined runtime provides React and a client root', () => {
  new Function(PREVIEW_REACT_RUNTIME)();
  const runtime = (
    globalThis as unknown as {
      __FORGEPILOT_PREVIEW_RUNTIME__?: {
        React?: { createElement?: unknown };
        createRoot?: unknown;
      };
    }
  ).__FORGEPILOT_PREVIEW_RUNTIME__;

  assert.equal(typeof runtime?.React?.createElement, 'function');
  assert.equal(typeof runtime?.createRoot, 'function');
});

test('the built-in generator compiles without style gaps', () => {
  assert.deepEqual(build().styleGaps, []);
});

test("the generator's utilities are compiled, so the page gets Tailwind 4's colours", () => {
  const app = build();

  assert.match(app.css, /\.mx-auto \{ margin-left: auto; margin-right: auto; \}/);
  assert.equal(
    app.css.match(/\.mx-auto \{/g)?.length,
    1,
    'a utility is written once, not both shipped and compiled'
  );
  assert.match(
    app.css,
    /\.text-slate-500 \{ color: oklch\(55\.4% 0\.046 257\.417\); \}/,
    'the page is painted with the palette Tailwind 4 states'
  );
  assert.match(app.css, /\.border \{ border-width: 1px; border-style: solid; \}/);

  const hexes = [...new Set([...app.css.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0]))];
  assert.deepEqual(hexes, ['#ffffff'], 'no Tailwind 3 hex is left in the stylesheet');
});

test("a model-generated page's Tailwind classes are compiled into the preview", () => {
  const built = compilePreviewApp({
    name: 'Model page',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          "export default function Page() {\n" +
          "  return <main className=\"grid grid-cols-2 gap-4 bg-indigo-600 p-8 animate-pulse\">\n" +
          "    <p className={'text-emerald-400 ' + 'font-semibold'}>hi</p>\n" +
          '  </main>;\n' +
          '}\n',
      },
    ],
  });

  if (!built.ok) throw new Error(built.error);

  for (const rule of [
    '.grid { display: grid; }',
    '.grid-cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
    '.gap-4 { gap: 1rem; }',
    '.bg-indigo-600 { background-color: oklch(51.1% 0.262 276.966); }',
  ]) {
    assert.ok(built.app.css.includes(rule), `expected ${rule}`);
  }
  assert.deepEqual(
    built.app.styleGaps,
    ['animate-pulse'],
    'only the class the compiler cannot express is reported'
  );
  assert.equal(
    built.app.styleGaps.includes('p-8'),
    false,
    'a class the compiler can express is never reported'
  );
});

test('a class computed at runtime is not claimed to be unstyled', () => {
  const built = compilePreviewApp({
    name: 'Computed class',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          "export default function Page({ tone }: { tone: string }) {\n" +
          '  return <main className={"p-8 text-" + tone}>hi</main>;\n' +
          '}\n',
      },
    ],
  });

  if (!built.ok) throw new Error(built.error);
  assert.deepEqual(built.app.styleGaps, []);
  // The whole name is not in the file, so the preview names the expression.
  assert.equal(built.app.runtimeClassNames.length, 1);
  assert.match(built.app.runtimeClassNames[0], /^src\/app\/page\.tsx: .*tone/);
});

test('a class chosen at runtime from a map is reported with its expression', () => {
  const built = compilePreviewApp({
    name: 'Map class',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          'const TONES: Record<string, string> = { ok: "text-emerald-300" };\n' +
          'export default function Page({ tone }: { tone: string }) {\n' +
          '  return <span className={`rounded px-2 ${TONES[tone]}`}>ok</span>;\n' +
          '}\n',
      },
    ],
  });

  if (!built.ok) throw new Error(built.error);
  assert.match(built.app.runtimeClassNames[0], /TONES\[tone\]/);
  assert.match(
    describeRuntimeClasses(built.app.runtimeClassNames),
    /chosen at runtime \(src\/app\/page\.tsx: .*TONES\[tone\].*\), so the preview cannot style them/
  );
});

test('a long runtime expression keeps its end, where the lookup is', () => {
  const built = compilePreviewApp({
    name: 'Long class',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          'const STATUS_STYLES: Record<string, string> = { ok: "text-emerald-300" };\n' +
          'export default function Page({ status }: { status: string }) {\n' +
          '  return (\n' +
          '    <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_STYLES[status]}`}>\n' +
          '      {status}\n' +
          '    </span>\n' +
          '  );\n' +
          '}\n',
      },
    ],
  });

  if (!built.ok) throw new Error(built.error);
  const note = describeRuntimeClasses(built.app.runtimeClassNames);
  assert.match(note, /STATUS_STYLES\[status\]/);
  assert.match(note, /…/);
});

test('a class written whole in the markup is not reported as runtime', () => {
  const built = compilePreviewApp({
    name: 'Literal class',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          'export default function Page() {\n' +
          '  return <main className="p-8 text-emerald-300">hi</main>;\n' +
          '}\n',
      },
    ],
  });

  if (!built.ok) throw new Error(built.error);
  assert.deepEqual(built.app.runtimeClassNames, []);
  assert.equal(describeRuntimeClasses([]), '');
});

test('the style note describes the gaps, or stays empty without any', () => {
  assert.equal(describeStyleGaps([]), '');
  const note = describeStyleGaps(['grid', 'gap-4', 'a', 'b', 'c']);
  assert.match(note, /^ 5 class name\(s\)/);
  assert.match(note, /grid, gap-4, a, b, …/);
  assert.match(note, /so those parts render unstyled\.$/);
});

test('an import the preview cannot provide fails the build with its reason', () => {
  const built = compilePreviewApp({
    name: 'Imports',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          "import { Sparkles } from 'lucide-react';\nexport default function Page() { return <Sparkles />; }\n",
      },
    ],
  });

  assert.equal(built.ok, false);
  assert.match(built.ok ? '' : built.error, /lucide-react/);
});

test('a checkpoint without a page, or with a missing local import, does not build', () => {
  const noPage = compilePreviewApp({
    name: 'Empty',
    files: [{ path: 'src/db/schema.ts', content: 'export const x = 1;\n' }],
  });
  assert.equal(noPage.ok, false);
  assert.match(noPage.ok ? '' : noPage.error, /page component/);

  const missingImport = compilePreviewApp({
    name: 'Broken import',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          "import { helper } from '../lib/helpers';\nexport default function Page() { return <p>{helper()}</p>; }\n",
      },
    ],
  });
  assert.equal(missingImport.ok, false);
  assert.match(missingImport.ok ? '' : missingImport.error, /not in the checkpoint/);
});

test('a syntax error is reported instead of publishing a broken page', () => {
  const built = compilePreviewApp({
    name: 'Syntax',
    files: [{ path: 'src/app/page.tsx', content: 'export default function Page( {\n' }],
  });

  assert.equal(built.ok, false);
  assert.match(built.ok ? '' : built.error, /did not compile/);
});

test('the published Worker serves the app shell and its assets', async () => {
  const app = build();
  const source = buildPreviewWorker(app).replace('export default', 'return');
  const worker = new Function(source)() as {
    fetch: (request: Request) => Promise<Response>;
  };

  const root = await worker.fetch(new Request('https://preview.workers.dev/'));
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await root.text(), /<div id="root"><\/div>/);

  const script = await worker.fetch(
    new Request('https://preview.workers.dev/assets/app.js')
  );
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') ?? '', /javascript/);

  const styles = await worker.fetch(
    new Request('https://preview.workers.dev/assets/app.css')
  );
  assert.match(styles.headers.get('content-type') ?? '', /text\/css/);

  const deepLink = await worker.fetch(
    new Request('https://preview.workers.dev/records/42', {
      headers: { accept: 'text/html' },
    })
  );
  assert.equal(deepLink.status, 200, 'a page navigation still boots the app');
  assert.match(await deepLink.text(), /<div id="root"><\/div>/);

  const missingAsset = await worker.fetch(
    new Request('https://preview.workers.dev/assets/missing.js', {
      headers: { accept: '*/*' },
    })
  );
  assert.equal(
    missingAsset.status,
    404,
    'a missing asset is a missing file, not a 200 HTML body'
  );

  const write = await worker.fetch(
    new Request('https://preview.workers.dev/', { method: 'POST' })
  );
  assert.equal(write.status, 405);
});
