import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { generateProjectFileTree } from './engine';
import { PREVIEW_REACT_RUNTIME } from './preview-runtime.generated';
import { buildPreviewWorker } from './deploy-publish';
import { compilePublishedApi } from './published-api';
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

test('the Worker runtime uses the compiler import map, not its own path resolver', () => {
  const built = compilePreviewApp({
    name: 'Import Map',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          "import React from 'react';\n" +
          "import { label } from '../lib/label';\n" +
          'export default function Page() { return <h1>{label}</h1>; }\n',
      },
      {
        path: 'src/lib/label.ts',
        content: "export const label = 'from map';\n",
      },
    ],
  });
  if (!built.ok) throw new Error(built.error);

  assert.equal(
    built.app.moduleImports['/src/app/page.tsx']?.['../lib/label'],
    '/src/lib/label.ts'
  );
  assert.match(built.app.js, /var __moduleImports = /);
  assert.doesNotMatch(built.app.js, /function __resolve\(/);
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
  assert.match(markup, /Primary SLA Compliance Queue/, 'the sample record renders before the API answers');
  assert.match(markup, /Create Record/, 'the interactive form is rendered');
  assert.doesNotMatch(markup, /\.tsx/, 'the source tree is not what a visitor sees');
});

test('the compiled page loads and saves records through /api/items', () => {
  const page = build().modules['/src/app/page.tsx'];

  assert.match(page, /fetch\(['"]\/api\/items['"]/);
  assert.match(page, /method:\s*['"]POST['"]/);
  assert.match(page, /Primary SLA Compliance Queue/);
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

test("a project's custom CSS classes are styled and not reported as gaps", () => {
  const built = compilePreviewApp({
    name: 'Reading List',
    files: [
      {
        path: 'src/app/page.tsx',
        content:
          "export default function Page() {\n" +
          '  return <main className="container"><form className="form"><div className="item">Book</div></form></main>;\n' +
          '}\n',
      },
      {
        path: 'src/app/globals.css',
        content:
          '@import "tailwindcss";\n' +
          '.container { max-width: 48rem; margin: 0 auto; }\n' +
          '.form { display: flex; gap: 0.5rem; }\n' +
          '.item { padding: 0.75rem; border: 1px solid #ddd; }\n',
      },
    ],
  });

  if (!built.ok) throw new Error(built.error);
  assert.deepEqual(built.app.styleGaps, []);
  assert.match(built.app.css, /\.container \{ max-width: 48rem; margin: 0 auto; \}/);
  assert.match(built.app.css, /\.form \{ display: flex; gap: 0\.5rem; \}/);
  assert.match(built.app.css, /\.item \{ padding: 0\.75rem; border: 1px solid #ddd; \}/);
  assert.equal(
    built.app.css.includes('@import "tailwindcss"'),
    false,
    'the browser does not fetch a Tailwind import the preview cannot resolve'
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

test('a prompt with braces, quotes and newlines renders as text, not as code', () => {
  const prompt =
    'Ship {"alerts": true} and "quotes" & <tags>\n' +
    'Second line has `backticks` and ${notJavaScript}.\n' +
    'Third line closes with a brace }';
  const projectName = 'Edge {Portal}';
  const files = generateProjectFileTree(projectName, prompt, 'fullstack-web-app').map(
    (file) => ({ path: file.path, content: file.content })
  );
  const built = compilePreviewApp({ name: projectName, files });
  assert.equal(built.ok, true, built.ok ? '' : built.error);
  if (!built.ok) return;

  const exported = loadApp(built.app.modules, built.app.entry);
  const markup = renderToStaticMarkup(
    React.createElement(exported.default as React.ComponentType)
  );
  assert.match(markup, /<h1[^>]*>Edge \{Portal\}<\/h1>/);
  assert.ok(markup.includes('Second line has `backticks` and ${notJavaScript}.'));
  assert.ok(markup.includes('Third line closes with a brace }'));
});

test('the published Worker serves the API routes compiled from the checkpoint', async () => {
  const files = [
    {
      path: 'src/app/page.tsx',
      content: 'export default function Page() { return <main>API</main>; }\n',
    },
    {
      path: 'src/lib/data.ts',
      content:
        "import { Pool } from 'pg';\n" +
        'const pool = new Pool({ connectionString: process.env.DATABASE_URL });\n' +
        'export async function listItems() {\n' +
        "  const result = await pool.query('SELECT id, title FROM items ORDER BY id');\n" +
        '  return result.rows;\n' +
        '}\n',
    },
    {
      path: 'src/app/api/items/route.ts',
      content:
        "import { NextResponse } from 'next/server';\n" +
        "import { listItems } from '@/lib/data';\n" +
        'export async function GET() {\n' +
        '  if (!process.env.DATABASE_URL) {\n' +
        "    return NextResponse.json({ error: 'Database not configured' }, { status: 503 });\n" +
        '  }\n' +
        '  const items = await listItems();\n' +
        '  return NextResponse.json({ items });\n' +
        '}\n' +
        'export async function POST(request: Request) {\n' +
        '  const body = await request.json();\n' +
        "  return NextResponse.json({ item: body }, { status: 201 });\n" +
        '}\n',
    },
    {
      path: 'src/app/api/items/[id]/route.ts',
      content:
        "import { NextResponse } from 'next/server';\n" +
        'export async function DELETE(_request: Request, context: { params: { id: string } }) {\n' +
        '  return NextResponse.json({ deleted: context.params.id });\n' +
        '}\n',
    },
  ];
  const compiledApi = compilePublishedApi({ name: 'API', files });
  if (!compiledApi.ok) throw new Error(compiledApi.error);
  assert.deepEqual(
    compiledApi.api.routes.map((route) => route.path),
    ['/api/items', '/api/items/[id]']
  );
  assert.deepEqual(
    compiledApi.api.routes[0].methods,
    ['GET', 'POST'],
    'the route methods are read from the compiled module'
  );

  const source = buildPreviewWorker(build(), {
    api: compiledApi.api,
    database: { projectId: 'proj-api-test', token: 'test-token' },
  });
  const worker = new Function(source.replace('export default', 'return'))() as {
    fetch: (request: Request, env?: unknown) => Promise<Response>;
  };

  const dbCalls: Array<{
    url: string;
    token: string | null;
    projectId: string;
    sql: string;
    params: unknown[];
  }> = [];
  const env = {
    PLATFORM: {
      fetch: async (request: Request) => {
        const body = (await request.json()) as {
          projectId: string;
          sql: string;
          params: unknown[];
        };
        dbCalls.push({
          url: request.url,
          token: request.headers.get('x-forgepilot-db-token'),
          projectId: body.projectId,
          sql: body.sql,
          params: body.params,
        });
        return new Response(
          JSON.stringify({ rows: [{ id: 1, title: 'Alpha' }], rowCount: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    },
  };

  const response = await worker.fetch(
    new Request('https://preview.workers.dev/api/items'),
    env
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { items: [{ id: 1, title: 'Alpha' }] });
  assert.equal(dbCalls.length, 1);
  assert.equal(dbCalls[0].url, 'https://platform.internal/api/deploy/db');
  assert.equal(dbCalls[0].projectId, 'proj-api-test');
  assert.equal(dbCalls[0].token, 'test-token');
  assert.equal(dbCalls[0].sql, 'SELECT id, title FROM items ORDER BY id');
  assert.deepEqual(dbCalls[0].params, []);

  const created = await worker.fetch(
    new Request('https://preview.workers.dev/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Beta' }),
    }),
    env
  );
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { item: { title: 'Beta' } });

  const dynamic = await worker.fetch(
    new Request('https://preview.workers.dev/api/items/ITM-42', { method: 'DELETE' }),
    env
  );
  assert.equal(dynamic.status, 200);
  assert.deepEqual(await dynamic.json(), { deleted: 'ITM-42' });

  const wrongMethod = await worker.fetch(
    new Request('https://preview.workers.dev/api/items', { method: 'DELETE' }),
    env
  );
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('allow') ?? '', /GET, POST/);

  const missing = await worker.fetch(
    new Request('https://preview.workers.dev/api/missing'),
    env
  );
  assert.equal(missing.status, 404);
});

test('a published API route resolves a root @/ import through the compiler import map', async () => {
  const files = [
    {
      path: 'lib/data.ts',
      content: "export const value = 'root-ok';\n",
    },
    {
      path: 'src/app/api/root/route.ts',
      content:
        "import { NextResponse } from 'next/server';\n" +
        "import { value } from '@/lib/data';\n" +
        'export async function GET() { return NextResponse.json({ value }); }\n',
    },
  ];
  const compiledApi = compilePublishedApi({ name: 'Root API', files });
  if (!compiledApi.ok) throw new Error(compiledApi.error);
  assert.equal(
    compiledApi.api.moduleImports['/src/app/api/root/route.ts']?.['@/lib/data'],
    '/lib/data.ts'
  );

  const source = buildPreviewWorker(build(), { api: compiledApi.api, database: null });
  const worker = new Function(source.replace('export default', 'return'))() as {
    fetch: (request: Request, env?: unknown) => Promise<Response>;
  };
  const response = await worker.fetch(new Request('https://preview.workers.dev/api/root'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { value: 'root-ok' });
});

test('a published API route that uses Drizzle runs through the database route', async () => {
  const files = [
    {
      path: 'src/app/page.tsx',
      content: 'export default function Page() { return <main>Orders</main>; }\n',
    },
    {
      path: 'src/db/schema.ts',
      content:
        "import { pgTable, uuid, text, timestamp } from 'drizzle-orm/pg-core';\n" +
        "export const orders = pgTable('orders', {\n" +
        "  id: uuid('id').defaultRandom().primaryKey(),\n" +
        "  tenantId: uuid('tenant_id').notNull(),\n" +
        "  customer: text('customer').notNull(),\n" +
        "  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull()\n" +
        '});\n',
    },
    {
      path: 'src/db/index.ts',
      content:
        "import { drizzle } from 'drizzle-orm/node-postgres';\n" +
        "import { Pool } from 'pg';\n" +
        "import * as schema from './schema';\n" +
        "export const db = drizzle(new Pool({}), { schema });\n",
    },
    {
      path: 'src/app/api/orders/route.ts',
      content:
        "import { NextResponse } from 'next/server';\n" +
        "import { desc, eq } from 'drizzle-orm';\n" +
        "import { db } from '@/db/index';\n" +
        "import { orders } from '@/db/schema';\n" +
        'export async function GET(request: Request) {\n' +
        "  const tenantId = new URL(request.url).searchParams.get('tenant') ?? 't1';\n" +
        '  const rows = await db.select().from(orders).where(eq(orders.tenantId, tenantId))\n' +
        '    .orderBy(desc(orders.createdAt)).limit(50);\n' +
        '  return NextResponse.json({ orders: rows });\n' +
        '}\n' +
        'export async function POST(request: Request) {\n' +
        '  const body = await request.json() as { customer: string };\n' +
        "  const [row] = await db.insert(orders).values({ tenantId: 't1', customer: body.customer }).onConflictDoNothing().returning();\n" +
        '  return NextResponse.json({ order: row }, { status: 201 });\n' +
        '}\n',
    },
  ];
  const compiledApi = compilePublishedApi({ name: 'Drizzle API', files });
  if (!compiledApi.ok) throw new Error(compiledApi.error);
  const source = buildPreviewWorker(build(), {
    api: compiledApi.api,
    database: { projectId: 'proj-drizzle-test', token: 't' },
  });
  const worker = new Function(source.replace('export default', 'return'))() as {
    fetch: (request: Request, env?: unknown) => Promise<Response>;
  };

  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const env = {
    PLATFORM: {
      fetch: async (request: Request) => {
        const body = (await request.json()) as { sql: string; params: unknown[] };
        calls.push({ sql: body.sql, params: body.params });
        return new Response(
          JSON.stringify({ rows: [{ id: 'o1', customer: 'Acme' }], rowCount: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    },
  };

  const listed = await worker.fetch(
    new Request('https://preview.workers.dev/api/orders?tenant=t9'),
    env
  );
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { orders: [{ id: 'o1', customer: 'Acme' }] });
  assert.equal(
    calls[0].sql,
    'SELECT * FROM "orders" WHERE "tenant_id" = $1 ORDER BY "created_at" DESC LIMIT 50'
  );
  assert.deepEqual(calls[0].params, ['t9']);

  const created = await worker.fetch(
    new Request('https://preview.workers.dev/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customer: 'Acme' }),
    }),
    env
  );
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { order: { id: 'o1', customer: 'Acme' } });
  assert.equal(
    calls[1].sql,
    'INSERT INTO "orders" ("tenant_id", "customer") VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING *'
  );
  assert.deepEqual(calls[1].params, ['t1', 'Acme']);
});

test('the generated fallback API reads and writes workspace_items through the published database', async () => {
  const compiledApi = compilePublishedApi({ name: 'SLA Portal', files: FILES });
  if (!compiledApi.ok) throw new Error(compiledApi.error);
  assert.deepEqual(
    compiledApi.api.routes.map((route) => route.path),
    ['/api/items']
  );
  assert.deepEqual(compiledApi.api.routes[0].methods, ['GET', 'POST']);

  const source = buildPreviewWorker(build(), {
    api: compiledApi.api,
    database: { projectId: 'proj-template-test', token: 'template-token' },
  });
  const worker = new Function(source.replace('export default', 'return'))() as {
    fetch: (request: Request, env?: unknown) => Promise<Response>;
  };

  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const seedRows = [
    {
      external_id: 'ITM-101',
      title: 'Primary SLA Compliance Queue',
      owner: 'Platform Operations',
      status: 'active',
      priority: 'high',
      score: 98,
      created_at: '2026-12-01T10:00:00.000Z',
    },
  ];
  const env = {
    PLATFORM: {
      fetch: async (request: Request) => {
        const body = (await request.json()) as { sql: string; params: unknown[] };
        calls.push({ sql: body.sql, params: body.params });
        const rows = body.sql.startsWith('INSERT INTO workspace_items')
          ? [
              {
                external_id: body.params[0],
                title: body.params[1],
                owner: body.params[2],
                status: body.params[3],
                priority: body.params[4],
                score: body.params[5],
                created_at: '2026-12-16T00:00:00.000Z',
              },
            ]
          : seedRows;
        return new Response(
          JSON.stringify({ rows, rowCount: rows.length }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    },
  };

  const list = await worker.fetch(
    new Request('https://preview.workers.dev/api/items'),
    env
  );
  assert.equal(list.status, 200);
  const listBody = (await list.json()) as {
    items: Array<{ id: string; createdAt: string; score: number }>;
  };
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.items[0]?.id, 'ITM-101');
  assert.equal(listBody.items[0]?.createdAt, '2026-12-01T10:00:00.000Z');
  assert.equal(listBody.items[0]?.score, 98);
  assert.match(calls[0].sql, /FROM workspace_items/);
  assert.deepEqual(calls[0].params, []);

  const created = await worker.fetch(
    new Request('https://preview.workers.dev/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'New SLA Record', owner: 'Operations', priority: 'low' }),
    }),
    env
  );
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as {
    item: { id: string; title: string; priority: string; owner: string; createdAt: string };
  };
  assert.equal(createdBody.item.title, 'New SLA Record');
  assert.equal(createdBody.item.owner, 'Operations');
  assert.equal(createdBody.item.priority, 'low');
  assert.equal(createdBody.item.id, String(calls[1].params[0]));
  assert.equal(createdBody.item.createdAt, '2026-12-16T00:00:00.000Z');
  assert.match(calls[1].sql, /INSERT INTO workspace_items/);
  assert.match(calls[1].sql, /RETURNING external_id/);
  assert.equal(calls[1].params.length, 6);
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

test('published API routes receive saved app settings only on the server side', async () => {
  const files = [
    {
      path: 'src/app/page.tsx',
      content: 'export default function Page() { return <main>Settings app</main>; }\n',
    },
    {
      path: 'src/app/api/config/route.ts',
      content:
        "import { NextResponse } from 'next/server';\n" +
        'const bootValue = process.env.BOOT_SETTING;\n' +
        'export async function GET() {\n' +
        '  return NextResponse.json({\n' +
        '    appName: process.env.APP_NAME,\n' +
        '    secret: process.env.STRIPE_SECRET_KEY,\n' +
        '    bootValue,\n' +
        '    dbUrl: process.env.DATABASE_URL,\n' +
        "    hasSecret: 'STRIPE_SECRET_KEY' in process.env,\n" +
        "    secretKeys: Object.keys(process.env).filter((key) => key === 'STRIPE_SECRET_KEY'),\n" +
        '  });\n' +
        '}\n',
    },
  ];
  const compiledApi = compilePublishedApi({ name: 'Settings App', files });
  if (!compiledApi.ok) throw new Error(compiledApi.error);
  const source = buildPreviewWorker(build(), {
    api: compiledApi.api,
    database: { projectId: 'proj-settings-runtime', token: 'db-token' },
    appEnv: { projectId: 'proj-settings-runtime', token: 'env-token' },
  });
  assert.equal(source.includes('sk_live_runtime_secret'), false, 'no saved value is embedded');
  assert.equal(source.includes('Settle Portal'), false, 'no setting value is embedded');
  assert.equal(source.includes('test-app-secrets-key'), false);

  const worker = new Function(source.replace('export default', 'return'))() as {
    fetch: (request: Request, env?: unknown) => Promise<Response>;
  };
  const calls: Array<{
    url: string;
    token: string | null;
    host: string | null;
    body: unknown;
  }> = [];
  let envPayload: Record<string, string> = {
    APP_NAME: 'Settle Portal',
    STRIPE_SECRET_KEY: 'sk_live_runtime_secret',
    BOOT_SETTING: 'booted',
  };
  let unavailable = false;
  const env = {
    PLATFORM: {
      fetch: async (request: Request) => {
        calls.push({
          url: request.url,
          token: request.headers.get('x-forgepilot-app-env-token'),
          host: request.headers.get('host'),
          body: await request.json(),
        });
        if (unavailable) {
          return new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true, env: envPayload }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  };

  const script = await worker.fetch(
    new Request('https://settings-app.workers.dev/assets/app.js'),
    env
  );
  assert.equal(script.status, 200);
  assert.equal((await script.text()).includes('sk_live_runtime_secret'), false);
  const shell = await worker.fetch(
    new Request('https://settings-app.workers.dev/'),
    env
  );
  assert.equal((await shell.text()).includes('Settle Portal'), false);
  assert.equal(calls.length, 0, 'browser asset requests never load saved settings');

  const first = await worker.fetch(
    new Request('https://settings-app.workers.dev/api/config'),
    env
  );
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    appName: 'Settle Portal',
    secret: 'sk_live_runtime_secret',
    bootValue: 'booted',
    dbUrl: 'postgres://published-database.invalid/app',
    hasSecret: true,
    secretKeys: ['STRIPE_SECRET_KEY'],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://platform.internal/api/deploy/app-env');
  assert.equal(calls[0]?.token, 'env-token');
  assert.equal(
    calls[0]?.host,
    'platform.internal',
    'the internal host header lets Next.js keep the service-binding host'
  );
  assert.deepEqual(calls[0]?.body, { projectId: 'proj-settings-runtime' });

  envPayload = {
    APP_NAME: 'Settle Portal',
    STRIPE_SECRET_KEY: 'sk_live_updated_secret',
    BOOT_SETTING: 'booted-again',
  };
  const second = await worker.fetch(
    new Request('https://settings-app.workers.dev/api/config'),
    env
  );
  const secondBody = (await second.json()) as { secret?: string; bootValue?: string };
  assert.equal(secondBody.secret, 'sk_live_updated_secret');
  assert.equal(
    secondBody.bootValue,
    'booted-again',
    'module-level reads reload when saved settings change'
  );
  assert.equal(calls.length, 2);

  unavailable = true;
  const failed = await worker.fetch(
    new Request('https://settings-app.workers.dev/api/config'),
    env
  );
  assert.equal(failed.status, 200);
  const failedBody = (await failed.json()) as {
    appName?: string;
    secret?: string;
    bootValue?: string;
    hasSecret: boolean;
    dbUrl: string;
  };
  assert.equal(failedBody.appName, undefined);
  assert.equal(failedBody.secret, undefined, 'a failed load does not keep the previous secret');
  assert.equal(
    failedBody.bootValue,
    undefined,
    'a failed load also clears module-level reads'
  );
  assert.equal(failedBody.hasSecret, false);
  assert.equal(failedBody.dbUrl, 'postgres://published-database.invalid/app');

  unavailable = false;
  envPayload = {
    STRIPE_SECRET_KEY: 'sk_live_after_secret',
    BOOT_SETTING: 'recovered',
  };
  const recovered = await worker.fetch(
    new Request('https://settings-app.workers.dev/api/config'),
    env
  );
  const recoveredBody = (await recovered.json()) as {
    secret?: string;
    bootValue?: string;
  };
  assert.equal(recoveredBody.secret, 'sk_live_after_secret');
  assert.equal(recoveredBody.bootValue, 'recovered');
});
