import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from 'pg';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { INITIAL_AGENTS, PLATFORM_CONFIG } from './config';
import {
  BUILD_CREDIT_CHARGES_INDEX_SQL,
  BUILD_CREDIT_CHARGES_TABLE_SQL,
} from './build-credit-schema';
import { LEGACY_WORKSPACE_ID } from './legacy-data-cleanup';
import {
  applyVersionedStoredDataUpgrade,
  STORED_DATA_MIGRATION_VERSION,
} from './stored-data-migrations';

export { LEGACY_WORKSPACE_ID };
const DEFAULT_RETENTION_DAYS = 90;
/** One version covers both schema migrations and stored-data repairs. */
export const SCHEMA_VERSION = STORED_DATA_MIGRATION_VERSION;

export interface Db {
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
}

export type SqliteDatabase = {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};

const globalForDb = globalThis as unknown as {
  __forgepilotSqlite?: SqliteDatabase | null;
  __forgepilotSqlitePath?: string;
  __forgepilotPgReady?: boolean;
  __forgepilotReady?: Promise<void> | null;
  __forgepilotInitializing?: boolean;
  // Set by non-request handlers (such as Email Workers), where the usual
  // request-scoped Cloudflare env is not available.
  __forgepilotDatabaseUrl?: string;
};

declare global {
  interface CloudflareEnv {
    DATABASE_URL?: string;
  }
}

export class DatabaseNotConfiguredError extends Error {
  readonly code = 'database_not_configured';

  constructor(message: string) {
    super(message);
    this.name = 'DatabaseNotConfiguredError';
  }
}

export function isDatabaseNotConfigured(error: unknown): boolean {
  return (
    error instanceof DatabaseNotConfiguredError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'database_not_configured')
  );
}

export function isCloudflareWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

/**
 * workerd does not always report the Cloudflare-Workers user agent in every
 * isolate, so also look for its WebSocketPair global. Node and Bun define
 * neither, which keeps the file-backed SQLite fallback working locally.
 */
export function isWorkersRuntime(): boolean {
  return (
    isCloudflareWorkers() ||
    typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined'
  );
}

export const DATABASE_NOT_CONFIGURED_MESSAGE =
  'Account services are not configured: add DATABASE_URL as a Cloudflare Worker secret, then retry.';

export async function getDatabaseUrl(): Promise<string | undefined> {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (globalForDb.__forgepilotDatabaseUrl) return globalForDb.__forgepilotDatabaseUrl;
  try {
    const context = await getCloudflareContext({ async: true });
    return context.env.DATABASE_URL;
  } catch {
    return undefined;
  }
}

/** Gives a handler without an HTTP request (for example an Email Worker) the
 * database binding from its env object. */
export function setRuntimeDatabaseUrl(url: string | undefined): void {
  globalForDb.__forgepilotDatabaseUrl = url?.trim() || undefined;
}

export async function isPostgres(): Promise<boolean> {
  return Boolean(await getDatabaseUrl());
}

export async function databaseKind(): Promise<
  'postgres' | 'sqlite' | 'unconfigured'
> {
  if (await isPostgres()) return 'postgres';
  // A Worker has no file-backed SQLite store; saying "sqlite" would imply a
  // working local database that it cannot open.
  return isWorkersRuntime() ? 'unconfigured' : 'sqlite';
}

interface SqliteMigration {
  version: number;
  sql: string;
  /** Columns added only when absent, so a replayed migration stays safe. */
  addColumns?: Array<{ table: string; column: string; definition: string }>;
}

