/**
 * Runs every saved build that needs it in a sandbox: writes its files to a temp
 * folder, installs the dependencies, runs `tsc --noEmit`, `npm run build` and
 * `npm test`, then runs the real full-stack check (apply SQL migrations to
 * Postgres, start the built app, call its API against Postgres), and posts all
 * real results back. The app saves them on the build with the hash of the files
 * they describe.
 *
 * Usage:
 *   bun scripts/verify-project.ts --all [--base https://...]
 *   bun scripts/verify-project.ts --project proj-abc123
 * Options: --dir <path>  sandbox root (default /tmp/forgepilot-sandbox)
 *          --limit <n>   builds per --all run (default 3, max 10)
 *          --reuse       keep node_modules from the last run
 *          --token <v>   default FORGEPILOT_VERIFY_TOKEN
 *          --workspace <v> default FORGEPILOT_VERIFY_WORKSPACE
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import {
  chooseApiProbe,
  collectSqlMigrations,
  fullStackSchemaName,
} from '../lib/forgepilot/full-stack-check';
import {
  applyVerificationMigrations,
  dropVerificationSchema,
  prepareVerificationSchema,
  verificationAppDatabaseUrl,
} from '../lib/forgepilot/verification-db';
import { resolvePostgresConnection } from '../lib/forgepilot/db';
import { pinManifestContent, planUsesPg } from '../lib/forgepilot/sandbox-manifest';
import type { GeneratedProjectFile } from '../lib/forgepilot/types';
import {
  reusedInstallResult,
  type SandboxCommandResult,
  type SandboxFullStackResult,
} from '../lib/forgepilot/sandbox-verify';

interface Args {
  project: string;
  all: boolean;
  base: string;
  dir: string;
  limit: number;
  reuse: boolean;
  token: string;
  workspace: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    project: '',
    all: false,
    base: 'https://network-x-ai.win',
    dir: '/tmp/forgepilot-sandbox',
    limit: 3,
    reuse: false,
    token: process.env.FORGEPILOT_VERIFY_TOKEN?.trim() ?? '',
    workspace: process.env.FORGEPILOT_VERIFY_WORKSPACE?.trim() ?? '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--project' && next) {
      args.project = next;
      i += 1;
    } else if (flag === '--base' && next) {
      args.base = next;
      i += 1;
    } else if (flag === '--dir' && next) {
      args.dir = next;
      i += 1;
    } else if (flag === '--limit' && next) {
      args.limit = Number.parseInt(next, 10) || args.limit;
      i += 1;
    } else if (flag === '--token' && next) {
      args.token = next;
      i += 1;
    } else if (flag === '--workspace' && next) {
      args.workspace = next;
      i += 1;
    } else if (flag === '--reuse') {
      args.reuse = true;
    } else if (flag === '--all') {
      args.all = true;
    }
  }
  if (!args.all && !args.project) {
    throw new Error('Pass --all, or --project <id> for one build.');
  }
  return args;
}

function headers(args: Args): Record<string, string> {
  return {
    authorization: `Bearer ${args.token}`,
    ...(args.workspace ? { 'x-forgepilot-workspace': args.workspace } : {}),
  };
}

interface PendingBuild {
  id: string;
  name: string;
  files: number;
}

async function pendingBuilds(args: Args): Promise<PendingBuild[] | null> {
  const response = await fetch(`${args.base}/api/verify?limit=${args.limit}`, {
    headers: headers(args),
  });
  if (response.status === 503) {
    console.log(
      'verify: no FORGEPILOT_VERIFY_TOKEN on the server, so the queue cannot be read.'
    );
    return null;
  }
  if (!response.ok) {
    throw new Error(`GET /api/verify returned ${response.status}.`);
  }
  const body = (await response.json()) as {
    pending?: PendingBuild[];
    remaining?: number;
    empty?: number;
  };
  const waiting = body.remaining ?? 0;
  if (waiting > 0) {
    console.log(`verify: ${waiting} more build(s) wait for a later run.`);
  }
  if ((body.empty ?? 0) > 0) {
    console.log(`verify: ${body.empty} build(s) have no files, so there is nothing to verify.`);
  }
  return body.pending ?? [];
}

async function buildFiles(args: Args, id: string): Promise<GeneratedProjectFile[]> {
  const response = await fetch(`${args.base}/api/verify/${id}`, { headers: headers(args) });
  if (!response.ok) {
    throw new Error(`GET /api/verify/${id} returned ${response.status}.`);
  }
  const body = (await response.json()) as { project?: { files?: GeneratedProjectFile[] } };
  return body.project?.files ?? [];
}

function run(
  command: string,
  commandArgs: string[],
  cwd: string,
  timeout: number
): SandboxCommandResult {
  const started = Date.now();
  const result = spawnSync(command, commandArgs, {
    cwd,
    timeout,
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      npm_config_yes: 'true',
    },
  });
  return {
    ok: result.status === 0,
    durationMs: Date.now() - started,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    code: result.status,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Removes database credentials from text that is posted back as diagnostics. */
