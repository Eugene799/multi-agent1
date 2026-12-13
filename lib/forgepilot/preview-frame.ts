import type { CompiledPreviewApp } from './preview-build';

/**
 * The iframe flags the generated app runs under: scripts, forms and modals,
 * nothing that reaches the workspace. `allow-same-origin` is deliberately
 * absent, so the frame's origin is opaque and the app cannot read storage,
 * cookies or the parent document. `allow-top-navigation` and `allow-popups`
 * are absent so it cannot navigate the tab it is embedded in.
 */
export const PREVIEW_SANDBOX_ATTRS = 'allow-scripts allow-forms allow-modals';

/** A build the panel may hand to the frame. */
export interface PreviewDocument {
  /** One self-contained document: the app's markup, styles and script inlined. */
  document: string;
  /** A ready-to-show sentence about classes the compiler could not place. */
  styleNote: string;
}

/** What every failing path of the preview route returns. */
export interface PreviewFailure {
  error: { code: string; message: string };
}

export type PreviewResponse = PreviewDocument | PreviewFailure;

/** How many times a not-saved-yet 404 is retried, and how far apart. */
export const PREVIEW_NOT_SAVED_RETRIES = 5;
export const PREVIEW_NOT_SAVED_RETRY_MS = 400;

/**
 * Asks for the panel's preview document. A finished build is saved just after
 * it is shown, so the frame can ask for a checkpoint that is not stored yet:
 * that 404 is retried for two seconds. Every other answer is returned at once,
 * so a real 404, an error, or a refusal keeps its own message and its own wait.
 */
export async function requestPreview(
  projectId: string,
  options: {
    signal: AbortSignal;
    transport?: typeof fetch;
    retryDelayMs?: number;
  }
): Promise<Response> {
  const transport = options.transport ?? fetch;
  const url = `/api/preview/app?project=${encodeURIComponent(projectId)}`;
  const request = () => transport(url, { signal: options.signal, cache: 'no-store' });

  let response = await request();
  for (
    let attempt = 0;
    attempt < PREVIEW_NOT_SAVED_RETRIES && response.status === 404;
    attempt += 1
  ) {
    await new Promise((resolve) =>
      setTimeout(resolve, options.retryDelayMs ?? PREVIEW_NOT_SAVED_RETRY_MS)
    );
    if (options.signal.aborted) break;
    response = await request();
  }
  return response;
}

/**
 * Reads a preview response without trusting it: a proxy or an error page in
 * front of the route does not carry this shape, and the panel shows the HTTP
 * status instead of drawing a frame of nothing.
 */
export function parsePreviewResponse(value: unknown): PreviewResponse | null {
  if (typeof value !== 'object' || value === null) return null;
  const body = value as Partial<PreviewDocument> & Partial<PreviewFailure>;
  if (typeof body.error?.message === 'string') {
    return {
      error: {
        code:
          typeof body.error.code === 'string'
            ? body.error.code
            : 'preview_failed',
        message: body.error.message,
      },
    };
  }
  if (typeof body.document !== 'string') return null;
  return {
    document: body.document,
    styleNote: typeof body.styleNote === 'string' ? body.styleNote : '',
  };
}

const CSS_TAG = /<link[^>]*href="\/assets\/app\.css"[^>]*>/;
const JS_TAG = /<script[^>]*src="\/assets\/app\.js"[^>]*><\/script>/;

/**
 * The single document the frame renders. The compiled shell points at
 * `/assets/app.css` and `/assets/app.js`, which only the published Worker
 * serves, so both are inlined and the tags that fetched them are gone: the
 * frame has nothing to fetch and needs no asset route of its own.
 */
export function bundlePreviewDocument(
  app: Pick<CompiledPreviewApp, 'html' | 'js' | 'css'>
): string {
  if (!CSS_TAG.test(app.html) || !JS_TAG.test(app.html)) {
    // Silence here would ship a document that asks for assets nothing serves,
    // so the preview would load blank with no reason given.
    throw new Error(
      'the compiled shell did not carry the asset tags a sandboxed preview replaces'
    );
  }
  // Replacer functions rather than replacement strings: the app's own code
  // carries `$&` and friends, which a string replacement would expand into the
  // shell instead of copying.
  return app.html
    .replace(CSS_TAG, () => `<style>${app.css}</style>`)
    // A `</script` written by the app would end the inline script early.
    .replace(
      JS_TAG,
      () => `<script>${app.js.replace(/<\/script/gi, '<\\/script')}</script>`
    );
}
