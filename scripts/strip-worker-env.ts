/**
 * Removes every non-public value the Cloudflare adapter copied out of `.env*`
 * files into `.open-next/cloudflare/next-env.mjs`, so a local `.env.local` can
 * never put a secret inside the deployed Worker bundle.
 *
 * Run it after `opennextjs-cloudflare build`; `bun run build` does that through
 * the `postbuild` script. Values that were removed must exist as Worker secrets
 * (or platform variables), because the runtime reads those bindings first.
 *
 *   bun scripts/strip-worker-env.ts [path/to/next-env.mjs]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compileWorkerEnv, splitWorkerEnv } from '../lib/forgepilot/worker-env';

const target = process.argv[2] ?? '.open-next/cloudflare/next-env.mjs';

if (!existsSync(target)) {
  console.error(`strip-worker-env: ${target} does not exist; build the Worker first.`);
  process.exit(1);
}

const before = readFileSync(target, 'utf8');
// A cache-busting query keeps a second run in one process from reading the
// module image it already evaluated.
const loaded = (await import(`${pathToFileURL(target).href}?v=${Date.now()}`)) as Record<
  string,
  Record<string, string> | undefined
>;

const kept: Record<string, Record<string, string>> = {};
const removed: string[] = [];

for (const mode of ['production', 'development', 'test']) {
  const { publicVars, privateNames } = splitWorkerEnv(loaded[mode] ?? {});
  kept[mode] = publicVars;
  removed.push(...privateNames.map((name) => `${mode}:${name}`));
}

const after = compileWorkerEnv(kept);
if (after !== before) writeFileSync(target, after);

if (removed.length > 0) {
  console.warn(
    `strip-worker-env: removed ${removed.length} private value(s) from ${target}: ` +
      `${[...new Set(removed)].join(', ')}. ` +
      'Set each one as a Worker secret, or model builds and deploys will read nothing.'
  );
} else {
  console.log(`strip-worker-env: ${target} holds public values only.`);
}
