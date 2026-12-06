import { transform } from 'sucrase';
import { PREVIEW_REACT_RUNTIME } from './preview-runtime.generated';
import { compilePreviewStyles } from './preview-styles';

/** The part of a build the compiler reads: the checkpoint's file tree. */
export interface PreviewProject {
  name: string;
  files: Array<{ path: string; content: string }>;
}

export interface CompiledPreviewApp {
  /** Module id of the page component the app mounts. */
  entry: string;
  html: string;
  js: string;
  css: string;
  /** Transpiled CommonJS source per module, keyed by module id. */
  modules: Record<string, string>;
  /**
   * Literal class names the generated page writes that the compiler could not
   * express, so the publish can say what renders unstyled instead of letting
   * a reviewer guess.
   */
  styleGaps: string[];
}

export type PreviewBuild =
  | { ok: true; app: CompiledPreviewApp }
  | { ok: false; error: string };

const ENTRY_PATHS = [
  'src/app/page.tsx',
  'app/page.tsx',
  'src/app/page.jsx',
  'src/App.tsx',
];

const SCRIPTABLE = /\.(?:tsx|ts|jsx|js)$/;

// Publish runs in the platform Worker: there is no node_modules and no bundler,
// so only React itself is provided. Anything else is refused at build time with
// a readable reason instead of shipping a page that fails at runtime.
const PROVIDED_MODULES = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]);

const REQUIRE_CALL = /require\(\s*['"]([^'"]+)['"]\s*\)/g;

function moduleId(path: string): string {
  return `/${path.replace(/^\/+/, '')}`;
}

