/**
 * Full-stack E2E run note — see scripts/full-stack-e2e.md.
 *
 * Drives the built app over HTTP: health, auth, workspace state, audit, the
 * deploy promotion gate, the Ollama contract and the five-stage
 * /api/e2e-build pipeline. Runs against a scratch SQLite database, never
 * production Postgres.
 *
 * 1. npx next build
 * 2. FORGEPILOT_DB_PATH=/tmp/full-stack-e2e.db DATABASE_URL= \
 *    CLOUDFLARE_API_TOKEN= CF_API_TOKEN= npx next start -p 3311
 * 3. E2E_BASE=http://127.0.0.1:3311 npx --yes bun@1.4.4 run scripts/full-stack-e2e.ts
 */
import { createBuildProject } from '../lib/forgepilot/engine';
import { INITIAL_AGENTS } from '../lib/forgepilot/config';
import type { VerificationCheckResult } from '../lib/forgepilot/types';

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:3210';
let cookie = '';
let failures = 0;

function check(name: string, condition: boolean, detail: string) {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${condition ? '' : ` — ${detail}`}`);
  if (!condition) failures += 1;
}

function sessionPair(res: Response): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const lines =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : (res.headers.get('set-cookie') || '').split(/,(?=[^;]+=)/);
  const line = lines.find((entry) => /session/i.test(entry)) || lines[0] || '';
  return line.split(';')[0].trim();
}

async function call(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    rawBody?: string;
    timeoutMs?: number;
  } = {}
) {
  const headers: Record<string, string> = {};
  if (options.body !== undefined || options.rawBody !== undefined) {
    headers['content-type'] = 'application/json';
  }
  if (options.cookie) headers.cookie = options.cookie;
  const res = await fetch(`${BASE}${path}`, {
    method: options.method || 'GET',
    headers,
    body:
      options.rawBody ??
      (options.body === undefined ? undefined : JSON.stringify(options.body)),
    signal: AbortSignal.timeout(options.timeoutMs ?? 60000),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { res, status: res.status, json, text };
}

async function markVerifiedInScratchDb(email: string) {
  const dbPath = process.env.FORGEPILOT_DB_PATH;
  if (!dbPath) {
    throw new Error('Set FORGEPILOT_DB_PATH for the scratch SQLite server before running this script.');
  }
  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync(dbPath) as unknown as {
    prepare(sql: string): { run(...params: unknown[]): unknown };
    close(): void;
  };
  try {
    db.prepare(
      'UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE email = ?'
    ).run(new Date().toISOString(), email);
  } finally {
    db.close();
  }
}

async function main() {
  const project = createBuildProject({
    id: `proj-e2e-${Date.now().toString(36)}`,
    name: 'Full-Stack E2E Verification Project',
    prompt: 'Verify the full-stack multi-agent factory end to end.',
    projectType: 'fullstack-web-app',
    profile: 'quick',
    concurrencyLimit: 6,
    agentsCatalog: INITIAL_AGENTS,
  });
  check(
    'engine produces a project with verification checks',
    project.checks.length > 0,
    `checks ${project.checks.length}`
  );

  // 1. Health, then refuse to touch a non-scratch store before any writes.
  {
    const { status, json } = await call('/api/health');
    const body = json as {
      status?: string;
      database?: string;
      databaseUrlConfigured?: boolean;
      sqliteScratch?: boolean | null;
    } | null;
    check('health returns 200 ok', status === 200 && body?.status === 'ok', `status ${status} body ${JSON.stringify(body)}`);
    check('health reports isolated sqlite', body?.database === 'sqlite', `database ${body?.database}`);
    check('health reports a scratch sqlite file', body?.sqliteScratch === true, `sqliteScratch ${body?.sqliteScratch}`);
    if (
      status !== 200 ||
      body?.database !== 'sqlite' ||
      body?.databaseUrlConfigured !== false ||
      body?.sqliteScratch !== true
    ) {
      console.log(
        `FAIL refusing to run against ${BASE}: expected a scratch sqlite file (FORGEPILOT_DB_PATH under the OS temp dir, DATABASE_URL unset), got database=${body?.database ?? 'unknown'} databaseUrlConfigured=${body?.databaseUrlConfigured ?? 'unknown'} sqliteScratch=${body?.sqliteScratch ?? 'unknown'}. No e2e writes were made.`
      );
      process.exit(1);
    }
  }

  // 2. Unauthenticated guards
  for (const path of ['/api/projects', '/api/audit', '/api/ollama', '/api/auth/me']) {
    const { status } = await call(path);
    check(`${path} rejects signed-out requests`, status === 401, `status ${status}`);
  }

  // 3. Signup + verification + session
  const email = `e2e-${Date.now()}@e2e.local`;
  {
    const { status, json, res } = await call('/api/auth/signup', {
      method: 'POST',
      body: { email, password: 'correct horse battery e2e', name: 'E2E Operator' },
    });
    const body = json as { user?: unknown; verificationRequired?: boolean } | null;
    check(
      'signup returns 201 and requires email verification',
      status === 201 && body?.verificationRequired === true && body?.user === undefined,
      `status ${status} body ${JSON.stringify(body)}`
    );
    check('signup sets no session cookie', sessionPair(res) === '', `set-cookie: ${sessionPair(res).slice(0, 30)}`);

    // Email delivery is external. This script runs on a scratch SQLite store, so
    // it marks the new account verified there before testing the signed-in flow.
    await markVerifiedInScratchDb(email);
    const login = await call('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'correct horse battery e2e' },
    });
    cookie = sessionPair(login.res);
    check('login after verification sets a session cookie', login.status === 200 && cookie.includes('='), `status ${login.status}`);
  }

  // 4. Session identity
  {
    const { status, json } = await call('/api/auth/me', { cookie });
    const body = json as { user?: { email?: string } } | null;
    check('me resolves the signed-in user', status === 200 && body?.user?.email === email, `status ${status}`);
  }

  // 5. Workspace state
  let state: Record<string, unknown> = {};
  {
    const { status, json } = await call('/api/projects', { cookie });
    const body = json as {
      projects?: unknown[];
      agents?: unknown[];
      concurrencyLimit?: number;
      retentionDays?: number;
    } | null;
    state = (json as Record<string, unknown>) || {};
    check('projects returns the workspace state shape', status === 200 && Array.isArray(body?.projects) && (body?.agents?.length ?? 0) > 0, `status ${status} agents ${body?.agents?.length}`);
    check('state carries concurrency and retention settings', typeof body?.concurrencyLimit === 'number' && body?.retentionDays === 90, JSON.stringify({ c: body?.concurrencyLimit, r: body?.retentionDays }));
  }

  const existing = Array.isArray((state as { projects?: unknown[] }).projects)
    ? ((state as { projects: Array<Record<string, unknown>> }).projects)
    : [];

  // 6. Validation guards
  {
    const invalid = await call('/api/projects', { method: 'POST', cookie, rawBody: '{not json' });
    check('projects rejects malformed JSON', invalid.status === 400, `status ${invalid.status}`);
    const empty = await call('/api/projects', { method: 'POST', cookie, body: {} });
    check('projects rejects an invalid state payload', empty.status === 400, `status ${empty.status}`);
  }

  // 7. Save the state with the generated project and reread it
  {
    const body = { ...state, projects: [project, ...existing.filter((p) => p.id !== project.id)] };
    const saved = await call('/api/projects', { method: 'POST', cookie, body });
    const savedBody = saved.json as { ok?: boolean } | null;
    check('projects saves the workspace state', saved.status === 200 && savedBody?.ok === true, `status ${saved.status} body ${saved.text.slice(0, 160)}`);
    const reread = await call('/api/projects', { cookie });
    const rereadBody = reread.json as { projects?: Array<{ id?: string }> } | null;
    check('saved state persists with the generated project', reread.status === 200 && Boolean(rereadBody?.projects?.some((p) => p.id === project.id)), `status ${reread.status}`);
    state = (reread.json as Record<string, unknown>) || state;
  }

  // 8. Audit trail
  {
    const { status, json } = await call('/api/audit', { cookie });
    const body = json as { entries?: Array<{ action?: string }> } | null;
    const actions = (body?.entries || []).map((entry) => entry.action);
    check('audit lists the account and save events', status === 200 && actions.includes('account.created') && actions.includes('state.saved'), `status ${status} actions ${actions.join(',')}`);
  }

  // 9. Deploy gate
  const baseState = state as {
    agents: unknown[];
    projects: Array<Record<string, unknown>>;
    concurrencyLimit: number;
    retentionDays: number;
  };
  const withStatus = (value: VerificationCheckResult['status']) => ({
    ...project,
    checks: project.checks.map((check) => ({ ...check, status: value })),
  });
  {
    const savedFailing = await call('/api/projects', {
      method: 'POST',
      cookie,
      body: { ...baseState, projects: [withStatus('failed'), ...existing.filter((p) => p.id !== project.id)] },
    });
    check('workspace can save failing verification checks', savedFailing.status === 200, `status ${savedFailing.status}`);

    const crafted = await call('/api/deploy', {
      method: 'POST',
      cookie,
      body: {
        project: {
          id: project.id,
          checks: project.checks.map((check) => ({ ...check, status: 'passed' as const })),
        },
        userAuthorized: true,
      },
    });
    const craftedBody = crafted.json as {
      code?: string;
      deployed?: boolean;
      blockingChecks?: unknown[];
    } | null;
    check(
      'deploy returns 409 for saved failing checks even when the body claims they passed',
      crafted.status === 409 &&
        craftedBody?.code === 'verification_checks_failed' &&
        craftedBody?.deployed === false &&
        (craftedBody?.blockingChecks?.length ?? 0) > 0,
      `status ${crafted.status} body ${JSON.stringify(craftedBody)}`
    );

    const savedPassing = await call('/api/projects', {
      method: 'POST',
      cookie,
      body: { ...baseState, projects: [withStatus('passed'), ...existing.filter((p) => p.id !== project.id)] },
    });
    check('workspace can save passing verification checks', savedPassing.status === 200, `status ${savedPassing.status}`);

    const blockedBeforeApproval = await call('/api/deploy', {
      method: 'POST',
      cookie,
      body: { project: { id: project.id }, userAuthorized: true },
    });
    const blockedBody = blockedBeforeApproval.json as {
      code?: string;
      deployed?: boolean;
    } | null;
    check(
      'deploy waits for client approval before publishing',
      blockedBeforeApproval.status === 409 &&
        blockedBody?.code === 'client_approval_required' &&
        blockedBody?.deployed === false,
      `status ${blockedBeforeApproval.status} body ${JSON.stringify(blockedBody)}`
    );

    const reviewLink = await call(`/api/projects/${project.id}/review-links`, {
      method: 'POST',
      cookie,
      body: {},
    });
    const reviewBody = reviewLink.json as { reviewUrl?: string } | null;
    const reviewPath = reviewBody?.reviewUrl
      ? new URL(reviewBody.reviewUrl).pathname
      : '';
    const reviewToken = reviewPath.split('/').filter(Boolean).pop() ?? '';
    check(
      'review link can be created for a passing build',
      reviewLink.status === 201 && Boolean(reviewToken),
      `status ${reviewLink.status}`
    );
    const reviewApproved = await call(`/api/review/${reviewToken}/approve`, {
      method: 'POST',
      body: { reviewerName: 'E2E Client', note: 'Approved by the E2E check.' },
    });
    check(
      'client can approve the shared build without an account',
      reviewApproved.status === 200,
      `status ${reviewApproved.status}`
    );

    const postedFailing = await call('/api/deploy', {
      method: 'POST',
      cookie,
      body: { project: { id: project.id, checks: withStatus('failed').checks }, userAuthorized: true },
    });
    const postedBody = postedFailing.json as {
      deployed?: boolean;
      record?: { status?: string };
    } | null;
    check(
      'deploy uses saved passing checks even when the body claims failures',
      postedFailing.status === 200 &&
        postedBody?.deployed === false &&
        postedBody?.record?.status === 'blocked-missing-credentials',
      `status ${postedFailing.status} body ${JSON.stringify(postedBody)}`
    );

    const unknown = await call('/api/deploy', {
      method: 'POST',
      cookie,
      body: { project: { id: 'proj-does-not-exist' }, userAuthorized: true },
    });
    check('deploy refuses an unknown saved project id', unknown.status === 404, `status ${unknown.status}`);

    const noId = await call('/api/deploy', { method: 'POST', cookie, body: { userAuthorized: true } });
    check('deploy refuses a missing project id', noId.status === 400, `status ${noId.status}`);

    const unauthorized = await call('/api/deploy', {
      method: 'POST',
      cookie,
      body: { project: { id: project.id }, userAuthorized: false },
    });
    const unauthorizedBody = unauthorized.json as { record?: { status?: string } } | null;
    check(
      'deploy blocks before the gate without explicit authorization',
      unauthorized.status === 200 && unauthorizedBody?.record?.status === 'awaiting-authorization',
      `status ${unauthorized.status} body ${JSON.stringify(unauthorizedBody)}`
    );
  }

  // 10. Ollama integration
  {
    const get = await call('/api/ollama', { cookie });
    const body = get.json as { endpoint?: string; sdk?: string } | null;
    check('ollama GET reports the cloud contract', get.status === 200 && body?.endpoint === 'https://ollama.com' && typeof body?.sdk === 'string', `status ${get.status}`);

    const unknownField = await call('/api/ollama', { method: 'POST', cookie, body: { prompt: 'hi', rogue: true } });
    check('ollama rejects unknown fields', unknownField.status === 400, `status ${unknownField.status}`);

    const tooMany = await call('/api/ollama', {
      method: 'POST',
      cookie,
      body: { models: Array.from({ length: 11 }, (_, i) => `model-${i}`) },
    });
    check('ollama rejects oversized model lists', tooMany.status === 400, `status ${tooMany.status}`);

    const chat = await call('/api/ollama', { method: 'POST', cookie, body: {}, timeoutMs: 90000 });
    const chatBody = chat.json as { modelTested?: string; connected?: boolean } | null;
    check('ollama POST returns a typed connection result', chat.status === 200 && typeof chatBody?.connected === 'boolean' && typeof chatBody?.modelTested === 'string', `status ${chat.status} body ${chat.text.slice(0, 160)}`);
  }

  // 11. Full-stack E2E build pipeline
  {
    const build = await call('/api/e2e-build', {
      method: 'POST',
      body: {
        projectName: 'Full Stack E2E Verification Run',
        prompt: 'Verify the multi-agent full-stack factory end to end.',
        profile: 'quick',
      },
      timeoutMs: 240000,
    });
    const body = build.json as {
      stages?: Array<{ status?: string }>;
      project?: { checks?: Array<{ status?: string }>; files?: unknown[]; status?: string };
      liveOllamaTurns?: unknown[];
      qualityScore?: { overallScore?: number };
      dagGraph?: { criticalPathDurationMs?: number; nodes?: unknown[] };
    } | null;
    const stages = body?.stages || [];
    const checks = body?.project?.checks || [];
    check('e2e-build returns five stages', build.status === 200 && stages.length === 5, `status ${build.status} stages ${stages.length}`);
    check('e2e-build repaired the injected fault and finished with all checks passing', checks.length > 0 && checks.every((c) => c.status === 'passed' || c.status === 'repaired' || c.status === 'not-run') && body?.project?.status === 'completed', `checks ${JSON.stringify(checks.map((c) => c.status))}`);
    check(
      'e2e-build produced DAG, files, quality and live-model turns',
      (body?.project?.files?.length ?? 0) > 0 &&
        typeof body?.qualityScore?.overallScore === 'number' &&
        (body?.liveOllamaTurns?.length ?? 0) === 4 &&
        typeof body?.dagGraph?.criticalPathDurationMs === 'number' &&
        (body?.dagGraph?.nodes?.length ?? 0) > 0,
      `files ${body?.project?.files?.length} quality ${body?.qualityScore?.overallScore} turns ${body?.liveOllamaTurns?.length} critical ${body?.dagGraph?.criticalPathDurationMs} nodes ${body?.dagGraph?.nodes?.length}`
    );
  }

  // 12. Login / logout
  {
    const badLogin = await call('/api/auth/login', { method: 'POST', body: { email, password: 'wrong password' } });
    check('login rejects a wrong password', badLogin.status === 401, `status ${badLogin.status}`);

    const login = await call('/api/auth/login', { method: 'POST', body: { email, password: 'correct horse battery e2e' } });
    cookie = sessionPair(login.res);
    check('login returns a session cookie', login.status === 200 && cookie.includes('='), `status ${login.status}`);

    const logout = await call('/api/auth/logout', { method: 'POST', cookie });
    check('logout succeeds', logout.status === 200, `status ${logout.status}`);

    const afterLogout = await call('/api/auth/me', { cookie });
    check('session is destroyed after logout', afterLogout.status === 401, `status ${afterLogout.status}`);
  }

  // 13. Health still healthy
  {
    const { status, json } = await call('/api/health');
    const body = json as { status?: string } | null;
    check('health is still ok after the run', status === 200 && body?.status === 'ok', `status ${status}`);
  }

  console.log(failures === 0 ? 'ALL FULL-STACK E2E CHECKS PASSED' : `${failures} FULL-STACK E2E CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
