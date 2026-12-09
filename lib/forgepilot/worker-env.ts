/**
 * Build-time rule for the values the Cloudflare adapter writes into
 * `.open-next/cloudflare/next-env.mjs`.
 *
 * The adapter copies every variable from `.env`, `.env.local` and their
 * per-mode siblings into that file, and the Worker bundle then carries them as
 * plain text. A developer machine with a `.env.local` full of secrets therefore
 * shipped those secrets inside the deployed Worker. Only values that are safe
 * for a browser may stay; everything else belongs in Worker secrets, which the
 * runtime reads from the platform bindings.
 */

const PUBLIC_PREFIX = 'NEXT_PUBLIC_';

// Next.js itself needs these at runtime, and none of them is a secret.
const ALWAYS_PUBLIC = new Set(['NODE_ENV']);

export interface SplitWorkerEnv {
  /** Values that may be written into the Worker bundle. */
  publicVars: Record<string, string>;
  /** Names removed from the bundle; their values come from Worker secrets. */
  privateNames: string[];
}

export function isPublicWorkerEnvName(name: string): boolean {
  return name.startsWith(PUBLIC_PREFIX) || ALWAYS_PUBLIC.has(name);
}

export function splitWorkerEnv(vars: Record<string, string>): SplitWorkerEnv {
  const publicVars: Record<string, string> = {};
  const privateNames: string[] = [];

  for (const [name, value] of Object.entries(vars)) {
    if (isPublicWorkerEnvName(name)) publicVars[name] = value;
    else privateNames.push(name);
  }

  return { publicVars, privateNames: privateNames.sort() };
}

/** The module `next-env.mjs` becomes once the private values are gone. */
export function compileWorkerEnv(modes: Record<string, Record<string, string>>): string {
  return ['production', 'development', 'test']
    .map((mode) => `export const ${mode} = ${JSON.stringify(modes[mode] ?? {})};\n`)
    .join('');
}
