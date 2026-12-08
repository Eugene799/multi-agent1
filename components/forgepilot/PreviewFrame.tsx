'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  PREVIEW_FRAME_READY,
  PREVIEW_FRAME_RENDER,
  PREVIEW_SANDBOX_ATTRS,
  readPreviewMessage,
} from '@/lib/forgepilot/preview-frame';
import { AlertTriangle, Loader2, RotateCw, Terminal } from 'lucide-react';

interface PreviewFrameProps {
  projectId: string;
  /** Changes when the saved build moves on, so the frame reloads with it. */
  checkpointVersion: number;
}

interface LoadedPreview {
  document: string;
  sandboxOrigin: string | null;
  styleNote: string;
  compiledAt: string;
}

type FrameState =
  | { kind: 'loading' }
  | { kind: 'ready'; preview: LoadedPreview }
  | { kind: 'error'; message: string };

type LoadedState =
  | { key: string; kind: 'ready'; preview: LoadedPreview }
  | { key: string; kind: 'error'; message: string };

/** How long a configured sandbox host is given to say it is listening. */
const HANDSHAKE_TIMEOUT_MS = 8_000;

function clockTime(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleTimeString();
}

/**
 * Renders the workspace's build in a frame that cannot reach it. The frame is
 * loaded from a second site and sandboxed without `allow-same-origin`, so the
 * app's origin is opaque: no storage, no cookies and no handle on this page,
 * even though this page is what hands it the document.
 */
export function PreviewFrame({
  projectId,
  checkpointVersion,
}: PreviewFrameProps) {
  const [reloadToken, setReloadToken] = useState(0);
  const [loadedState, setLoadedState] = useState<LoadedState | null>(null);
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  const [timedOutFor, setTimedOutFor] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const loaded = useRef<LoadedPreview | null>(null);

  // The load is keyed by what it was loaded for, so changing the build or
  // reloading reads as loading without an effect writing state to say so.
  const key = `${projectId}:${checkpointVersion}:${reloadToken}`;
  const state: FrameState =
    loadedState && loadedState.key === key ? loadedState : { kind: 'loading' };

  useEffect(() => {
    const controller = new AbortController();
    loaded.current = null;

    (async () => {
      try {
        const response = await fetch(
          `/api/preview/app?project=${encodeURIComponent(projectId)}`,
          { signal: controller.signal, cache: 'no-store' }
        );
        const body = (await response.json().catch(() => null)) as {
          document?: unknown;
          sandboxOrigin?: unknown;
          styleNote?: unknown;
          compiledAt?: unknown;
          error?: { message?: unknown };
        } | null;

        if (!response.ok) {
          setLoadedState({
            key,
            kind: 'error',
            message:
              typeof body?.error?.message === 'string'
                ? body.error.message
                : `The build could not be prepared for the frame (HTTP ${response.status}).`,
          });
          return;
        }
        if (typeof body?.document !== 'string') {
          setLoadedState({
            key,
            kind: 'error',
            message: 'The build came back without a document.',
          });
          return;
        }

        const preview: LoadedPreview = {
          document: body.document,
          sandboxOrigin:
            typeof body.sandboxOrigin === 'string' && body.sandboxOrigin
              ? body.sandboxOrigin
              : null,
          styleNote: typeof body.styleNote === 'string' ? body.styleNote : '',
          compiledAt:
            typeof body.compiledAt === 'string'
              ? body.compiledAt
              : new Date().toISOString(),
        };
        loaded.current = preview;
        setLoadedState({ key, kind: 'ready', preview });
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoadedState({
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

  const sandboxOrigin =
    state.kind === 'ready' ? state.preview.sandboxOrigin : null;

  // A configured host has a handshake to wait for; its silence is reported
  // instead of leaving an empty white frame that claims nothing.
  useEffect(() => {
    if (!sandboxOrigin) return;
    const timer = setTimeout(() => setTimedOutFor(key), HANDSHAKE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [key, sandboxOrigin]);

  const onMessage = useCallback(
    (event: MessageEvent) => {
      // A sandboxed frame has an opaque origin, so its messages arrive with
      // origin "null": the window that sent them is the identity worth
      // checking, and the key is the build that is waiting for them.
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const message = readPreviewMessage(event.data);
      if (!message || message.type !== PREVIEW_FRAME_READY) return;
      const preview = loaded.current;
      if (!preview) return;
      frame.contentWindow?.postMessage(
        { type: PREVIEW_FRAME_RENDER, document: preview.document },
        '*'
      );
      setAnsweredFor(key);
    },
    [key]
  );

  useEffect(() => {
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onMessage]);

  const preview = state.kind === 'ready' ? state.preview : null;
  const hostSilent = Boolean(
    sandboxOrigin && answeredFor !== key && timedOutFor === key
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
        <span className="inline-flex items-center gap-1.5">
          <Terminal className="h-3.5 w-3.5" />
          {preview ? (
            <>
              Compiled {clockTime(preview.compiledAt)} ·{' '}
              {preview.sandboxOrigin ? (
                <code className="font-mono">{preview.sandboxOrigin}</code>
              ) : (
                'local sandbox (no sandbox host configured)'
              )}
            </>
          ) : (
            'Preparing the saved checkpoint'
          )}
        </span>
        <button
          type="button"
          onClick={() => setReloadToken((token) => token + 1)}
          className="inline-flex items-center gap-1.5 rounded border border-line px-2.5 py-1 font-semibold text-text hover:bg-slate-50"
        >
          <RotateCw className="h-3.5 w-3.5" />
          Reload preview
        </button>
      </div>

      {state.kind === 'loading' && (
        <div className="flex h-[560px] items-center justify-center gap-2 rounded-lg border border-line bg-surface text-xs text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          Compiling the saved checkpoint…
        </div>
      )}

      {state.kind === 'error' && (
        <div className="flex h-[560px] flex-col items-center justify-center gap-2 rounded-lg border border-red-200 bg-red-50 px-6 text-center">
          <AlertTriangle className="h-5 w-5 text-red-700" />
          <p className="text-xs font-semibold text-red-900">
            This build cannot run yet
          </p>
          <p className="max-w-xl text-[11px] font-mono text-red-800">
            {state.message}
          </p>
        </div>
      )}

      {preview && (
        <>
          <iframe
            key={reloadToken}
            ref={frameRef}
            title="Sandboxed preview of the generated app"
            sandbox={PREVIEW_SANDBOX_ATTRS}
            referrerPolicy="no-referrer"
            src={preview.sandboxOrigin ?? undefined}
            srcDoc={preview.sandboxOrigin ? undefined : preview.document}
            className="h-[560px] w-full rounded-lg border border-line bg-white"
          />
          {hostSilent && (
            <p className="text-[11px] text-amber-800">
              The sandbox host has not answered. Check that
              FORGEPILOT_PREVIEW_SANDBOX_ORIGIN points at a running sandbox and
              that its <code className="font-mono">frame-ancestors</code> allows
              this origin.
            </p>
          )}
          {preview.styleNote && (
            <p className="text-[11px] text-amber-800">{preview.styleNote}</p>
          )}
        </>
      )}
    </div>
  );
}
