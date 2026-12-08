import type { CompiledPreviewApp } from './preview-build';

/**
 * The iframe flags the generated app runs under: scripts, forms and modals,
 * nothing that reaches the workspace. `allow-same-origin` is deliberately
 * absent, so the frame's origin is opaque and the app cannot read storage,
 * cookies or the parent document even though it is served from the sandbox
 * host. `allow-top-navigation` and `allow-popups` are absent so it cannot
 * navigate the tab it is embedded in.
 */
export const PREVIEW_SANDBOX_ATTRS = 'allow-scripts allow-forms allow-modals';

/** The sandbox says it is listening; the workspace answers with a document. */
export const PREVIEW_FRAME_READY = 'forgepilot-preview:ready';
/** The workspace hands the sandbox the document to render. */
export const PREVIEW_FRAME_RENDER = 'forgepilot-preview:render';

export type PreviewFrameMessage =
  | { type: typeof PREVIEW_FRAME_READY }
  | { type: typeof PREVIEW_FRAME_RENDER; document: string };

/**
 * Reads a message from either side of the frame. Anything else — another
 * window's post, a page on the sandbox host, a malformed payload — reads as
 * null, so a caller only ever acts on the two messages this feature defines.
 */
export function readPreviewMessage(value: unknown): PreviewFrameMessage | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.type === PREVIEW_FRAME_READY) return { type: PREVIEW_FRAME_READY };
  if (
    record.type === PREVIEW_FRAME_RENDER &&
    typeof record.document === 'string'
  ) {
    return { type: PREVIEW_FRAME_RENDER, document: record.document };
  }
  return null;
}

const CSS_TAG = /<link[^>]*href="\/assets\/app\.css"[^>]*>/;
const JS_TAG = /<script[^>]*src="\/assets\/app\.js"[^>]*><\/script>/;

/**
 * The single document the frame renders. The compiled shell points at
 * `/assets/app.css` and `/assets/app.js`, which only the published Worker
 * serves, so both are inlined and the tags that fetched them are gone: the
 * frame needs no second request and no asset route of its own.
 */
export function bundlePreviewDocument(
  app: Pick<CompiledPreviewApp, 'html' | 'js' | 'css'>
): string {
  if (!CSS_TAG.test(app.html) || !JS_TAG.test(app.html)) {
    // Silence here would ship a document that asks the sandbox host for assets
    // it does not have, so the preview would load blank with no reason given.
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
