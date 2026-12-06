import { databaseKind, ensureStoreReady, getDatabaseUrl, resetStoreForTests, run } from './db';
import { createInitialProjects } from './engine';
import { BUILD_QUOTA_KEY } from './store';

// The Postgres suite can run twice against the same database, so every run
// needs its own rows instead of colliding with the accounts and builds a
// previous run left behind. The token is fixed per process, which keeps an
// email or id that a test reuses the same within one run.
const runToken = `${Date.now().toString(36)}-${process.pid}`;

export function testEmail(address: string): string {
  const at = address.indexOf('@');
  if (at === -1) return address;
  return `${address.slice(0, at)}+${runToken}${address.slice(at)}`;
}

export function testId(id: string): string {
  return `${id}-${runToken}`;
}

export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * Deletes the rows a test run creates, so a database reused by another run
 * stays the size the seed made it. It runs before and after each test file,
 * and the first pass sweeps whatever a run that crashed left behind. Only a
 * loopback Postgres is touched: a configured remote database keeps its rows.
 */
export async function cleanUpTestRun(): Promise<void> {
  const url = await getDatabaseUrl();
  if ((await databaseKind()) === 'postgres' && isLoopbackUrl(url)) {
    await ensureStoreReady();
    const seeded = createInitialProjects().map((project) => project.id);
    // Every test address carries a plus tag, so it is the run's own row.
    await run("DELETE FROM users WHERE position('+' in email) > 0");
    await run(
      `DELETE FROM workspaces
        WHERE id <> 'ws-default'
          AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = workspaces.id)`
    );
    await run("DELETE FROM projects WHERE workspace_id = 'ws-default' AND NOT (id = ANY(?))", [
      seeded,
    ]);
    await run("DELETE FROM settings WHERE workspace_id = 'ws-default' AND key = ?", [
      BUILD_QUOTA_KEY,
    ]);
    await run('DELETE FROM projects WHERE workspace_id NOT IN (SELECT id FROM workspaces)');
    await run('DELETE FROM agents WHERE workspace_id NOT IN (SELECT id FROM workspaces)');
    await run('DELETE FROM settings WHERE workspace_id NOT IN (SELECT id FROM workspaces)');
    await run(
      `DELETE FROM audit_log
        WHERE workspace_id = 'ws-default'
          OR workspace_id NOT IN (SELECT id FROM workspaces)`
    );
  }
  await resetStoreForTests();
}
