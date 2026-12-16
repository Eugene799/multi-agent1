import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { resolvePostgresConnection } from './db';
import {
  isFullStackSchema,
  scopedVerificationDatabaseUrl,
  type SqlMigration,
} from './full-stack-check';
import { publishedSqlError, type MigrationClient } from './published-db';

export interface PreparedVerificationSchema {
  schema: string;
  role: string;
  password: string;
}

/** The restricted Postgres login role used only for one verification schema. */
export function verificationRoleName(schema: string): string {
  if (!isFullStackSchema(schema)) {
    throw new Error(`The schema "${schema}" is not a verification schema.`);
  }
  return `fp_vrole_${schema.slice('fp_verify_'.length)}`;
}

/**
 * Points the generated app at the verification schema as its restricted login
 * role. The role can reach tables in the schema and has no rights elsewhere.
 */
export function verificationAppDatabaseUrl(
  databaseUrl: string,
  schema: string,
  role: string,
  password: string
): string {
  const parsed = new URL(scopedVerificationDatabaseUrl(databaseUrl, schema));
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

/**
 * Creates the schema and its restricted login role, and removes any direct
 * access the role could have to the public schema. Migrations run under the
 * role, and the app connects with the role's credentials.
 */
export async function prepareVerificationSchema(
  client: MigrationClient,
  schema: string
): Promise<PreparedVerificationSchema> {
  if (!isFullStackSchema(schema)) {
    throw new Error(`The schema "${schema}" is not a verification schema.`);
  }
  const role = verificationRoleName(schema);
  const password = randomBytes(24).toString('hex');

  await client.query(`CREATE SCHEMA "${schema}"`);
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
    `ALTER ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`
  );
  await client.query(`GRANT "${role}" TO CURRENT_USER`);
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

  return { schema, role, password };
}

/**
 * Applies verification migrations one transaction at a time under the limited
 * role. The SQL guard rejects cross-schema references before they reach
 * Postgres, and the role blocks them again if a query gets through.
 */
export async function applyVerificationMigrations(
  client: MigrationClient,
  schema: string,
  migrations: SqlMigration[]
): Promise<void> {
  const role = verificationRoleName(schema);
  for (const migration of migrations) {
    const violation = publishedSqlError(migration.sql, schema, 'migration');
    if (violation) throw new Error(`${migration.path}: ${violation}`);
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('search_path', $1, true)", [`"${schema}"`]);
      await client.query(`SET LOCAL ROLE "${role}"`);
      await client.query(migration.sql);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new Error(`${migration.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Drops the verification schema and its restricted login role. */
export async function dropVerificationSchema(
  databaseUrl: string,
  schema: string
): Promise<void> {
  if (!isFullStackSchema(schema)) return;
  const role = verificationRoleName(schema);
  const { connectionString, ssl } = resolvePostgresConnection(databaseUrl);
  const client = new Client({ connectionString, ssl });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query(`REVOKE "${role}" FROM CURRENT_USER`);
    await client.query(`DROP ROLE IF EXISTS "${role}"`);
  } finally {
    await client.end().catch(() => undefined);
  }
}
