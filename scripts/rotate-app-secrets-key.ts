import {
  APP_SETTINGS_KEY_ENV,
  APP_SETTINGS_KEY_OLD_ENV,
  resolveAppSettingsKey,
} from '../lib/forgepilot/app-settings';
import { rotateAppSecrets } from '../lib/forgepilot/app-secrets-rotation';
import { resolveCloudflareCredentials } from '../lib/forgepilot/deploy-credentials';

/**
 * Rotates FORGEPILOT_APP_SECRETS_KEY after the new key is live and the old key
 * is kept as FORGEPILOT_APP_SECRETS_KEY_OLD:
 *
 *   FORGEPILOT_APP_SECRETS_KEY=<new key> \
 *   FORGEPILOT_APP_SECRETS_KEY_OLD=<old key> \
 *   DATABASE_URL=<database> \
 *   bun run app-secrets:rotate
 *
 * It re-encrypts saved app settings and secret keys with the new key, reissues
 * signed app tokens in stored production releases, and re-uploads active
 * production Workers that carry an app token. Active preview Workers are not
 * stored, so publish each preview again before the old key is removed.
 * Pass --skip-worker-upload to change the database only. The script never
 * prints either key.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const resolved = resolveAppSettingsKey(process.env);
  if (resolved.error) {
    console.error(resolved.error);
    return 1;
  }
  if (resolved.oldKeyError) {
    console.error(resolved.oldKeyError);
    return 1;
  }
  if (!resolved.oldKey) {
    console.error(
      `Set ${APP_SETTINGS_KEY_OLD_ENV} to the previous ${APP_SETTINGS_KEY_ENV} value (at least 16 characters and different from the new key), then run this script again.`
    );
    return 1;
  }
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  const localDbPath = (process.env.FORGEPILOT_DB_PATH || '').trim();
  if (!databaseUrl && !localDbPath) {
    console.error(
      'DATABASE_URL is not set. Set DATABASE_URL to the production Postgres database (or FORGEPILOT_DB_PATH for an explicit local SQLite database) before rotating.'
    );
    return 1;
  }
  const skipWorkerUpload = args.includes('--skip-worker-upload');
  let uploadActive:
    | { credentials: { token: string; accountId: string } }
    | null = null;
  if (!skipWorkerUpload) {
    const cloudflare = resolveCloudflareCredentials(process.env);
    if (!cloudflare.configured || !cloudflare.accountId) {
      console.error(
        `Set ${cloudflare.variableName} and CLOUDFLARE_ACCOUNT_ID to update active production Workers, or pass --skip-worker-upload to change the database only.`
      );
      return 1;
    }
    uploadActive = {
      credentials: {
        token: cloudflare.token,
        accountId: cloudflare.accountId,
      },
    };
  }

  console.log('Rotating app settings key.');
  const result = await rotateAppSecrets({
    env: process.env,
    uploadActive,
  });
  const settings = result.settings;
  console.log(
    `Saved values: scanned ${settings.scanned}, re-encrypted ${settings.reencrypted}, already current ${settings.alreadyCurrent}, unreadable ${settings.unreadable.length}.`
  );
  for (const row of settings.unreadable) {
    console.error(
      `Unreadable setting ${row.name} in project ${row.projectId} (workspace ${row.workspaceId}).`
    );
  }
  if (result.releaseTokens) {
    const releases = result.releaseTokens;
    console.log(
      `Stored releases: scanned ${releases.scanned}, reissued tokens ${releases.reissued}, already current ${releases.alreadyCurrent}, skipped ${releases.skipped}, failed ${releases.failed.length}.`
    );
    for (const row of releases.failed) {
      console.error(
        `Release ${row.releaseId} in project ${row.projectId} could not be rewritten: ${row.reason}`
      );
    }
    console.log(
      `Active production Workers: ${releases.activeReleases} carry an app token, uploaded ${releases.uploaded}, failed ${releases.uploadFailures.length}.`
    );
    for (const row of releases.uploadFailures) {
      console.error(
        `Active release ${row.releaseId} on ${row.workerName} was not updated: ${row.reason}`
      );
    }
  }
  if (!result.ok) {
    console.error(
      'Rotation did not finish cleanly. Keep the old key as the fallback and fix the errors above before you run this script again.'
    );
    return 1;
  }
  if (skipWorkerUpload) {
    console.log(
      'Database rotation finished. Active production Workers were not uploaded; re-upload or republish them with the new key before removing the old key. Preview Workers also need a new publish.'
    );
  } else {
    console.log(
      'Rotation finished. Keep the old key as the fallback until every preview Worker has been published again with the new key; then remove the old key.'
    );
  }
  return 0;
}

process.exitCode = await main();
