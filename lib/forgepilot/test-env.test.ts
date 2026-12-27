import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearProjectEnv,
  isLoopbackUrl,
  isProjectEnvName,
  isTestEnvOptIn,
  TEST_ENV_OPT_INS,
} from './test-env';

test('shell project secrets are cleared while runtime variables stay', () => {
  const env: Record<string, string | undefined> = {
    PATH: '/usr/bin',
    HOME: '/home/tester',
    NODE_ENV: 'test',
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    DATABASE_URL: 'postgresql://user:pass@remote.example.test/app',
    CLOUDFLARE_API_TOKEN: 'cf-token',
    CLOUDFLARE_ACCOUNT_ID: 'cf-account',
    CF_API_TOKEN: 'cf-alias',
    CF_ACCOUNT_ID: 'cf-alias-account',
    COMPOSIO_API_KEY: 'composio-key',
    COMPOSIO_AUTH_CONFIG_CLOUDFLARE: 'ac-cloudflare',
    COMPOSIO_PROJECT_ID: 'composio-project',
    OLLAMA_API_KEY: 'ollama-key',
    OLLAMA_BASE_URL: 'https://ollama.example.test',
    STRIPE_SECRET_KEY: 'sk_test_shell',
    STRIPE_PUBLISHABLE_KEY: 'pk_test_shell',
    STRIPE_WEBHOOK_SECRET: 'whsec_shell',
    FORGEPILOT_VERIFY_TOKEN: 'verify-token',
    FORGEPILOT_APP_SECRETS_KEY: 'secrets-key',
    FORGEPILOT_BASE_URL: 'https://staging.example.test',
    GITHUB_ACTIONS_TOKEN: 'gh-token',
    GITHUB_CLIENT_ID: 'gh-client',
    GITHUB_CLIENT_SECRET: 'gh-secret',
    GITHUB_OAUTH_CLIENT_ID: 'gh-oauth-client',
    SUPABASE_MANAGEMENT_API: 'supabase-token',
    APP_URL: 'https://network-x-ai.win',
    NEXT_PUBLIC_APP_URL: 'https://network-x-ai.win',
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'turnstile-site-key',
    ERROR_REPORT_URL: 'https://errors.example.test',
    TURNSTILE_SECRET_KEY: 'turnstile-secret',
    RESEND_API_KEY: 're_key',
    ALERT_EMAIL_TO: 'owner@example.test',
    ACCOUNT_MAIL_HOURLY_CAP: '60',
    AGENTMAIL_API_KEY: 'agentmail-key',
    DMARC_FORWARD_TO: 'dmarc@example.test',
    GEMINI_API_KEY: 'gemini-key',
    BILLING_WEBHOOK_URL: 'https://hooks.example.test',
    FOUNDING_APPS_CONCURRENCY: '2',
    FORGEPILOT_DB_PATH: '/tmp/should-not-leak.db',
  };
  const runtimeNames = ['CI', 'GITHUB_ACTIONS', 'HOME', 'NODE_ENV', 'PATH'];
  const initialNames = Object.keys(env);

  const removed = clearProjectEnv(env);

  assert.deepEqual(Object.keys(env).sort(), runtimeNames);
  assert.deepEqual(
    removed.sort(),
    initialNames.filter((name) => !runtimeNames.includes(name)).sort()
  );
  assert.equal(removed.includes('DATABASE_URL'), true);
  assert.equal(removed.includes('GITHUB_ACTIONS_TOKEN'), true);
  assert.equal(removed.includes('GITHUB_ACTIONS'), false);
  assert.equal(isProjectEnvName('PATH'), false);
  assert.equal(isProjectEnvName('GITHUB_ACTIONS'), false);
  assert.equal(isProjectEnvName('DATABASE_URL'), true);
  assert.equal(isProjectEnvName('FORGEPILOT_TEST_DATABASE_URL'), false);
  assert.equal(isProjectEnvName('FOUNDING_RECORDS_TEST_DATABASE_URL'), false);
});

