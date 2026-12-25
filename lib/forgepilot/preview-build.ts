import { transform } from 'sucrase';
import { moduleId, resolveModulePath } from './module-paths';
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
  /** Local imports resolved by the compiler, keyed by module id then request. */
  moduleImports: Record<string, Record<string, string>>;
  /**
   * Literal class names the generated page writes that neither the compiler
   * nor the project's CSS defines, so the publish can say what renders
   * unstyled instead of letting a reviewer guess.
   */
  styleGaps: string[];
  /**
   * Class names the page chooses at runtime, as `file: expression`. The whole
   * name is never in the file, so the compiler cannot style it and the preview
   * says so instead of leaving the part plain without a reason.
   */
  runtimeClassNames: string[];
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
 * The reset every preview needs. Utilities are deliberately absent: they are
 * compiled from the page's own classes (see preview-styles.ts), so a preview
 * paints Tailwind 4's colours and a copy here would shadow the compiled rule.
 * The border colour is set once, the way Tailwind preflight did, because
 * `border` itself carries only a width.
 */
const PREVIEW_STYLES = `
*, *::before, *::after { box-sizing: border-box; border-color: oklch(92.9% 0.013 255.508); }
body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: oklch(20.8% 0.042 265.755); background: #ffffff; }
h1, h2, h3, p { margin: 0; }
button, input, select, textarea { font: inherit; }
`.trim();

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

/**
 * A class name the page chooses at runtime (`"text-" + tone`, a map lookup) is
 * not written in the file as a whole name, so the compiler cannot style it.
 */
const CLASS_PROPERTY = /className:\s*/g;

/** Reads one JSX prop value, which ends at a `,` or `}` outside brackets. */
function classExpressionAt(code: string, start: number): string | null {
  let depth = 0;
  let quote = '';
  for (let index = start; index < code.length; index += 1) {
    const char = code[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    else if (char === '}') {
      if (depth === 0) return code.slice(start, index).trim();
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      return code.slice(start, index).trim();
    }
  }
  return null;
}

function runtimeClassExpressions(modules: Record<string, string>): string[] {
  const found: string[] = [];

  for (const [path, code] of Object.entries(modules)) {
    for (const match of code.matchAll(CLASS_PROPERTY)) {
      const expression = classExpressionAt(code, (match.index ?? 0) + match[0].length);
      if (!expression) continue;
      // A single quoted string is a whole class name, which the compiler reads.
      if (/^(['"])(?:\\.|(?!\1)[\s\S])*\1$/.test(expression)) continue;
      // A long expression is cut at the front, not the back: the lookup that
      // chose the class is at the end, and that is what the reader needs.
      const shown = expression.length > 80 ? `…${expression.slice(-77)}` : expression;
      const label = `${path.replace(/^\//, '')}: ${shown}`;
      if (!found.includes(label)) found.push(label);
    }
  }

  return found.slice(0, 3);
}

/** The sentence a preview carries when a class name is chosen at runtime. */
export function describeRuntimeClasses(entries: string[]): string {
  if (entries.length === 0) return '';
  return ` ${entries.length} class name(s) are chosen at runtime (${entries.join(
    '; '
  )}), so the preview cannot style them; write the full class name in the markup.`;
}

/** The sentence a publish record carries when some classes will not be styled. */
export function describeStyleGaps(gaps: string[]): string {
  if (gaps.length === 0) return '';
  const shown = gaps.slice(0, 4).join(', ');
  return ` ${gaps.length} class name(s) the page writes literally could not be compiled for the preview (${shown}${
    gaps.length > 4 ? ', …' : ''
  }), so those parts render unstyled.`;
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
  const moduleImports: Record<string, Record<string, string>> = {};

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
        const resolved = resolveModulePath(path, request, known);
        if (!resolved) {
          return {
            ok: false,
            error: `${path} imports "${request}", which is not in the checkpoint.`,
          };
        }
        pending.push(resolved);
        (moduleImports[path] ??= {})[request] = resolved;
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
  var __moduleImports = ${JSON.stringify(moduleImports)};
  var __cache = {};

  function __load(id) {
    if (Object.prototype.hasOwnProperty.call(__cache, id)) return __cache[id].exports;
    var module = { exports: {} };
    __cache[id] = module;
    __factories[id](module, module.exports, function (request) {
      if (Object.prototype.hasOwnProperty.call(__builtins, request)) {
        return __builtins[request];
      }
      var imports = __moduleImports[id] || {};
      if (!Object.prototype.hasOwnProperty.call(imports, request)) {
        throw new Error('missing module "' + request + '" imported by ' + id);
      }
      return __load(imports[request]);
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
  // ship, and the project's own CSS is appended for custom class names. The
  // reset above carries no class rules, so every class the page writes has to
  // come from one of those two sources.
  const projectCss = project.files
    .filter((file) => file.path.toLowerCase().endsWith('.css'))
    .map((file) => file.content);
  const styles = compilePreviewStyles(literalClasses(Object.values(modules)), projectCss);
  const styleGaps = styles.gaps;
  const runtimeClassNames = runtimeClassExpressions(modules);

  return {
    ok: true,
    app: {
      entry,
      html,
      js: `${PREVIEW_REACT_RUNTIME}\n${js}`,
      css: `${PREVIEW_STYLES}\n${styles.css}`,
      modules,
      moduleImports,
      styleGaps,
      runtimeClassNames,
    },
  };
}
