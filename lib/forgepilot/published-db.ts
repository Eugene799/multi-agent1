import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Client } from 'pg';
import { getDatabaseUrl, resolvePostgresConnection } from './db';
import { collectSqlMigrations, isFullStackSchema, type SqlMigration } from './full-stack-check';
import type { PreviewProject } from './preview-build';

/**
 * The database half of a published build. Each project gets its own Postgres
 * schema and restricted role on the platform database; the schema name is
 * derived from the project id, so two builds never share tables. Migrations
 * and API queries run under that role, so generated code cannot touch the
 * public schema or another project's schema. The published Worker reaches its
 * schema through the authenticated platform route `/api/deploy/db` over a
 * service binding, so no database URL is ever embedded in the uploaded script.
 */
export const PUBLISHED_DB_ENDPOINT = 'https://platform.internal/api/deploy/db';

export function publishedProjectSchema(projectId: string): string {
  const normalized = projectId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  // The hash keeps distinct project ids apart even when their readable slugs
  // match or the id is very long. The readable part is only for operators.
  const hash = createHash('sha256').update(projectId).digest('hex').slice(0, 16);
  const slug = (normalized || 'app').slice(0, 38).replace(/_+$/, '') || 'app';
  return `fp_app_${hash}_${slug}`;
}

export function isPublishedSchema(schema: string): boolean {
  return /^fp_app_[a-z0-9_]{1,55}$/.test(schema);
}

/** The restricted Postgres role that owns data access for one project schema. */
export function publishedProjectRole(schema: string): string {
  if (!isPublishedSchema(schema)) {
    throw new Error(`The schema "${schema}" is not a published project schema.`);
  }
  return `fp_role_${schema.slice('fp_app_'.length)}`;
}

/** Signs the project id with a server-side secret; the Worker carries the token. */
export function publishedDbToken(projectId: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`forgepilot-published-db\u0000${projectId}`)
    .digest('hex');
}

export async function publishedDbSecret(): Promise<string | undefined> {
  const databaseUrl = await getDatabaseUrl();
  if (!databaseUrl) return undefined;
  return (process.env.FORGEPILOT_PUBLISH_DB_SECRET ?? '').trim() || databaseUrl;
}

export function verifyPublishedDbToken(
  projectId: string,
  token: string,
  secret: string
): boolean {
  if (!token || !secret) return false;
  const expected = publishedDbToken(projectId, secret);
  const given = Buffer.from(token, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export type PublishedSqlMode = 'query' | 'migration';

interface PublishedSqlToken {
  kind: 'word' | 'identifier' | 'dot' | 'semicolon' | 'comma';
  value: string;
  upper: string;
}

function isEscapeStringPrefix(sql: string, quoteIndex: number): boolean {
  const prefix = sql[quoteIndex - 1];
  if (!prefix || (prefix !== 'e' && prefix !== 'E')) return false;
  const before = sql[quoteIndex - 2];
  return !before || !/[A-Za-z0-9_$]/.test(before);
}

function skipSingleQuoted(sql: string, start: number): number {
  const escapes = isEscapeStringPrefix(sql, start);
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'") {
      if (sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    if (escapes && sql[i] === '\\') {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

function tokenizePublishedSql(sql: string): PublishedSqlToken[] {
  const tokens: PublishedSqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      i = skipSingleQuoted(sql, i);
      continue;
    }
    if (ch === '"') {
      let value = '';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            value += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          value += sql[i];
          i += 1;
        }
      }
      const lower = value.toLowerCase();
      tokens.push({ kind: 'identifier', value: lower, upper: value.toUpperCase() });
      continue;
    }
    if (ch === '$') {
      const match = /^(?:\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? sql.length : end + tag.length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      const value = sql.slice(i, j);
      tokens.push({ kind: 'word', value: value.toLowerCase(), upper: value.toUpperCase() });
      i = j;
      continue;
    }
    if (ch === '.') {
      tokens.push({ kind: 'dot', value: '.', upper: '.' });
      i += 1;
      continue;
    }
    if (ch === ';') {
      tokens.push({ kind: 'semicolon', value: ';', upper: ';' });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', upper: ',' });
      i += 1;
      continue;
    }
    i += 1;
  }
  return tokens;
}

const RELATION_KEYWORDS = new Set([
  'FROM',
  'JOIN',
  'INTO',
  'UPDATE',
  'TABLE',
  'REFERENCES',
  'TRUNCATE',
]);
const RELATION_MODIFIERS = new Set(['ONLY', 'LATERAL', 'IF', 'EXISTS', 'RECURSIVE']);
const ALIAS_STOP_WORDS = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'OUTER',
  'NATURAL',
  'ON',
  'USING',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
  'VALUES',
  'RETURNING',
  'FOR',
  'WINDOW',
  'INTO',
  'AS',
]);

