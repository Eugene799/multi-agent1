import { transform } from 'sucrase';
import type { PreviewProject } from './preview-build';

/**
 * Compiles the App Router API route handlers and the server modules they import
 * into CommonJS factories for the published Worker. The browser bundler
 * (`preview-build.ts`) deliberately leaves server files out; this is the other
 * half of the same checkpoint.
 */
export interface CompiledApiRoute {
  /** URL path, for example `/api/items` or `/api/orders/[id]`. */
  path: string;
  /** Module id in `CompiledPublishedApi.modules`. */
  moduleId: string;
  /** HTTP methods the route module exports. */
  methods: string[];
}

export interface CompiledPublishedApi {
  routes: CompiledApiRoute[];
  /** Transpiled CommonJS source per module, keyed by module id. */
  modules: Record<string, string>;
  /** Local imports resolved by the compiler, keyed by module id then request. */
  moduleImports: Record<string, Record<string, string>>;
  /** True when the compiled closure imports `node:crypto`. */
  needsCrypto: boolean;
  /** True when the compiled closure imports `node:path`. */
  needsPath: boolean;
}

export type PublishedApiBuild =
  | { ok: true; api: CompiledPublishedApi }
  | { ok: false; error: string };

const SCRIPTABLE = /\.(?:tsx|ts|jsx|js|mjs)$/;
const API_ROUTE_FILE = /^(?:src\/)?app\/api\/(.*\/)?route\.(?:tsx?|jsx?|mjs)$/;
const REQUIRE_CALL = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
const METHOD_EXPORT = /exports\.(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s*=/g;
const METHOD_INDEX_EXPORT = /exports\[['"](GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)['"]\]\s*=/g;
const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

// Packages the published Worker provides from its own runtime. `pg` and
// Drizzle run against the platform's database route through the service
// binding; `node:crypto` (and `node:path`) come from Node compatibility.
const PROVIDED_SERVER_MODULES = new Set([
  'next/server',
  'pg',
  'node:crypto',
  'crypto',
  'node:path',
  'path',
  'drizzle-orm',
  'drizzle-orm/pg-core',
  'drizzle-orm/node-postgres',
]);

function moduleId(path: string): string {
  return `/${path.replace(/^\/+/, '')}`;
}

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

function localCandidates(joined: string): string[] {
  return [
    joined,
    `${joined}.tsx`,
    `${joined}.ts`,
    `${joined}.jsx`,
    `${joined}.js`,
    `${joined}.mjs`,
    `${joined}/index.tsx`,
    `${joined}/index.ts`,
    `${joined}/index.js`,
  ];
}

function resolveLocal(
  fromFile: string,
  request: string,
  known: Set<string>
): string | null {
  const joined = joinPath(fromFile, request);
  return localCandidates(joined).find((candidate) => known.has(candidate)) ?? null;
}

function resolveAlias(request: string, known: Set<string>): string | null {
  const tail = request.replace(/^@\//, '');
  for (const base of [`/src/${tail}`, `/${tail}`]) {
    const found = localCandidates(base).find((candidate) => known.has(candidate));
    if (found) return found;
  }
  return null;
}

/** The URL path of an API route file, or null for any other file. */
export function apiRouteUrlPath(filePath: string): string | null {
  const match = API_ROUTE_FILE.exec(filePath);
  if (!match) return null;
  const segments = (match[1] ?? '').split('/').filter(Boolean);
  return `/api${segments.length > 0 ? `/${segments.join('/')}` : ''}`;
}

function routeMethods(code: string): string[] {
  const found = new Set<string>();
  for (const match of code.matchAll(METHOD_EXPORT)) found.add(match[1]);
  for (const match of code.matchAll(METHOD_INDEX_EXPORT)) found.add(match[1]);
  return METHOD_ORDER.filter((method) => found.has(method));
}

/**
 * Compiles every API route in the checkpoint together with the local server
 * modules those routes reach. An import the runtime cannot provide fails the
 * publish with a readable reason instead of shipping a route that crashes.
 */
export function compilePublishedApi(project: PreviewProject): PublishedApiBuild {
  const sources = new Map<string, string>();
  for (const file of project.files) {
    if (SCRIPTABLE.test(file.path)) sources.set(moduleId(file.path), file.content);
  }

  const entries = project.files
    .map((file) => file.path)
    .filter((path) => API_ROUTE_FILE.test(path))
    // Static and dynamic routes before catch-all routes, then shorter paths
    // before deeper ones, so a catch-all never shadows a concrete route.
    .sort((a, b) => {
      const pathA = apiRouteUrlPath(a) ?? '';
      const pathB = apiRouteUrlPath(b) ?? '';
      const segmentsA = pathA.split('/').filter(Boolean);
      const segmentsB = pathB.split('/').filter(Boolean);
      const catchAllA = segmentsA.some((segment) => segment.startsWith('[...')) ? 1 : 0;
      const catchAllB = segmentsB.some((segment) => segment.startsWith('[...')) ? 1 : 0;
      return catchAllA - catchAllB || segmentsA.length - segmentsB.length || a.localeCompare(b);
    })
    .map((path) => ({ filePath: path, moduleId: moduleId(path) }));

  const known = new Set(sources.keys());
  const modules: Record<string, string> = {};
  const moduleImports: Record<string, Record<string, string>> = {};
  const compiled = new Set<string>();
  const pending = entries.map((entry) => entry.moduleId);
  let needsCrypto = false;
  let needsPath = false;

  while (pending.length > 0) {
    const current = pending.pop() as string;
    if (compiled.has(current)) continue;
    compiled.add(current);

    const source = sources.get(current);
    if (source === undefined) {
      return {
        ok: false,
        error: `The API route ${current.replace(/^\//, '')} is not in the checkpoint.`,
      };
    }

    let code: string;
    try {
      code = transform(source, {
        transforms: ['typescript', 'jsx', 'imports'],
        jsxRuntime: 'classic',
        production: true,
        filePath: current,
      }).code;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `The API file ${current.replace(/^\//, '')} did not compile: ${reason}`,
      };
    }

    for (const match of code.matchAll(REQUIRE_CALL)) {
      const request = match[1];
      if (request.startsWith('.') || request.startsWith('@/')) {
        const resolved = request.startsWith('.')
          ? resolveLocal(current, request, known)
          : resolveAlias(request, known);
        if (!resolved) {
          return {
            ok: false,
            error: `The API file ${current.replace(/^\//, '')} imports "${request}", which is not in the checkpoint.`,
          };
        }
        pending.push(resolved);
        (moduleImports[current] ??= {})[request] = resolved;
        continue;
      }
      if (!PROVIDED_SERVER_MODULES.has(request)) {
        return {
          ok: false,
          error: `The API file ${current.replace(/^\//, '')} imports "${request}", which the publish API runtime cannot bundle.`,
        };
      }
      if (request === 'node:crypto' || request === 'crypto') needsCrypto = true;
      if (request === 'node:path' || request === 'path') needsPath = true;
    }

    modules[current] = code;
  }

  const routes: CompiledApiRoute[] = entries.map((entry) => ({
    path: apiRouteUrlPath(entry.filePath) ?? '/api',
    moduleId: entry.moduleId,
    methods: routeMethods(modules[entry.moduleId] ?? ''),
  }));

  return { ok: true, api: { routes, modules, moduleImports, needsCrypto, needsPath } };
}