function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[postgres-url]');
  }
  try {
    const password = decodeURIComponent(new URL(secrets[0] ?? '').password || '');
    if (password) out = out.split(password).join('[redacted]');
  } catch {
    // A value that is not a URL is matched as a whole string only.
  }
  return out;
}

function tailOutput(output: string, limit = 8): string {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-limit)
    .join(' ');
}

function verificationClient(databaseUrl: string): Client {
  const { connectionString, ssl } = resolvePostgresConnection(databaseUrl);
  return new Client({ connectionString, ssl });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForApp(url: string, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetchWithTimeout(url, { headers: { accept: 'text/html' } }, 2500);
    if (response) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status < 500) return response.status;
    }
    await sleep(500);
  }
  return null;
}

async function stopApp(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The process already stopped.
      }
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Runs the real full-stack check: apply every SQL migration to an isolated
 * Postgres schema, start the built app against that schema, and call its API.
 */
export async function runFullStackCheck(
  root: string,
  projectId: string,
  files: GeneratedProjectFile[]
): Promise<SandboxFullStackResult> {
  const databaseUrl = (process.env.FORGEPILOT_VERIFY_DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    const missing = 'FORGEPILOT_VERIFY_DATABASE_URL is not set, so the full-stack check cannot reach Postgres.';
    return {
      migrations: { ok: false, durationMs: 0, output: missing },
      api: {
        ok: false,
        durationMs: 0,
        output: 'The app was not started because Postgres is not configured for the sandbox.',
      },
    };
  }

  const schema = fullStackSchemaName(projectId);
  try {
    return await runFullStackCheckWithSchema(root, files, databaseUrl, schema);
  } finally {
    // The runner's local Postgres is disposable; a cleanup miss never changes
    // the saved check result.
    await dropVerificationSchema(databaseUrl, schema).catch(() => undefined);
  }
}

