import { NextResponse } from 'next/server';
import { Client } from 'pg';
import { getDatabaseUrl, resolvePostgresConnection } from '@/lib/forgepilot/db';
import {
  publishedDbSecret,
  publishedProjectSchema,
  publishedSqlError,
  scopePublishedTransaction,
  verifyPublishedDbToken,
} from '@/lib/forgepilot/published-db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Runs one SQL statement for a published build inside the project's own
 * schema. The published Worker calls this route over its PLATFORM service
 * binding with an HMAC token derived from the project id, so no database
 * credentials leave the platform. Each transaction switches to the project's
 * restricted Postgres role after a strict SQL check, so generated code cannot
 * read or change another schema or the platform's tables.
 */
export async function POST(request: Request) {
  const secret = await publishedDbSecret();
  if (!secret) {
    return NextResponse.json(
      { error: 'The published database is not configured.' },
      { status: 503 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Request body must be a JSON object.' }, { status: 400 });
  }
  const payload = body as { projectId?: unknown; sql?: unknown; params?: unknown };
  const projectId = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(projectId)) {
    return NextResponse.json({ error: 'A valid projectId is required.' }, { status: 400 });
  }
  const schema = publishedProjectSchema(projectId);
  const token = request.headers.get('x-forgepilot-db-token') ?? '';
  if (!verifyPublishedDbToken(projectId, token, secret)) {
    return NextResponse.json({ error: 'The database token is not valid.' }, { status: 401 });
  }
  const sql = typeof payload.sql === 'string' ? payload.sql : '';
  if (!sql.trim() || sql.length > 100_000) {
    return NextResponse.json({ error: 'A SQL statement is required.' }, { status: 400 });
  }
  const params = payload.params === undefined ? [] : payload.params;
  if (!Array.isArray(params) || params.length > 200) {
    return NextResponse.json({ error: 'Query parameters must be an array.' }, { status: 400 });
  }
  const violation = publishedSqlError(sql, schema, 'query');
  if (violation) {
    return NextResponse.json({ error: violation }, { status: 400 });
  }

  const databaseUrl = await getDatabaseUrl();
  if (!databaseUrl) {
    return NextResponse.json({ error: 'The published database is not configured.' }, { status: 503 });
  }
  const { connectionString, ssl } = resolvePostgresConnection(databaseUrl);
  const client = new Client({ connectionString, ssl });
  try {
    await client.connect();
    await client.query('BEGIN');
    try {
      // Transaction-local search_path and role: a session-level SET can leak
      // through a transaction pooler and change the platform's next query.
      await scopePublishedTransaction(client, schema);
      const result = await client.query({ text: sql, values: params });
      await client.query('COMMIT');
      return NextResponse.json(
        { rows: result.rows, rowCount: result.rowCount ?? 0 },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The database query failed.';
    const code =
      error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    const unavailable =
      typeof code === 'string' &&
      (code.startsWith('08') || code === '57P03' || code === '53300');
    return NextResponse.json({ error: message }, { status: unavailable ? 503 : 400 });
  } finally {
    await client.end().catch(() => undefined);
  }
}