function isNameToken(token: PublishedSqlToken | undefined): token is PublishedSqlToken {
  return Boolean(token && (token.kind === 'word' || token.kind === 'identifier'));
}

/** Table names and aliases declared by the statement; `alias.column` is not a schema. */
function localNames(statement: PublishedSqlToken[]): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < statement.length; i += 1) {
    const token = statement[i];
    if (!token || token.kind !== 'word') continue;
    if (!RELATION_KEYWORDS.has(token.upper)) continue;
    let j = i + 1;
    for (;;) {
      while (
        j < statement.length &&
        statement[j]?.kind === 'word' &&
        RELATION_MODIFIERS.has(statement[j].upper)
      ) {
        j += 1;
      }
      const first = statement[j];
      if (!isNameToken(first)) break;
      if (statement[j + 1]?.kind === 'dot' && isNameToken(statement[j + 2])) {
        names.add(statement[j + 2].value);
        j += 3;
      } else {
        names.add(first.value);
        j += 1;
      }
      const next = statement[j];
      if (next?.kind === 'word' && next.upper === 'AS' && isNameToken(statement[j + 1])) {
        names.add(statement[j + 1].value);
        j += 2;
      } else if (
        isNameToken(next) &&
        !(next.kind === 'word' && ALIAS_STOP_WORDS.has(next.upper))
      ) {
        names.add(next.value);
        j += 1;
      }
      if (statement[j]?.kind !== 'comma') break;
      j += 1;
    }
  }
  return names;
}

function allowedObjectType(statement: PublishedSqlToken[], start: number): string | null {
  let i = start;
  while (i < statement.length) {
    const token = statement[i];
    if (!token || token.kind !== 'word') return null;
    if (token.upper === 'OR' || token.upper === 'REPLACE' || token.upper === 'UNIQUE') {
      i += 1;
      continue;
    }
    if (token.upper === 'MATERIALIZED') {
      const next = statement[i + 1];
      return next && next.kind === 'word' && next.upper === 'VIEW' ? 'VIEW' : null;
    }
    return token.upper;
  }
  return null;
}

const QUERY_STATEMENTS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'WITH', 'VALUES', 'TABLE', 'MERGE']);
const MIGRATION_STATEMENTS = new Set([...QUERY_STATEMENTS, 'CREATE', 'ALTER', 'DROP', 'TRUNCATE']);
const ALLOWED_OBJECT_TYPES = new Set(['TABLE', 'INDEX', 'SEQUENCE', 'VIEW', 'TYPE']);

/**
 * Rejects SQL that could reach outside a project schema or change the session
 * role/transaction state. The restricted database role is the main boundary;
 * this check gives generated code a clear error before a query is sent.
 */
