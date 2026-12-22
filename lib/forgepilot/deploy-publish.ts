import { createHash } from 'node:crypto';
import type { BuildProject, DatabaseChanges, PostPublishCheck } from './types';
import { chooseApiProbe } from './full-stack-check';
import { describePostPublishCheck, fetchPostPublishApiEvidence } from './preview-verify';
import { CLOUDFLARE_API_BASE, CLOUDFLARE_WORKER_NAME } from './deploy-credentials';
import { describeCloudflareError } from './cloudflare-errors';
import { compilePreviewApp, type CompiledPreviewApp } from './preview-build';
import { compilePublishedApi, type CompiledPublishedApi } from './published-api';
import {
  applyPublishedMigrations,
  collectPublishedMigrations,
  publishedDbSecret,
  publishedDbToken,
  PublishedMigrationError,
  type MigrationRunResult,
  type PublishedMigration,
} from './published-db';
import {
  buildPublishedWorkerApiParts,
  type PublishedWorkerAppEnv,
  type PublishedWorkerDatabase,
} from './published-worker';
import {
  APP_SETTINGS_KEY_ENV,
  publishedAppEnvToken,
  resolveAppSettingsKeyAsync,
} from './app-settings';
import {
  verifyRenderedPreview,
  type RenderedPreview,
  type RenderCredentials,
} from './preview-render';

import {
  deployWorkerThroughComposio,
  type ComposioCloudflareToolkit,
} from './composio-cloudflare';

import {
  isPreviewWorkerName,
  isProductionWorkerName,
  previewWorkerName,
  productionWorkerName,
} from './preview-names';
export {
  previewWorkerName,
  isPreviewWorkerName,
  productionWorkerName,
  isProductionWorkerName,
} from './preview-names';

const WORKER_SCRIPT_FILE = 'worker.mjs';
const WORKER_COMPATIBILITY_DATE = '2026-12-01';
const REQUEST_TIMEOUT_MS = 20_000;

function normalizePlatformOrigin(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    const allowed =
      url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        (url.hostname === 'localhost' ||
          url.hostname === '127.0.0.1' ||
          url.hostname === '[::1]'));
    return allowed ? url.origin : null;
  } catch {
    return null;
  }
}

export interface PreviewWorkerOptions {
  /** API routes compiled from the same checkpoint, served by the Worker. */
  api?: CompiledPublishedApi;
  /** Project id and token for the platform's database route. */
  database?: PublishedWorkerDatabase | null;
  /** Project id and signed token for the platform's server-only app env route. */
  appEnv?: PublishedWorkerAppEnv | null;
  /** Public platform origin used when a Worker has no PLATFORM binding. */
  platformOrigin?: string | null;
}

/**
 * Builds the Worker module for a finished build: the compiled app is embedded
 * in the module, `/` serves the page shell and the assets run it in the
 * browser. Unmatched paths return the shell, so a client-side route still
 * loads the app. When the build has API routes, the module also carries their
 * compiled handlers and the runtime they need.
 */
