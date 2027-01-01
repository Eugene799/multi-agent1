/**
 * Prints a JSON dry-run report for pending stored-data migrations. It never
 * applies a migration or changes stored rows.
 *
 *   bun run migration:report
 *   FORGEPILOT_DB_PATH=/path/to/forgepilot.db bun run migration:report
 *   DATABASE_URL=postgres://... bun run migration:report
 *
 * FORGEPILOT_DB_PATH selects SQLite and takes priority over DATABASE_URL from
 * the environment or a local .env file. Without FORGEPILOT_DB_PATH,
 * DATABASE_URL selects Postgres; if neither is set, the report reads
 * data/forgepilot.db.
 *
 * SQLite files and their sidecars are copied to a private temp folder first,
 * so the report does not create or change files beside the source database.
 * Postgres runs in a READ ONLY transaction that rolls back. Run
 * `bun run backup` before any real upgrade.
 */
import { runStoredDataDryRunReport } from '../lib/forgepilot/stored-data-report';

async function main(): Promise<number> {
  try {
    const report = await runStoredDataDryRunReport({
      databaseUrl: process.env.DATABASE_URL,
      sqlitePath: process.env.FORGEPILOT_DB_PATH,
    });
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

process.exitCode = await main();
