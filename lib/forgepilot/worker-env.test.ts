import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileWorkerEnv, isPublicWorkerEnvName, splitWorkerEnv } from './worker-env';

test('only public values and NODE_ENV stay in the Worker bundle', () => {
  const { publicVars, privateNames } = splitWorkerEnv({
    NEXT_PUBLIC_APP_URL: 'https://example.com',
    NODE_ENV: 'production',
    OLLAMA_API_KEY: 'secret-value',
    DATABASE_URL: 'postgres://user:password@host/db',
    CLOUDFLARE_API_TOKEN: 'token',
  });

  assert.deepEqual(publicVars, {
    NEXT_PUBLIC_APP_URL: 'https://example.com',
    NODE_ENV: 'production',
  });
  assert.deepEqual(privateNames, [
    'CLOUDFLARE_API_TOKEN',
    'DATABASE_URL',
    'OLLAMA_API_KEY',
  ]);
});

test('a name that only looks public is still private', () => {
  assert.equal(isPublicWorkerEnvName('NEXT_PUBLIC_'), true);
  assert.equal(isPublicWorkerEnvName('NEXT_PUBLIC_MODEL'), true);
  assert.equal(isPublicWorkerEnvName('next_public_model'), false);
  assert.equal(isPublicWorkerEnvName('MY_NEXT_PUBLIC_KEY'), false);
  assert.equal(isPublicWorkerEnvName('OLLAMA_API_KEY'), false);
});

test('the rewritten module keeps the three modes the adapter exports', () => {
  const source = compileWorkerEnv({
    production: { NEXT_PUBLIC_MODE: 'prod' },
    development: { NEXT_PUBLIC_MODE: 'dev' },
    test: {},
  });

  assert.equal(
    source,
    'export const production = {"NEXT_PUBLIC_MODE":"prod"};\n' +
      'export const development = {"NEXT_PUBLIC_MODE":"dev"};\n' +
      'export const test = {};\n'
  );
  assert.deepEqual(compileWorkerEnv({}), ['production', 'development', 'test'].map(
    (mode) => `export const ${mode} = {};\n`
  ).join(''));
});