test('Postgres test opt-ins keep a loopback DATABASE_URL and themselves', () => {
  const localDatabases = [
    'postgresql://forgepilot:forgepilot@localhost:5432/forgepilot',
    'postgresql://forgepilot:forgepilot@127.0.0.1:5432/forgepilot',
    'postgresql://forgepilot:forgepilot@[::1]:5432/forgepilot',
  ];
  for (const localDatabase of localDatabases) {
    const env: Record<string, string | undefined> = {
      DATABASE_URL: localDatabase,
      FORGEPILOT_TEST_DATABASE_URL: '1',
      FOUNDING_RECORDS_TEST_DATABASE_URL: localDatabase,
      FORGEPILOT_DB_PATH: '/tmp/leak.db',
      OLLAMA_API_KEY: 'ollama-key',
    };

    const removed = clearProjectEnv(env);

    assert.equal(env.DATABASE_URL, localDatabase);
    assert.equal(env.FORGEPILOT_TEST_DATABASE_URL, '1');
    assert.equal(env.FOUNDING_RECORDS_TEST_DATABASE_URL, localDatabase);
    assert.equal(env.FORGEPILOT_DB_PATH, undefined);
    assert.equal(env.OLLAMA_API_KEY, undefined);
    assert.deepEqual(removed.sort(), ['FORGEPILOT_DB_PATH', 'OLLAMA_API_KEY']);
    assert.equal(isLoopbackUrl(localDatabase), true, localDatabase);
  }
  assert.equal(TEST_ENV_OPT_INS.includes('FORGEPILOT_TEST_DATABASE_URL'), true);
  assert.equal(isTestEnvOptIn('FOUNDING_RECORDS_TEST_DATABASE_URL'), true);
});

test('Postgres opt-in clears DATABASE_URL when it is not loopback', () => {
  for (const remote of [
    'postgresql://user:pass@remote.example.test/app',
    'postgresql://user:pass@localhost.evil.test/app',
    'postgresql://user:pass@10.0.0.5:5432/app',
    'postgresql://user:pass@[2001:db8::1]:5432/app',
    'not-a-url',
  ]) {
    const records = 'postgresql://user:pass@localhost:5432/records';
    const env: Record<string, string | undefined> = {
      DATABASE_URL: remote,
      FORGEPILOT_TEST_DATABASE_URL: '1',
      FOUNDING_RECORDS_TEST_DATABASE_URL: records,
      PATH: '/usr/bin',
    };

    const removed = clearProjectEnv(env);

    assert.equal(isLoopbackUrl(remote), false);
    assert.equal(env.DATABASE_URL, undefined, remote);
    assert.equal(env.FORGEPILOT_TEST_DATABASE_URL, '1');
    assert.equal(env.FOUNDING_RECORDS_TEST_DATABASE_URL, records);
    assert.equal(env.PATH, '/usr/bin');
    assert.deepEqual(removed, ['DATABASE_URL']);
  }
});

test('an empty Postgres opt-in does not keep a shell DATABASE_URL', () => {
  const env: Record<string, string | undefined> = {
    DATABASE_URL: 'postgresql://user:pass@remote.example.test/app',
    FORGEPILOT_TEST_DATABASE_URL: '',
  };

  clearProjectEnv(env);

  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(env.FORGEPILOT_TEST_DATABASE_URL, '');
});

test('every variable documented in .env.example is treated as a project variable', () => {
  const raw = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
  const names = new Set<string>();
  for (const line of raw.split('\n')) {
    const assignment = /^([A-Z_][A-Z0-9_]*)=/.exec(line)?.[1];
    if (assignment) names.add(assignment);
    if (!line.startsWith('#')) continue;
    for (const token of line.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) ?? []) {
      // API_KEY is prose in the Composio note; trailing underscores are prefixes.
      if (!token.endsWith('_') && token !== 'API_KEY') names.add(token);
    }
  }

  assert.ok(names.size > 20, 'the example file should list the project variables');
  const missed = [...names].filter((name) => !isProjectEnvName(name));
  assert.deepEqual(missed, []);
});
