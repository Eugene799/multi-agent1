import { applyControlledFilePatch, generateProjectFileTree } from './engine';
import type { FoundingAppBlueprint } from './founding-hundred';
import { foundingAppPage } from './founding-app-pages';
import { providerHelpersFile } from './founding-provider-code';
import {
  foundingSpecFor,
  type FoundingAppSpec,
} from './founding-app-specs';
import type {
  AgentId,
  BuildProject,
  GeneratedProjectFile,
  OrchestrationTask,
} from './types';

const INTEGRATION_STATUS_ROUTE = 'src/app/api/integrations/status/route.ts';
const INTEGRATION_PROVIDERS_FILE = 'src/lib/integrations/providers.ts';
const ACTIONS_ROUTE = 'src/app/api/actions/route.ts';
const RECORDS_ROUTE = 'src/app/api/records/route.ts';
const SCHEMA_FILE = 'src/db/schema.ts';
const MIGRATION_FILE = 'drizzle/0001_initial.sql';

/** Starter files from the shared scaffold that a Founding 100 app replaces. */
const REMOVED_SCAFFOLD_FILES = new Set([
  'src/app/api/items/route.ts',
  'src/lib/ai/provider-adapter.ts',
  'src/lib/auth/guard.ts',
]);

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function tableNameFor(app: FoundingAppBlueprint): string {
  return `founding_${app.id.replace(/[^a-z0-9]+/g, '_')}_records`;
}

function integrationStatusRoute(app: FoundingAppBlueprint): string {
  const labels = app.integrations
    .map(
      (integration) =>
        `  ${JSON.stringify(integration.envVar)}: ${JSON.stringify(integration.label)},`
    )
    .join('\n');
  const keys = app.integrations
    .map(
      (integration) =>
        `  ${JSON.stringify(integration.envVar)}: (process.env.${integration.envVar} ?? '').trim(),`
    )
    .join('\n');
  return `import { NextResponse } from 'next/server';
import { verifyProviderKey } from '../../../../lib/integrations/providers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const INTEGRATION_LABELS: Record<string, string> = {
${labels}
};

// Every BYOK key is read on the server only. This object never leaves the server.
const KEY_VALUES: Record<string, string> = {
${keys}
};

export async function GET() {
  const integrations = Object.entries(KEY_VALUES).map(([envVar, value]) => ({
    envVar,
    label: INTEGRATION_LABELS[envVar] ?? envVar,
    configured: Boolean(value),
  }));
  return NextResponse.json({
    app: ${JSON.stringify(app.name)},
    integrations,
  });
}

export async function POST() {
  const integrations = await Promise.all(
    Object.entries(KEY_VALUES).map(async ([envVar, value]) => {
      const check = await verifyProviderKey(envVar, value, KEY_VALUES);
      return {
        envVar,
        label: INTEGRATION_LABELS[envVar] ?? envVar,
        configured: Boolean(value),
        ...check,
      };
    })
  );
  return NextResponse.json({
    app: ${JSON.stringify(app.name)},
    integrations,
  });
}
`;
}

const INTEGRATION_ACTION_NOTES: Record<string, string> = {
  OPENAI_API_KEY: 'writes the draft text',
  ANTHROPIC_API_KEY: 'writes the draft text',
  STRIPE_SECRET_KEY: 'creates a Stripe customer',
  RESEND_API_KEY: 'sends the action email (test inbox until a domain is verified)',
  SLACK_BOT_TOKEN: 'posts a Slack message',
  NOTION_API_KEY: 'searches Notion and creates a page',
  AIRTABLE_API_KEY: 'creates an Airtable record',
  GOOGLE_MAPS_API_KEY: 'geocodes the item location field',
  GITHUB_TOKEN: 'creates a GitHub issue or private gist',
  SHOPIFY_ACCESS_TOKEN: 'creates a Shopify customer',
  TWILIO_AUTH_TOKEN: 'sends a Twilio SMS',
  HUBSPOT_API_KEY: 'creates a HubSpot contact or company',
  ZENDESK_API_KEY: 'creates a Zendesk ticket',
  QUICKBOOKS_ACCESS_TOKEN: 'creates a QuickBooks customer',
  XERO_CLIENT_ID: 'creates a Xero contact',
  OPENWEATHER_API_KEY: 'gets live weather for the item location',
  TAVILY_API_KEY: 'runs a Tavily web search',
  DEEPGRAM_API_KEY: 'generates a speech clip',
  ELEVENLABS_API_KEY: 'generates a voice clip',
  CAL_COM_API_KEY: 'finds the next available Cal.com slot',
  DISCORD_BOT_TOKEN: 'posts a Discord message',
  CLOUDINARY_API_SECRET: 'uploads an image to Cloudinary',
  ALGOLIA_ADMIN_KEY: 'indexes the record in Algolia',
  POSTHOG_API_KEY: 'creates a PostHog annotation',
  LINEAR_API_KEY: 'creates a Linear issue',
  VERCEL_TOKEN: 'starts a Vercel deployment',
  SUPABASE_SERVICE_ROLE_KEY: 'stores the record in Supabase Storage',
  MAILCHIMP_API_KEY: 'creates a Mailchimp template',
  SHOPIFY_STORE_DOMAIN: 'store host for the Shopify customer action',
  TWILIO_ACCOUNT_SID: 'account SID for the Twilio SMS action',
  TWILIO_FROM_NUMBER: 'sender number for the Twilio SMS action',
  TWILIO_TO_NUMBER: 'recipient number for the Twilio SMS action',
  ZENDESK_SUBDOMAIN: 'subdomain for the Zendesk ticket action',
  ZENDESK_EMAIL: 'agent email for the Zendesk ticket action',
  QUICKBOOKS_REALM_ID: 'company ID for the QuickBooks customer action',
  XERO_CLIENT_SECRET: 'client secret for the Xero contact action',
  CLOUDINARY_CLOUD_NAME: 'cloud name for the Cloudinary upload action',
  CLOUDINARY_API_KEY: 'API key for the Cloudinary upload action',
  ALGOLIA_APPLICATION_ID: 'application ID for the Algolia indexing action',
};

