/**
 * Checks the published previews the platform itself cannot read.
 *
 * A Worker's fetch to a workers.dev preview never reaches that Worker, so the
 * app records a publish as pending. This runner is outside Cloudflare: it
 * fetches each pending preview URL and posts what it saw back, which settles
 * the publish as deployed or failed.
 *
 * Usage:
 *   bun scripts/verify-preview.ts [--base https://...] [--token <v>] [--workspace <v>]
 * Options: --token default FORGEPILOT_VERIFY_TOKEN
 *          --workspace default FORGEPILOT_VERIFY_WORKSPACE
 */
import type { ApiProbe } from '../lib/forgepilot/full-stack-check';
import {
  fetchPostPublishApiEvidence,
  type PreviewEvidence,
} from '../lib/forgepilot/preview-verify';

interface Args {
  base: string;
  token: string;
  workspace: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    base: 'https://multi-agent1.eugenemcmillian26.workers.dev',
    token: process.env.FORGEPILOT_VERIFY_TOKEN?.trim() ?? '',
    workspace: process.env.FORGEPILOT_VERIFY_WORKSPACE?.trim() ?? '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--base' && next) {
      args.base = next;
      i += 1;
    } else if (flag === '--token' && next) {
      args.token = next;
      i += 1;
    } else if (flag === '--workspace' && next) {
      args.workspace = next;
      i += 1;
    }
  }
  return args;
}

function headers(args: Args): Record<string, string> {
  return {
    authorization: `Bearer ${args.token}`,
    ...(args.workspace ? { 'x-forgepilot-workspace': args.workspace } : {}),
  };
}

interface PendingPreview {
  projectId: string;
  deploymentId: string;
  url: string;
  workspaceId: string;
  api?: ApiProbe;
}

async function readText(url: string): Promise<{ status: number | null; contentType: string; body: string }> {
  try {
    const response = await fetch(url, {
      headers: { accept: 'text/html,application/javascript,text/css,*/*' },
      signal: AbortSignal.timeout(20_000),
    });
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      body: await response.text().catch(() => ''),
    };
  } catch {
    // Nothing answered: the check reports a null status, not a guess.
    return { status: null, contentType: '', body: '' };
  }
}

/** What a page needs before it counts as live: shell, script and rules. */
async function evidenceFor(url: string, api?: ApiProbe): Promise<PreviewEvidence> {
  const base = url.replace(/\/+$/, '');
  const shell = await readText(`${base}/`);
  const script = await readText(`${base}/assets/app.js`);
  const stylesheet = await readText(`${base}/assets/app.css`);

  return {
    httpStatus: shell.status,
    contentType: shell.contentType,
    hasMountPoint: /id="root"/.test(shell.body),
    appScriptStatus: script.status,
    appScriptBoots: /createRoot/.test(script.body),
    stylesheetStatus: stylesheet.status,
    stylesheetHasRules: stylesheet.body.replace(/\/\*[\s\S]*?\*\//g, '').trim() !== '',
    ...(api ? { api: await fetchPostPublishApiEvidence(base, api) } : {}),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (!args.token) {
    console.log('::warning::FORGEPILOT_VERIFY_TOKEN is not set; no publish was checked.');
    return;
  }

  const queueResponse = await fetch(`${args.base}/api/deploy/verify`, { headers: headers(args) });
  if (!queueResponse.ok) {
    // Report what the server said: a 503 is either a missing token or a failed
    // read, and guessing the wrong one hides the real cause.
    const detail = await queueResponse.text().catch(() => '');
    throw new Error(
      `GET /api/deploy/verify returned ${queueResponse.status}: ${detail.slice(0, 200)}`
    );
  }
  const queue = (await queueResponse.json()) as { pending?: PendingPreview[] };
  const pending = queue.pending ?? [];
  if (pending.length === 0) {
    console.log('preview-check: no publish waits for a check.');
    return;
  }

  let failures = 0;
  for (const entry of pending) {
    const evidence = await evidenceFor(entry.url, entry.api);
    const saved = await fetch(`${args.base}/api/deploy/verify`, {
      method: 'POST',
      headers: { ...headers(args), 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: entry.projectId,
        deploymentId: entry.deploymentId,
        workspaceId: entry.workspaceId,
        evidence,
      }),
    });
    if (!saved.ok) {
      console.log(
        `preview-check: ${entry.projectId} could not be saved (HTTP ${saved.status}).`
      );
      failures += 1;
      continue;
    }
    const result = (await saved.json()) as { status?: string; notes?: string };
    console.log(`preview-check: ${entry.projectId} ${result.status ?? 'saved'} — ${entry.url}`);
  }

  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
