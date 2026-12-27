/**
 * Materializes all 100 Founding 100 generated apps into temp folders and runs
 * each app's own `npm test` and TypeScript checker (`tsc --noEmit`).
 *
 * Apps with the same dependency manifest share one `npm install` in a temp
 * folder. A pinned tsx test runner is added to that install so `npm test` uses
 * it locally. This checks the generated package.json dependencies too, without
 * running 100 package installs.
 *
 * Usage:
 *   bun scripts/check-founding-apps.ts
 * Optional:
 *   FOUNDING_APPS_CONCURRENCY=<1-8>  parallel app checks (default 4)
 */
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFoundingProjectFiles } from '../lib/forgepilot/founding-app-files';
import {
  FOUNDING_APP_LIMIT,
  FOUNDING_APPS,
  type FoundingAppBlueprint,
} from '../lib/forgepilot/founding-hundred';

const COMMAND_OUTPUT_LIMIT = 20_000;
const DEFAULT_CONCURRENCY = 4;
// The generated apps run `npx --yes tsx --test ...` in `npm test`. Installing
// the same pinned runner in the shared dependency folder lets npx use it
// locally instead of downloading it for every app.
const TSX_VERSION = '4.23.16';
const requestedConcurrency = Number.parseInt(
  process.env.FOUNDING_APPS_CONCURRENCY ?? '',
  10
);
const CONCURRENCY = Number.isFinite(requestedConcurrency)
  ? Math.max(1, Math.min(8, requestedConcurrency))
  : DEFAULT_CONCURRENCY;

interface CommandResult {
  ok: boolean;
  status: number | null;
  signal: string | null;
  output: string;
}

interface AppResult {
  app: FoundingAppBlueprint;
  dirName: string;
  test: CommandResult;
  tsc: CommandResult;
}

interface AppTarget {
  app: FoundingAppBlueprint;
  dir: string;
}

interface GeneratedManifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  overrides?: Record<string, unknown>;
  [key: string]: unknown;
}

interface DependencyGroup {
  manifest: GeneratedManifest;
  dir: string;
  targets: AppTarget[];
}

function executableName(name: string): string {
  return process.platform === 'win32' ? `${name}.cmd` : name;
}

function runCommand(command: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const finish = (result: Omit<CommandResult, 'output'>): void => {
      if (settled) return;
      settled = true;
      resolvePromise({ ...result, output });
    };
    const append = (chunk: Buffer | string): void => {
      output += chunk.toString();
      if (output.length > COMMAND_OUTPUT_LIMIT) {
        output = output.slice(-COMMAND_OUTPUT_LIMIT);
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (error) => {
      append(`\n${error.message}`);
      finish({ ok: false, status: null, signal: null });
    });
    child.on('close', (status, signal) => {
      finish({ ok: status === 0 && signal === null, status, signal });
    });
  });
}

function statusLabel(result: CommandResult): string {
  if (result.signal) return ` (signal ${result.signal})`;
  if (result.status !== null) return ` (exit ${result.status})`;
  return '';
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.keys(record)
    .sort()
    .reduce<Record<string, unknown>>((sorted, key) => {
      sorted[key] = stableValue(record[key]);
      return sorted;
    }, {});
}

function dependencySignature(manifest: GeneratedManifest): string {
  return JSON.stringify(
    stableValue({
      dependencies: manifest.dependencies ?? {},
      devDependencies: manifest.devDependencies ?? {},
      optionalDependencies: manifest.optionalDependencies ?? {},
      peerDependencies: manifest.peerDependencies ?? {},
      overrides: manifest.overrides ?? {},
    })
  );
}