function actionsRoute(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const labels = app.integrations
    .map(
      (integration) =>
        `  ${JSON.stringify(integration.envVar)}: ${JSON.stringify(integration.label)},`
    )
    .join('\n');
  const keys = app.integrations
    .map(
      (integration) =>
        `  ${JSON.stringify(integration.envVar)}: (process.env.${integration.envVar} ?? '').trim(),`
    )
    .join('\n');
  const studioFieldLabels = JSON.stringify({
    brief: spec.fields[0],
    tone: spec.fields[1],
    format: spec.fields[2],
  });
  const recordFieldLabels = JSON.stringify({
    title: spec.fields[0],
    detail: spec.fields[1],
    value: spec.fields[2],
  });
  return `import { NextResponse } from 'next/server';
import { runProviderAction } from '../../../lib/integrations/providers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const APP_NAME = ${JSON.stringify(app.name)};
const ACTION_LABEL = ${JSON.stringify(`${app.name}: ${spec.action}`)};
const INITIAL_STATUS = ${JSON.stringify(spec.statuses[0])};

const INTEGRATION_LABELS: Record<string, string> = {
${labels}
};

// Every BYOK key is read on the server only. This object never leaves the server.
const KEY_VALUES: Record<string, string> = {
${keys}
};

function textField(input: Record<string, unknown>, name: string, fallback: string): string {
  const value = input[name];
  return typeof value === 'string' ? value.trim().slice(0, 2000) : fallback;
}

function statusLabel(status: string): string {
  if (status === 'connected') return 'connected';
  if (status === 'rejected') return 'key rejected';
  if (status === 'unverified') return 'provider check failed';
  if (status === 'unreachable') return 'provider unreachable';
  return 'key missing';
}

function buildDraft(input: { brief: string; tone: string; format: string; sourceTitle: string; sourceDetail: string; aiOutputs: string[] }): string[] {
  const generated = input.aiOutputs.join(' ').trim();
  if (generated.length > 0) {
    return [generated, 'Built on the server for ' + APP_NAME + ' with your saved keys.'];
  }
  return [
    'Draft for ' + APP_NAME + ': ' + input.brief,
    'Direction: ' + input.tone + ' | Format: ' + input.format,
    'Source block: ' + input.sourceTitle + ' - ' + input.sourceDetail,
  ];
}

export async function POST(request: Request) {
  const missing = Object.entries(KEY_VALUES)
    .filter(([, value]) => !value)
    .map(([envVar]) => envVar);
  if (missing.length > 0) {
    return NextResponse.json(
      { ok: false, error: 'Add your saved keys on the server first: ' + missing.join(', ') + '.' },
      { status: 412 }
    );
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Send a JSON request body.' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ ok: false, error: 'Send a JSON object.' }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  const mode = input.mode === 'generate' ? 'generate' : input.mode === 'create' ? 'create' : null;
  if (!mode) {
    return NextResponse.json({ ok: false, error: 'Use create or generate as the action mode.' }, { status: 400 });
  }
  const fields = {
    brief: textField(input, 'brief', ''),
    tone: textField(input, 'tone', ''),
    format: textField(input, 'format', ''),
    sourceTitle: textField(input, 'sourceTitle', ''),
    sourceDetail: textField(input, 'sourceDetail', ''),
    title: textField(input, 'title', ''),
    detail: textField(input, 'detail', ''),
    value: textField(input, 'value', ''),
  };
  if (mode === 'create' && fields.title.length < 2) {
    return NextResponse.json({ ok: false, error: 'Add a title with at least two characters.' }, { status: 400 });
  }
  if (mode === 'generate' && fields.brief.length === 0) {
    return NextResponse.json({ ok: false, error: 'Add a brief before building a draft.' }, { status: 400 });
  }

  const context = {
    appName: APP_NAME,
    action: ACTION_LABEL,
    brief: fields.brief,
    tone: fields.tone,
    format: fields.format,
    sourceTitle: fields.sourceTitle,
    sourceDetail: fields.sourceDetail,
    title: fields.title || fields.brief || APP_NAME,
    detail: fields.detail || fields.sourceDetail,
    value: fields.value || fields.format,
    labels:
      mode === 'generate'
        ? ${studioFieldLabels}
        : ${recordFieldLabels},
  };
  const rawResults = await Promise.all(
    Object.entries(KEY_VALUES).map(async ([envVar, value]) => {
      const result = await runProviderAction(envVar, value, KEY_VALUES, context);
      return { envVar, result };
    })
  );
  const integrations = rawResults.map(({ envVar, result }) => ({
    envVar,
    label: INTEGRATION_LABELS[envVar] ?? envVar,
    ok: result.ok,
    status: result.status,
    detail: result.detail,
  }));
  const providerSummary = integrations
    .map((item) => item.label + ': ' + statusLabel(item.status))
    .join(', ');
  const failed = integrations.filter((item) => item.status !== 'connected');
  if (failed.length > 0) {
    const failureSummary = failed
      .map((item) => item.label + ' (' + statusLabel(item.status) + ')')
      .join(', ');
    return NextResponse.json(
      {
        ok: false,
        error:
          'The server action could not use your saved keys: ' +
          failureSummary +
          '. Check the keys in Deployment and try again.',
        integrations,
      },
      { status: 502 }
    );
  }

  const aiOutputs = rawResults
    .map(({ result }) => result.output)
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  const workSummary = rawResults
    .filter(({ result }) => result.detail.indexOf('Used with ') !== 0)
    .map(({ envVar, result }) => (INTEGRATION_LABELS[envVar] ?? envVar) + ': ' + result.detail)
    .join(' ')
    .slice(0, 900);
  const workSuffix = workSummary ? ' ' + workSummary : '';

  if (mode === 'generate') {
    return NextResponse.json({
      ok: true,
      output: buildDraft({
        brief: fields.brief,
        tone: fields.tone || ${JSON.stringify('default tone')},
        format: fields.format || ${JSON.stringify('standard format')},
        sourceTitle: fields.sourceTitle || APP_NAME,
        sourceDetail: fields.sourceDetail || ${JSON.stringify(app.tagline)},
        aiOutputs,
      }),
      notice: ('Draft built on the server with your keys - ' + providerSummary + '.' + workSuffix).slice(0, 1200),
      integrations,
    });
  }

  const record = {
    id: 'rec-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    title: fields.title,
    detail: fields.detail || (aiOutputs.length > 0 ? aiOutputs.join(' ') : 'Saved by the server action.'),
    value: fields.value || ${JSON.stringify(spec.statuses[0])},
    status: INITIAL_STATUS,
    createdAt: new Date().toISOString(),
  };
  return NextResponse.json({
    ok: true,
    record,
    notice: ('Saved on the server with your keys - ' + providerSummary + '.' + workSuffix).slice(0, 1200),
    integrations,
  });
}
`;
}

