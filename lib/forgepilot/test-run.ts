import { databaseKind, resetStoreForTests, run } from './db';
import { createInitialProjects } from './engine';
import { BUILD_QUOTA_KEY } from './store';

// The Postgres suite can run twice against the same database, so every run
// needs its own rows instead of colliding with the accounts and builds a
// previous run left behind. The token and start time are fixed per process,
// which keeps an email or id that a test reuses the same within one run.
const runToken = `${Date.now().toString(36)}-${process.pid}`;
const runStartedAt = new Date().toISOString();

export function testEmail(address: string): string {
  const at = address.indexOf('@');
  if (at === -1) return address;
  return `${address.slice(0, at)}+${runToken}${address.slice(at)}`;
}

export function testId(id: string): string {
  return `${id}-${runToken}`;
}

/**
 * Leaves the database the size the seed made it: removes the accounts this
 * run created (by their address token), the workspaces and builds they made,
 * and the builds and audit rows a test added to the seeded workspace.
 */
export async function cleanUpTestRun(): Promise<void> {
  if ((await databaseKind()) === 'postgres') {
    const seeded = createInitialProjects().map((project) => project.id);
    await run('DELETE FROM users WHERE email LIKE ?', [`%+${runToken}@%`]);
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
    await run('DELETE FROM audit_log WHERE created_at >= ?', [runStartedAt]);
  }
  await resetStoreForTests();
}