async function runFullStackCheckWithSchema(
  root: string,
  files: GeneratedProjectFile[],
  databaseUrl: string,
  schema: string
): Promise<SandboxFullStackResult> {
  const migrations = collectSqlMigrations(files);
  const secrets = [databaseUrl];
  const migrationStarted = Date.now();
  let migrationResult: SandboxCommandResult;
  let appDatabaseUrl = '';
  let appPassword = '';

  try {
    const client = verificationClient(databaseUrl);
    await client.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      const prepared = await prepareVerificationSchema(client, schema);
      await applyVerificationMigrations(client, schema, migrations);
      appDatabaseUrl = verificationAppDatabaseUrl(
        databaseUrl,
        schema,
        prepared.role,
        prepared.password
      );
      appPassword = prepared.password;
      secrets.push(appDatabaseUrl, appPassword);
      const tables = await client.query(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
        [schema]
      );
      const tableCount = tables.rows?.length ?? 0;
      migrationResult = {
        ok: true,
        durationMs: Date.now() - migrationStarted,
        output:
          migrations.length > 0
            ? `${migrations.length} SQL migration file(s) applied to Postgres schema ${schema}; ${tableCount} table(s) present.`
            : `No SQL migration files in the build; Postgres schema ${schema} is ready.`,
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  } catch (error) {
    migrationResult = {
      ok: false,
      durationMs: Date.now() - migrationStarted,
      output: redactSecrets(
        `PostgreSQL migration check failed: ${errorMessage(error)}`,
        secrets
      ),
    };
  }

  if (!migrationResult.ok) {
    return {
      migrations: migrationResult,
      api: {
        ok: false,
        durationMs: 0,
        output: 'The app was not started because the PostgreSQL migration check failed.',
      },
    };
  }

  const started = Date.now();
  const probe = chooseApiProbe(files);
  const nextBin = join(root, 'node_modules', '.bin', 'next');
  let apiResult: SandboxCommandResult;

  if (!existsSync(nextBin)) {
    return {
      migrations: migrationResult,
      api: {
        ok: false,
        durationMs: Date.now() - started,
        output: 'The built app cannot start because next is not installed in the generated project.',
      },
    };
  }

  let port = 0;
  try {
    port = await freePort();
  } catch (error) {
    return {
      migrations: migrationResult,
      api: {
        ok: false,
        durationMs: Date.now() - started,
        output: redactSecrets(`Could not reserve a port for the app: ${errorMessage(error)}`, secrets),
      },
    };
  }

  const child = spawn(nextBin, ['start', '-p', String(port)], {
    cwd: root,
    detached: true,
    env: {
      ...process.env,
      CI: '1',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      DATABASE_URL: appDatabaseUrl,
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let appOutput = '';
  child.stdout?.on('data', (chunk: unknown) => {
    appOutput = `${appOutput}${String(chunk)}`.slice(-8000);
  });
  child.stderr?.on('data', (chunk: unknown) => {
    appOutput = `${appOutput}${String(chunk)}`.slice(-8000);
  });
  child.on('error', (error: unknown) => {
    appOutput = `${appOutput}\n${errorMessage(error)}`;
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    const pageStatus = await waitForApp(`${base}/`, 45_000);
    if (pageStatus === null) {
      apiResult = {
        ok: false,
        durationMs: Date.now() - started,
        output: redactSecrets(
          `The built app did not answer GET / on port ${port}. ${tailOutput(appOutput)}`.trim(),
          secrets
        ),
      };
    } else if (pageStatus >= 400) {
      apiResult = {
        ok: false,
        durationMs: Date.now() - started,
        output: `The built app started, but GET / answered HTTP ${pageStatus}.`,
      };
    } else if (!probe) {
      apiResult = {
        ok: true,
        durationMs: Date.now() - started,
        output: `next start answered GET / with HTTP ${pageStatus}; the build has no static GET API route to call.`,
      };
    } else {
      const response = await fetchWithTimeout(
        `${base}${probe.path}`,
        { headers: { accept: 'application/json' } },
        15_000
      );
      const status = response?.status ?? null;
      if (response) await response.body?.cancel().catch(() => undefined);
      apiResult = {
        ok: status !== null && status >= 200 && status < 300,
        durationMs: Date.now() - started,
        output:
          status === null
            ? `The app started (GET / answered HTTP ${pageStatus}), but GET ${probe.path} did not answer.`
            : `next start answered GET / with HTTP ${pageStatus}. Called GET ${probe.path} against Postgres: HTTP ${status}.`,
      };
    }
  } catch (error) {
    apiResult = {
      ok: false,
      durationMs: Date.now() - started,
      output: redactSecrets(`The full-stack app/API check failed: ${errorMessage(error)}`, secrets),
    };
  } finally {
    await stopApp(child);
  }

  return { migrations: migrationResult, api: apiResult };
}

function writeProject(files: GeneratedProjectFile[], root: string): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const file of files) {
    const target = join(root, file.path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, file.content);
  }
}

/**
 * Puts the versions the sandbox installs into a saved build's package.json. A
 * save pins them now, so this covers only a build stored before that: it can
 * name a version npm cannot resolve (typescript@5.7.0 was never published), and
 * then the install stops before tsc or the build can run. The saved files stay
 * as they are; only this copy is repaired.
 */
function pinSavedVersions(root: string, files: GeneratedProjectFile[]): void {
  const file = join(root, 'package.json');
  if (!existsSync(file)) return;
  const pinned = pinManifestContent(readFileSync(file, 'utf8'), planUsesPg(files));
  // A file that is not JSON stops the install on its own; say nothing here.
  if (!pinned?.changed) return;
  writeFileSync(file, pinned.content);
  console.log('verify: saved package versions replaced with the versions the sandbox installs.');
}

async function verifyOne(args: Args, id: string): Promise<boolean> {
  const files = await buildFiles(args, id);
  if (files.length === 0) {
    console.log(`verify: ${id} has no files, so there is nothing to verify.`);
    return true;
  }

  const root = join(args.dir, id);
  writeProject(files, root);
  console.log(`verify: ${id} (${files.length} files) in ${root}`);
  pinSavedVersions(root, files);

  const skipped = (note: string): SandboxCommandResult => ({
    ok: false,
    durationMs: 0,
    output: note,
    code: null,
    ran: false,
  });

  // Reusing node_modules means the dependencies are already present from the
  // last sandbox run. Mark the install as satisfied (with the real note) so
  // tsc, build, tests and the full-stack check still run and save results.
  const install: SandboxCommandResult =
    args.reuse && existsSync(join(root, 'node_modules'))
      ? reusedInstallResult()
      : run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], root, 420_000);
  console.log(`verify: install ${install.ok ? 'ok' : 'failed'} in ${install.durationMs}ms`);

  if (!install.ok) {
    console.log(install.output.slice(-1500));
    if (install.ran !== false) {
      const failedResponse = await fetch(`${args.base}/api/verify/${id}`, {
        method: 'POST',
        headers: { ...headers(args), 'content-type': 'application/json' },
        body: JSON.stringify({
          install,
          tsc: skipped('npm install failed, so tsc did not run.'),
          build: skipped('npm install failed, so next build did not run.'),
        }),
      });
      if (!failedResponse.ok) {
        throw new Error(`POST /api/verify/${id} returned ${failedResponse.status}.`);
      }
      const savedFailed = (await failedResponse.json()) as {
        rows?: Array<{ id: string; status: string; details: string }>;
      };
      for (const row of savedFailed.rows ?? []) {
        console.log(`verify: ${row.status.toUpperCase()} ${row.id} — ${row.details}`);
      }
    }
    return false;
  }

  const tscCommand = join(root, 'node_modules', '.bin', 'tsc');
  const tsc = existsSync(tscCommand)
    ? run(tscCommand, ['--noEmit'], root, 240_000)
    : skipped(
        'tsc is not installed in the generated project: package.json has no typescript dependency.'
      );
  const build = run('npm', ['run', 'build'], root, 600_000);
  // Unit tests, the app start and the full-stack check need the built app.
  const tests = build.ok
    ? run('npm', ['test'], root, 240_000)
    : skipped('next build failed, so npm test did not run.');
  const fullStack = build.ok ? await runFullStackCheck(root, id, files) : undefined;
  console.log(`verify: tsc ${tsc.ok ? 'ok' : 'failed'}, build ${build.ok ? 'ok' : 'failed'}, tests ${tests.ok ? 'ok' : 'failed'} in ${tests.durationMs}ms`);

  const response = await fetch(`${args.base}/api/verify/${id}`, {
    method: 'POST',
    headers: { ...headers(args), 'content-type': 'application/json' },
    body: JSON.stringify({
      install,
      tsc,
      build,
      tests,
      ...(fullStack ? { fullStack } : {}),
    }),
  });
  if (!response.ok) {
    throw new Error(`POST /api/verify/${id} returned ${response.status}.`);
  }
  const saved = (await response.json()) as {
    rows?: Array<{ id: string; status: string; details: string }>;
  };
  for (const row of saved.rows ?? []) {
    console.log(`verify: ${row.status.toUpperCase()} ${row.id} — ${row.details}`);
  }
  return true;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!args.token) {
    console.log('::warning::FORGEPILOT_VERIFY_TOKEN is not set; no build was verified.');
    return;
  }

  const targets = args.all
    ? await pendingBuilds(args)
    : [args.project];
  if (targets === null) return;
  if (targets.length === 0) {
    console.log('verify: every saved build already has a result for its files.');
    return;
  }

  let failures = 0;
  for (const target of targets) {
    const id = typeof target === 'string' ? target : target.id;
    if (!(await verifyOne(args, id))) failures += 1;
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
