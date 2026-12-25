/**
 * Shared checkpoint module path rules for the preview and API compilers.
 * Module ids are always root-relative paths; local imports resolve to one id
 * here, so runtimes only look up the compiler's import map.
 */

export function moduleId(path: string): string {
  return `/${path.replace(/^\/+/, '')}`;
}

function joinPath(fromFile: string, request: string): string {
  const from = moduleId(fromFile);
  const directory = from.slice(0, from.lastIndexOf('/'));
  const segments: string[] = [];
  for (const segment of `${directory}/${request}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

function localCandidates(base: string): string[] {
  return [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    `${base}.jsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}/index.tsx`,
    `${base}/index.ts`,
    `${base}/index.js`,
  ];
}

function resolveKnown(base: string, known: Set<string>): string | null {
  return localCandidates(base).find((candidate) => known.has(candidate)) ?? null;
}

/**
 * Resolves a relative import or the project `@/` alias to a known module id.
 * Returns null when the request is neither or the target is not in the checkpoint.
 */
export function resolveModulePath(
  fromFile: string,
  request: string,
  known: Set<string>
): string | null {
  if (request.startsWith('.')) {
    return resolveKnown(joinPath(fromFile, request), known);
  }
  if (request.startsWith('@/')) {
    const tail = request.replace(/^@\//, '');
    return resolveKnown(`/src/${tail}`, known) ?? resolveKnown(`/${tail}`, known);
  }
  return null;
}
