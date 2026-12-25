#!/usr/bin/env node
/**
 * Starts `next dev` so Composio auth configs come from `.env.local`.
 *
 * Next.js lets inherited `process.env` values win over `.env.local`. Project
 * settings inject `COMPOSIO_AUTH_CONFIG_*` values into every command, so an old
 * project value (for example a stale `COMPOSIO_AUTH_CONFIG_CLOUDFLARE`) can
 * hide the current value in `.env.local`. This launcher drops inherited
 * `COMPOSIO_AUTH_CONFIG_*` values before it starts Next.js, which then loads
 * them from `.env.local` and the other local env files it reads. The prefix
 * matches `COMPOSIO_TOOLKITS[*].authConfigEnv` in lib/forgepilot/composio.ts.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMPOSIO_AUTH_CONFIG_PREFIX = 'COMPOSIO_AUTH_CONFIG_';

/** @typedef {Record<string, string | undefined>} DevEnv */

/**
 * @typedef {{
 *   exitCode: number | null,
 *   signalCode: string | null,
 *   kill(signal: string): unknown,
 *   on(event: string, listener: (...args: unknown[]) => void): unknown,
 * }} DevChild
 */

/**
 * @typedef {(command: string, args: string[], options: { cwd: string, env: DevEnv, stdio: 'inherit' }) => DevChild} SpawnDev
 */

/**
 * Copies the environment for `next dev` without inherited Composio auth
 * config values.
 *
 * @param {DevEnv} [source]
 * @returns {{ env: DevEnv, ignored: string[] }}
 */
export function devEnvironment(source = process.env) {
  const env = { ...source };
  const ignored = Object.keys(env)
    .filter((name) => name.startsWith(COMPOSIO_AUTH_CONFIG_PREFIX))
    .sort();
  for (const name of ignored) delete env[name];
  return { env, ignored };
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Starts `next dev` with inherited Composio auth config values removed.
 * Returns the child process, or null when Next.js is not installed.
 *
 * @param {{
 *   args?: string[],
 *   env?: DevEnv,
 *   rootDir?: string,
 *   spawnImpl?: SpawnDev,
 * }} [options]
 * @returns {DevChild | null}
 */
export function startDevServer({
  args = process.argv.slice(2),
  env = process.env,
  rootDir = projectRoot,
  spawnImpl = spawn,
} = {}) {
  const { env: childEnv, ignored } = devEnvironment(env);
  if (ignored.length > 0) {
    // Names only; never print values.
    console.log(`dev: ignoring inherited ${ignored.join(', ')} (Next.js loads COMPOSIO_AUTH_CONFIG_* from local env files)`);
  }
  const bin = path.join(rootDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!existsSync(bin)) {
    console.error('dev: Next.js is not installed. Run npm install first.');
    return null;
  }
  const child = spawnImpl(process.execPath, [bin, 'dev', ...args], {
    cwd: rootDir,
    env: childEnv,
    stdio: 'inherit',
  });
  const forward = (signal) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const onSigint = () => forward('SIGINT');
  const onSigterm = () => forward('SIGTERM');
  const stop = () => {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  child.on('error', (error) => {
    stop();
    console.error(`dev: could not start Next.js: ${error.message}`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    stop();
    // Keep the usual shell exit status for a child stopped by a signal.
    process.exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : signal ? 1 : code ?? 1;
  });
  return child;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint && !startDevServer()) process.exitCode = 1;