export function publishedSqlError(
  sql: string,
  schema: string,
  mode: PublishedSqlMode = 'query'
): string | null {
  if (!isPublishedSchema(schema) && !isFullStackSchema(schema)) {
    return 'The project has no valid database schema.';
  }
  if (!sql.trim()) return 'A SQL statement is required.';
  const tokens = tokenizePublishedSql(sql);
  const statements: PublishedSqlToken[][] = [];
  let current: PublishedSqlToken[] = [];
  for (const token of tokens) {
    if (token.kind === 'semicolon') {
      if (current.length > 0) statements.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) statements.push(current);
  if (statements.length === 0) return 'A SQL statement is required.';
  if (mode === 'query' && statements.length > 1) {
    return 'Only one SQL statement is allowed per query.';
  }

  for (const statement of statements) {
    const first = statement.find((token) => token.kind === 'word' || token.kind === 'identifier');
    if (!first || first.kind !== 'word') {
      return 'This SQL statement is not allowed.';
    }
    const verb = first.upper;
    if (mode === 'query') {
      if (!QUERY_STATEMENTS.has(verb)) {
        return `The SQL statement "${verb}" is not allowed for a published API query.`;
      }
    } else {
      if (!MIGRATION_STATEMENTS.has(verb)) {
        return `The SQL statement "${verb}" is not allowed in a published migration.`;
      }
      if (verb === 'CREATE' || verb === 'ALTER' || verb === 'DROP') {
        const type = allowedObjectType(statement, statement.indexOf(first) + 1);
        if (!type || !ALLOWED_OBJECT_TYPES.has(type)) {
          return `This ${verb} statement is not allowed in a published migration.`;
        }
      }
    }

    const local = localNames(statement);
    for (let i = 0; i < statement.length; i += 1) {
      const token = statement[i];
      if (!token || (token.kind !== 'word' && token.kind !== 'identifier')) continue;
      const next = statement[i + 1];
      if (
        next &&
        next.kind === 'dot' &&
        token.value !== schema &&
        !local.has(token.value)
      ) {
        return 'A query cannot reference another database schema.';
      }
      if (token.value === 'set_config') {
        return 'Changing database settings is not allowed in a published query.';
      }
      if (
        mode === 'migration' &&
        verb === 'ALTER' &&
        token.upper === 'SET' &&
        next &&
        next.kind === 'word' &&
        (next.upper === 'SCHEMA' || next.upper === 'TABLESPACE')
      ) {
        return 'Moving objects outside the project schema is not allowed.';
      }
    }
  }
  return null;
}

/**
 * Creates the project schema when needed, ensures its restricted role exists,
 * and grants that role access only inside the schema. The migration ledger is
 * hidden from the restricted role.
 */
export async function ensurePublishedSchemaAccess(
  client: MigrationClient,
  schema: string
): Promise<string> {
  const role = publishedProjectRole(schema);
  // A managed Postgres role is not a superuser, so ALTER ROLE cannot set
  // NOSUPERUSER. Reject an existing superuser role before changing anything.
  const roleInfo = await client.query(
    'SELECT rolsuper FROM pg_roles WHERE rolname = $1',
    [role]
  );
  const roleRow = roleInfo.rows?.[0] as { rolsuper?: unknown } | undefined;
  if (roleRow?.rolsuper === true) {
    throw new Error(`The published database role "${role}" must not be a superuser.`);
  }
  await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
        CREATE ROLE "${role}";
      END IF;
    END
    $$;
  `);
  await client.query(
    `ALTER ROLE "${role}" NOLOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`
  );
  await client.query(`GRANT "${role}" TO CURRENT_USER`);
  // The project role gets access only inside its own schema. Remove any
  // direct access to the platform's public schema and tables as a second
  // boundary when the SQL check is bypassed.
  await client.query(`REVOKE ALL ON SCHEMA public FROM "${role}"`);
  await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${role}"`);
  await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM "${role}"`);
  await client.query(`REVOKE ALL ON SCHEMA "${schema}" FROM PUBLIC`);
  await client.query(`GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${role}"`);
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`
  );
  await client.query(
    `GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA "${schema}" TO "${role}"`
  );
  await dropUnusedPublishedRoles(client).catch(() => []);
  return role;
}

async function tryDropPublishedRole(
  client: MigrationClient,
  role: string
): Promise<boolean> {
  try {
    await client.query(`REVOKE "${role}" FROM CURRENT_USER`);
    await client.query(`DROP ROLE IF EXISTS "${role}"`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drops published project roles whose matching schema no longer exists. This
 * cleans roles left behind when a schema was removed, replaced, or failed to
 * drop its role earlier.
 */
export async function dropUnusedPublishedRoles(
  client: MigrationClient
): Promise<string[]> {
  const result = await client.query(`
    SELECT r.rolname, n.nspname
    FROM pg_roles r
    LEFT JOIN pg_namespace n ON n.nspname = 'fp_app_' || substr(r.rolname, 9)
    WHERE r.rolname LIKE 'fp_role_%'
  `);
  const dropped: string[] = [];
  for (const raw of result.rows ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as { rolname?: unknown; nspname?: unknown };
    if (typeof row.rolname !== 'string' || row.nspname != null) continue;
    if (!/^fp_role_[a-z0-9_]+$/.test(row.rolname)) continue;
    const schema = `fp_app_${row.rolname.slice('fp_role_'.length)}`;
    if (!isPublishedSchema(schema)) continue;
    if (await tryDropPublishedRole(client, row.rolname)) {
      dropped.push(row.rolname);
    }
  }
  return dropped;
}

/** Lists every published preview schema in the database, in name order. */
export async function listPublishedSchemas(
  options: { client?: MigrationClient; databaseUrl?: string } = {}
): Promise<string[]> {
  let client = options.client;
  const owned = !client;
  if (!client) {
    const url = options.databaseUrl ?? (await getDatabaseUrl());
    if (!url) return [];
    client = await connectPostgres(url);
  }

  try {
    const result = await client.query(
      `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'fp_app_%' ORDER BY nspname`
    );
    return (result.rows ?? [])
      .map((row) =>
        row && typeof row === 'object' ? (row as { nspname?: unknown }).nspname : undefined
      )
      .filter((name): name is string => typeof name === 'string' && isPublishedSchema(name))
      .sort();
  } finally {
    if (owned) await client.end?.().catch(() => undefined);
  }
}

/** Drops published roles whose matching schema is already gone. */
export async function cleanupUnusedPublishedRoles(
  options: { client?: MigrationClient; databaseUrl?: string } = {}
): Promise<string[]> {
  let client = options.client;
  const owned = !client;
  if (!client) {
    const url = options.databaseUrl ?? (await getDatabaseUrl());
    if (!url) return [];
    client = await connectPostgres(url);
  }

  try {
    return await dropUnusedPublishedRoles(client);
  } finally {
    if (owned) await client.end?.().catch(() => undefined);
  }
}

export type PublishedMigration = SqlMigration;

/** Every non-empty `.sql` file in the checkpoint, in natural path order. */
export function collectPublishedMigrations(project: PreviewProject): PublishedMigration[] {
  return collectSqlMigrations(project.files);
}

/** Identifies one migration's exact SQL, so a later edit is detected. */
export function publishedMigrationFingerprint(sql: string): string {
  return createHash('sha256').update(sql).digest('hex');
}

export interface MigrationClient {
  query(text: string, values?: unknown[]): Promise<{ rows?: unknown[] }>;
  end?(): Promise<void>;
}

/** Switches the current transaction to the project schema and its restricted role. */
export async function scopePublishedTransaction(
  client: MigrationClient,
  schema: string
): Promise<void> {
  const role = publishedProjectRole(schema);
  await client.query("SELECT set_config('search_path', $1, true)", [`"${schema}"`]);
  await client.query(`SET LOCAL ROLE "${role}"`);
}

export interface MigrationRunResult {
  schema: string;
  applied: string[];
  alreadyApplied: string[];
}

/** Records which migrations remain when applying migrations fails. */
export class PublishedMigrationError extends Error {
  readonly schema: string;
  readonly applied: string[];
  readonly alreadyApplied: string[];
  readonly failedMigration?: string;

  constructor(
    message: string,
    details: {
      schema: string;
      applied: string[];
      alreadyApplied: string[];
      failedMigration?: string;
    }
  ) {
    super(message);
    this.name = 'PublishedMigrationError';
    this.schema = details.schema;
    this.applied = [...details.applied];
    this.alreadyApplied = [...details.alreadyApplied];
    if (details.failedMigration) this.failedMigration = details.failedMigration;
  }
}

async function connectPostgres(databaseUrl?: string): Promise<MigrationClient> {
  const url = databaseUrl ?? (await getDatabaseUrl());
  if (!url) throw new Error('DATABASE_URL is not configured.');
  const { connectionString, ssl } = resolvePostgresConnection(url);
  const client = new Client({ connectionString, ssl });
  await client.connect();
  return client as unknown as MigrationClient;
}

/**
 * Creates the project schema, records applied files in its private migration
 * table and runs each migration once. A failing migration rolls back its own
 * transaction and rejects, so a publish does not go live on a broken schema.
 */
export async function applyPublishedMigrations(
  projectId: string,
  migrations: PublishedMigration[],
  options: { client?: MigrationClient; databaseUrl?: string } = {}
): Promise<MigrationRunResult> {
  const schema = publishedProjectSchema(projectId);
  const client = options.client ?? (await connectPostgres(options.databaseUrl));
  const owned = !options.client;

  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  let currentMigration: string | undefined;
  try {
    try {
      const role = await ensurePublishedSchemaAccess(client, schema);
      await client.query(
        `CREATE TABLE IF NOT EXISTS "${schema}"."_forgepilot_migrations" ("path" text PRIMARY KEY, "fingerprint" text, "applied_at" timestamptz NOT NULL DEFAULT now())`
      );
      await client.query(
        `ALTER TABLE "${schema}"."_forgepilot_migrations" ADD COLUMN IF NOT EXISTS "fingerprint" text`
      );
      await client.query(
        `REVOKE ALL ON TABLE "${schema}"."_forgepilot_migrations" FROM PUBLIC`
      );
      await client.query(
        `REVOKE ALL ON TABLE "${schema}"."_forgepilot_migrations" FROM "${role}"`
      );

      const existingResult = await client.query(
        `SELECT "path", "fingerprint" FROM "${schema}"."_forgepilot_migrations"`
      );
      const existing = new Map<string, string | null>();
      for (const row of existingResult.rows ?? []) {
        if (!row || typeof row !== 'object') continue;
        const record = row as { path?: unknown; fingerprint?: unknown };
        if (typeof record.path !== 'string') continue;
        existing.set(
          record.path,
          typeof record.fingerprint === 'string' && record.fingerprint.trim()
            ? record.fingerprint.trim()
            : null
        );
      }

      for (const migration of migrations) {
        currentMigration = migration.path;
        const fingerprint = publishedMigrationFingerprint(migration.sql);
        if (existing.has(migration.path)) {
          const recorded = existing.get(migration.path);
          if (recorded === null) {
            // Rows written before fingerprints existed get one now, so later edits
            // to this file are still caught.
            await client.query(
              `UPDATE "${schema}"."_forgepilot_migrations" SET "fingerprint" = $1 WHERE "path" = $2 AND "fingerprint" IS NULL`,
              [fingerprint, migration.path]
            );
            existing.set(migration.path, fingerprint);
          } else if (recorded !== fingerprint) {
            throw new Error(
              `Migration "${migration.path}" changed after it was applied. Add a new migration file instead of editing an applied one.`
            );
          }
          alreadyApplied.push(migration.path);
          continue;
        }
        const violation = publishedSqlError(migration.sql, schema, 'migration');
        if (violation) {
          throw new Error(`${migration.path}: ${violation}`);
        }
        await client.query('BEGIN');
        try {
          // Transaction-local search_path and role: a session-level SET leaks
          // through a transaction pooler and would change the platform's next query.
          await scopePublishedTransaction(client, schema);
          await client.query(migration.sql);
          await client.query('RESET ROLE');
          await client.query(
            `INSERT INTO "${schema}"."_forgepilot_migrations" ("path", "fingerprint") VALUES ($1, $2) ON CONFLICT ("path") DO NOTHING`,
            [migration.path, fingerprint]
          );
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
        applied.push(migration.path);
      }

      return { schema, applied, alreadyApplied };
    } catch (error) {
      if (error instanceof PublishedMigrationError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new PublishedMigrationError(reason, {
        schema,
        applied,
        alreadyApplied,
        ...(currentMigration ? { failedMigration: currentMigration } : {}),
      });
    }
  } finally {
    if (owned) await client.end?.().catch(() => undefined);
  }
}

export interface PublishedSchemaDropResult {
  schema: string;
  dropped: boolean;
  roleDropped: boolean;
}

/**
 * Drops one published preview schema by name after its project or preview
 * Worker is gone, so old builds do not leave tables behind. The name must be a
 * platform preview schema; any other name is refused before Postgres is called.
 * The role cleanup is best effort after the schema commit, and the next publish
 * or drop retries any role that remains.
 */
export async function dropPublishedSchemaByName(
  schema: string,
  options: { client?: MigrationClient; databaseUrl?: string } = {}
): Promise<PublishedSchemaDropResult> {
  if (!isPublishedSchema(schema)) {
    throw new Error(`The schema "${schema}" is not a published project schema.`);
  }
  const role = publishedProjectRole(schema);
  let client = options.client;
  const owned = !client;

  if (!client) {
    const url = options.databaseUrl ?? (await getDatabaseUrl());
    if (!url) return { schema, dropped: false, roleDropped: false };
    client = await connectPostgres(url);
  }

  try {
    await client.query('BEGIN');
    try {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }

    const unused: string[] = await dropUnusedPublishedRoles(client).catch(() => []);
    return { schema, dropped: true, roleDropped: unused.includes(role) };
  } finally {
    if (owned) await client.end?.().catch(() => undefined);
  }
}

/** Drops the schema derived from a project id. */
export async function dropPublishedSchema(
  projectId: string,
  options: { client?: MigrationClient; databaseUrl?: string } = {}
): Promise<PublishedSchemaDropResult> {
  return dropPublishedSchemaByName(publishedProjectSchema(projectId), options);
}
