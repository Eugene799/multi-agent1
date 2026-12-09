/**
 * Runs a saved build in a sandbox: writes its files to a temp folder, installs
 * the dependencies, runs `tsc --noEmit` and `npm run build`, then saves the two
 * real results into the build's verification rows.
 *
 * Usage:
 *   bun scripts/verify-project.ts --project proj-abc123 [--base https://...]
 *     [--cookie /tmp/prod.jar] [--dir /tmp/forgepilot-sandbox] [--reuse]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  mergeSandboxRows,
  sandboxCheckRows,
  type SandboxCommandResult,
} from '../lib/forgepilot/sandbox-verify';
import type { BuildProject } from '../lib/forgepilot/types';
import type { PlatformStateInput } from '../lib/forgepilot/store';

interface Args {
  project: string;
  base: string;
  cookie: string;
  dir: string;
  reuse: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    project: '',
    base: 'https://multi-agent1.eugenemcmillian26.workers.dev',
    cookie: '/tmp/prod.jar',
    dir: '/tmp/forgepilot-sandbox',
    reuse: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--project' && next) args.project = next, (i += 1);
    else if (flag === '--base' && next) args.base = next, (i += 1);
    else if (flag === '--cookie' && next) args.cookie = next, (i += 1);
    else if (flag === '--dir' && next) args.dir = next, (i += 1);
    else if (flag === '--reuse') args.reuse = true;
  }
  if (!args.project) {
    throw new Error(
      'Pass --project <id>. The id is in the build URL and in the build history list.'
    );
  }
  return args;
}

/** Netscape cookie files keep the name in field 6 and the value in field 7. */
function readCookieHeader(file: string): string {
  if (!existsSync(file)) {
    throw new Error(`No cookie file at ${file}. Sign in and save a cookie jar there.`);
  }
  const pairs = readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.replace(/^#HttpOnly_/, ''))
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.split('\t'))
    .filter((fields) => fields.length >= 7)
    .map((fields) => `${fields[5]}=${fields[6]}`);
  if (pairs.length === 0) throw new Error(`${file} holds no cookies.`);
  return pairs.join('; ');
}

async function loadState(args: Args, cookie: string): Promise<PlatformStateInput> {
  const response = await fetch(`${args.base}/api/projects`, {
    headers: { cookie },
  });
  if (!response.ok) {
    throw new Error(`GET /api/projects returned ${response.status}.`);
  }
  return (await response.json()) as PlatformStateInput;
}

function run(command: string, commandArgs: string[], cwd: string, timeout: number): SandboxCommandResult {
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
  };
}

function writeProject(project: BuildProject, root: string): void {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  for (const file of project.files) {
    const target = join(root, file.path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, file.content);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cookie = readCookieHeader(args.cookie);
  const state = await loadState(args, cookie);
  const project = state.projects.find((entry) => entry.id === args.project);
  if (!project) {
    throw new Error(`No build ${args.project} in this workspace.`);
  }

  const root = join(args.dir, project.id);
  writeProject(project, root);
  console.log(`sandbox: ${root} (${project.files.length} files)`);

  if (!args.reuse || !existsSync(join(root, 'node_modules'))) {
    console.log('sandbox: npm install');
    const install = run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], root, 420_000);
    console.log(`sandbox: install ${install.ok ? 'ok' : 'failed'} in ${install.durationMs}ms`);
    if (!install.ok) {
      console.log(install.output.slice(-2000));
      process.exitCode = 1;
      return;
    }
  }

  console.log('sandbox: tsc --noEmit');
  const tsc = run(join(root, 'node_modules', '.bin', 'tsc'), ['--noEmit'], root, 240_000);
  console.log(`sandbox: tsc ${tsc.ok ? 'ok' : 'errors'} in ${tsc.durationMs}ms`);

  console.log('sandbox: npm run build');
  const build = run('npm', ['run', 'build'], root, 600_000);
  console.log(`sandbox: build ${build.ok ? 'ok' : 'failed'} in ${build.durationMs}ms`);

  const rows = sandboxCheckRows({ tsc, build });
  const updated: BuildProject = {
    ...project,
    checks: mergeSandboxRows(project.checks, rows),
  };
  const payload: PlatformStateInput = {
    ...state,
    projects: state.projects.map((entry) => (entry.id === updated.id ? updated : entry)),
  };

  const save = await fetch(`${args.base}/api/projects`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!save.ok) {
    throw new Error(`POST /api/projects returned ${save.status}: ${(await save.text()).slice(0, 400)}`);
  }

  for (const row of rows) {
    console.log(`${row.status.toUpperCase()} ${row.name} — ${row.details}`);
    if (row.diagnostics) console.log(row.diagnostics.split('\n').slice(0, 4).join('\n'));
  }
  console.log(`saved: ${args.base} build ${updated.id}`);
  if (rows.some((row) => row.status === 'failed')) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