export function buildPreviewWorker(
  app: CompiledPreviewApp,
  options: PreviewWorkerOptions = {}
): string {
  const assets: Record<string, { body: string; type: string; cache: string }> = {
    '/': { body: app.html, type: 'text/html; charset=utf-8', cache: 'no-store' },
    '/index.html': {
      body: app.html,
      type: 'text/html; charset=utf-8',
      cache: 'no-store',
    },
    '/assets/app.js': {
      body: app.js,
      type: 'application/javascript; charset=utf-8',
      cache: 'public, max-age=300',
    },
    '/assets/app.css': {
      body: app.css,
      type: 'text/css; charset=utf-8',
      cache: 'public, max-age=300',
    },
  };

  const api =
    options.api && options.api.routes.length > 0 ? options.api : undefined;
  const apiParts = api
    ? buildPublishedWorkerApiParts(
        api,
        options.database ?? null,
        options.appEnv ?? null,
        normalizePlatformOrigin(options.platformOrigin ?? undefined)
      )
    : { imports: '', definitions: '' };
  const hasApi = Boolean(api);
  const apiDispatch = hasApi
    ? `    if (pathname === '/api' || pathname.startsWith('/api/')) {\n      return handleApiRequest(request, env, pathname);\n    }\n`
    : '';

  return `${apiParts.imports ? `${apiParts.imports}\n` : ''}const ASSETS = ${JSON.stringify(assets)};
${apiParts.definitions}
function send(request, asset, status) {
  return new Response(request.method === 'HEAD' ? null : asset.body, {
    status: status || 200,
    headers: {
      'content-type': asset.type,
      'cache-control': asset.cache,
    },
  });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
${apiDispatch}    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { allow: 'GET, HEAD' },
      });
    }
    const asset = ASSETS[pathname];
    if (asset) return send(request, asset);

    // Only a page navigation boots the app: a missing script or stylesheet must
    // fail as a missing file, not as 200 HTML a browser would try to parse.
    const acceptsHtml = (request.headers.get('accept') || '').includes('text/html');
    if (!pathname.includes('.') && acceptsHtml) {
      return send(request, ASSETS['/']);
    }
    return new Response(request.method === 'HEAD' ? null : 'Not found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
};
`;
}

interface CloudflareReply {
  ok: boolean;
  status: number;
  data: {
    success?: boolean;
    result?: unknown;
    errors?: Array<{ code?: number; message?: string }>;
  } | null;
  detail: string;
}

