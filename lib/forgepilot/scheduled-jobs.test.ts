import { test } from 'node:test';
import assert from 'node:assert/strict';
const { runScheduledJobs } = await import('./scheduled-jobs');

test('scheduled jobs pass the database binding and run cleanup even when verify and sweep fail', async () => {
  const calls: string[] = [];
  let databaseUrl: string | undefined;
  const savedConsoleError = console.error;
  console.error = () => undefined;
  try {
    await runScheduledJobs(
      { cron: '*/15 * * * *' },
      { DATABASE_URL: 'postgres://example.test/db' },
      {
        setDatabaseUrl: (url) => {
          databaseUrl = url;
          calls.push('database');
        },
        runVerify: async (cron, env) => {
          calls.push(`verify:${cron}:${env.DATABASE_URL}`);
          throw new Error('verify failed');
        },
        sweepPreviews: async () => {
          calls.push('sweep');
          throw new Error('sweep failed');
        },
        cleanupAccounts: async () => {
          calls.push('cleanup');
        },
        checkDomainHealth: async () => {
          calls.push('domain-health');
          throw new Error('domain health failed');
        },
        checkBillingHealth: async () => {
          calls.push('billing-health');
          throw new Error('billing health failed');
        },
      }
    );
  } finally {
    console.error = savedConsoleError;
  }

  assert.equal(databaseUrl, 'postgres://example.test/db');
  assert.deepEqual(calls, [
    'database',
    'verify:*/15 * * * *:postgres://example.test/db',
    'sweep',
    'cleanup',
    'domain-health',
    'billing-health',
  ]);
});

test('a cleanup failure is caught and the scheduled handler resolves', async () => {
  let cleaned = false;
  const savedConsoleError = console.error;
  console.error = () => undefined;
  try {
    await runScheduledJobs(
      { cron: '*/15 * * * *' },
      {},
      {
        setDatabaseUrl: () => {},
        runVerify: async () => {},
        sweepPreviews: async () => {},
        cleanupAccounts: async () => {
          cleaned = true;
          throw new Error('cleanup failed');
        },
        checkDomainHealth: async () => {},
        checkBillingHealth: async () => {},
      }
    );
  } finally {
    console.error = savedConsoleError;
  }
  assert.equal(cleaned, true);
});

test('a domain health failure is caught and the scheduled handler resolves', async () => {
  let checked = false;
  const savedConsoleError = console.error;
  console.error = () => undefined;
  try {
    await runScheduledJobs(
      { cron: '*/15 * * * *' },
      {},
      {
        setDatabaseUrl: () => {},
        runVerify: async () => {},
        sweepPreviews: async () => {},
        cleanupAccounts: async () => {},
        checkDomainHealth: async () => {
          checked = true;
          throw new Error('domain health failed');
        },
        checkBillingHealth: async () => {},
      }
    );
  } finally {
    console.error = savedConsoleError;
  }
  assert.equal(checked, true);
});

test('a billing health failure is caught and the scheduled handler resolves', async () => {
  let checked = false;
  const savedConsoleError = console.error;
  console.error = () => undefined;
  try {
    await runScheduledJobs(
      { cron: '*/15 * * * *' },
      {},
      {
        setDatabaseUrl: () => {},
        runVerify: async () => {},
        sweepPreviews: async () => {},
        cleanupAccounts: async () => {},
        checkDomainHealth: async () => {},
        checkBillingHealth: async () => {
          checked = true;
          throw new Error('billing health failed');
        },
      }
    );
  } finally {
    console.error = savedConsoleError;
  }
  assert.equal(checked, true);
});
