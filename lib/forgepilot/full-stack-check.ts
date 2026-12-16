/**
 * Small, dependency-free helpers for the sandbox full-stack check: pick the
 * API route to call, collect the SQL migrations and name an isolated Postgres
 * schema. The runner executes them; unit tests cover this logic without a
 * database or a browser.
 */

export interface SqlMigration {
  path: string;
  sql: string;
}

/** Every non-empty `.sql` file in the checkpoint, in natural path order. */
export function collectSqlMigrations(
  files: Array<{ path: string; content: string }>
): SqlMigration[] {
  return files
    .filter((file) => /\.sql$/i.test(file.path) && file.content.trim().length > 0)
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
    .map((file) => ({ path: file.path, sql: file.content }));
}

/** A safe Postgres schema name for one verification run. */
export function fullStackSchemaName(projectId: string): string {
  const normalized = projectId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `fp_verify_${normalized || 'app'}`.slice(0, 63).replace(/_+$/, '');
}

/** True when the name is a valid schema from `fullStackSchemaName`. */
export function isFullStackSchema(schema: string): boolean {
  return /^fp_verify_[a-z0-9_]{1,53}$/.test(schema);
}

export interface ApiProbe {
  /** URL path of the route, for example /api/items. */
  path: string;
  usesDatabase: boolean;
}

const API_ROUTE_FILE = /^(?:src\/)?app\/api(?:\/(.*))?\/route\.(?:ts|tsx|js|jsx)$/;
const DATABASE_USE =
  /\b(?:DATABASE_URL|new\s+Pool|from\s+['"]pg['"]|require\s*\(\s*['"]pg['"]\s*\)|drizzle-orm)\b/;

function exportsGet(content: string): boolean {
  return (
    /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+GET\b/.test(content) ||
    /\bexport\s*\{[^}]*\bGET\b/.test(content)
  );
}

/**
 * Chooses the static GET API route the full-stack check calls. A route that
 * reads or writes Postgres comes first, then stable path order.
 */
export function chooseApiProbe(
  files: Array<{ path: string; content: string }>
): ApiProbe | null {
  const probes: ApiProbe[] = [];
  for (const file of files) {
    const match = API_ROUTE_FILE.exec(file.path);
    if (!match) continue;
    const segments = (match[1] ?? '').split('/').filter(Boolean);
    if (segments.some((segment) => segment.includes('['))) continue;
    if (!exportsGet(file.content)) continue;
    probes.push({
      path: `/api${segments.length > 0 ? `/${segments.join('/')}` : ''}`,
      usesDatabase: DATABASE_USE.test(file.content),
    });
  }
  probes.sort(
    (a, b) => Number(b.usesDatabase) - Number(a.usesDatabase) || a.path.localeCompare(b.path)
  );
  return probes[0] ?? null;
}

/**
 * Points the generated app at the isolated schema. The URL keeps the same host
 * and credentials as the runner database; only the startup `search_path`
 * changes, so every unqualified table the app queries is inside the schema.
 */
export function scopedVerificationDatabaseUrl(databaseUrl: string, schema: string): string {
  const parsed = new URL(databaseUrl);
  parsed.searchParams.set('options', `-c search_path=${schema}`);
  return parsed.toString();
}
