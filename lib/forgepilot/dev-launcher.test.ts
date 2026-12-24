import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { devEnvironment, startDevServer } from '../../scripts/dev.mjs';

/** Makes a temporary root with a stub Next.js binary, so tests need no install. */
function makeStubRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'fp-dev-launcher-'));
  const bin = path.join(dir, 'node_modules', 'next', 'dist', 'bin', 'next');
  mkdirSync(path.dirname(bin), { recursive: true });
  writeFileSync(bin, '');
  return { dir, bin };
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    return true;
  }
}

test('local dev drops inherited Composio auth configs so local env files supply them', () => {
  const { env, ignored } = devEnvironment({
    PATH: '/usr/bin',
    DATABASE_URL: 'postgres://example/db',
    COMPOSIO_API_KEY: 'key',
    COMPOSIO_AUTH_CONFIG_CLOUDFLARE: 'ac_stale ',
    COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_stale_github',
  });

  assert.deepEqual(ignored, ['COMPOSIO_AUTH_CONFIG_CLOUDFLARE', 'COMPOSIO_AUTH_CONFIG_GITHUB']);
  assert.equal(Object.hasOwn(env, 'COMPOSIO_AUTH_CONFIG_CLOUDFLARE'), false);
  assert.equal(Object.hasOwn(env, 'COMPOSIO_AUTH_CONFIG_GITHUB'), false);
  assert.equal(env.DATABASE_URL, 'postgres://example/db');
  assert.equal(env.COMPOSIO_API_KEY, 'key');
});

test('startDevServer starts next dev with forwarded args and the filtered env', () => {
  const { dir, bin } = makeStubRoot();
  const child = new FakeChild();
  const spawns: Array<{
    cmd: string;
    args: string[];
    options: { cwd: string; env: Record<string, string | undefined>; stdio: 'inherit' };
  }> = [];
  const logs: string[] = [];
  const savedLog = console.log;
  const savedExitCode = process.exitCode;
  console.log = (...parts: unknown[]) => { logs.push(parts.join(' ')); };
  try {
    const result = startDevServer({
      args: ['--port', '3456'],
      env: {
        PATH: '/usr/bin',
        COMPOSIO_API_KEY: 'key',
        COMPOSIO_AUTH_CONFIG_CLOUDFLARE: 'ac_stale',
        COMPOSIO_AUTH_CONFIG_GITHUB: 'ac_stale_github',
      },
      rootDir: dir,
      spawnImpl: (cmd, args, options) => {
        spawns.push({ cmd, args, options });
        return child;
      },
    });

    assert.equal(result, child);
    assert.equal(spawns.length, 1);
    const spawned = spawns[0];
    assert.equal(spawned.cmd, process.execPath);
    assert.deepEqual(spawned.args, [bin, 'dev', '--port', '3456']);
    assert.equal(spawned.options.cwd, dir);
    assert.equal(spawned.options.stdio, 'inherit');
    const childEnv = spawned.options.env;
    assert.equal(Object.hasOwn(childEnv, 'COMPOSIO_AUTH_CONFIG_CLOUDFLARE'), false);
    assert.equal(Object.hasOwn(childEnv, 'COMPOSIO_AUTH_CONFIG_GITHUB'), false);
    assert.equal(childEnv.COMPOSIO_API_KEY, 'key');
    assert.match(logs.join('\n'), /ignoring inherited COMPOSIO_AUTH_CONFIG_CLOUDFLARE, COMPOSIO_AUTH_CONFIG_GITHUB/);
    assert.doesNotMatch(logs.join('\n'), /ac_stale/);
  } finally {
    child.emit('exit', 0, null);
    console.log = savedLog;
    process.exitCode = savedExitCode;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startDevServer forwards stop signals and reports the child status', () => {
  const { dir } = makeStubRoot();
  const child = new FakeChild();
  const savedExitCode = process.exitCode;
  const savedSigint = process.listeners('SIGINT');
  const savedSigterm = process.listeners('SIGTERM');
  try {
    startDevServer({
      env: {},
      rootDir: dir,
      spawnImpl: () => child,
    });

    const addedInt = process.listeners('SIGINT').filter((listener) => !savedSigint.includes(listener));
    const addedTerm = process.listeners('SIGTERM').filter((listener) => !savedSigterm.includes(listener));
    assert.equal(addedInt.length, 1);
    assert.equal(addedTerm.length, 1);
    (addedInt[0] as () => void)();
    (addedTerm[0] as () => void)();
    assert.deepEqual(child.signals, ['SIGINT', 'SIGTERM']);

    child.emit('exit', null, 'SIGINT');
    assert.equal(process.exitCode, 130);
    assert.equal(process.listeners('SIGINT').length, savedSigint.length);
    assert.equal(process.listeners('SIGTERM').length, savedSigterm.length);
  } finally {
    process.exitCode = savedExitCode;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startDevServer stops cleanly when Next.js is not installed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fp-dev-launcher-'));
  const errors: string[] = [];
  const savedError = console.error;
  let spawned = false;
  console.error = (...parts: unknown[]) => { errors.push(parts.join(' ')); };
  try {
    const result = startDevServer({
      env: {},
      rootDir: dir,
      spawnImpl: () => {
        spawned = true;
        return new FakeChild();
      },
    });

    assert.equal(result, null);
    assert.equal(spawned, false);
    assert.match(errors.join('\n'), /Next\.js is not installed/);
  } finally {
    console.error = savedError;
    rmSync(dir, { recursive: true, force: true });
  }
});
