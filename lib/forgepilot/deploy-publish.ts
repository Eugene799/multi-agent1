import type { BuildProject, GeneratedProjectFile } from './types';
import { CLOUDFLARE_API_BASE, CLOUDFLARE_WORKER_NAME } from './deploy-credentials';
import { describeCloudflareError } from './cloudflare-errors';

const WORKER_SCRIPT_FILE = 'worker.mjs';
const WORKER_COMPATIBILITY_DATE = '2026-12-01';
const REQUEST_TIMEOUT_MS = 20_000;

// The Worker serves the finished build as its source tree, so a file is shown
// as text: nothing generated is executed on workers.dev.
const CONTENT_TYPES: Record<GeneratedProjectFile['language'], string> = {
  typescript: 'text/plain; charset=utf-8',
  tsx: 'text/plain; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  sql: 'text/plain; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  env: 'text/plain; charset=utf-8',
};

/**
 * The Worker a build publishes to. It is derived from the saved project id and
 * prefixed, so a preview never replaces the platform's own Worker.
 */
export function previewWorkerName(projectId: string): string {
  const slug = projectId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${CLOUDFLARE_WORKER_NAME}-preview-${slug || 'build'}`
    .slice(0, 63)
    .replace(/-+$/, '');
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character] ?? character
  );
}

/**
 * Builds the Worker module for a finished build: its file tree is embedded in
 * the module, `/` lists the files and every other path serves one file.
 */
export function buildPreviewWorker(project: BuildProject): string {
  const files: Record<string, { content: string; type: string }> = {};
  for (const file of project.files) {
    files[file.path] = {
      content: file.content,
      type: CONTENT_TYPES[file.language] ?? 'text/plain; charset=utf-8',
    };
  }

  const list = project.files
    .map(
      (file) =>
        `<li><a href="/${escapeHtml(file.path)}">${escapeHtml(file.path)}</a></li>`
    )
    .join('');
  const index = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(project.name)}</title></head>
<body style="font-family: ui-sans-serif, system-ui, sans-serif; margin: 2rem;">
<h1>${escapeHtml(project.name)}</h1>
<p>Checkpoint v${project.checkpointVersion} · ${project.files.length} files · published by ForgePilot.</p>
<ul>${list}</ul>
</body>
</html>`;

  return `const FILES = ${JSON.stringify(files)};
const INDEX = ${JSON.stringify(index)};

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    let path = pathname.replace(/^\\/+/, '');
    try {
      path = decodeURIComponent(path);
    } catch {}
    if (!path || path === 'index.html') {
      return new Response(INDEX, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    const file = FILES[path];
    if (!file) {
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response(file.content, { headers: { 'content-type': file.type } });
  },
};
`;
}

interface CloudflareReply {
  ok: boolean;
  data: {
    success?: boolean;
    result?: { subdomain?: string };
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
      data,
      detail: ok
        ? `Cloudflare accepted the request (HTTP ${res.status}).`
        : `Cloudflare rejected the request: ${reason}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return { ok: false, data: null, detail: `Cloudflare request failed: ${reason}` };
  } finally {
    clearTimeout(timer);
  }
}

export interface PreviewPublishResult {
  published: boolean;
  url?: string;
  workerName: string;
  detail: string;
}

/**
 * Publishes a finished build's file tree as its own Worker and returns its
 * live URL. The upload replaces the Worker the build published before, so a
 * retry publishes the current checkpoint instead of stacking deployments.
 */
export async function publishBuildPreview(
  project: BuildProject,
  credentials: { token: string; accountId: string },
  fetchImpl: typeof fetch = fetch
): Promise<PreviewPublishResult> {
  const workerName = previewWorkerName(project.id);
  const scriptUrl = `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/scripts/${workerName}`;
  const headers = { Authorization: `Bearer ${credentials.token}` };

  const form = new FormData();
  form.append(
    'metadata',
    JSON.stringify({
      main_module: WORKER_SCRIPT_FILE,
      compatibility_date: WORKER_COMPATIBILITY_DATE,
    })
  );
  form.append(
    WORKER_SCRIPT_FILE,
    new Blob([buildPreviewWorker(project)], {
      type: 'application/javascript+module',
    }),
    WORKER_SCRIPT_FILE
  );

  const upload = await callCloudflare(fetchImpl, scriptUrl, {
    method: 'PUT',
    headers,
    body: form,
  });
  if (!upload.ok) {
    return { published: false, workerName, detail: upload.detail };
  }

  const enable = await callCloudflare(fetchImpl, `${scriptUrl}/subdomain`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  if (!enable.ok) {
    return {
      published: false,
      workerName,
      detail: `${upload.detail} Cloudflare did not enable workers.dev: ${enable.detail}`,
    };
  }

  const subdomain = await callCloudflare(
    fetchImpl,
    `${CLOUDFLARE_API_BASE}/accounts/${credentials.accountId}/workers/subdomain`,
    { method: 'GET', headers }
  );
  const zone = subdomain.data?.result?.subdomain;
  if (!subdomain.ok || !zone) {
    return {
      published: false,
      workerName,
      detail: `${upload.detail} Cloudflare reported no workers.dev subdomain: ${subdomain.detail}`,
    };
  }

  return {
    published: true,
    workerName,
    url: `https://${workerName}.${zone}.workers.dev`,
    detail: `${upload.detail} ${project.files.length} files are live on the Worker "${workerName}".`,
  };
}