const SQLITE_MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        profile TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS projects_status_idx ON projects (status);
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memberships (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
        PRIMARY KEY (workspace_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_workspace_idx ON audit_log (workspace_id, id);

      INSERT OR IGNORE INTO workspaces (id, name, created_at)
        VALUES ('${LEGACY_WORKSPACE_ID}', 'Default workspace', datetime('now'));

      ALTER TABLE projects ADD COLUMN workspace_id TEXT;
      UPDATE projects SET workspace_id = '${LEGACY_WORKSPACE_ID}' WHERE workspace_id IS NULL;

      CREATE TABLE IF NOT EXISTS agents_scoped (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      INSERT OR IGNORE INTO agents_scoped (workspace_id, id, data)
        SELECT '${LEGACY_WORKSPACE_ID}', id, data FROM agents;
      DROP TABLE agents;
      ALTER TABLE agents_scoped RENAME TO agents;

      CREATE TABLE IF NOT EXISTS settings_scoped (
        workspace_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (workspace_id, key)
      );
      INSERT OR IGNORE INTO settings_scoped (workspace_id, key, value)
        SELECT '${LEGACY_WORKSPACE_ID}', key, value FROM settings;
      DROP TABLE settings;
      ALTER TABLE settings_scoped RENAME TO settings;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE projects ADD COLUMN deleted_at TEXT;
    `,
  },
  {
    // One row per outside check. A later save can rewrite a build's note, and
    // this row is what a rebuilt note is copied from.
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS preview_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        deployment_id TEXT NOT NULL,
        url TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        verified INTEGER NOT NULL,
        reason TEXT NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS preview_checks_publish_idx
        ON preview_checks (workspace_id, project_id, deployment_id, id);
    `,
  },
  {
    // A check only needs what a rebuild copies back: the verdict, the verify
    // time and the note. The url and the reason were never read, and the note
    // already carries the reason, so both columns go.
    version: 5,
    sql: `
      CREATE TABLE preview_checks_kept (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        deployment_id TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        verified INTEGER NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO preview_checks_kept
        (id, workspace_id, project_id, deployment_id, checked_at, verified, note, created_at)
        SELECT id, workspace_id, project_id, deployment_id, checked_at, verified, note, created_at
        FROM preview_checks;
      DROP TABLE preview_checks;
      ALTER TABLE preview_checks_kept RENAME TO preview_checks;
      CREATE INDEX IF NOT EXISTS preview_checks_publish_idx
        ON preview_checks (workspace_id, project_id, deployment_id, id);
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS checkpoint_snapshots (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        checkpoint_version INTEGER NOT NULL,
        saved_at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (workspace_id, project_id, checkpoint_version)
      );
      CREATE INDEX IF NOT EXISTS checkpoint_snapshots_project_idx
        ON checkpoint_snapshots (workspace_id, project_id, checkpoint_version DESC);
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE IF NOT EXISTS github_connections (
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        github_user_id TEXT NOT NULL,
        github_login TEXT NOT NULL,
        token_encrypted TEXT NOT NULL,
        refresh_encrypted TEXT,
        token_expires_at TEXT,
        scopes TEXT NOT NULL DEFAULT '',
        connected_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS github_repo_links (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        html_url TEXT NOT NULL,
        private INTEGER NOT NULL DEFAULT 0,
        linked_by TEXT NOT NULL,
        linked_at TEXT NOT NULL,
        branch_name TEXT,
        last_commit_sha TEXT,
        last_commit_url TEXT,
        last_pr_url TEXT,
        last_pr_number INTEGER,
        last_pushed_at TEXT,
        pushed_paths TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (workspace_id, project_id)
      );
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx
        ON password_reset_tokens (user_id);
      CREATE INDEX IF NOT EXISTS password_reset_tokens_expires_idx
        ON password_reset_tokens (expires_at);
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE users ADD COLUMN email_verified_at TEXT;
      UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL;
      CREATE TABLE IF NOT EXISTS email_verification_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS email_verification_tokens_user_idx
        ON email_verification_tokens (user_id);
      CREATE INDEX IF NOT EXISTS email_verification_tokens_expires_idx
        ON email_verification_tokens (expires_at);
    `,
  },
  {
    version: 10,
    sql: `
      CREATE TABLE IF NOT EXISTS account_email_limits (
        key TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        window_count INTEGER NOT NULL,
        last_request_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS account_email_limits_last_idx
        ON account_email_limits (last_request_at);
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE IF NOT EXISTS email_delivery_events (
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        email_id TEXT,
        recipient TEXT NOT NULL,
        resend_created_at TEXT,
        received_at TEXT NOT NULL,
        bounce_type TEXT,
        bounce_subtype TEXT,
        bounce_message TEXT,
        payload TEXT NOT NULL,
        PRIMARY KEY (event_id, recipient)
      );
      CREATE INDEX IF NOT EXISTS email_delivery_events_recipient_idx
        ON email_delivery_events (recipient);
      CREATE INDEX IF NOT EXISTS email_delivery_events_email_idx
        ON email_delivery_events (email_id);
      CREATE TABLE IF NOT EXISTS email_suppressions (
        email TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        email_id TEXT,
        event_id TEXT,
        detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS email_suppressions_created_idx
        ON email_suppressions (created_at);
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE IF NOT EXISTS dmarc_reports (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        org_name TEXT NOT NULL,
        org_email TEXT,
        domain TEXT NOT NULL,
        date_begin INTEGER NOT NULL,
        date_end INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        source TEXT NOT NULL,
        subject TEXT,
        from_address TEXT,
        message_id TEXT,
        raw_sha256 TEXT NOT NULL UNIQUE,
        total_count INTEGER NOT NULL,
        pass_count INTEGER NOT NULL,
        fail_count INTEGER NOT NULL,
        policy_p TEXT,
        policy_sp TEXT,
        records_json TEXT NOT NULL,
        raw_xml TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dmarc_reports_date_end_idx
        ON dmarc_reports (date_end DESC);
      CREATE INDEX IF NOT EXISTS dmarc_reports_received_idx
        ON dmarc_reports (received_at DESC);
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_billing (
        workspace_id TEXT PRIMARY KEY,
        plan TEXT NOT NULL DEFAULT 'free',
        status TEXT NOT NULL DEFAULT 'inactive',
        stripe_customer_id TEXT,
        stripe_subscription_id TEXT,
        stripe_price_id TEXT,
        current_period_end TEXT,
        cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workspace_billing_customer_idx
        ON workspace_billing (stripe_customer_id);
      CREATE INDEX IF NOT EXISTS workspace_billing_subscription_idx
        ON workspace_billing (stripe_subscription_id);
      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        processed_at TEXT NOT NULL
      );
    `,
  },
  {
    // Stripe event time of the newest applied billing change. Late or
    // out-of-order deliveries older than this cannot change the plan state.
    version: 14,
    sql: `
      ALTER TABLE workspace_billing ADD COLUMN last_event_created INTEGER;
    `,
  },
  {
    // Accounts: active workspace for people who belong to more than one,
    // two-step sign-in with single-use recovery codes, and team invites.
    version: 15,
    sql: `
      ALTER TABLE users ADD COLUMN active_workspace_id TEXT;
      ALTER TABLE users ADD COLUMN two_factor_secret TEXT;
      ALTER TABLE users ADD COLUMN two_factor_pending_secret TEXT;
      ALTER TABLE users ADD COLUMN two_factor_enabled_at TEXT;
      ALTER TABLE users ADD COLUMN two_factor_last_used_step INTEGER;
      CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS two_factor_recovery_codes_user_idx
        ON two_factor_recovery_codes (user_id);
      CREATE TABLE IF NOT EXISTS two_factor_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS two_factor_challenges_user_idx
        ON two_factor_challenges (user_id);
      CREATE INDEX IF NOT EXISTS two_factor_challenges_expires_idx
        ON two_factor_challenges (expires_at);
      CREATE TABLE IF NOT EXISTS team_invites (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
        token_hash TEXT NOT NULL UNIQUE,
        invited_by TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS team_invites_workspace_idx
        ON team_invites (workspace_id);
      CREATE INDEX IF NOT EXISTS team_invites_email_idx
        ON team_invites (email);
      CREATE INDEX IF NOT EXISTS team_invites_expires_idx
        ON team_invites (expires_at);
    `,
  },
  {
    // Stripe mode that stored each subscription: 1 for live, 0 for test. A
    // test-card plan never becomes active on a live key, and older rows with
    // no mode stay off the live site.
    version: 16,
    sql: `
      ALTER TABLE workspace_billing ADD COLUMN stripe_livemode INTEGER;
    `,
  },
  {
    // Build credits: a monthly plan allowance plus credit packs bought one at
    // a time. Rows are kept per Stripe mode, so test-card credits never become
    // spendable on a live key.
    version: 17,
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_credits (
        workspace_id TEXT NOT NULL,
        stripe_livemode INTEGER NOT NULL,
        plan_credits INTEGER NOT NULL DEFAULT 0,
        pack_credits INTEGER NOT NULL DEFAULT 0,
        period_end TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, stripe_livemode)
      );
      CREATE TABLE IF NOT EXISTS credit_purchases (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        credits INTEGER NOT NULL,
        stripe_livemode INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS credit_purchases_workspace_idx
        ON credit_purchases (workspace_id);
      -- Give paid workspaces that already exist their current monthly
      -- allowance once, so nobody starts this version with zero credits.
      INSERT INTO workspace_credits
        (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
      SELECT workspace_id, stripe_livemode,
        CASE plan
          WHEN 'basic' THEN 5
          WHEN 'plus' THEN 15
          WHEN 'starter' THEN 29
          WHEN 'pro' THEN 99
          ELSE 0
        END,
        0, current_period_end, updated_at
      FROM workspace_billing
      WHERE stripe_livemode IS NOT NULL
        AND plan IN ('basic', 'plus', 'starter', 'pro')
        AND status IN ('active', 'trialing', 'past_due');
    `,
  },
  {
    // Refund and dispute tracking for credit packs: the Stripe PaymentIntent
    // links a refunded or disputed charge to its purchase, refunded and
    // disputed amounts size the revoked credits, and revoked_credits records
    // how many credits were actually taken from the balance.
    version: 18,
    sql: `
      ALTER TABLE credit_purchases ADD COLUMN payment_intent_id TEXT;
      ALTER TABLE credit_purchases ADD COLUMN amount_paid_cents INTEGER;
      ALTER TABLE credit_purchases ADD COLUMN refunded_amount INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE credit_purchases ADD COLUMN revoked_credits INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS credit_purchases_payment_intent_idx
        ON credit_purchases (payment_intent_id, stripe_livemode);
      CREATE TABLE IF NOT EXISTS credit_pack_disputes (
        dispute_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        held INTEGER NOT NULL DEFAULT 1,
        closed INTEGER NOT NULL DEFAULT 0,
        last_event_created INTEGER,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS credit_pack_disputes_session_idx
        ON credit_pack_disputes (session_id);
    `,
  },
  {
    // Each paid plan now gives one build credit for each dollar of its monthly
    // price. Replace the old monthly allowance for active paid workspaces once
    // so the stored balance matches the plan catalog right away. Pack credits
    // are left alone.
    version: 19,
    sql: `
      UPDATE workspace_credits
      SET plan_credits = (
        SELECT CASE wb.plan
          WHEN 'basic' THEN 5
          WHEN 'plus' THEN 15
          WHEN 'starter' THEN 29
          WHEN 'pro' THEN 99
          ELSE 0
        END
        FROM workspace_billing wb
        WHERE wb.workspace_id = workspace_credits.workspace_id
          AND wb.stripe_livemode = workspace_credits.stripe_livemode
      )
      WHERE EXISTS (
        SELECT 1 FROM workspace_billing wb
        WHERE wb.workspace_id = workspace_credits.workspace_id
          AND wb.stripe_livemode = workspace_credits.stripe_livemode
          AND wb.plan IN ('basic', 'plus', 'starter', 'pro')
          AND wb.status IN ('active', 'trialing', 'past_due')
      );
    `,
  },
  {
    // Fixed-window counters for password and two-step sign-in attempts, keyed
    // by hashes of the address, account id and client IP.
    version: 20,
    sql: `
      CREATE TABLE IF NOT EXISTS login_rate_limits (
        key TEXT PRIMARY KEY,
        window_started_at INTEGER NOT NULL,
        window_count INTEGER NOT NULL,
        last_request_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS login_rate_limits_last_idx
        ON login_rate_limits (last_request_at);
    `,
  },
  {
    // The unverified-account cleanup reads the oldest unverified accounts by
    // creation time. A partial index keeps that read small.
    version: 21,
    sql: `
      CREATE INDEX IF NOT EXISTS users_unverified_created_idx
        ON users (created_at) WHERE email_verified_at IS NULL;
    `,
  },
  {
    // Client review links freeze one shared checkpoint so a reviewer always
    // sees the build that was sent. Only the token hash is stored. Comments
    // belong to one link and go when the link is deleted.
    version: 22,
    sql: `
      CREATE TABLE IF NOT EXISTS project_review_links (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        checkpoint_version INTEGER NOT NULL,
        build_key TEXT NOT NULL,
        snapshot_data TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        approved_at TEXT,
        approved_by_name TEXT,
        approval_note TEXT
      );
      CREATE INDEX IF NOT EXISTS project_review_links_project_idx
        ON project_review_links (workspace_id, project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS project_review_links_approval_idx
        ON project_review_links (workspace_id, project_id, build_key);
      CREATE TABLE IF NOT EXISTS project_review_comments (
        id TEXT PRIMARY KEY,
        link_id TEXT NOT NULL REFERENCES project_review_links(id) ON DELETE CASCADE,
        author_name TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS project_review_comments_link_idx
        ON project_review_comments (link_id, created_at ASC, id ASC);
    `,
  },
  {
    // A custom web address keeps its Cloudflare zone and Worker domain ids so
    // status checks and disconnects reach the same resources later. A hostname
    // can belong to only one app across the whole platform.
    version: 23,
    sql: `
      CREATE TABLE IF NOT EXISTS project_domains (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        hostname TEXT NOT NULL UNIQUE,
        zone_id TEXT NOT NULL,
        zone_name TEXT NOT NULL,
        zone_status TEXT NOT NULL DEFAULT 'pending',
        name_servers TEXT NOT NULL DEFAULT '[]',
        worker_name TEXT NOT NULL,
        cloudflare_domain_id TEXT,
        certificate_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending_dns',
        https_status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_checked_at TEXT,
        verified_at TEXT
      );
      CREATE INDEX IF NOT EXISTS project_domains_project_idx
        ON project_domains (workspace_id, project_id, created_at ASC);
    `,
  },
  {
    // A zone added by this feature belongs to the workspace that added it, so
    // another workspace cannot attach its own app to a subdomain of that zone.
    // Zones in the Cloudflare account without this record stay reserved.
    version: 24,
    sql: `
      CREATE TABLE IF NOT EXISTS domain_zones (
        zone_id TEXT PRIMARY KEY,
        zone_name TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL,
        zone_status TEXT NOT NULL DEFAULT 'pending',
        name_servers TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS domain_zones_workspace_idx
        ON domain_zones (workspace_id);
    `,
  },
  {
    // Each release keeps the exact Worker module uploaded to production, so a
    // rollback can restore an earlier approved build without rebuilding it.
    // One row is active at a time; custom web addresses stay on the stable
    // production Worker and follow the active row.
    version: 25,
    sql: `
      CREATE TABLE IF NOT EXISTS project_releases (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        checkpoint_version INTEGER NOT NULL,
        build_key TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        worker_url TEXT NOT NULL,
        worker_module TEXT NOT NULL,
        worker_metadata TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        is_active INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        superseded_at TEXT,
        notes TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS project_releases_project_idx
        ON project_releases (workspace_id, project_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS project_releases_active_idx
        ON project_releases (workspace_id, project_id, is_active);
    `,
  },
  {
    // CNAME custom web addresses keep the user's DNS: Cloudflare for SaaS holds
    // the custom hostname on the platform SaaS zone, and a Worker route sends
    // that hostname to the app. Name-server rows keep the existing zone fields.
    version: 26,
    sql: '',
    addColumns: [
      {
        table: 'project_domains',
        column: 'connection_mode',
        definition: "TEXT NOT NULL DEFAULT 'nameservers'",
      },
      { table: 'project_domains', column: 'custom_hostname_id', definition: 'TEXT' },
      { table: 'project_domains', column: 'saas_zone_id', definition: 'TEXT' },
      { table: 'project_domains', column: 'saas_route_id', definition: 'TEXT' },
      { table: 'project_domains', column: 'cname_target', definition: 'TEXT' },
    ],
  },
  {
    // Live checks for published custom web addresses. Each active address
    // keeps its last DNS, HTTPS and uptime result; health_alerted lists the
    // broken checks already mailed so one break sends one alert.
    version: 27,
    sql: '',
    addColumns: [
      { table: 'project_domains', column: 'health_status', definition: 'TEXT' },
      { table: 'project_domains', column: 'health_dns', definition: 'TEXT' },
      { table: 'project_domains', column: 'health_https', definition: 'TEXT' },
      { table: 'project_domains', column: 'health_uptime', definition: 'TEXT' },
      { table: 'project_domains', column: 'health_detail', definition: 'TEXT' },
      { table: 'project_domains', column: 'health_checked_at', definition: 'TEXT' },
      {
        table: 'project_domains',
        column: 'health_alerted',
        definition: "TEXT NOT NULL DEFAULT '[]'",
      },
    ],
  },
  {
    // Per-app settings and secret keys for generated apps. Values are
    // encrypted with AES-256-GCM before storage; published API routes load
    // them through the platform route and browser assets never include them.
    version: 28,
    sql: `
      CREATE TABLE IF NOT EXISTS project_app_settings (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'setting',
        value_encrypted TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, project_id, name)
      );
      CREATE INDEX IF NOT EXISTS project_app_settings_runtime_idx
        ON project_app_settings (project_id, name);
    `,
  },
  {
    // One row for each spent Composio action approval. The nonce primary key
    // makes a repeated or parallel execute fail the insert, so one approval
    // can never run its action twice.
    version: 29,
    sql: `
      CREATE TABLE IF NOT EXISTS composio_approval_uses (
        nonce TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS composio_approval_uses_expires_idx
        ON composio_approval_uses (expires_at);
    `,
  },
  {
    // The first 100 subscribers claim one different app each. A building row
    // holds its slot and app while the build runs; ready rows point at the
    // saved project.
    version: 30,
    sql: `
      CREATE TABLE IF NOT EXISTS founding_claims (
        slot INTEGER PRIMARY KEY CHECK (slot BETWEEN 1 AND 100),
        app_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        project_id TEXT,
        claimed_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS founding_claims_workspace_idx
        ON founding_claims (workspace_id);
    `,
  },
];

const POSTGRES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    profile TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS projects_status_idx ON projects (status);
  CREATE INDEX IF NOT EXISTS projects_workspace_idx ON projects (workspace_id);
  -- Deleted builds keep their row as a deletion stamp, so a stale save of the
  -- same id cannot bring them back.
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS deleted_at TEXT;
  CREATE TABLE IF NOT EXISTS agents (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE TABLE IF NOT EXISTS settings (
    workspace_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (workspace_id, key)
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    email_verified_at TEXT
  );
  ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TEXT;
  CREATE INDEX IF NOT EXISTS users_unverified_created_idx
    ON users (created_at) WHERE email_verified_at IS NULL;
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx
    ON password_reset_tokens (user_id);
  CREATE INDEX IF NOT EXISTS password_reset_tokens_expires_idx
    ON password_reset_tokens (expires_at);
  CREATE TABLE IF NOT EXISTS email_verification_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS email_verification_tokens_user_idx
    ON email_verification_tokens (user_id);
  CREATE INDEX IF NOT EXISTS email_verification_tokens_expires_idx
    ON email_verification_tokens (expires_at);
  CREATE TABLE IF NOT EXISTS account_email_limits (
    key TEXT PRIMARY KEY,
    window_started_at BIGINT NOT NULL,
    window_count INTEGER NOT NULL,
    last_request_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS account_email_limits_last_idx
    ON account_email_limits (last_request_at);
  CREATE TABLE IF NOT EXISTS login_rate_limits (
    key TEXT PRIMARY KEY,
    window_started_at BIGINT NOT NULL,
    window_count INTEGER NOT NULL,
    last_request_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS login_rate_limits_last_idx
    ON login_rate_limits (last_request_at);
  CREATE TABLE IF NOT EXISTS email_delivery_events (
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    email_id TEXT,
    recipient TEXT NOT NULL,
    resend_created_at TEXT,
    received_at TEXT NOT NULL,
    bounce_type TEXT,
    bounce_subtype TEXT,
    bounce_message TEXT,
    payload TEXT NOT NULL,
    PRIMARY KEY (event_id, recipient)
  );
  CREATE INDEX IF NOT EXISTS email_delivery_events_recipient_idx
    ON email_delivery_events (recipient);
  CREATE INDEX IF NOT EXISTS email_delivery_events_email_idx
    ON email_delivery_events (email_id);
  CREATE TABLE IF NOT EXISTS email_suppressions (
    email TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    email_id TEXT,
    event_id TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS email_suppressions_created_idx
    ON email_suppressions (created_at);
  CREATE TABLE IF NOT EXISTS dmarc_reports (
    id TEXT PRIMARY KEY,
    report_id TEXT NOT NULL,
    org_name TEXT NOT NULL,
    org_email TEXT,
    domain TEXT NOT NULL,
    date_begin BIGINT NOT NULL,
    date_end BIGINT NOT NULL,
    received_at TEXT NOT NULL,
    source TEXT NOT NULL,
    subject TEXT,
    from_address TEXT,
    message_id TEXT,
    raw_sha256 TEXT NOT NULL UNIQUE,
    total_count INTEGER NOT NULL,
    pass_count INTEGER NOT NULL,
    fail_count INTEGER NOT NULL,
    policy_p TEXT,
    policy_sp TEXT,
    records_json TEXT NOT NULL,
    raw_xml TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dmarc_reports_date_end_idx
    ON dmarc_reports (date_end DESC);
  CREATE INDEX IF NOT EXISTS dmarc_reports_received_idx
    ON dmarc_reports (received_at DESC);
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_workspace_idx ON audit_log (workspace_id, id);
  CREATE TABLE IF NOT EXISTS preview_checks (
    id BIGSERIAL PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    deployment_id TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    verified INTEGER NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS preview_checks_publish_idx
    ON preview_checks (workspace_id, project_id, deployment_id, id);
  CREATE TABLE IF NOT EXISTS checkpoint_snapshots (
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    checkpoint_version INTEGER NOT NULL,
    saved_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, project_id, checkpoint_version)
  );
  CREATE INDEX IF NOT EXISTS checkpoint_snapshots_project_idx
    ON checkpoint_snapshots (workspace_id, project_id, checkpoint_version DESC);
  CREATE TABLE IF NOT EXISTS project_review_links (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    checkpoint_version INTEGER NOT NULL,
    build_key TEXT NOT NULL,
    snapshot_data TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    approved_at TEXT,
    approved_by_name TEXT,
    approval_note TEXT
  );
  CREATE INDEX IF NOT EXISTS project_review_links_project_idx
    ON project_review_links (workspace_id, project_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS project_review_links_approval_idx
    ON project_review_links (workspace_id, project_id, build_key);
  CREATE TABLE IF NOT EXISTS project_review_comments (
    id TEXT PRIMARY KEY,
    link_id TEXT NOT NULL REFERENCES project_review_links(id) ON DELETE CASCADE,
    author_name TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS project_review_comments_link_idx
    ON project_review_comments (link_id, created_at ASC, id ASC);
  CREATE TABLE IF NOT EXISTS project_domains (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    hostname TEXT NOT NULL UNIQUE,
    zone_id TEXT NOT NULL,
    zone_name TEXT NOT NULL,
    zone_status TEXT NOT NULL DEFAULT 'pending',
    name_servers TEXT NOT NULL DEFAULT '[]',
    worker_name TEXT NOT NULL,
    cloudflare_domain_id TEXT,
    certificate_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending_dns',
    https_status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_checked_at TEXT,
    verified_at TEXT,
    connection_mode TEXT NOT NULL DEFAULT 'nameservers',
    custom_hostname_id TEXT,
    saas_zone_id TEXT,
    saas_route_id TEXT,
    cname_target TEXT,
    health_status TEXT,
    health_dns TEXT,
    health_https TEXT,
    health_uptime TEXT,
    health_detail TEXT,
    health_checked_at TEXT,
    health_alerted TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS project_domains_project_idx
    ON project_domains (workspace_id, project_id, created_at ASC);
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS connection_mode TEXT NOT NULL DEFAULT 'nameservers';
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS custom_hostname_id TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS saas_zone_id TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS saas_route_id TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS cname_target TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_status TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_dns TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_https TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_uptime TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_detail TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_checked_at TEXT;
  ALTER TABLE project_domains ADD COLUMN IF NOT EXISTS health_alerted TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE IF NOT EXISTS domain_zones (
    zone_id TEXT PRIMARY KEY,
    zone_name TEXT NOT NULL UNIQUE,
    workspace_id TEXT NOT NULL,
    zone_status TEXT NOT NULL DEFAULT 'pending',
    name_servers TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS domain_zones_workspace_idx
    ON domain_zones (workspace_id);
  CREATE TABLE IF NOT EXISTS project_releases (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    checkpoint_version INTEGER NOT NULL,
    build_key TEXT NOT NULL,
    worker_name TEXT NOT NULL,
    worker_url TEXT NOT NULL,
    worker_module TEXT NOT NULL,
    worker_metadata TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    is_active INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    activated_at TEXT NOT NULL,
    superseded_at TEXT,
    notes TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS project_releases_project_idx
    ON project_releases (workspace_id, project_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS project_releases_active_idx
    ON project_releases (workspace_id, project_id, is_active);
  CREATE TABLE IF NOT EXISTS project_app_settings (
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'setting',
    value_encrypted TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, project_id, name)
  );
  CREATE INDEX IF NOT EXISTS project_app_settings_runtime_idx
    ON project_app_settings (project_id, name);
  CREATE TABLE IF NOT EXISTS github_connections (
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    github_user_id TEXT NOT NULL,
    github_login TEXT NOT NULL,
    token_encrypted TEXT NOT NULL,
    refresh_encrypted TEXT,
    token_expires_at TEXT,
    scopes TEXT NOT NULL DEFAULT '',
    connected_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS github_repo_links (
    workspace_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    html_url TEXT NOT NULL,
    private INTEGER NOT NULL DEFAULT 0,
    linked_by TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    branch_name TEXT,
    last_commit_sha TEXT,
    last_commit_url TEXT,
    last_pr_url TEXT,
    last_pr_number INTEGER,
    last_pushed_at TEXT,
    pushed_paths TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (workspace_id, project_id)
  );
  CREATE TABLE IF NOT EXISTS workspace_billing (
    workspace_id TEXT PRIMARY KEY,
    plan TEXT NOT NULL DEFAULT 'free',
    status TEXT NOT NULL DEFAULT 'inactive',
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    stripe_price_id TEXT,
    current_period_end TEXT,
    cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    last_event_created BIGINT,
    stripe_livemode INTEGER
  );
  -- Tables created before event ordering was tracked get the column here.
  ALTER TABLE workspace_billing ADD COLUMN IF NOT EXISTS last_event_created BIGINT;
  -- Tables created before Stripe mode was tracked get the column here.
  ALTER TABLE workspace_billing ADD COLUMN IF NOT EXISTS stripe_livemode INTEGER;
  CREATE INDEX IF NOT EXISTS workspace_billing_customer_idx
    ON workspace_billing (stripe_customer_id);
  CREATE INDEX IF NOT EXISTS workspace_billing_subscription_idx
    ON workspace_billing (stripe_subscription_id);
  CREATE TABLE IF NOT EXISTS billing_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    processed_at TEXT NOT NULL
  );
  ${BUILD_CREDIT_CHARGES_TABLE_SQL};
  ${BUILD_CREDIT_CHARGES_INDEX_SQL};
  CREATE TABLE IF NOT EXISTS workspace_credits (
    workspace_id TEXT NOT NULL,
    stripe_livemode INTEGER NOT NULL,
    plan_credits INTEGER NOT NULL DEFAULT 0,
    pack_credits INTEGER NOT NULL DEFAULT 0,
    period_end TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, stripe_livemode)
  );
  CREATE TABLE IF NOT EXISTS credit_purchases (
    session_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    pack_id TEXT NOT NULL,
    credits INTEGER NOT NULL,
    stripe_livemode INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    payment_intent_id TEXT,
    amount_paid_cents INTEGER,
    refunded_amount INTEGER NOT NULL DEFAULT 0,
    revoked_credits INTEGER NOT NULL DEFAULT 0
  );
  -- Tables created before refund tracking get the columns and index here.
  ALTER TABLE credit_purchases ADD COLUMN IF NOT EXISTS payment_intent_id TEXT;
  ALTER TABLE credit_purchases ADD COLUMN IF NOT EXISTS amount_paid_cents INTEGER;
  ALTER TABLE credit_purchases ADD COLUMN IF NOT EXISTS refunded_amount INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE credit_purchases ADD COLUMN IF NOT EXISTS revoked_credits INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS credit_purchases_workspace_idx
    ON credit_purchases (workspace_id);
  CREATE INDEX IF NOT EXISTS credit_purchases_payment_intent_idx
    ON credit_purchases (payment_intent_id, stripe_livemode);
  CREATE TABLE IF NOT EXISTS credit_pack_disputes (
    dispute_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    held INTEGER NOT NULL DEFAULT 1,
    closed INTEGER NOT NULL DEFAULT 0,
    last_event_created INTEGER,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS credit_pack_disputes_session_idx
    ON credit_pack_disputes (session_id);
  -- Give paid workspaces that already exist their current monthly allowance
  -- once, so nobody starts this version with zero credits. A row that exists
  -- (including one with spent credits) is left alone.
  INSERT INTO workspace_credits
    (workspace_id, stripe_livemode, plan_credits, pack_credits, period_end, updated_at)
  SELECT workspace_id, stripe_livemode,
    CASE plan
      WHEN 'basic' THEN 5
      WHEN 'plus' THEN 15
      WHEN 'starter' THEN 29
      WHEN 'pro' THEN 99
      ELSE 0
    END,
    0, current_period_end, updated_at
  FROM workspace_billing
  WHERE stripe_livemode IS NOT NULL
    AND plan IN ('basic', 'plus', 'starter', 'pro')
    AND status IN ('active', 'trialing', 'past_due')
  ON CONFLICT (workspace_id, stripe_livemode) DO NOTHING;
  -- An older table carried a url and a reason that nothing read.
  ALTER TABLE preview_checks DROP COLUMN IF EXISTS url;
  ALTER TABLE preview_checks DROP COLUMN IF EXISTS reason;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS active_workspace_id TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_secret TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_pending_secret TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_enabled_at TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_last_used_step BIGINT;
  CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS two_factor_recovery_codes_user_idx
    ON two_factor_recovery_codes (user_id);
  CREATE TABLE IF NOT EXISTS two_factor_challenges (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS two_factor_challenges_user_idx
    ON two_factor_challenges (user_id);
  CREATE INDEX IF NOT EXISTS two_factor_challenges_expires_idx
    ON two_factor_challenges (expires_at);
  CREATE TABLE IF NOT EXISTS composio_approval_uses (
    nonce TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS composio_approval_uses_expires_idx
    ON composio_approval_uses (expires_at);
  CREATE TABLE IF NOT EXISTS team_invites (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
    token_hash TEXT NOT NULL UNIQUE,
    invited_by TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_invites_workspace_idx
    ON team_invites (workspace_id);
  CREATE INDEX IF NOT EXISTS team_invites_email_idx
    ON team_invites (email);
  CREATE INDEX IF NOT EXISTS team_invites_expires_idx
    ON team_invites (expires_at);
  CREATE TABLE IF NOT EXISTS founding_claims (
    slot INTEGER PRIMARY KEY CHECK (slot BETWEEN 1 AND 100),
    app_id TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL UNIQUE,
    workspace_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    project_id TEXT,
    claimed_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS founding_claims_workspace_idx
    ON founding_claims (workspace_id);
`;

function resolveDatabasePath(): string {
  const configured = process.env.FORGEPILOT_DB_PATH;
  if (configured) return configured;

  const preferredDir = path.join(process.cwd(), 'data');
  try {
    fs.mkdirSync(preferredDir, { recursive: true });
    return path.join(preferredDir, 'forgepilot.db');
  } catch {
    const fallbackDir = path.join(os.tmpdir(), 'forgepilot');
    fs.mkdirSync(fallbackDir, { recursive: true });
    return path.join(fallbackDir, 'forgepilot.db');
  }
}

/**
 * True when the file-backed store resolves under the OS temp directory, which is
 * what the E2E script treats as a scratch database. A path inside the project
 * (for example data/forgepilot.db) is a dev store, and the cloud Postgres store
 * is never scratch.
 */
export function sqliteStoreIsScratch(): boolean {
  const resolved = path.resolve(resolveDatabasePath());
  const tempRoot = path.resolve(os.tmpdir());
  const relative = path.relative(tempRoot, resolved);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function toPostgresSql(sql: string, params: unknown[]): string {
  let index = 0;
  void params;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function sqliteAll<T>(db: SqliteDatabase, sql: string, params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as T[];
}

function sqliteRun(db: SqliteDatabase, sql: string, params: unknown[]) {
  db.prepare(sql).run(...(params as never[]));
}

function sqliteHasColumn(
  db: SqliteDatabase,
  table: string,
  column: string
): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table});`).all() as Array<{
    name?: string;
  }>;
  return columns.some((item) => item.name === column);
}

function migrateSqlite(db: SqliteDatabase) {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  const row = db.prepare('PRAGMA user_version;').get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);

  for (const migration of SQLITE_MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec('BEGIN;');
    try {
      db.exec(migration.sql);
      for (const column of migration.addColumns ?? []) {
        if (sqliteHasColumn(db, column.table, column.column)) continue;
        db.exec(
          `ALTER TABLE ${column.table} ADD COLUMN ${column.column} ${column.definition};`
        );
      }
      db.exec(`PRAGMA user_version = ${migration.version};`);
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  }
}

async function seedIfEmpty(tx: Db) {
  const seeded = await tx.all<{ value: string }>("SELECT value FROM meta WHERE key = 'seeded'");
  if (seeded.length > 0) return;

  const now = new Date().toISOString();
  // Only the workspace defaults are seeded. Demo projects are not inserted into
  // real workspaces; a one-time cleanup removes old seeded rows and old
  // preview.forgepilot.internal deployment records.
  await tx.run(
    `INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    [LEGACY_WORKSPACE_ID, 'Default workspace', now]
  );

  for (const agent of INITIAL_AGENTS) {
    await tx.run(
      `INSERT INTO agents (workspace_id, id, data) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, id) DO UPDATE SET data = excluded.data`,
      [LEGACY_WORKSPACE_ID, agent.id, JSON.stringify(agent)]
    );
  }

  for (const [key, value] of [
    ['concurrencyLimit', String(PLATFORM_CONFIG.defaultConcurrency)],
    ['retentionDays', String(DEFAULT_RETENTION_DAYS)],
    ['updatedAt', now],
  ]) {
    await tx.run(
      `INSERT INTO settings (workspace_id, key, value) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value`,
      [LEGACY_WORKSPACE_ID, key, value]
    );
  }

  await tx.run(
    `INSERT INTO meta (key, value) VALUES ('updatedAt', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [now]
  );
  await tx.run(
    `INSERT INTO meta (key, value) VALUES ('seeded', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [now]
  );
}

async function initSqlite(): Promise<void> {
  if (isWorkersRuntime()) {
    throw new DatabaseNotConfiguredError(
      'DATABASE_URL is not set. Cloudflare Workers cannot open the file-backed SQLite store; set DATABASE_URL to a Postgres connection string.'
    );
  }

  const dbPath = resolveDatabasePath();
  if (globalForDb.__forgepilotSqlite && globalForDb.__forgepilotSqlitePath === dbPath) return;

  globalForDb.__forgepilotSqlite?.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath) as unknown as SqliteDatabase;
  try {
    migrateSqlite(db);
    globalForDb.__forgepilotSqlite = db;
    globalForDb.__forgepilotSqlitePath = dbPath;

    globalForDb.__forgepilotInitializing = true;
    try {
      await transaction(async (tx) => {
        await seedIfEmpty(tx);
        await applyVersionedStoredDataUpgrade(tx, {
          lock: false,
          readVersion: async (inner) => {
            const versionRows = await inner.all<{ user_version?: number | string }>(
              'PRAGMA user_version'
            );
            return Number(versionRows[0]?.user_version ?? 0);
          },
          writeVersion: async (inner, version) => {
            await inner.run(`PRAGMA user_version = ${version}`);
          },
        });
      });
    } finally {
      globalForDb.__forgepilotInitializing = false;
    }
  } catch (error) {
    globalForDb.__forgepilotSqlite?.close();
    globalForDb.__forgepilotSqlite = null;
    globalForDb.__forgepilotSqlitePath = undefined;
    throw error;
  }
}

export function resolvePostgresSsl(
  databaseUrl: string | undefined
): false | { rejectUnauthorized: boolean } | undefined {
  if (!databaseUrl) return undefined;
  let mode: string | null = null;
  try {
    mode = new URL(databaseUrl).searchParams.get('sslmode');
  } catch {
    return undefined;
  }
  if (!mode) return undefined;
  if (mode === 'disable') return false;
  if (mode === 'require' || mode === 'prefer' || mode === 'allow') {
    return { rejectUnauthorized: false };
  }
  return { rejectUnauthorized: true };
}

export function resolvePostgresConnection(
  databaseUrl: string | undefined
): { connectionString: string | undefined; ssl: false | { rejectUnauthorized: boolean } | undefined } {
  if (!databaseUrl) return { connectionString: databaseUrl, ssl: undefined };
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    return { connectionString: databaseUrl, ssl: undefined };
  }
  const mode = parsed.searchParams.get('sslmode');
  const ssl = resolvePostgresSsl(databaseUrl);
  if (!mode) return { connectionString: databaseUrl, ssl };
  parsed.searchParams.delete('sslmode');
  return { connectionString: parsed.toString(), ssl };
}

async function withPostgresClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const { connectionString, ssl } = resolvePostgresConnection(await getDatabaseUrl());
  const client = new Client({ connectionString, ssl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function initPostgres(): Promise<void> {
  if (globalForDb.__forgepilotPgReady) return;

  await withPostgresClient(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(
        'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
      );
      await client.query(
        `INSERT INTO meta (key, value) VALUES ('schema_version', '0')
         ON CONFLICT (key) DO NOTHING`
      );
      const versionRows = await client.query<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'schema_version' FOR UPDATE"
      );
      const previousVersion = Number(versionRows.rows[0]?.value ?? 0);

      await client.query(POSTGRES_SCHEMA);
      // Existing accounts keep access when email verification is added. Only
      // accounts created after this upgrade start without a verified address.
      // The locked version row runs the backfill once across Worker isolates.
      if (previousVersion < 9) {
        await client.query(
          'UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL'
        );
      }
      // Existing active paid workspaces move to the new plan allowance once
      // (one credit for each dollar of the monthly price).
      if (previousVersion < 19) {
        await client.query(`
          UPDATE workspace_credits wc
          SET plan_credits = CASE wb.plan
            WHEN 'basic' THEN 5
            WHEN 'plus' THEN 15
            WHEN 'starter' THEN 29
            WHEN 'pro' THEN 99
            ELSE 0
          END
          FROM workspace_billing wb
          WHERE wb.workspace_id = wc.workspace_id
            AND wb.stripe_livemode = wc.stripe_livemode
            AND wb.plan IN ('basic', 'plus', 'starter', 'pro')
            AND wb.status IN ('active', 'trialing', 'past_due')
        `);
      }
      // Stored-data repairs share this version row and run in the same
      // transaction. The FOR UPDATE lock above and the shared advisory lock
      // queue concurrent starts; the second one reads the updated version and
      // skips every repair.
      const tx: Db = {
        all: async <R>(sql: string, params: unknown[] = []) =>
          (await client.query(toPostgresSql(sql, params), params)).rows as R[],
        run: async (sql, params = []) => {
          await client.query(toPostgresSql(sql, params), params);
        },
      };
      await applyVersionedStoredDataUpgrade(tx, {
        lock: true,
        readVersion: async (inner) => {
          const rows = await inner.all<{ value: string }>(
            "SELECT value FROM meta WHERE key = 'schema_version'"
          );
          return Number(rows[0]?.value ?? 0);
        },
        writeVersion: async (inner, version) => {
          await inner.run(
            `INSERT INTO meta (key, value) VALUES ('schema_version', ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
            [String(version)]
          );
        },
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  });

  globalForDb.__forgepilotInitializing = true;
  try {
    await transaction(seedIfEmpty);
  } catch (error) {
    globalForDb.__forgepilotPgReady = false;
    throw error;
  } finally {
    globalForDb.__forgepilotInitializing = false;
  }

  globalForDb.__forgepilotPgReady = true;
}

async function ready(): Promise<void> {
  if (!(await isPostgres())) {
    if (!globalForDb.__forgepilotSqlite) await initSqlite();
    return;
  }
  if (!globalForDb.__forgepilotPgReady) await initPostgres();
}

async function ensureReady() {
  if (!globalForDb.__forgepilotReady) {
    globalForDb.__forgepilotReady = ready().catch((error) => {
      globalForDb.__forgepilotReady = null;
      throw error;
    });
  }
  await globalForDb.__forgepilotReady;
}

export async function all<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  await ensureReady();
  if (await isPostgres()) {
    return withPostgresClient(
      async (client) => (await client.query(toPostgresSql(sql, params), params)).rows as T[]
    );
  }
  return sqliteAll<T>(globalForDb.__forgepilotSqlite!, sql, params);
}

export async function run(sql: string, params: unknown[] = []): Promise<void> {
  await ensureReady();
  if (await isPostgres()) {
    await withPostgresClient(async (client) => {
      await client.query(toPostgresSql(sql, params), params);
    });
    return;
  }
  sqliteRun(globalForDb.__forgepilotSqlite!, sql, params);
}

/**
 * File-backed SQLite runs on one shared connection with a single write lock,
 * so overlapping transactions collide (or silently join each other's
 * transaction). Queue them so each runs start to finish on its own. Postgres
 * does not need this: every call gets its own client and transaction.
 */
let sqliteTransactionQueue: Promise<unknown> = Promise.resolve();
let sqliteTransactionContext: Promise<AsyncLocalStorage<Db>> | null = null;

/**
 * A `transaction()` call made from inside a transaction callback already owns
 * the connection's write lock, so queuing it would make it wait for the very
 * transaction that is waiting for it. Async context tells that reentrant call
 * apart from an independent concurrent request, which has no context of its own
 * and must still wait its turn instead of joining someone else's transaction.
 */
function getSqliteTransactionContext(): Promise<AsyncLocalStorage<Db>> {
  if (!sqliteTransactionContext) {
    sqliteTransactionContext = import('node:async_hooks').then(
      ({ AsyncLocalStorage }) => new AsyncLocalStorage<Db>()
    );
  }
  return sqliteTransactionContext;
}

async function runSqliteTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  const context = await getSqliteTransactionContext();

  const active = context.getStore();
  if (active) return fn(active);

  const db = globalForDb.__forgepilotSqlite!;
  const execute = async (): Promise<T> => {
    const tx: Db = {
      all: async <R>(sql: string, params: unknown[] = []) => sqliteAll<R>(db, sql, params),
      run: async (sql, params = []) => {
        sqliteRun(db, sql, params);
      },
    };
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = await context.run(tx, () => fn(tx));
      db.exec('COMMIT;');
      return result;
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  };

  const result = sqliteTransactionQueue.then(execute, execute);
  sqliteTransactionQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export async function transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
  if (!globalForDb.__forgepilotInitializing) await ensureReady();

  if (await isPostgres()) {
    return withPostgresClient(async (client) => {
      const tx: Db = {
        all: async <R>(sql: string, params: unknown[] = []) =>
          (await client.query(toPostgresSql(sql, params), params)).rows as R[],
        run: async (sql, params = []) => {
          await client.query(toPostgresSql(sql, params), params);
        },
      };
      await client.query('BEGIN');
      try {
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  }

  return runSqliteTransaction(fn);
}

export async function pingDatabase(): Promise<void> {
  await all('SELECT 1');
}

export async function resetStoreForTests(): Promise<void> {
  globalForDb.__forgepilotSqlite?.close();
  globalForDb.__forgepilotSqlite = null;
  globalForDb.__forgepilotSqlitePath = undefined;
  globalForDb.__forgepilotReady = null;
  globalForDb.__forgepilotPgReady = false;
  sqliteTransactionQueue = Promise.resolve();
}

export { ensureReady as ensureStoreReady };
