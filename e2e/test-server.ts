import os from 'node:os';
import path from 'node:path';

/** Bearer token the browser tests use when they act as the sandbox runner. */
export const E2E_VERIFY_TOKEN = 'e2e-local-verify-token';

/**
 * One scratch SQLite file per Playwright run. The value is stored in the
 * environment so every worker and the web server use the same file, even when
 * Playwright loads the config again inside a worker.
 */
export function resolveTestDbPath(label: string): string {
  const key = `E2E_${label.toUpperCase()}_DB_PATH`;
  const existing = process.env[key]?.trim();
  if (existing) {
    process.env.FORGEPILOT_DB_PATH = existing;
    return existing;
  }
  const dbPath = path.join(
    os.tmpdir(),
    `forgepilot-${label}-${process.pid}-${Date.now()}.db`
  );
  process.env[key] = dbPath;
  process.env.FORGEPILOT_DB_PATH = dbPath;
  return dbPath;
}

/**
 * A fresh port for this run, so a stale local server on the old fixed port can
 * never answer the tests with old code. Parents and workers share the value.
 */
export function resolveTestPort(
  label: string,
  base: number,
  overrideName?: string
): number {
  const key = `E2E_${label.toUpperCase()}_PORT`;
  const raw = process.env[key] ?? (overrideName ? process.env[overrideName] : undefined);
  const port = raw ? Number(raw) : base + (process.pid % 15_000);
  process.env[key] = String(port);
  return port;
}

/**
 * Environment for the Playwright web server. Real services are blanked so a
 * local `.env.local` can never send a test request to GitHub, Composio,
 * Cloudflare, Ollama or a mail service. The runner token is a known test value.
 */
export function testServerEnv(): Record<string, string> {
  return {
    DATABASE_URL: '',
    FORGEPILOT_VERIFY_TOKEN: E2E_VERIFY_TOKEN,
    GITHUB_ACTIONS_TOKEN: '',
    FORGEPILOT_GITHUB_REPO: '',
    FORGEPILOT_GITHUB_REF: '',
    FORGEPILOT_VERIFY_WORKFLOW: '',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    COMPOSIO_API_KEY: '',
    COMPOSIO_AUTH_CONFIG_CLOUDFLARE: '',
    COMPOSIO_PROJECT_ID: '',
    CLOUDFLARE_ACCOUNT_ID: '',
    CLOUDFLARE_API_TOKEN: '',
    OLLAMA_API_KEY: '',
    STRIPE_PUBLISHABLE_KEY: '',
    STRIPE_SECRET_KEY: '',
    SUPABASE_MANAGEMENT_API: '',
    RESEND_API_KEY: '',
    RESEND_WEBHOOK_SECRET: '',
    AGENTMAIL_API_KEY: '',
    AGENTMAIL_WEBHOOK_SECRET: '',
    TURNSTILE_SECRET_KEY: '',
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: '',
    NEXT_TELEMETRY_DISABLED: '1',
  };
}