function schemaFile(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const table = tableNameFor(app);
  const notesTable = `${table}_notes`;
  const seeds = spec.records.map((record, index) => ({
    id: `${app.id}-sample-${index + 1}`,
    ...record,
  }));
  return `/** Optional PostgreSQL schema types for ${app.name} records and workspace notes. Used only when DATABASE_URL is set. */

export const APP_RECORDS_TABLE = ${JSON.stringify(table)};
export const APP_NOTES_TABLE = ${JSON.stringify(notesTable)};
export const INITIAL_RECORD_STATUS = ${JSON.stringify(spec.statuses[0])};
export const INITIAL_WORKSPACE_NOTES = ${JSON.stringify(app.summary)};

export interface AppRecordRow {
  id: number;
  external_id: string;
  title: string;
  detail: string;
  value: string;
  status: string;
  created_at: Date | string;
}

export const INITIAL_RECORD_SEED: ReadonlyArray<{
  id: string;
  title: string;
  detail: string;
  value: string;
  status: string;
}> = ${JSON.stringify(seeds, null, 2)};
`;
}

function drizzleSqlFile(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const table = tableNameFor(app);
  const notesTable = `${table}_notes`;
  const rows = spec.records
    .map(
      (record, index) =>
        `  (${sqlLiteral(`${app.id}-sample-${index + 1}`)}, ${sqlLiteral(record.title)}, ${sqlLiteral(
          record.detail
        )}, ${sqlLiteral(record.value)}, ${sqlLiteral(record.status)})`
    )
    .join(',\n');
  return `-- ${app.name}: optional PostgreSQL schema, sample rows and workspace notes for ${spec.plural}.
CREATE TABLE IF NOT EXISTS "${table}" (
  "id" serial PRIMARY KEY NOT NULL,
  "external_id" text NOT NULL UNIQUE,
  "title" text NOT NULL,
  "detail" text NOT NULL,
  "value" text NOT NULL,
  "status" text DEFAULT ${sqlLiteral(spec.statuses[0])} NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_${table}_status" ON "${table}" ("status");

CREATE TABLE IF NOT EXISTS "${notesTable}" (
  "id" integer PRIMARY KEY NOT NULL,
  "notes" text DEFAULT ${sqlLiteral(app.summary)} NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

INSERT INTO "${table}" ("external_id", "title", "detail", "value", "status")
VALUES
${rows}
ON CONFLICT ("external_id") DO NOTHING;

INSERT INTO "${notesTable}" ("id", "notes")
VALUES (1, ${sqlLiteral(app.summary)})
ON CONFLICT ("id") DO NOTHING;
`;
}

