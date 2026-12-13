import { isPreviewWorkerName } from './deploy-publish';

export type PreviewPanelState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; workers: string[] }
  | { kind: 'error'; message: string };

/**
 * Turns the list route's reply into panel state. The route already filters to
 * preview Workers, but the panel re-checks the names so a Worker the platform
 * never published is never offered a Delete button.
 */
export function parsePreviewList(payload: unknown): PreviewPanelState {
  const body = payload as { workers?: unknown; error?: unknown; detail?: unknown } | null;
  if (Array.isArray(body?.workers)) {
    return {
      kind: 'ready',
      workers: body.workers
        .map((name) => String(name))
        .filter(isPreviewWorkerName),
    };
  }
  const message =
    typeof body?.error === 'string'
      ? body.error
      : typeof body?.detail === 'string'
        ? body.detail
        : 'Could not read the published previews.';
  return { kind: 'error', message };
}

export interface DeleteResultNotice {
  tone: 'ok' | 'warn' | 'error';
  message: string;
}

/**
 * Reads the delete route's reply into the line the panel shows. The route says
 * separately whether it wrote the audit entry, so a delete that happened
 * without its audit trail is not presented as a clean success.
 */
export function describeDeleteResult(payload: unknown): DeleteResultNotice {
  const body = payload as {
    deleted?: unknown;
    message?: unknown;
    error?: unknown;
    auditRecorded?: unknown;
  } | null;

  if (body?.deleted === true) {
    const message =
      typeof body.message === 'string' && body.message
        ? body.message
        : 'The preview Worker was deleted.';
    return body.auditRecorded === false
      ? { tone: 'warn', message: `${message} Its audit entry could not be written.` }
      : { tone: 'ok', message: `${message} Logged to the workspace audit trail.` };
  }

  return {
    tone: 'error',
    message:
      typeof body?.error === 'string' && body.error
        ? body.error
        : 'The preview was not deleted.',
  };
}

/** Whether this member may delete the named Worker from the panel. */
export function canDeletePreview(
  state: PreviewPanelState,
  name: string,
  role: string | undefined,
  pendingName: string | null
): boolean {
  return (
    state.kind === 'ready' &&
    isPreviewWorkerName(name) &&
    role !== 'viewer' &&
    pendingName !== name
  );
}
