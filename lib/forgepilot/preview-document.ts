import {
  compilePreviewApp,
  describeRuntimeClasses,
  describeStyleGaps,
} from './preview-build';
import { bundlePreviewDocument, type PreviewDocument } from './preview-frame';
import type { BuildProject } from './types';

/** A document longer than this is refused rather than sent to the browser. */
export const MAX_PREVIEW_DOCUMENT_LENGTH = 2 * 1024 * 1024;

export type PreviewDocumentResult =
  | { ok: true; preview: PreviewDocument }
  | { ok: false; status: number; code: string; message: string };

/**
 * Turns one saved checkpoint into the self-contained document both the
 * workspace preview and a client review link show. The app's styles and script
 * are inlined, so the frame fetches nothing and has no session to read.
 */
export function preparePreviewDocument(project: BuildProject): PreviewDocumentResult {
  const built = compilePreviewApp(project);
  if (!built.ok) {
    return {
      ok: false,
      status: 422,
      code: 'preview_build_failed',
      message: built.error,
    };
  }

  const document = bundlePreviewDocument(built.app);
  if (document.length > MAX_PREVIEW_DOCUMENT_LENGTH) {
    return {
      ok: false,
      status: 413,
      code: 'preview_too_large',
      message: `This build's preview document is larger than ${
        MAX_PREVIEW_DOCUMENT_LENGTH / (1024 * 1024)
      } MB, so it is not loaded into the frame.`,
    };
  }

  return {
    ok: true,
    preview: {
      document,
      // Built here so the panel never imports the compiler into its bundle.
      styleNote: `${describeStyleGaps(built.app.styleGaps)}${describeRuntimeClasses(
        built.app.runtimeClassNames
      )}`.trim(),
    },
  };
}