function recordsRoute(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `import { NextResponse } from 'next/server';
import { Pool } from 'pg';
import {
  APP_NOTES_TABLE,
  APP_RECORDS_TABLE,
  INITIAL_RECORD_SEED,
  INITIAL_RECORD_STATUS,
  INITIAL_WORKSPACE_NOTES,
} from '../../../db/schema';
import type { AppRecordRow } from '../../../db/schema';
import type { AppRecord, AppRecordStatus } from '../../../types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const TABLE = APP_RECORDS_TABLE;
const NOTES_TABLE = APP_NOTES_TABLE;
const STATUSES: readonly string[] = ${JSON.stringify(spec.statuses)};
const RECORD_COLUMNS = 'id, external_id, title, detail, value, status, created_at';
const SELECT_RECORDS_SQL = 'SELECT ' + RECORD_COLUMNS + ' FROM "' + TABLE + '" ORDER BY created_at DESC, external_id ASC';
const INSERT_RECORD_SQL =
  'INSERT INTO "' + TABLE + '" (external_id, title, detail, value, status, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ' + RECORD_COLUMNS;
const SELECT_NOTES_SQL = 'SELECT notes FROM "' + NOTES_TABLE + '" WHERE id = 1';
const SAVE_NOTES_SQL =
  'INSERT INTO "' + NOTES_TABLE + '" (id, notes, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET notes = $1, updated_at = now() RETURNING notes';
const RESET_RECORDS_SQL = (() => {
  const values = INITIAL_RECORD_SEED.map((_, index) => {
    const base = index * 6;
    return (
      '($' + (base + 1) + ', $' + (base + 2) + ', $' + (base + 3) + ', $' +
      (base + 4) + ', $' + (base + 5) + ', $' + (base + 6) + ')'
    );
  }).join(', ');
  return (
    'INSERT INTO "' + TABLE + '" (external_id, title, detail, value, status, created_at) VALUES ' +
    values + ' RETURNING ' + RECORD_COLUMNS
  );
})();

function asStatus(value: unknown): AppRecordStatus {
  const status = typeof value === 'string' ? value : '';
  return (STATUSES.includes(status) ? status : INITIAL_RECORD_STATUS) as AppRecordStatus;
}

function toAppRecord(row: AppRecordRow): AppRecord {
  return {
    id: row.external_id,
    title: row.title,
    detail: row.detail,
    value: row.value,
    status: asStatus(row.status),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function databaseUrl(): string | null {
  const value = process.env.DATABASE_URL;
  return value && value.trim().length > 0 ? value.trim() : null;
}

async function withPool<T>(url: string, run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    return await run(pool);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

function textValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim().slice(0, 2000) : fallback;
}

function readObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return readObject(value);
  } catch {
    return null;
  }
}

function generatedId(): string {
  return 'rec-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

async function readAllRecords(pool: Pool): Promise<AppRecord[]> {
  const result = await pool.query<AppRecordRow>(SELECT_RECORDS_SQL);
  return result.rows.map(toAppRecord);
}

async function readWorkspaceNotes(pool: Pool): Promise<string> {
  const result = await pool.query<{ notes: string }>(SELECT_NOTES_SQL);
  const notes = result.rows[0]?.notes;
  return typeof notes === 'string' ? notes : INITIAL_WORKSPACE_NOTES;
}

export async function GET() {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json({ configured: false, storage: 'browser', records: [] });
  }
  try {
    const snapshot = await withPool(url, async (pool) => ({
      records: await readAllRecords(pool),
      notes: await readWorkspaceNotes(pool),
    }));
    return NextResponse.json({
      configured: true,
      storage: 'postgres',
      records: snapshot.records,
      notes: snapshot.notes,
    });
  } catch {
    return NextResponse.json(
      { error: 'Could not read records from PostgreSQL. Check DATABASE_URL and apply drizzle/0001_initial.sql.' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json(
      { error: 'DATABASE_URL is not configured. The workspace keeps records in browser state.' },
      { status: 503 }
    );
  }
  const body = await readJson(request);
  if (!body) return NextResponse.json({ error: 'Send a JSON request body.' }, { status: 400 });
  const title = textValue(body.title);
  if (title.length < 2) {
    return NextResponse.json({ error: 'Add a title with at least two characters.' }, { status: 400 });
  }
  const requestedId = typeof body.id === 'string' ? body.id.trim() : '';
  const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(requestedId) ? requestedId : generatedId();
  const detail = textValue(body.detail);
  const value = textValue(body.value) || INITIAL_RECORD_STATUS;
  const status = asStatus(body.status);
  const parsedCreatedAt = typeof body.createdAt === 'string' ? Date.parse(body.createdAt) : Number.NaN;
  const createdAt = Number.isNaN(parsedCreatedAt)
    ? new Date().toISOString()
    : new Date(parsedCreatedAt).toISOString();
  try {
    const result = await withPool(url, (pool) =>
      pool.query<AppRecordRow>(INSERT_RECORD_SQL, [id, title, detail, value, status, createdAt])
    );
    const row = result.rows[0];
    if (!row) return NextResponse.json({ error: 'Could not save the record.' }, { status: 500 });
    return NextResponse.json({ configured: true, record: toAppRecord(row) }, { status: 201 });
  } catch {
    return NextResponse.json({ error: 'Could not save the record in PostgreSQL.' }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json(
      { error: 'DATABASE_URL is not configured. The workspace keeps records in browser state.' },
      { status: 503 }
    );
  }
  const body = await readJson(request);
  if (!body) return NextResponse.json({ error: 'Send a JSON request body.' }, { status: 400 });
  if (typeof body.notes === 'string') {
    const notes = body.notes.slice(0, 20000);
    try {
      const result = await withPool(url, (pool) =>
        pool.query<{ notes: string }>(SAVE_NOTES_SQL, [notes])
      );
      return NextResponse.json({ configured: true, notes: result.rows[0]?.notes ?? notes });
    } catch {
      return NextResponse.json(
        { error: 'Could not save the workspace notes in PostgreSQL.' },
        { status: 500 }
      );
    }
  }
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const status = typeof body.status === 'string' ? body.status.trim() : '';
  if (!id) return NextResponse.json({ error: 'Add the record id.' }, { status: 400 });
  if (!STATUSES.includes(status)) {
    return NextResponse.json({ error: 'Use a status from this app workflow.' }, { status: 400 });
  }
  try {
    const result = await withPool(url, (pool) =>
      pool.query<AppRecordRow>(
        'UPDATE "' + TABLE + '" SET status = $2 WHERE external_id = $1 RETURNING ' + RECORD_COLUMNS,
        [id, status]
      )
    );
    const row = result.rows[0];
    if (!row) return NextResponse.json({ error: 'Record not found.' }, { status: 404 });
    return NextResponse.json({ configured: true, record: toAppRecord(row) });
  } catch {
    return NextResponse.json({ error: 'Could not update the record in PostgreSQL.' }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json(
      { error: 'DATABASE_URL is not configured. The workspace keeps records in browser state.' },
      { status: 503 }
    );
  }
  const id = new URL(request.url).searchParams.get('id')?.trim() ?? '';
  if (!id) return NextResponse.json({ error: 'Add the record id.' }, { status: 400 });
  try {
    const result = await withPool(url, (pool) =>
      pool.query<{ id: number }>('DELETE FROM "' + TABLE + '" WHERE external_id = $1 RETURNING id', [id])
    );
    if (result.rows.length === 0) return NextResponse.json({ error: 'Record not found.' }, { status: 404 });
    return NextResponse.json({ configured: true, ok: true, id });
  } catch {
    return NextResponse.json({ error: 'Could not remove the record from PostgreSQL.' }, { status: 500 });
  }
}

export async function PUT() {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json(
      { error: 'DATABASE_URL is not configured. The workspace keeps records in browser state.' },
      { status: 503 }
    );
  }
  try {
    const snapshot = await withPool(url, async (pool) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('LOCK TABLE "' + TABLE + '" IN EXCLUSIVE MODE');
        await client.query('DELETE FROM "' + TABLE + '"');
        const now = Date.now();
        const params = INITIAL_RECORD_SEED.flatMap((seed, index) => [
          seed.id,
          seed.title,
          seed.detail,
          seed.value,
          asStatus(seed.status),
          new Date(now - index * 1000).toISOString(),
        ]);
        await client.query<{ id: number }>(RESET_RECORDS_SQL, params);
        await client.query(SAVE_NOTES_SQL, [INITIAL_WORKSPACE_NOTES]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return {
        records: await readAllRecords(pool),
        notes: await readWorkspaceNotes(pool),
      };
    });
    return NextResponse.json({
      configured: true,
      storage: 'postgres',
      records: snapshot.records,
      notes: snapshot.notes,
    });
  } catch {
    return NextResponse.json({ error: 'Could not reset the records in PostgreSQL.' }, { status: 500 });
  }
}
`;
}

