/**
 * Project environment variables the unit test runner must not inherit from the
 * shell or project settings. Tests set the values they need themselves, so
 * `bun test` gives the same result with or without project secrets exported.
 */

/** Explicit opt-ins that keep the Postgres test jobs working. */
export const TEST_ENV_OPT_INS = [
  'FORGEPILOT_TEST_DATABASE_URL',
  'FOUNDING_RECORDS_TEST_DATABASE_URL',
] as const;

const TEST_ENV_OPT_IN_SET = new Set<string>(TEST_ENV_OPT_INS);

const PROJECT_ENV_PREFIXES = [
  'ACCOUNT_MAIL_',
  'AGENTMAIL_',
  'ALERT_EMAIL_',
  'CLOUDFLARE_',
  'COMPOSIO_',
  'DMARC_',
  'FORGEPILOT_',
  'OLLAMA_',
  'RESEND_',
  'STRIPE_',
  'SUPABASE_',
  'TURNSTILE_',
] as const;

const PROJECT_ENV_NAMES = new Set([
  'APP_URL',
  'BILLING_WEBHOOK_URL',
  'CF_ACCOUNT_ID',
  'CF_API_TOKEN',
  'DATABASE_URL',
  'ERROR_REPORT_URL',
  'FOUNDING_APPS_CONCURRENCY',
  'GEMINI_API_KEY',
  'GITHUB_ACTIONS_TOKEN',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_OAUTH_CALLBACK_URL',
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'GITHUB_OAUTH_SCOPE',
  'NEXT_PUBLIC_APP_URL',
  'NEXT_PUBLIC_TURNSTILE_SITE_KEY',
]);

/** True when a URL points at a database on this machine. */
export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
}

/** True when a variable belongs to the app or project settings, not the test runtime or a test opt-in. */
export function isProjectEnvName(name: string): boolean {
  if (isTestEnvOptIn(name)) return false;
  if (PROJECT_ENV_NAMES.has(name)) return true;
  return PROJECT_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isTestEnvOptIn(name: string): boolean {
  return TEST_ENV_OPT_IN_SET.has(name);
}

/**
 * Removes project variables from `env` in place and returns the names it
 * removed. The explicit Postgres opt-ins stay. DATABASE_URL stays only when
 * FORGEPILOT_TEST_DATABASE_URL is set and DATABASE_URL points at a loopback
 * server, so a shell that exports a remote database URL cannot reach it.
 */
export function clearProjectEnv(env: Record<string, string | undefined>): string[] {
  const databaseOptIn =
    Boolean(env.FORGEPILOT_TEST_DATABASE_URL) && isLoopbackUrl(env.DATABASE_URL);
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    if (!isProjectEnvName(name)) continue;
    if (name === 'DATABASE_URL' && databaseOptIn) continue;
    delete env[name];
    removed.push(name);
  }
  return removed;
}