async function callCloudflare(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit
): Promise<CloudflareReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => null)) as CloudflareReply['data'];
    const ok = res.ok && Boolean(data?.success);
    // The guidance, not the bare message: "Invalid API Token" alone sends the
    // operator looking at the wrong thing.
    const reason = describeCloudflareError(data?.errors, res.status);
    return {
      ok,
      status: res.status,
      data,
      detail: ok
        ? `Cloudflare accepted the request (HTTP ${res.status}).`
        : `Cloudflare rejected the request: ${reason}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return {
      ok: false,
      status: 0,
      data: null,
      detail: `Cloudflare request failed: ${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Identifies one publishable build. Two requests for the same files and
 * checkpoint are the same publish, so the second reuses the first result;
 * an edited build with the same checkpoint version is not, and publishes.
 */
export function deployFingerprint(project: BuildProject): string {
  const hash = createHash('sha256');
  const push = (text: string) => {
    // Length prefixes keep adjacent fields distinct even when text contains
    // separators of its own.
    hash.update(`${text.length}:`);
    hash.update(text);
  };

  push(`v${project.checkpointVersion}`);
  push(project.name);
  for (const file of [...project.files].sort((a, b) => a.path.localeCompare(b.path))) {
    push(file.path);
    push(file.content);
  }

  return hash.digest('hex');
}

export interface PreviewVerification {
  verified: boolean;
  /**
   * The upload happened, but the platform cannot read a workers.dev preview, so
   * only a check from outside this Worker can confirm the page.
   */
  pending?: boolean;
  detail: string;
  verifiedAt: string;
}

const PROBE_TIMEOUT_MS = 5_000;

/**
 * Whitespace or comments style nothing, so a sheet holding only those is empty
 * — the one thing the served CSS can prove about styling on its own.
 */
export function isEmptyStylesheet(stylesheet: string): boolean {
  return stylesheet.replace(/\/\*[\s\S]*?\*\//g, '').trim() === '';
}

async function probe(
  fetchImpl: typeof fetch,
  url: string
): Promise<{ response: Response | null; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      cache: 'no-store',
    });
    return { response, body: await response.text().catch(() => '') };
  } catch {
    return { response: null, body: '' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the browser saw of the stylesheet reaching the rendered page. It is
 * recorded, not enforced: class names put together at runtime or inline styles
 * leave the sheet looking unused on a page that is styled, so none of these
 * counts is proof the page is unstyled.
 */
function styleReach(rendered: RenderedPreview): string {
  if (rendered.rules === 0) {
    return rendered.blanketRules > 0
      ? `its stylesheet holds only ${rendered.blanketRules} universal reset rule(s), which match every page`
      : 'its stylesheet holds no rule the browser could read';
  }
  const matched = `${rendered.matchedRules} of its ${rendered.rules} style rule(s) matched them`;
  return rendered.blanketRules > 0
    ? `${matched}, leaving out ${rendered.blanketRules} universal reset rule(s) that match every page`
    : matched;
}

/**
 * A publish is only a working preview when the URL answers with all three of
 * its assets: the shell as HTML carrying the mount point, the app asset as
 * JavaScript that boots React, and a stylesheet with rules in it. Cloudflare
 * accepting an upload proves none of them, and a page served an empty
 * stylesheet renders unstyled.
 *
 * The bytes cannot say whether the script ran or the rules reach what it built,
 * so when browser credentials are supplied the published page is also rendered
 * in Cloudflare's browser. Only a page that mounted nothing fails on that
 * evidence; how much of the stylesheet reached it is recorded instead, because
 * class names built at runtime or inline styles leave a working page looking
 * unused. A check that could not run says so rather than claiming a render.
 */
export async function verifyPublishedPreview(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  browser?: RenderCredentials
): Promise<PreviewVerification> {
  const verifiedAt = new Date().toISOString();
  const shell = await probe(fetchImpl, `${baseUrl}/`);
  if (!shell.response || shell.response.status !== 200) {
    // A Worker's fetch to a workers.dev preview does not reach that Worker, so
    // the platform reads nothing: a preview that answers an outside client is
    // still 404 here. A browser render would see it, but that is billed usage on
    // every publish, so the publish is left pending for an outside check
    // instead; a retry would only repeat the same 404.
    return {
      verified: false,
      pending: true,
      detail: `The platform's own request to ${baseUrl}/ got ${
        shell.response ? `HTTP ${shell.response.status}` : 'no response'
      }, because a Worker's fetch to a workers.dev preview does not reach it.`,
      verifiedAt,
    };
  }
  if (!/text\/html/.test(shell.response.headers.get('content-type') ?? '')) {
    return {
      verified: false,
      detail: `The published URL served ${baseUrl}/ as ${shell.response.headers.get('content-type') ?? 'no content type'}, not HTML.`,
      verifiedAt,
    };
  }
  if (!/id="root"/.test(shell.body)) {
    return {
      verified: false,
      detail: `The published URL served an HTML page without the app's mount point at ${baseUrl}/.`,
      verifiedAt,
    };
  }

  const app = await probe(fetchImpl, `${baseUrl}/assets/app.js`);
  if (!app.response || app.response.status !== 200) {
    return {
      verified: false,
      detail: `The published URL did not serve its app script (${app.response ? `HTTP ${app.response.status}` : 'no response'}) at ${baseUrl}/assets/app.js.`,
      verifiedAt,
    };
  }
  if (!/javascript/.test(app.response.headers.get('content-type') ?? '')) {
    return {
      verified: false,
      detail: `The published URL served its app script as ${app.response.headers.get('content-type') ?? 'no content type'}, not JavaScript.`,
      verifiedAt,
    };
  }
  if (!/createRoot/.test(app.body)) {
    return {
      verified: false,
      detail:
        "The published URL served an app script that does not boot React, so the page would stay blank.",
      verifiedAt,
    };
  }

  const stylesheet = await probe(fetchImpl, `${baseUrl}/assets/app.css`);
  if (!stylesheet.response || stylesheet.response.status !== 200) {
    return {
      verified: false,
      detail: `The published URL did not serve its stylesheet (${
        stylesheet.response ? `HTTP ${stylesheet.response.status}` : 'no response'
      }) at ${baseUrl}/assets/app.css.`,
      verifiedAt,
    };
  }
  if (!/text\/css/.test(stylesheet.response.headers.get('content-type') ?? '')) {
    return {
      verified: false,
      detail: `The published URL served its stylesheet as ${
        stylesheet.response.headers.get('content-type') ?? 'no content type'
      }, not CSS.`,
      verifiedAt,
    };
  }

  // An empty sheet is the one styling failure these bytes can prove: the page
  // arrives with nothing that could style it. Anything finer — which rules a
  // rendered element picked up — is measured in the browser below, never guessed
  // from the served text.
  if (isEmptyStylesheet(stylesheet.body)) {
    return {
      verified: false,
      detail: `The published URL served an empty stylesheet at ${baseUrl}/assets/app.css, so the page would render unstyled.`,
      verifiedAt,
    };
  }

  const served = `The published URL answered with the app shell, its script and a stylesheet carrying rules at ${verifiedAt}.`;
  if (!browser) {
    return { verified: true, detail: served, verifiedAt };
  }

  const rendered = await verifyRenderedPreview(baseUrl, browser, fetchImpl);
  if (!rendered.ran) {
    return {
      verified: true,
      detail: `${served} The rendered check did not run: ${rendered.reason}`,
      verifiedAt,
    };
  }
  if (rendered.rootElements === 0) {
    return {
      verified: false,
      detail: `A headless browser loaded ${baseUrl}/ but the app mounted nothing inside #root${
        rendered.rootText ? ` (\"${rendered.rootText}\")` : ''
      }, so the page is blank.`,
      verifiedAt,
    };
  }
  return {
    verified: true,
    detail: `A headless browser rendered ${rendered.rootElements} element(s) inside #root, and ${styleReach(rendered)} at ${verifiedAt}.`,
    verifiedAt,
  };
}

export interface PublishedWorkerArtifact {
  workerName: string;
  module: string;
  metadata: string;
  url: string;
  checkpointVersion: number;
  buildKey: string;
}

export interface PreviewPublishResult {
  published: boolean;
  url?: string;
  workerName: string;
  detail: string;
  /** Exact uploaded Worker code, kept when the caller asks for a release artifact. */
  artifact?: PublishedWorkerArtifact;
  /** API routes bundled and database setup for this publish. */
  apiDetail?: string;
  /** Whether the published URL answered with the app; absent if not published. */
  verification?: PreviewVerification;
  /** Result of calling a real API route after the upload, when it could run. */
  postPublishCheck?: PostPublishCheck;
  /** Schema and migration changes left behind, including after a failed publish. */
  databaseChanges?: DatabaseChanges;
  /** Generated classes the shipped stylesheet does not define. */
  styleGaps?: string[];
  /** Class names the page chooses at runtime, as `file: expression`. */
  runtimeClassNames?: string[];
}

export interface DatabaseChangesInput {
  schema: string;
  applied: string[];
  alreadyApplied: string[];
  failedMigration?: string;
  /** True when the publish stopped after the schema work had already run. */
  publishFailed?: boolean;
}

/**
 * Describes what database work remains after a publish attempt. Applied
 * migrations are recorded in the schema, so a retry keeps the schema and skips
 * them instead of running the same SQL twice.
 */
export function describeDatabaseChanges(
  input: DatabaseChangesInput
): DatabaseChanges {
  const applied = [...input.applied];
  const alreadyApplied = [...input.alreadyApplied];
  const parts: string[] = [];
  if (applied.length > 0) {
    parts.push(
      `${applied.length} migration(s) applied by this publish (${applied.join(', ')})`
    );
  }
  if (alreadyApplied.length > 0) {
    parts.push(
      `${alreadyApplied.length} already applied (${alreadyApplied.join(', ')})`
    );
  }
  const summary = parts.join(' and ');

  let detail: string;
  if (input.failedMigration) {
    detail =
      applied.length === 0 && alreadyApplied.length === 0
        ? `The database schema "${input.schema}" remains, but migration "${input.failedMigration}" failed before it completed. No migration from this publish was applied. Retry is safe: completed migrations will not run again.`
        : `The database schema "${input.schema}" remains with ${summary} before the failure. Migration "${input.failedMigration}" did not complete. Retry is safe: applied migrations will not run again.`;
  } else if (input.publishFailed) {
    detail =
      applied.length === 0 && alreadyApplied.length === 0
        ? `The publish failed after the database schema "${input.schema}" was prepared. The schema remains. Retry is safe: it will reuse this schema.`
        : `The publish failed after the database migrations ran. The database schema "${input.schema}" remains with ${summary}; these database changes remain. Retry is safe: it will keep this schema and will not run applied migrations again.`;
  } else {
    detail =
      applied.length === 0 && alreadyApplied.length === 0
        ? `The database schema "${input.schema}" is ready and has no SQL migration files. These database changes remain, and a retry reuses this schema.`
        : `The database schema "${input.schema}" is ready with ${summary}. These database changes remain, and a retry will not run applied migrations again.`;
  }

  return {
    schema: input.schema,
    applied,
    alreadyApplied,
    ...(input.failedMigration ? { failedMigration: input.failedMigration } : {}),
    retrySafe: true,
    detail,
  };
}

export interface PublishPreviewOptions {
  /** A production release uploads to the stable production Worker instead. */
  mode?: 'preview' | 'production';
  /** Returns the exact Worker module and metadata after a successful upload. */
  captureArtifact?: boolean;
  /** Test seam: substitutes the database migration runner. */
  migrate?: (
    projectId: string,
    migrations: PublishedMigration[]
  ) => Promise<MigrationRunResult>;
  /** Test seam: resolves the database signing secret. */
  databaseSecret?: () => Promise<string | undefined>;
  /** Test seam: resolves the app settings key that signs the runtime env token. */
  appSettingsKey?: () => Promise<string | undefined>;
  /**
   * When set, uploads the Worker through the workspace's connected Cloudflare
   * account with Composio instead of the platform Cloudflare credentials.
   */
  composioCloudflare?: {
    apiKey: string;
    userId: string;
    connectedAccountId: string;
    accountId: string;
    toolkit: ComposioCloudflareToolkit;
  } | null;
  /** Public platform origin for API routes in Workers without a binding. */
  platformOrigin?: string;
}

export interface PreviewListResult {
  ok: boolean;
  workers: string[];
  detail: string;
}

export interface PreviewScriptInfo {
  name: string;
  /** Cloudflare's last modified time, null when it did not report one. */
  modifiedAt: string | null;
}

export interface PreviewScriptListResult {
  ok: boolean;
  scripts: PreviewScriptInfo[];
  total: number;
  detail: string;
}

/** Lists this platform's preview Workers with their last publish time. */
export async function listBuildPreviewScripts(
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch
): Promise<PreviewScriptListResult> {
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/scripts`,
    { method: 'GET', headers: { Authorization: `Bearer ${credentials.token}` } }
  );

  if (!reply.ok) {
    return { ok: false, scripts: [], total: 0, detail: reply.detail };
  }

  // Cloudflare lists the whole account, so the platform's own Worker and the
  // operator's Workers are filtered out rather than offered for deletion.
  const result = reply.data?.result;
  const scripts = Array.isArray(result)
    ? (result as Array<{ id?: string; modified_on?: string }>)
    : [];
  const previews = scripts
    .map((script) => ({
      name: String(script.id ?? ''),
      modifiedAt:
        typeof script.modified_on === 'string' ? script.modified_on : null,
    }))
    .filter((script) => isPreviewWorkerName(script.name));

  return {
    ok: true,
    scripts: previews,
    total: scripts.length,
    detail: `Found ${previews.length} preview Worker(s) among ${scripts.length} account Worker(s).`,
  };
}

/** Lists the Workers this platform published for builds. */
export async function listBuildPreviews(
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch
): Promise<PreviewListResult> {
  const listed = await listBuildPreviewScripts(credentials, fetchImpl);
  return {
    ok: listed.ok,
    workers: listed.scripts.map((script) => script.name),
    detail: listed.detail,
  };
}

export interface PreviewDeleteResult {
  deleted: boolean;
  workerName: string;
  detail: string;
}

/** Deletes one published preview Worker by name. */
export async function deleteBuildPreview(
  workerName: string,
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch
): Promise<PreviewDeleteResult> {
  if (!isPreviewWorkerName(workerName)) {
    return {
      deleted: false,
      workerName,
      detail: `"${workerName}" is not a preview Worker this platform published, so it was not deleted.`,
    };
  }

  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/scripts/${workerName}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${credentials.token}` } }
  );

  return {
    deleted: reply.ok,
    workerName,
    detail: reply.ok
      ? `Cloudflare deleted the preview Worker "${workerName}".`
      : reply.detail,
  };
}

/**
 * Publishes a finished build's compiled app as its own Worker and returns its
 * live URL. The upload replaces the Worker the build published before, so a
 * retry publishes the current checkpoint instead of stacking deployments.
 */
export async function publishBuildPreview(
  project: BuildProject,
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch,
  options: PublishPreviewOptions = {}
): Promise<PreviewPublishResult> {
  const isRelease = options.mode === 'production';
  const workerName = isRelease
    ? productionWorkerName(project.id)
    : previewWorkerName(project.id);
  const noun = isRelease ? 'production release' : 'preview';
  const built = compilePreviewApp(project);
  if (!built.ok) {
    return {
      published: false,
      workerName,
      detail: `The ${noun} was not published because the app did not build: ${built.error}`,
    };
  }
  const publishedApi = compilePublishedApi(project);
  if (!publishedApi.ok) {
    return {
      published: false,
      workerName,
      detail: `The ${noun} was not published because an API route did not build: ${publishedApi.error}`,
    };
  }

  const apiRoutes = publishedApi.api.routes.map((route) => route.path);
  const migrations = collectPublishedMigrations(project);
  let appEnv: PublishedWorkerAppEnv | null = null;
  let appEnvDetail = '';
  if (apiRoutes.length > 0) {
    let appKey: string | undefined;
    let appKeyError: string | null = null;
    if (options.appSettingsKey) {
      appKey = await options.appSettingsKey().catch(() => undefined);
    } else {
      const resolved = await resolveAppSettingsKeyAsync();
      appKey = resolved.key || undefined;
      appKeyError = resolved.error;
    }
    if (appKey) {
      appEnv = {
        projectId: project.id,
        token: publishedAppEnvToken(project.id, appKey),
      };
    } else {
      appEnvDetail = `Saved app settings and secret keys did not load into this build's API routes: ${
        appKeyError || `${APP_SETTINGS_KEY_ENV} is not configured.`
      } Publish or release again after the key is fixed.`;
    }
  }
  let database: PublishedWorkerDatabase | null = null;
  let dataDetail = '';
  let databaseState:
    | { schema: string; applied: string[]; alreadyApplied: string[] }
    | undefined;
  let databaseChanges: DatabaseChanges | undefined;
  if (apiRoutes.length > 0) {
    const resolveSecret = options.databaseSecret ?? publishedDbSecret;
    const runMigrations = options.migrate ?? applyPublishedMigrations;
    const dbSecret = await resolveSecret().catch(() => undefined);
    if (dbSecret) {
      try {
        const migrated = await runMigrations(project.id, migrations);
        databaseState = {
          schema: migrated.schema,
          applied: migrated.applied,
          alreadyApplied: migrated.alreadyApplied,
        };
        databaseChanges = describeDatabaseChanges(databaseState);
        database = { projectId: project.id, token: publishedDbToken(project.id, dbSecret) };
        dataDetail =
          migrations.length > 0
            ? `The database schema "${migrated.schema}" is ready: ${migrated.applied.length} migration(s) applied, ${migrated.alreadyApplied.length} already applied. Retry reuses this schema and will not run applied migrations again.`
            : `The database schema "${migrated.schema}" is ready; the build has no SQL migration files.`;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (error instanceof PublishedMigrationError) {
          databaseChanges = describeDatabaseChanges({
            schema: error.schema,
            applied: error.applied,
            alreadyApplied: error.alreadyApplied,
            ...(error.failedMigration
              ? { failedMigration: error.failedMigration }
              : {}),
          });
          return {
            published: false,
            workerName,
            detail: `The ${noun} was not published because a database migration failed: ${reason} ${databaseChanges.detail}`,
            databaseChanges,
          };
        }
        return {
          published: false,
          workerName,
          detail: `The ${noun} was not published because a database migration failed: ${reason}`,
        };
      }
    } else {
      dataDetail =
        migrations.length > 0
          ? `No database connection is configured here, so ${migrations.length} migration file(s) did not run and database API routes answer with an error.`
          : 'No database connection is configured here, so database API routes answer with an error.';
    }
  }
  const apiDetail = [
    apiRoutes.length > 0 ? `API routes bundled: ${apiRoutes.join(', ')}.` : '',
    dataDetail,
    appEnvDetail,
  ]
    .filter(Boolean)
    .map((part) => ` ${part}`)
    .join('');

  const failed = (detail: string): PreviewPublishResult => {
    if (databaseState) {
      databaseChanges = describeDatabaseChanges({
        ...databaseState,
        publishFailed: true,
      });
    }
    return {
      published: false,
      workerName,
      detail: databaseChanges ? `${detail} ${databaseChanges.detail}` : detail,
      apiDetail,
      ...(databaseChanges ? { databaseChanges } : {}),
    };
  };

  const isComposioDeploy = Boolean(options.composioCloudflare);
  const compatibilityFlags = apiRoutes.length > 0 ? ['nodejs_compat'] : undefined;
  const metadata: Record<string, unknown> = {
    main_module: WORKER_SCRIPT_FILE,
    compatibility_date: WORKER_COMPATIBILITY_DATE,
  };
  if (compatibilityFlags) {
    // The API runtime imports node:crypto/node:path for generated handlers.
    metadata.compatibility_flags = compatibilityFlags;
  }
  if (apiRoutes.length > 0 && !isComposioDeploy) {
    // The platform account path can use the PLATFORM service binding. A user's
    // connected Cloudflare account has no such binding, so its Worker falls
    // back to the public platform origin with signed project tokens.
    metadata.bindings = [
      { type: 'service', name: 'PLATFORM', service: CLOUDFLARE_WORKER_NAME },
    ];
  }

  const workerModule = buildPreviewWorker(built.app, {
    api: publishedApi.api,
    database,
    appEnv,
    platformOrigin: options.platformOrigin ?? null,
  });

  let uploadDetail = '';
  let zone = '';
  if (options.composioCloudflare) {
    const deployed = await deployWorkerThroughComposio({
      connection: {
        apiKey: options.composioCloudflare.apiKey,
        userId: options.composioCloudflare.userId,
        connectedAccountId: options.composioCloudflare.connectedAccountId,
        displayName: null,
        toolkit: options.composioCloudflare.toolkit,
      },
      accountId: options.composioCloudflare.accountId,
      workerName,
      scriptContent: workerModule,
      compatibilityDate: WORKER_COMPATIBILITY_DATE,
      compatibilityFlags,
      fetchImpl,
    });
    if (!deployed.ok) {
      return failed(deployed.detail);
    }
    uploadDetail = deployed.detail;
    zone = deployed.subdomain;
  } else {
    const scriptUrl = `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/scripts/${workerName}`;
    const headers = { Authorization: `Bearer ${credentials.token}` };
    const form = new FormData();
    form.append('metadata', JSON.stringify(metadata));
    form.append(
      WORKER_SCRIPT_FILE,
      new Blob([workerModule], { type: 'application/javascript+module' }),
      WORKER_SCRIPT_FILE
    );

    const upload = await callCloudflare(fetchImpl, scriptUrl, {
      method: 'PUT',
      headers,
      body: form,
    });
    if (!upload.ok) {
      return failed(upload.detail);
    }
    uploadDetail = upload.detail;

    const enable = await callCloudflare(fetchImpl, `${scriptUrl}/subdomain`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    if (!enable.ok) {
      return failed(
        `${upload.detail} Cloudflare did not enable workers.dev: ${enable.detail}`
      );
    }

    const subdomain = await callCloudflare(
      fetchImpl,
      `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/subdomain`,
      { method: 'GET', headers }
    );
    const reportedZone = (subdomain.data?.result as { subdomain?: string } | undefined)?.subdomain;
    if (!subdomain.ok || !reportedZone) {
      return failed(
        `${upload.detail} Cloudflare reported no workers.dev subdomain: ${subdomain.detail}`
      );
    }
    zone = reportedZone;
  }

  const url = `https://${workerName}.${zone}.workers.dev`;
  let verification = await verifyPublishedPreview(
    url,
    fetchImpl,
    isComposioDeploy ? undefined : credentials
  );
  let postPublishCheck: PostPublishCheck | undefined;
  const apiProbe = chooseApiProbe(project.files);
  if (verification.verified && !verification.pending && apiProbe) {
    const evidence = await fetchPostPublishApiEvidence(url, apiProbe, fetchImpl);
    const checkedAt = new Date().toISOString();
    const result = describePostPublishCheck(evidence, checkedAt);
    postPublishCheck = {
      route: evidence.route,
      usesDatabase: evidence.usesDatabase,
      ok: result.ok,
      status: evidence.status,
      checkedAt,
      detail: result.detail,
    };
    verification = {
      ...verification,
      verified: result.ok,
      verifiedAt: checkedAt,
      detail: `${verification.detail} Post-publish API check: ${result.detail}.`,
    };
  }

  const failedVerification = !verification.verified && !verification.pending;
  if (failedVerification && databaseState) {
    databaseChanges = describeDatabaseChanges({
      ...databaseState,
      publishFailed: true,
    });
  }
  const databaseTail =
    failedVerification && databaseChanges ? ` ${databaseChanges.detail}` : '';

  return {
    published: true,
    workerName,
    url,
    detail: `${uploadDetail} The built ${project.name} app is on the Worker "${workerName}".${apiDetail} ${verification.detail}${databaseTail}`,
    apiDetail,
    verification,
    ...(postPublishCheck ? { postPublishCheck } : {}),
    ...(databaseChanges ? { databaseChanges } : {}),
    styleGaps: built.app.styleGaps,
    runtimeClassNames: built.app.runtimeClassNames,
    ...(options.captureArtifact
      ? {
          artifact: {
            workerName,
            module: workerModule,
            metadata: JSON.stringify(metadata),
            url,
            checkpointVersion: project.checkpointVersion,
            buildKey: deployFingerprint(project),
          },
        }
      : {}),
  };
}

/** Publishes the approved build to the stable production Worker and keeps its artifact. */
export async function publishBuildRelease(
  project: BuildProject,
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch,
  options: PublishPreviewOptions = {}
): Promise<PreviewPublishResult> {
  return publishBuildPreview(project, credentials, fetchImpl, {
    ...options,
    mode: 'production',
    captureArtifact: true,
  });
}

/** Uploads a stored production release module during a rollback. */
export async function uploadWorkerArtifact(
  workerName: string,
  credentials: { token: string; accountId: string },
  artifact: { module: string; metadata: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: boolean; detail: string }> {
  if (!isProductionWorkerName(workerName)) {
    return {
      ok: false,
      detail: `"${workerName}" is not a production Worker this platform named, so nothing was uploaded.`,
    };
  }
  const form = new FormData();
  form.append('metadata', artifact.metadata);
  form.append(
    WORKER_SCRIPT_FILE,
    new Blob([artifact.module], { type: 'application/javascript+module' }),
    WORKER_SCRIPT_FILE
  );
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/scripts/${workerName}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${credentials.token}` },
      body: form,
    }
  );
  return {
    ok: reply.ok,
    detail: reply.ok
      ? `Cloudflare accepted the stored release upload for "${workerName}".`
      : reply.detail,
  };
}

/** Deletes a project's production Worker when its workspace or account is removed. */
export async function deleteProductionWorker(
  projectId: string,
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ deleted: boolean; workerName: string; detail: string }> {
  const workerName = productionWorkerName(projectId);
  const reply = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/scripts/${workerName}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${credentials.token}` } }
  );
  if (reply.ok) {
    return {
      deleted: true,
      workerName,
      detail: `Cloudflare deleted the production Worker "${workerName}".`,
    };
  }
  if (reply.status === 404) {
    return {
      deleted: true,
      workerName,
      detail: `Cloudflare had no production Worker "${workerName}".`,
    };
  }
  return { deleted: false, workerName, detail: reply.detail };
}