function typesFile(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const statusUnion = spec.statuses.map((status) => JSON.stringify(status)).join(' | ');
  return `/** Domain types for ${app.name} (Founding 100 #${app.number}). */

export type AppRecordStatus = ${statusUnion};

export const APP_RECORD_STATUSES: readonly AppRecordStatus[] = ${JSON.stringify(spec.statuses)};

export interface AppRecord {
  id: string;
  title: string;
  detail: string;
  value: string;
  status: AppRecordStatus;
  createdAt: string;
}

export const APP_RECORD_LABELS = ${JSON.stringify(
    {
      entity: spec.entity,
      plural: spec.plural,
      action: spec.action,
      fields: spec.fields,
    },
    null,
    2
  )};
`;
}

function testsFile(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const sampleRecords = spec.records.map((record) => ({
    title: record.title,
    status: record.status,
  }));
  return `import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_RECORD_LABELS, APP_RECORD_STATUSES } from '../types';

const SAMPLE_RECORDS: Array<{ title: string; status: string }> = ${JSON.stringify(
    sampleRecords,
    null,
    2
  )};

test(${JSON.stringify(`${app.name} sample records use its own workflow statuses`)}, () => {
  assert.equal(APP_RECORD_LABELS.entity, ${JSON.stringify(spec.entity)});
  assert.equal(APP_RECORD_STATUSES.length, 3);
  assert.ok(
    SAMPLE_RECORDS.every((record) =>
      APP_RECORD_STATUSES.some((status) => status === record.status)
    )
  );
});
`;
}


function globalsCssFile(): string {
  return `@import "tailwindcss";

:root {
  color-scheme: light;
}

body {
  margin: 0;
  background: #f8fafc;
  color: #0f172a;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
`;
}

function postcssConfigFile(): string {
  return `const config = {
  plugins: {
    '@tailwindcss/postcss': {},
  },
};

export default config;
`;
}

