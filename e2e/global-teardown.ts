import fs from 'node:fs';

/** Removes the scratch SQLite files this Playwright run created. */
export default async function globalTeardown() {
  const dbPath = process.env.FORGEPILOT_DB_PATH;
  if (!dbPath) return;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // A leftover temp file must not fail the test run.
    }
  }
}
