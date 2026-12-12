/**
 * Runs every saved build that needs it in a sandbox: writes its files to a temp
 * folder, installs the dependencies, runs `tsc --noEmit` and `npm run build`,
 * and posts both real results back. The app saves them on the build with the
 * hash of the files they describe.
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
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pinManifestVersions } from '../lib/forgepilot/sandbox-manifest';
import type { GeneratedProjectFile } from '../lib/forgepilot/types';
import type { SandboxCommandResult } from '../lib/forgepilot/sandbox-verify';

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
    base: 'https://multi-agent1.eugenemcmillian26.workers.dev',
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
 * Puts the versions the sandbox installs into a saved build's package.json. An
 * old build can pin a version npm cannot resolve (typescript@5.7.0 was never
 * published), and then the install stops before tsc or the build can run. The
 * saved files stay as they are; only this copy is repaired.
 */
function pinSavedVersions(root: string): void {
  const file = join(root, 'package.json');
  if (!existsSync(file)) return;
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    // A file that is not JSON stops the install on its own; say nothing here.
    return;
  }
  const pinned = pinManifestVersions(manifest);
  if (!pinned.changed) return;
  writeFileSync(file, `${JSON.stringify(pinned.manifest, null, 2)}\n`);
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
  pinSavedVersions(root);

  if (!args.reuse || !existsSync(join(root, 'node_modules'))) {
    const install = run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], root, 420_000);
    console.log(`verify: install ${install.ok ? 'ok' : 'failed'} in ${install.durationMs}ms`);
    if (!install.ok) {
      console.log(install.output.slice(-1500));
      return false;
    }
  }

  const tscCommand = join(root, 'node_modules', '.bin', 'tsc');
  const tsc = existsSync(tscCommand)
    ? run(tscCommand, ['--noEmit'], root, 240_000)
    : {
        ok: false,
        durationMs: 0,
        output:
          'tsc is not installed in the generated project: package.json has no typescript dependency.',
        code: null,
      };
  const build = run('npm', ['run', 'build'], root, 600_000);

  const response = await fetch(`${args.base}/api/verify/${id}`, {
    method: 'POST',
    headers: { ...headers(args), 'content-type': 'application/json' },
    body: JSON.stringify({ tsc, build }),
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

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