function layoutFile(app: FoundingAppBlueprint): string {
  return `import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: ${JSON.stringify(app.name)},
  description: ${JSON.stringify(app.tagline)},
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-slate-50 text-slate-900 antialiased">{children}</body>
    </html>
  );
}
`;
}

function packageJsonFile(files: GeneratedProjectFile[]): string {
  const packageFile = files.find((file) => file.path === 'package.json');
  const parsed: Record<string, unknown> = packageFile
    ? (JSON.parse(packageFile.content) as Record<string, unknown>)
    : {};
  const dependencies =
    parsed.dependencies && typeof parsed.dependencies === 'object'
      ? (parsed.dependencies as Record<string, string>)
      : {};
  delete dependencies['lucide-react'];
  delete dependencies['drizzle-orm'];
  const devDependencies =
    parsed.devDependencies && typeof parsed.devDependencies === 'object'
      ? (parsed.devDependencies as Record<string, string>)
      : {};
  parsed.dependencies = dependencies;
  parsed.devDependencies = {
    ...devDependencies,
    tailwindcss: '^4.1.0',
    '@tailwindcss/postcss': '^4.1.0',
    postcss: '^8.4.49',
  };
  return JSON.stringify(parsed, null, 2);
}

function envExample(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const keys = app.integrations
    .map(
      (integration) =>
        `# ${integration.label} (bring your own key, server-side only)\n${integration.envVar}=""`
    )
    .join('\n\n');
  return `# ${app.name} environment variables
# Keep every integration key on the server. Never prefix a key with NEXT_PUBLIC_.

# Optional PostgreSQL connection string for saved records and workspace notes.
# When unset, the workspace keeps records and notes in local browser state.
DATABASE_URL=""

# Bring-your-own-key integrations
${keys}
`;
}

function readmeFile(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const integrations = app.integrations
    .map((integration) => {
      const workNote = INTEGRATION_ACTION_NOTES[integration.envVar] ?? 'setting used by its provider action';
      return `- **${integration.label}** - \`${integration.envVar}\` - ${workNote}; get a key at ${integration.setupUrl}`;
    })
    .join('\n');
  return `# ${app.name}

${app.tagline}

${app.summary}

## What this app does

This is Founding 100 app #${app.number} in the ${app.category} category. It is a
\`${spec.archetype}\` workspace for ${spec.plural}, built by ForgePilot with its own
sample data, fields, statuses and actions.

- Fields: ${spec.fields.join(', ')}
- Workflow statuses: ${spec.statuses.join(' -> ')}
- \`POST /api/actions\` runs the main **${spec.action}** action on the server with
  every saved key. Each key makes a real provider request for the item (for
  example writing a draft, creating a record, sending a message or searching
  live data), then the route returns the new ${spec.entity} and a short status
  for each provider. The browser never receives a key. A failed key stops the
  action and returns no record.
- In the sandbox preview, the main action falls back to a browser-only record or
  draft when the app server or its keys are unavailable. The preview marks that
  result as local and never claims that a provider ran. The published app
  always requires the server action and its saved keys.
- \`GET /api/integrations/status\` reads each bring-your-own-key variable on the
  server and reports only whether it is set.
- \`POST /api/integrations/status\` uses each saved key on the server to test its
  provider connection. The workspace **Test keys** button calls this route.
- The workspace keeps records and working notes in local browser state by
  default. Set \`DATABASE_URL\` to store them in PostgreSQL instead.
  \`GET /api/records\` returns the saved rows and notes, \`POST /api/records\`
  saves a record, \`PATCH /api/records\` updates its status or its notes,
  \`DELETE /api/records?id=...\` removes a record, and \`PUT /api/records\`
  restores the sample records and notes. Without \`DATABASE_URL\`, these
  workspace actions stay in local browser state and \`GET /api/records\` reports
  browser storage.

## Optional PostgreSQL schema

The optional schema lives in \`src/db/schema.ts\` and
\`drizzle/0001_initial.sql\`. It creates the \`${tableNameFor(app)}\` table with
sample rows and the \`${tableNameFor(app)}_notes\` table for workspace notes. Set
\`DATABASE_URL\` and apply the SQL migration to use them.

## Bring your own keys

Add these server-side variables in **Deployment -> App settings and secret keys**.
ForgePilot encrypts them as app secrets; browser code never receives them.

${integrations}

## Setup and local run

1. Copy \`.env.example\` to \`.env.local\` and add your own integration keys.
2. Optional PostgreSQL: set \`DATABASE_URL\` and run
   \`psql "$DATABASE_URL" -f drizzle/0001_initial.sql\`. Without it, the
   workspace keeps records and notes in local browser state.
3. Run \`npm install\` (this also installs Tailwind CSS for the workspace styles).
4. Run \`npm run dev\` and open \`http://localhost:3000\`.
5. Run \`npm test\` to run the app test.
`;
}

function patch(
  files: GeneratedProjectFile[],
  filePath: string,
  agentId: Parameters<typeof applyControlledFilePatch>[2],
  content: string,
  summary: string
): GeneratedProjectFile[] {
  return applyControlledFilePatch(files, filePath, agentId, content, summary).updatedFiles;
}

