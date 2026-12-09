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
