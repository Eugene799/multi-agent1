'use client';

import { useEffect, useState } from 'react';
import {
  PREVIEW_SANDBOX_ATTRS,
  parsePreviewResponse,
  type PreviewDocument,
} from '@/lib/forgepilot/preview-frame';
import { AlertTriangle, Loader2, RotateCw } from 'lucide-react';

interface PreviewFrameProps {
  projectId: string;
  /** Changes when the saved build moves on, so the frame reloads with it. */
  checkpointVersion: number;
}

type FrameState =
  | { key: string; kind: 'ready'; preview: PreviewDocument }
  | { key: string; kind: 'error'; message: string };

/**
 * Renders the workspace's build in a sandboxed frame that cannot reach the
 * workspace. The compiled document is mounted with `srcdoc` under
 * `PREVIEW_SANDBOX_ATTRS`, so the app's origin is opaque: it has no storage, no
 * cookies and no handle on this page, even though this page composed it.
 */
export function PreviewFrame({
  projectId,
  checkpointVersion,
}: PreviewFrameProps) {
  const [reloadToken, setReloadToken] = useState(0);
  const [state, setState] = useState<FrameState | null>(null);

  // The load is keyed by what it was loaded for, so a new build or a reload
  // reads as loading without an effect writing state to say so.
  const key = `${projectId}:${checkpointVersion}:${reloadToken}`;
  const current = state?.key === key ? state : null;
  const preview = current?.kind === 'ready' ? current.preview : null;

  useEffect(() => {
    const controller = new AbortController();

    (async () => {
      try {
        const response = await fetch(
          `/api/preview/app?project=${encodeURIComponent(projectId)}`,
          { signal: controller.signal, cache: 'no-store' }
        );
        const body = parsePreviewResponse(
          await response.json().catch(() => null)
        );

        if (!response.ok) {
          setState({
            key,
            kind: 'error',
            message:
              body && 'error' in body
                ? body.error.message
                : `The build could not be prepared for the frame (HTTP ${response.status}).`,
          });
          return;
        }
        if (!body || 'error' in body) {
          setState({
            key,
            kind: 'error',
            message: 'The build came back without a document.',
          });
          return;
        }
        setState({ key, kind: 'ready', preview: body });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({
          key,
          kind: 'error',
          message:
            error instanceof Error
              ? `The build could not be prepared for the frame: ${error.message}`
              : 'The build could not be prepared for the frame.',
        });
      }
    })();

    return () => controller.abort();
  }, [key, projectId]);

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setReloadToken((token) => token + 1)}
          className="inline-flex items-center gap-1.5 rounded border border-line px-2.5 py-1 text-[11px] font-semibold text-text hover:bg-slate-50"
        >
          <RotateCw className="h-3.5 w-3.5" />
          Reload preview
        </button>
      </div>

      {!current && (
        <div className="flex h-[560px] items-center justify-center gap-2 rounded-lg border border-line bg-surface text-xs text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          Compiling the saved checkpoint…
        </div>
      )}

      {current?.kind === 'error' && (
        <div className="flex h-[560px] flex-col items-center justify-center gap-2 rounded-lg border border-red-200 bg-red-50 px-6 text-center">
          <AlertTriangle className="h-5 w-5 text-red-700" />
          <p className="text-xs font-semibold text-red-900">
            This build cannot run yet
          </p>
          <p className="max-w-xl text-[11px] font-mono text-red-800">
            {current.message}
          </p>
        </div>
      )}

      {preview && (
        <>
          <iframe
            key={reloadToken}
            title="Sandboxed preview of the generated app"
            sandbox={PREVIEW_SANDBOX_ATTRS}
            referrerPolicy="no-referrer"
            srcDoc={preview.document}
            className="h-[560px] w-full rounded-lg border border-line bg-white"
          />
          {preview.styleNote && (
            <p className="text-[11px] text-amber-800">{preview.styleNote}</p>
          )}
        </>
      )}
    </div>
  );
}