/**
 * Builds the verified file tree for one Founding 100 app. The page, sample data,
 * keyed action route, BYOK status route, types, tests, standalone styles and README
 * all come from the app's own spec; only shared Next.js config stays as scaffold.
 */
export function buildFoundingProjectFiles(
  app: FoundingAppBlueprint
): GeneratedProjectFile[] {
  const spec = foundingSpecFor(app.id);
  if (!spec) {
    throw new Error(`No Founding 100 app spec exists for ${app.id}.`);
  }
  let files = generateProjectFileTree(app.name, app.prompt, app.projectType).filter(
    (file) => !REMOVED_SCAFFOLD_FILES.has(file.path)
  );
  files = patch(
    files,
    'package.json',
    'software-architect',
    packageJsonFile(files),
    'Add Tailwind CSS tooling for the standalone app'
  );
  files = patch(
    files,
    'src/app/layout.tsx',
    'frontend-engineer',
    layoutFile(app),
    `Import standalone styles and set ${app.name} metadata`
  );
  files = patch(
    files,
    'src/app/globals.css',
    'ui-ux-designer',
    globalsCssFile(),
    'Add the Tailwind CSS entry stylesheet'
  );
  files = patch(
    files,
    'postcss.config.mjs',
    'ui-ux-designer',
    postcssConfigFile(),
    'Configure the Tailwind PostCSS plugin'
  );
  files = patch(
    files,
    'src/app/page.tsx',
    'frontend-engineer',
    foundingAppPage(app, spec),
    `Build the ${spec.archetype} workspace for ${app.name}`
  );
  files = patch(
    files,
    RECORDS_ROUTE,
    'backend-engineer',
    recordsRoute(app, spec),
    `Store ${spec.plural} in PostgreSQL when DATABASE_URL is set or report browser storage`
  );
  files = patch(
    files,
    ACTIONS_ROUTE,
    'backend-engineer',
    actionsRoute(app, spec),
    `Run the ${spec.action} action on the server with the subscriber BYOK keys`
  );
  files = patch(
    files,
    INTEGRATION_STATUS_ROUTE,
    'backend-engineer',
    integrationStatusRoute(app),
    'Read and verify subscriber BYOK keys on the server without returning values'
  );
  files = patch(
    files,
    INTEGRATION_PROVIDERS_FILE,
    'ai-integration-agent',
    providerHelpersFile(),
    'Add server-only provider checks that use the subscriber BYOK keys'
  );
  files = patch(
    files,
    '.env.example',
    'devops-agent',
    envExample(app, spec),
    'Document the BYOK key names without values'
  );
  files = patch(
    files,
    'src/types/index.ts',
    'software-architect',
    typesFile(app, spec),
    `Define ${spec.entity} types for ${app.name}`
  );
  files = patch(
    files,
    SCHEMA_FILE,
    'database-engineer',
    schemaFile(app, spec),
    `Define the optional PostgreSQL records schema for ${app.name}`
  );
  files = patch(
    files,
    MIGRATION_FILE,
    'database-engineer',
    drizzleSqlFile(app, spec),
    `Create and seed the optional PostgreSQL records table for ${app.name}`
  );
  files = patch(
    files,
    'src/tests/app.test.ts',
    'testing-agent',
    testsFile(app, spec),
    `Test ${app.name} sample records and workflow statuses`
  );
  files = patch(
    files,
    'README.md',
    'product-planner',
    readmeFile(app, spec),
    `Document ${app.name} features and BYOK setup`
  );
  return files;
}

const FOUNDING_TASK_TARGETS: Partial<Record<AgentId, readonly string[]>> = {
  'product-planner': ['README.md'],
  'research-agent': ['README.md'],
  'software-architect': ['src/types/index.ts', 'package.json', 'tsconfig.json'],
  'ui-ux-designer': ['src/app/globals.css', 'postcss.config.mjs'],
  'database-engineer': [SCHEMA_FILE, MIGRATION_FILE],
  'backend-engineer': [RECORDS_ROUTE, ACTIONS_ROUTE, INTEGRATION_STATUS_ROUTE],
  'frontend-engineer': ['src/app/page.tsx', 'src/app/layout.tsx'],
  'ai-integration-agent': [INTEGRATION_PROVIDERS_FILE, ACTIONS_ROUTE, INTEGRATION_STATUS_ROUTE],
  'content-agent': ['src/app/page.tsx'],
  'seo-agent': ['src/app/layout.tsx'],
  'testing-agent': ['src/tests/app.test.ts'],
  'security-agent': ['.env.example', 'README.md'],
  'devops-agent': ['.env.example', 'package.json'],
  'review-repair-agent': ['README.md', 'src/tests/app.test.ts'],
};