/** Joins a relative request onto the importing module's directory. */
function joinPath(fromFile: string, request: string): string {
  const directory = moduleId(fromFile).slice(0, moduleId(fromFile).lastIndexOf('/'));
  const segments: string[] = [];
  for (const segment of `${directory}/${request}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

function resolveLocal(
  fromFile: string,
  request: string,
  known: Set<string>
): string | null {
  const joined = joinPath(fromFile, request);
  const candidates = [
    joined,
    `${joined}.tsx`,
    `${joined}.ts`,
    `${joined}.jsx`,
    `${joined}.js`,
    `${joined}/index.tsx`,
    `${joined}/index.ts`,
  ];
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] ?? character
  );
}

/**
 * Utilities the built-in generator emits. A generated page is styled Tailwind
 * utilities, and the preview ships this fixed subset instead of running the
 * Tailwind compiler on every publish.
 */
const PREVIEW_STYLES = `
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: #0f172a; background: #ffffff; }
h1, h2, h3, p { margin: 0; }
button, input, select, textarea { font: inherit; }
.mx-auto { margin-left: auto; margin-right: auto; }
.max-w-5xl { max-width: 64rem; }
.p-8 { padding: 2rem; }
.p-4 { padding: 1rem; }
.space-y-6 > * + * { margin-top: 1.5rem; }
.space-y-4 > * + * { margin-top: 1rem; }
.space-y-2 > * + * { margin-top: 0.5rem; }
.flex { display: flex; }
.flex-col { flex-direction: column; }
.flex-1 { flex: 1 1 0%; }
.items-center { align-items: center; }
.justify-between { justify-content: space-between; }
.gap-3 { gap: 0.75rem; }
.gap-2 { gap: 0.5rem; }
.border { border: 1px solid #e2e8f0; }
.border-b { border-bottom: 1px solid #e2e8f0; }
.border-slate-200 { border-color: #e2e8f0; }
.border-slate-300 { border-color: #cbd5e1; }
.rounded { border-radius: 0.25rem; }
.rounded-lg { border-radius: 0.5rem; }
.divide-y > * + * { border-top: 1px solid #e2e8f0; }
.divide-slate-200 > * + * { border-color: #e2e8f0; }
.px-3 { padding-left: 0.75rem; padding-right: 0.75rem; }
.px-3\\.5 { padding-left: 0.875rem; padding-right: 0.875rem; }
.px-4 { padding-left: 1rem; padding-right: 1rem; }
.py-1\\.5 { padding-top: 0.375rem; padding-bottom: 0.375rem; }
.py-2 { padding-top: 0.5rem; padding-bottom: 0.5rem; }
.pb-4 { padding-bottom: 1rem; }
.mt-1 { margin-top: 0.25rem; }
.mt-2 { margin-top: 0.5rem; }
.mb-2 { margin-bottom: 0.5rem; }
.text-xs { font-size: 0.75rem; line-height: 1rem; }
.text-sm { font-size: 0.875rem; line-height: 1.25rem; }
.text-2xl { font-size: 1.5rem; line-height: 2rem; }
.font-medium { font-weight: 500; }
.font-bold { font-weight: 700; }
.font-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.tabular-nums { font-variant-numeric: tabular-nums; }
.text-slate-900 { color: #0f172a; }
.text-slate-600 { color: #475569; }
.text-slate-500 { color: #64748b; }
.text-white { color: #ffffff; }
.bg-slate-900 { background-color: #0f172a; }
.w-full { width: 100%; }
`.trim();

/**
 * Class names the shipped stylesheet defines. Derived from the stylesheet
 * itself, so a rule added there is never reported as a gap.
 */
function shippedStyleClasses(): Set<string> {
  const names = new Set<string>();
  for (const match of PREVIEW_STYLES.matchAll(
    /(?:^|[\s,{}])\.([A-Za-z][A-Za-z0-9_-]*(?:\\\.[0-9]+)?)/g
  )) {
    names.add(match[1].replace(/\\/g, ''));
  }
  return names;
}

// Only a class written as the whole value is checked: `className: "text-" + tone`
// is chosen at runtime, so claiming it is unstyled would be a guess.
const LITERAL_CLASS_PROPERTY =
  /className\s*:\s*(?:"([^"]*)"|'([^']*)')\s*(?=[,}])/g;

function literalClasses(moduleSources: string[]): string[] {
  const tokens: string[] = [];

  for (const source of moduleSources) {
    for (const match of source.matchAll(LITERAL_CLASS_PROPERTY)) {
      const value = match[1] ?? match[2] ?? '';
      for (const token of value.split(/\s+/)) {
        if (token) tokens.push(token);
      }
    }
  }

  return tokens;
}

/** The sentence a publish record carries when some classes will not be styled. */
export function describeStyleGaps(gaps: string[]): string {
  if (gaps.length === 0) return '';
  const shown = gaps.slice(0, 4).join(', ');
  return ` ${gaps.length} class name(s) the page writes literally could not be compiled for the preview (${shown}${
    gaps.length > 4 ? ', …' : ''
  }), so those parts render unstyled; a class computed at runtime is not checked.`;
}

/**
 * Compiles a checkpoint into a browser app. TypeScript and JSX are transpiled
 * to CommonJS per module and run from a small module registry, so no bundler
 * and no npm install are needed where publish happens. React itself comes from
 * the runtime generated at platform build time.
 */
export function compilePreviewApp(project: PreviewProject): PreviewBuild {
  const sources = new Map<string, string>();
  for (const file of project.files) {
    if (SCRIPTABLE.test(file.path)) sources.set(moduleId(file.path), file.content);
  }

  const entry = ENTRY_PATHS.map(moduleId).find((path) => sources.has(path));
  if (!entry) {
    return {
      ok: false,
      error: `The checkpoint has no page component (${ENTRY_PATHS[0]}), so there is no app to build.`,
    };
  }

  const known = new Set(sources.keys());
  const modules: Record<string, string> = {};

  // Only what the page actually reaches is part of the app: the checkpoint's
  // API route, Drizzle schema and auth guard are server code the browser never
  // loads, and compiling them would fail on their server-only imports.
  const pending = [entry];
  const compiled = new Set<string>();

  while (pending.length > 0) {
    const path = pending.pop() as string;
    if (compiled.has(path)) continue;
    compiled.add(path);
    const source = sources.get(path);
    if (source === undefined) continue;

    let code: string;
    try {
      code = transform(source, {
        transforms: ['typescript', 'jsx', 'imports'],
        jsxRuntime: 'classic',
        production: true,
        filePath: path,
      }).code;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `${path} did not compile: ${reason}` };
    }

    for (const match of code.matchAll(REQUIRE_CALL)) {
      const request = match[1];
      if (request.startsWith('.')) {
        const resolved = resolveLocal(path, request, known);
        if (!resolved) {
          return {
            ok: false,
            error: `${path} imports "${request}", which is not in the checkpoint.`,
          };
        }
        pending.push(resolved);
        continue;
      }
      if (!PROVIDED_MODULES.has(request)) {
        return {
          ok: false,
          error: `${path} imports "${request}", which the preview build cannot bundle.`,
        };
      }
    }

    modules[path] = code;
  }

  const factories = Object.entries(modules)
    .map(([path, code]) => {
      // Classic JSX compiles to React.createElement, so a component that used
      // JSX without importing React still needs the binding in scope.
      const needsReact =
        code.includes('React.createElement') &&
        !/\b(?:const|let|var)\s+React\b/.test(code);
      return `${JSON.stringify(path)}: function (module, exports, require) {
${needsReact ? 'var React = __runtime.React;\n' : ''}${code}
}`;
    })
    .join(',\n');

  const js = `(function () {
  var __runtime = globalThis.__FORGEPILOT_PREVIEW_RUNTIME__;
  var __root = document.getElementById('root');
  function __fail(message) {
    if (__root) __root.textContent = 'This preview could not start: ' + message;
  }
  if (!__runtime) { __fail('its UI runtime did not load.'); return; }

  function __esm(mod) { return Object.assign({ __esModule: true, default: mod }, mod); }
  function __jsx(type, props, key) {
    var next = Object.assign({}, props || {});
    if (key !== undefined && key !== null) next.key = key;
    return __runtime.React.createElement(type, next);
  }
  var __client = __esm({
    createRoot: __runtime.createRoot,
    hydrateRoot: __runtime.hydrateRoot,
  });
  var __builtins = {
    'react': __esm(__runtime.React),
    'react-dom': __client,
    'react-dom/client': __client,
    'react/jsx-runtime': __esm({
      jsx: __jsx, jsxs: __jsx, jsxDEV: __jsx, Fragment: __runtime.React.Fragment,
    }),
    'react/jsx-dev-runtime': __esm({
      jsx: __jsx, jsxs: __jsx, jsxDEV: __jsx, Fragment: __runtime.React.Fragment,
    }),
  };

  var __factories = {
${factories}
  };
  var __cache = {};

  function __resolve(from, request) {
    var directory = from.slice(0, from.lastIndexOf('/'));
    var parts = (directory + '/' + request).split('/');
    var segments = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') { segments.pop(); continue; }
      segments.push(part);
    }
    var joined = '/' + segments.join('/');
    var candidates = [joined, joined + '.tsx', joined + '.ts', joined + '.jsx',
      joined + '.js', joined + '/index.tsx', joined + '/index.ts'];
    for (var j = 0; j < candidates.length; j++) {
      if (__factories[candidates[j]]) return candidates[j];
    }
    return null;
  }

  function __load(id) {
    if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;
    var module = { exports: {} };
    __cache[id] = module;
    __factories[id](module, module.exports, function (request) {
      if (Object.prototype.hasOwnProperty.call(__builtins, request)) {
        return __builtins[request];
      }
      var resolved = __resolve(id, request);
      if (!resolved) {
        throw new Error('missing module "' + request + '" imported by ' + id);
      }
      return __load(resolved);
    });
    return module.exports;
  }

  try {
    var exported = __load(${JSON.stringify(entry)});
    var Page = exported ? exported.default : null;
    if (typeof Page !== 'function') {
      Page = null;
      for (var key in exported) {
        if (typeof exported[key] === 'function') { Page = exported[key]; break; }
      }
    }
    if (typeof Page !== 'function') {
      throw new Error('the page component did not export a component.');
    }
    __runtime.createRoot(__root).render(__runtime.React.createElement(Page));
  } catch (error) {
    __fail(error && error.message ? error.message : String(error));
  }
})();
`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(project.name)}</title>
<link rel="stylesheet" href="/assets/app.css">
</head>
<body>
<div id="root"></div>
<noscript>This preview runs its generated app in the browser and needs JavaScript.</noscript>
<script src="/assets/app.js" defer></script>
</body>
</html>`;

  // The page's Tailwind utilities are compiled from the modules that actually
  // ship, so a generated page is styled without a Tailwind build at publish.
  // Classes the base stylesheet already defines are left to it.
  const shipped = shippedStyleClasses();
  const styles = compilePreviewStyles(
    literalClasses(Object.values(modules)).filter((name) => !shipped.has(name))
  );
  const styleGaps = styles.gaps;

  return {
    ok: true,
    app: {
      entry,
      html,
      js: `${PREVIEW_REACT_RUNTIME}\n${js}`,
      css: `${PREVIEW_STYLES}\n${styles.css}`,
      modules,
      styleGaps,
    },
  };
}