function writeGeneratedApp(app: FoundingAppBlueprint, dir: string): void {
  for (const file of buildFoundingProjectFiles(app)) {
    const target = resolve(dir, file.path);
    const rel = relative(dir, target);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`${app.name} generated an unsafe file path: ${file.path}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
  for (const required of ['package.json', 'tsconfig.json', 'src/tests/app.test.ts']) {
    if (!existsSync(join(dir, required))) {
      throw new Error(`${app.name} did not generate ${required}`);
    }
  }
}

function readGeneratedManifest(target: AppTarget): GeneratedManifest {
  return JSON.parse(
    readFileSync(join(target.dir, 'package.json'), 'utf8')
  ) as GeneratedManifest;
}

async function installSharedDependencies(groups: DependencyGroup[]): Promise<void> {
  for (const [index, group] of groups.entries()) {
    mkdirSync(group.dir, { recursive: true });
    const installManifest: GeneratedManifest = {
      ...group.manifest,
      name: 'founding-apps-ci-check',
      private: true,
      devDependencies: {
        ...(group.manifest.devDependencies ?? {}),
        tsx: TSX_VERSION,
      },
    };
    writeFileSync(
      join(group.dir, 'package.json'),
      JSON.stringify(installManifest, null, 2)
    );
    const install = await runCommand(
      executableName('npm'),
      ['install', '--include=dev', '--no-audit', '--no-fund', '--loglevel=error'],
      group.dir
    );
    if (!install.ok) {
      throw new Error(
        `npm install failed for generated app dependency set ${index + 1} (${group.targets.length} app(s))${statusLabel(install)}:\n${install.output.trim()}`
      );
    }
    for (const bin of ['tsc', 'tsx']) {
      if (!existsSync(join(group.dir, 'node_modules', '.bin', executableName(bin)))) {
        throw new Error(
          `The generated app dependencies did not install ${bin}; npm test and tsc need it.`
        );
      }
    }
    for (const target of group.targets) {
      symlinkSync(
        join(group.dir, 'node_modules'),
        join(target.dir, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    }
  }
}

async function checkApp(target: AppTarget): Promise<AppResult> {
  const test = await runCommand(executableName('npm'), ['test'], target.dir);
  const tsc = await runCommand(
    join(target.dir, 'node_modules', '.bin', executableName('tsc')),
    ['--noEmit', '-p', 'tsconfig.json'],
    target.dir
  );
  return {
    app: target.app,
    dirName: basename(target.dir),
    test,
    tsc,
  };
}

async function main(): Promise<void> {
  if (FOUNDING_APPS.length !== FOUNDING_APP_LIMIT) {
    throw new Error(
      `Expected ${FOUNDING_APP_LIMIT} Founding 100 apps, found ${FOUNDING_APPS.length}.`
    );
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'forgepilot-founding-apps-'));
  const started = Date.now();
  try {
    const targets: AppTarget[] = FOUNDING_APPS.map((app, index) => {
      const dir = join(
        tempRoot,
        `${String(index + 1).padStart(3, '0')}-${app.id}`
      );
      mkdirSync(dir, { recursive: true });
      writeGeneratedApp(app, dir);
      return { app, dir };
    });

    const groupsBySignature = new Map<string, DependencyGroup>();
    for (const target of targets) {
      const manifest = readGeneratedManifest(target);
      const signature = dependencySignature(manifest);
      let group = groupsBySignature.get(signature);
      if (!group) {
        group = {
          manifest,
          dir: join(tempRoot, `deps-${groupsBySignature.size + 1}`),
          targets: [],
        };
        groupsBySignature.set(signature, group);
      }
      group.targets.push(target);
    }
    const groups = [...groupsBySignature.values()];
    console.log(
      `Installing generated app dependencies for ${groups.length} dependency set(s) across ${targets.length} apps...`
    );
    await installSharedDependencies(groups);

    console.log(
      `Checking ${targets.length} Founding 100 generated apps with npm test and tsc --noEmit...`
    );
    const results: AppResult[] = new Array<AppResult>(targets.length);
    const record = async (index: number): Promise<void> => {
      const result = await checkApp(targets[index]);
      results[index] = result;
      const passed = result.test.ok && result.tsc.ok;
      const status = passed ? 'PASS' : 'FAIL';
      const testStatus = result.test.ok
        ? 'ok'
        : `failed${statusLabel(result.test)}`;
      const tscStatus = result.tsc.ok
        ? 'ok'
        : `failed${statusLabel(result.tsc)}`;
      console.log(
        `[${String(index + 1).padStart(3, ' ')}/${targets.length}] ${status} ${result.app.name}: npm test ${testStatus}, tsc --noEmit ${tscStatus}`
      );
    };

    // Run the first app on its own before parallel workers start, so any
    // one-time tool warm-up finishes before the rest run together.
    await record(0);
    let next = 1;
    const workers = Array.from(
      { length: Math.min(CONCURRENCY, targets.length - 1) },
      async () => {
        while (next < targets.length) {
          const index = next;
          next += 1;
          await record(index);
        }
      }
    );
    await Promise.all(workers);

    const failures = results.filter(
      (result) => !result.test.ok || !result.tsc.ok
    );
    if (failures.length > 0) {
      console.error(`\n${failures.length} Founding 100 app(s) failed:`);
      for (const failure of failures) {
        console.error(`\n=== ${failure.dirName} (${failure.app.name}) ===`);
        if (!failure.test.ok) {
          console.error(`--- npm test failed${statusLabel(failure.test)} ---`);
          console.error(failure.test.output.trim());
        }
        if (!failure.tsc.ok) {
          console.error(
            `--- tsc --noEmit failed${statusLabel(failure.tsc)} ---`
          );
          console.error(failure.tsc.output.trim());
        }
      }
      process.exitCode = 1;
      return;
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `All ${results.length} Founding 100 generated apps passed npm test and tsc --noEmit in ${seconds}s.`
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const entryPoint = process.argv[1];
if (entryPoint && resolve(entryPoint) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.stack ?? error.message : String(error)
    );
    process.exitCode = 1;
  });
}