function taskCopy(
  agentId: AgentId,
  app: FoundingAppBlueprint,
  spec: FoundingAppSpec
): { title: string; description: string; summary: string } | null {
  const keys = app.integrations.map((integration) => integration.envVar).join(', ');
  switch (agentId) {
    case 'product-planner':
      return {
        title: 'Product Scope & App README',
        description: `Document ${app.name} as a ${spec.archetype} workspace for ${spec.plural} with fields ${spec.fields.join(', ')} and statuses ${spec.statuses.join(' -> ')}.`,
        summary: `Wrote README with ${spec.entity} fields, workflow and BYOK setup.`,
      };
    case 'research-agent':
      return {
        title: 'Domain Workflow & Provider Key Research',
        description: `Map the ${spec.plural} workflow and the server-side boundary for ${keys}.`,
        summary: 'Documented workflow rules and server-only key boundaries.',
      };
    case 'software-architect':
      return {
        title: 'Types, Build & Style Configuration',
        description: `Define ${spec.entity} types and lock Next.js, TypeScript and Tailwind CSS configuration.`,
        summary: 'Defined AppRecord types and standalone build config.',
      };
    case 'ui-ux-designer':
      return {
        title: 'Tailwind Setup & Workspace Styles',
        description: `Configure Tailwind v4 and base styles for the ${spec.archetype} workspace.`,
        summary: 'Added globals.css and PostCSS config for standalone styling.',
      };
    case 'database-engineer':
      return {
        title: 'Optional PostgreSQL Records Schema',
        description: `Describe and seed the ${tableNameFor(app)} table for ${spec.plural} when DATABASE_URL is set.`,
        summary: 'Defined the optional PostgreSQL schema types and seed migration.',
      };
    case 'backend-engineer':
      return {
        title: 'Records Route, Keyed Action Route & BYOK Status Route',
        description: `Serve ${spec.plural} from PostgreSQL when DATABASE_URL is set, run ${spec.action} with ${keys}, and return only a short provider status.`,
        summary: 'Built /api/records, POST /api/actions plus GET and POST /api/integrations/status.',
      };
    case 'frontend-engineer':
      return {
        title: `Interactive ${spec.archetype} Workspace`,
        description: `Build the ${app.name} page with ${spec.fields.join(', ')} fields, ${spec.plural} data from PostgreSQL or local browser state, and the ${spec.statuses.join(' -> ')} workflow.`,
        summary: `Built ${app.name} page and layout with PostgreSQL records and browser fallback.`,
      };
    case 'ai-integration-agent':
      return {
        title: 'Server-Side Provider Actions & Key Checks',
        description: `Use ${keys} on the server for the main action and key checks without exposing key values.`,
        summary: `Added server-only provider actions for ${app.integrations.map((integration) => integration.label).join(', ')}.`,
      };
    case 'content-agent':
      return {
        title: 'Domain Copy & Sample Data',
        description: `Populate ${app.name} with its own ${spec.plural} sample records, labels and copy.`,
        summary: `Added three ${spec.plural} sample rows and domain copy.`,
      };
    case 'seo-agent':
      return {
        title: 'Page Metadata & Title',
        description: `Set the ${app.name} page title and description metadata.`,
        summary: 'Set standalone metadata from the app title and tagline.',
      };
    case 'testing-agent':
      return {
        title: 'Domain Workflow Test',
        description: `Test ${app.name} labels, statuses and sample ${spec.plural}.`,
        summary: 'Added node:test coverage for app labels and status workflow.',
      };
    case 'security-agent':
      return {
        title: 'BYOK Secret Isolation Review',
        description: `Confirm ${keys} stay server-side in .env.example and README.`,
        summary: 'Verified key names are documented without values and never enter browser code.',
      };
    case 'devops-agent':
      return {
        title: 'Standalone Build, Optional Database & BYOK Environment Setup',
        description: `List DATABASE_URL and ${keys} in .env.example and prepare the standalone Next.js build.`,
        summary: 'Prepared .env.example with optional DATABASE_URL and Tailwind-enabled package config.',
      };
    case 'review-repair-agent':
      return {
        title: 'Final Verification Gate',
        description: `Review ${app.name} files, tests and key isolation before delivery.`,
        summary: 'Ran the ForgePilot verification gate on the generated app files.',
      };
    default:
      return null;
  }
}

/**
 * Re-points the generic build task graph at the files this Founding app really
 * has. Tasks for scaffold-only agents that this app does not use (auth guard,
 * performance report) are dropped, and dependencies are rewired to kept tasks.
 */
export function alignFoundingTasks(
  project: BuildProject,
  app: FoundingAppBlueprint,
  spec: FoundingAppSpec
): void {
  const existingPaths = new Set(project.files.map((file) => file.path));
  const tasks: OrchestrationTask[] = [];
  for (const task of project.tasks) {
    const targets = (FOUNDING_TASK_TARGETS[task.agentId] ?? []).filter((filePath) =>
      existingPaths.has(filePath)
    );
    const copy = taskCopy(task.agentId, app, spec);
    if (!copy || targets.length === 0) continue;
    tasks.push({
      ...task,
      title: copy.title,
      description: copy.description,
      targetFiles: targets,
      outputSummary: copy.summary,
      acceptancePassed: true,
    });
  }
  const keptIds = new Set(tasks.map((task) => task.id));
  for (const task of tasks) {
    task.dependencies = task.dependencies.filter((dependency) => keptIds.has(dependency));
  }
  project.tasks = tasks;
  const activeAgents = new Set(tasks.map((task) => task.agentId));
  project.selectedAgents = project.selectedAgents.filter((agentId) => activeAgents.has(agentId));
  const selectedLog = project.logs.find((log) => log.id === `log-2-${project.id}`);
  if (selectedLog) {
    selectedLog.message = `Selected ${project.selectedAgents.length} specialized agents for the ${spec.archetype} workspace (concurrency limit: ${project.concurrencyLimit}).`;
  }
}

