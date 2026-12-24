import type { FoundingAppBlueprint } from './founding-hundred';
import type { FoundingAppSpec } from './founding-app-specs';

/**
 * Deterministic page generator for the Founding 100. Every app gets a real,
 * working workspace built for its own domain: a tracker, an inbox queue, a
 * planning board, a calculator, a draft studio, a directory, an intake portal,
 * a KPI dashboard, a selectable showcase or a notes-and-checklist workspace.
 * The data, fields, statuses and actions all come from the app's own spec.
 */

const PAGE_STYLE = {
  main: 'mx-auto w-full min-w-0 max-w-4xl space-y-6 break-words p-3 sm:p-6 md:p-8',
  card: 'rounded-lg border border-slate-200 p-4',
  softCard: 'rounded-lg border border-slate-200 bg-slate-50 p-4',
  input: 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm',
  primaryButton:
    'rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white',
  smallButton:
    'rounded border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700',
} as const;

function initialRecords(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const records = spec.records.map((record, index) => ({
    id: `${app.id}-sample-${index + 1}`,
    ...record,
  }));
  return JSON.stringify(records, null, 2);
}

function pageHeaderConstants(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const integrations = app.integrations.map((integration) => ({
    envVar: integration.envVar,
    label: integration.label,
  }));
  return `'use client';

import React, { useEffect, useMemo, useState } from 'react';

type AppRecord = {
  id: string;
  title: string;
  detail: string;
  value: string;
  status: string;
};

const APP_NAME = ${JSON.stringify(app.name)};
const APP_TAGLINE = ${JSON.stringify(app.tagline)};
const APP_SUMMARY = ${JSON.stringify(app.summary)};
const APP_CATEGORY = ${JSON.stringify(app.category)};
const APP_NUMBER = ${app.number};
const APP_ENTITY = ${JSON.stringify(spec.entity)};
const APP_ENTITY_PLURAL = ${JSON.stringify(spec.plural)};
const APP_ACTION = ${JSON.stringify(spec.action)};
const RESULT_LABEL = ${JSON.stringify(spec.metric ?? 'Calculated result')};
const STORAGE_KEY = ${JSON.stringify(`founding:${app.id}:workspace`)};
const STATUSES: string[] = ${JSON.stringify(spec.statuses)};
const FIELDS: string[] = ${JSON.stringify(spec.fields)};
const INTEGRATIONS: Array<{ envVar: string; label: string }> = ${JSON.stringify(
    integrations,
    null,
    2
  )};
const INITIAL_RECORDS: AppRecord[] = ${initialRecords(app, spec)};

${integrationHookCode()}
${actionHookCode()}
${recordsHookCode()}
`;
}

function integrationHookCode(): string {
  return `type IntegrationTest = { ok: boolean; status: string; detail: string };

function useIntegrationKeys() {
  const [integrationState, setIntegrationState] = useState<Record<string, boolean>>({});
  const [offline, setOffline] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tests, setTests] = useState<Record<string, IntegrationTest>>({});
  const [testError, setTestError] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/integrations/status', { cache: 'no-store' })
      .then((response) =>
        response.ok
          ? (response.json() as Promise<{
              integrations?: Array<{ envVar: string; configured: boolean }>;
            }>)
          : null
      )
      .then((data) => {
        if (!active) return;
        if (!data || !Array.isArray(data.integrations)) {
          setOffline(true);
          return;
        }
        const next: Record<string, boolean> = {};
        for (const item of data.integrations) {
          next[item.envVar] = Boolean(item.configured);
        }
        setIntegrationState(next);
      })
      .catch(() => {
        if (active) setOffline(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const testKeys = (): void => {
    setTesting(true);
    setTestError('');
    fetch('/api/integrations/status', { method: 'POST', cache: 'no-store' })
      .then((response) => {
        if (!response.ok) throw new Error('Key test failed with HTTP ' + String(response.status));
        return response.json() as Promise<{
          integrations?: Array<{ envVar: string; ok?: boolean; status?: string; detail?: string }>;
        }>;
      })
      .then((data) => {
        const next: Record<string, IntegrationTest> = {};
        for (const item of data.integrations ?? []) {
          next[item.envVar] = {
            ok: Boolean(item.ok),
            status: typeof item.status === 'string' ? item.status : 'unverified',
            detail: typeof item.detail === 'string' ? item.detail : 'No detail returned.',
          };
        }
        setTests(next);
      })
      .catch(() => {
        setTestError('Key tests run on the server in the published app with your saved keys.');
      })
      .finally(() => setTesting(false));
  };

  return { integrationState, offline, testing, tests, testError, testKeys };
}
`;
}

function actionHookCode(): string {
  return `type ActionResponse = {
  ok?: boolean;
  record?: AppRecord;
  output?: string[];
  notice?: string;
  error?: string;
};

function isPreviewSurface(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return true;
    return window.origin === 'null';
  } catch {
    return true;
  }
}

function previewFallback(payload: Record<string, unknown>, reason: string): ActionResponse {
  const valueText = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
  if (payload.mode === 'generate') {
    const brief = valueText(payload.brief, APP_TAGLINE);
    const tone = valueText(payload.tone, 'default tone');
    const format = valueText(payload.format, 'standard format');
    const sourceTitle = valueText(payload.sourceTitle, APP_NAME);
    const sourceDetail = valueText(payload.sourceDetail, APP_TAGLINE);
    return {
      ok: true,
      output: [
        'Draft for ' + APP_NAME + ': ' + brief,
        'Direction: ' + tone + ' | Format: ' + format,
        'Source block: ' + sourceTitle + ' - ' + sourceDetail,
        'Preview mode: ' + reason + ' Publish the app and add keys to run the provider action on the server.',
      ],
      notice: 'Preview draft built in the browser. ' + reason,
    };
  }
  const title = valueText(payload.title, APP_NAME);
  const detail = valueText(
    payload.detail,
    'Saved in the preview. Publish the app and add keys to run this action on the server.'
  );
  const value = typeof payload.value === 'string' ? payload.value.trim() : '';
  const suffix = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  return {
    ok: true,
    record: {
      id: 'preview-' + suffix,
      title,
      detail,
      value: value || STATUSES[0],
      status: STATUSES[0],
    },
    notice: 'Preview mode: saved in the browser. ' + reason,
  };
}

function useActionRunner() {
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [actionBusy, setActionBusy] = useState(false);

  const callServerAction = async (payload: Record<string, unknown>): Promise<ActionResponse | null> => {
    setActionBusy(true);
    setActionError('');
    setActionNotice('');
    const preview = isPreviewSurface();
    try {
      const response = await fetch('/api/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => null)) as ActionResponse | null;
      if (!response.ok || !data || data.ok !== true) {
        if (preview && response.status !== 400) {
          const reason =
            response.status === 412
              ? 'The server keys are not set.'
              : response.status >= 500
                ? 'The app server could not run the provider action with the saved keys.'
                : 'The app server is not available.';
          const fallback = previewFallback(payload, reason);
          setActionNotice(typeof fallback.notice === 'string' ? fallback.notice : '');
          return fallback;
        }
        setActionError(
          data && typeof data.error === 'string'
            ? data.error
            : 'The server action failed (HTTP ' + String(response.status) + ').'
        );
        return null;
      }
      setActionNotice(typeof data.notice === 'string' ? data.notice : '');
      return data;
    } catch {
      if (preview) {
        const fallback = previewFallback(payload, 'The app server is not available.');
        setActionNotice(typeof fallback.notice === 'string' ? fallback.notice : '');
        return fallback;
      }
      setActionError('This action runs on the app server with your saved keys. Check the server connection and try again.');
      return null;
    } finally {
      setActionBusy(false);
    }
  };

  return { actionError, actionNotice, actionBusy, callServerAction, setActionError };
}
`;
}

function recordsHookCode(): string {
  return `function useWorkspaceRecords(setActionError: (message: string) => void) {
  const [records, setRecords] = useState<AppRecord[]>(INITIAL_RECORDS);
  const [notes, setNotes] = useState(APP_SUMMARY);
  const [savedNotes, setSavedNotes] = useState(APP_SUMMARY);
  const [notesLoaded, setNotesLoaded] = useState(false);
  const [resetTick, setResetTick] = useState(0);
  const [storageMode, setStorageMode] = useState<'checking' | 'local' | 'postgres'>('checking');
  const [storageReady, setStorageReady] = useState(false);

  useEffect(() => {
    let active = true;
    let localNotes = APP_SUMMARY;
    let hasLocalNotes = false;
    try {
      const savedNotes = window.localStorage.getItem(STORAGE_KEY + ':notes');
      if (savedNotes !== null) {
        localNotes = savedNotes;
        hasLocalNotes = true;
      } else {
        const legacy = window.localStorage.getItem(STORAGE_KEY);
        if (legacy) {
          const parsed = JSON.parse(legacy) as { notes?: unknown };
          if (typeof parsed.notes === 'string') {
            localNotes = parsed.notes;
            hasLocalNotes = true;
          }
        }
      }
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        const stored = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { records?: unknown }).records)
            ? (parsed as { records: unknown[] }).records
            : null;
        if (stored) setRecords(stored as AppRecord[]);
      }
    } catch {
      setRecords(INITIAL_RECORDS);
    }
    if (hasLocalNotes) setNotes(localNotes);
    setNotesLoaded(true);
    const loadRecords = async (): Promise<void> => {
      try {
        const response = await fetch('/api/records', { cache: 'no-store' });
        const data = (await response.json().catch(() => null)) as {
          configured?: boolean;
          storage?: string;
          records?: AppRecord[];
          notes?: string;
          error?: string;
        } | null;
        if (!active) return;
        if (response.ok && data && data.configured === true && Array.isArray(data.records)) {
          setRecords(data.records);
          const serverNotes = typeof data.notes === 'string' ? data.notes : APP_SUMMARY;
          setNotes(serverNotes);
          setSavedNotes(serverNotes);
          setStorageMode('postgres');
        } else {
          setStorageMode('local');
          if (response.status === 500 && data && typeof data.error === 'string') {
            setActionError(data.error);
          }
        }
      } catch {
        if (active) setStorageMode('local');
      } finally {
        if (active) setStorageReady(true);
      }
    };
    void loadRecords();
    return () => {
      active = false;
    };
  }, [setActionError]);

  useEffect(() => {
    if (!storageReady || storageMode !== 'local') return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    } catch {
      return;
    }
  }, [records, storageMode, storageReady]);

  useEffect(() => {
    if (!notesLoaded || !storageReady || storageMode !== 'local') return;
    try {
      window.localStorage.setItem(STORAGE_KEY + ':notes', notes);
    } catch {
      return;
    }
  }, [notes, notesLoaded, storageMode, storageReady]);

  const showRecordError = (error: unknown, fallback: string): void => {
    setActionError(error instanceof Error ? error.message : fallback);
  };

  const ensureStorageReady = (): boolean => {
    if (storageMode === 'checking') {
      setActionError('Workspace storage is still loading. Try again.');
      return false;
    }
    return true;
  };

  const saveRecord = async (record: AppRecord): Promise<AppRecord | null> => {
    if (!ensureStorageReady()) return null;
    if (storageMode !== 'postgres') {
      setRecords((current) => [record, ...current.filter((item) => item.id !== record.id)]);
      return record;
    }
    try {
      const response = await fetch('/api/records', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      });
      const data = (await response.json().catch(() => null)) as { record?: AppRecord; error?: string } | null;
      if (!response.ok || !data || !data.record) {
        throw new Error(data?.error || 'Could not save the record in PostgreSQL.');
      }
      const saved = data.record;
      setRecords((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
      return saved;
    } catch (error) {
      showRecordError(error, 'Could not save the record in PostgreSQL.');
      return null;
    }
  };

  const updateRecordStatus = async (id: string, status: string): Promise<void> => {
    if (!ensureStorageReady()) return;
    if (storageMode !== 'postgres') {
      setRecords((current) =>
        current.map((record) => (record.id === id ? { ...record, status } : record))
      );
      return;
    }
    try {
      const response = await fetch('/api/records', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, status }),
      });
      const data = (await response.json().catch(() => null)) as { record?: AppRecord; error?: string } | null;
      if (!response.ok || !data || !data.record) {
        throw new Error(data?.error || 'Could not update the record in PostgreSQL.');
      }
      const updated = data.record;
      setRecords((current) => current.map((record) => (record.id === id ? updated : record)));
    } catch (error) {
      showRecordError(error, 'Could not update the record in PostgreSQL.');
    }
  };

  const removeRecord = async (id: string): Promise<void> => {
    if (!ensureStorageReady()) return;
    if (storageMode !== 'postgres') {
      setRecords((current) => current.filter((record) => record.id !== id));
      return;
    }
    try {
      const response = await fetch('/api/records?id=' + encodeURIComponent(id), { method: 'DELETE' });
      const data = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !data || data.ok !== true) {
        throw new Error(data?.error || 'Could not remove the record from PostgreSQL.');
      }
      setRecords((current) => current.filter((record) => record.id !== id));
    } catch (error) {
      showRecordError(error, 'Could not remove the record from PostgreSQL.');
    }
  };

  const saveNotes = async (value: string): Promise<void> => {
    if (!ensureStorageReady()) return;
    if (storageMode !== 'postgres') {
      setNotes(value);
      return;
    }
    if (value === savedNotes) return;
    try {
      const response = await fetch('/api/records', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: value }),
      });
      const data = (await response.json().catch(() => null)) as { notes?: string; error?: string } | null;
      if (!response.ok || !data || typeof data.notes !== 'string') {
        throw new Error(data?.error || 'Could not save the workspace notes in PostgreSQL.');
      }
      setNotes(data.notes);
      setSavedNotes(data.notes);
    } catch (error) {
      showRecordError(error, 'Could not save the workspace notes in PostgreSQL.');
    }
  };

  const resetRecords = async (): Promise<void> => {
    setActionError('');
    if (!ensureStorageReady()) return;
    if (storageMode !== 'postgres') {
      setRecords(INITIAL_RECORDS);
      setNotes(APP_SUMMARY);
      setResetTick((current) => current + 1);
      return;
    }
    try {
      const response = await fetch('/api/records', { method: 'PUT' });
      const data = (await response.json().catch(() => null)) as {
        configured?: boolean;
        records?: AppRecord[];
        notes?: string;
        error?: string;
      } | null;
      if (!response.ok || !data || data.configured !== true || !Array.isArray(data.records)) {
        throw new Error(data?.error || 'Could not reset the records in PostgreSQL.');
      }
      setRecords(data.records);
      const resetNotes = typeof data.notes === 'string' ? data.notes : APP_SUMMARY;
      setNotes(resetNotes);
      setSavedNotes(resetNotes);
      setResetTick((current) => current + 1);
    } catch (error) {
      showRecordError(error, 'Could not reset the records in PostgreSQL.');
    }
  };

  return {
    records,
    notes,
    setNotes,
    storageMode,
    saveRecord,
    updateRecordStatus,
    removeRecord,
    resetRecords,
    saveNotes,
    resetTick,
  };
}
`;
}

function standardState(options: { resetTick?: boolean } = {}): string {
  return `  const { actionError, actionNotice, actionBusy, callServerAction, setActionError } = useActionRunner();
  const { records, storageMode, saveRecord, updateRecordStatus, removeRecord, resetRecords${options.resetTick ? ', resetTick' : ''} } = useWorkspaceRecords(setActionError);
  const { integrationState, offline, testing, tests, testError, testKeys } = useIntegrationKeys();

  const counts = useMemo(
    () => STATUSES.map((status) => records.filter((record) => record.status === status).length),
    [records]
  );

  const createRecord = async (title: string, detail: string, value: string): Promise<AppRecord | null> => {
    const trimmedTitle = title.trim();
    if (trimmedTitle.length < 2) return null;
    const data = await callServerAction({
      mode: 'create',
      title: trimmedTitle,
      detail: detail.trim(),
      value: value.trim(),
    });
    if (!data || !data.record) return null;
    return await saveRecord(data.record);
  };

  const advanceRecord = (id: string): void => {
    const record = records.find((item) => item.id === id);
    if (!record) return;
    const nextStatus = STATUSES[(STATUSES.indexOf(record.status) + 1) % STATUSES.length];
    void updateRecordStatus(id, nextStatus);
  };
`;
}

function headerBlock(): string {
  return `      <header className="space-y-2 border-b border-slate-200 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            {'Founding 100 #'}{APP_NUMBER}{' - '}{APP_CATEGORY}
          </p>
          <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">
            {INTEGRATIONS.length} BYOK integrations
          </span>
        </div>
        <h1 className="text-xl font-bold text-slate-900 sm:text-2xl">{APP_NAME}</h1>
        <p className="text-sm text-slate-600">{APP_TAGLINE}</p>
        <p className="text-xs text-slate-500">{APP_SUMMARY}</p>
      </header>
      <section className="rounded-lg border border-slate-200 bg-slate-50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Integration keys</h2>
            <span className="text-xs text-slate-500">Checked on the server only</span>
          </div>
          <button
            type="button"
            onClick={testKeys}
            disabled={testing}
            className="${PAGE_STYLE.smallButton}"
          >
            {testing ? 'Testing...' : 'Test keys'}
          </button>
        </div>
        <ul className="mt-3 space-y-2">
          {INTEGRATIONS.map((integration) => (
            <li key={integration.envVar} className="rounded border border-slate-200 bg-white px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="min-w-0 break-words font-medium text-slate-700">
                  {integration.label}
                  {' '}
                  <span className="break-words font-mono text-slate-500">{integration.envVar}</span>
                </span>
                <span className="text-slate-600">
                  {integrationState[integration.envVar] === true
                    ? 'Key set'
                    : integrationState[integration.envVar] === false
                      ? 'Key missing'
                      : offline
                        ? 'Server check runs in the published app'
                        : 'Checking...'}
                </span>
              </div>
              {tests[integration.envVar] && (
                <span className="mt-1 block text-slate-500">
                  {tests[integration.envVar].status === 'connected'
                    ? 'Connected'
                    : tests[integration.envVar].status === 'rejected'
                      ? 'Key rejected'
                      : tests[integration.envVar].status === 'missing'
                        ? 'Key missing'
                        : tests[integration.envVar].status === 'unreachable'
                          ? 'Provider unreachable'
                          : 'Provider check failed'}
                  {' - '}
                  {tests[integration.envVar].detail}
                </span>
              )}
            </li>
          ))}
        </ul>
        {testError && <p className="mt-2 text-xs text-slate-500">{testError}</p>}
      </section>`;
}

function footerBlock(): string {
  return `      <footer className="flex flex-col gap-3 border-t border-slate-200 pt-4 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
        <span className="min-w-0 break-words">{records.length} {APP_ENTITY_PLURAL} in this workspace - {storageMode === 'postgres' ? 'PostgreSQL' : storageMode === 'local' ? 'browser storage' : 'loading storage'}</span>
        <button type="button" onClick={() => { void resetRecords(); }} className="self-start rounded border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 sm:self-auto">
          Reset sample data
        </button>
      </footer>`;
}

function pageShell(body: string): string {
  return `  return (
    <main className="${PAGE_STYLE.main}">
${headerBlock()}
      {actionError ? (
        <section role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
          {actionError}
        </section>
      ) : null}
      {actionNotice ? (
        <section className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
          {actionNotice}
        </section>
      ) : null}
${body}
${footerBlock()}
    </main>
  );
`;
}

function statusTabs(setFilter: string): string {
  return `      <div className="flex flex-wrap gap-2">
        {['All', ...STATUSES].map((status) => (
          <button
            key={status}
            type="button"
            onClick={() => ${setFilter}(status)}
            className="${PAGE_STYLE.smallButton}"
          >
            {status}
          </button>
        ))}
      </div>`;
}

function addRecordForm(
  action: string,
  placeholders?: { title?: string; detail?: string; value?: string }
): string {
  const titlePlaceholder = placeholders?.title
    ? JSON.stringify(placeholders.title)
    : 'FIELDS[0]';
  const detailPlaceholder = placeholders?.detail
    ? JSON.stringify(placeholders.detail)
    : 'FIELDS[1]';
  const valuePlaceholder = placeholders?.value
    ? JSON.stringify(placeholders.value)
    : 'FIELDS[2]';
  return `      <form onSubmit={${action}} className="space-y-3 rounded-lg border border-slate-200 p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={${titlePlaceholder}}
            className="${PAGE_STYLE.input}"
          />
          <input
            value={detail}
            onChange={(event) => setDetail(event.target.value)}
            placeholder={${detailPlaceholder}}
            className="${PAGE_STYLE.input}"
          />
          <input
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={${valuePlaceholder}}
            className="${PAGE_STYLE.input}"
          />
        </div>
        <button type="submit" disabled={actionBusy} className="${PAGE_STYLE.primaryButton} w-full sm:w-auto">
          {actionBusy ? 'Working...' : APP_ACTION}
        </button>
      </form>`;
}

function trackerPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');
  const [filter, setFilter] = useState('All');
  const visible = filter === 'All' ? records : records.filter((record) => record.status === filter);

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="${PAGE_STYLE.card}">
          <p className="text-xs text-slate-500">Total {APP_ENTITY_PLURAL}</p>
          <p className="mt-1 text-2xl font-bold text-slate-900">{records.length}</p>
        </div>
        {STATUSES.map((status, index) => (
          <div key={status} className="${PAGE_STYLE.card}">
            <p className="text-xs text-slate-500">{status}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{counts[index]}</p>
          </div>
        ))}
      </section>
${statusTabs('setFilter')}
${addRecordForm('submit')}
      <ul className="space-y-2">
        {visible.length === 0 ? (
          <li className="${PAGE_STYLE.card} text-sm text-slate-500">No {APP_ENTITY_PLURAL} in this view.</li>
        ) : null}
        {visible.map((record) => (
          <li key={record.id} className="${PAGE_STYLE.card}">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
                <p className="mt-1 text-xs text-slate-600">{record.detail}</p>
                <p className="mt-1 text-xs text-slate-500">{FIELDS[2]}: {record.value}</p>
              </div>
              <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.status}</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Next status</button>
              <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
            </div>
          </li>
        ))}
      </ul>`)}
}
`;
}

function inboxPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');
  const [filter, setFilter] = useState('All');
  const queue = records
    .filter((record) => filter === 'All' || record.status === filter)
    .slice()
    .sort((first, second) => STATUSES.indexOf(first.status) - STATUSES.indexOf(second.status));

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <section className="rounded-lg border border-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 p-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Triage queue</h2>
            <p className="text-xs text-slate-500">Oldest workflow state first. Move each {APP_ENTITY} to the next step.</p>
          </div>
          <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{queue.length} in view</span>
        </div>
        <div className="divide-y divide-slate-200">
          {queue.length === 0 ? (
            <p className="p-4 text-sm text-slate-500">The queue is clear for this view.</p>
          ) : null}
          {queue.map((record) => (
            <article key={record.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 items-start gap-3">
                <span className="rounded border border-slate-200 px-2 py-1 text-xs font-semibold text-slate-700">{record.value}</span>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
                  <p className="mt-1 text-xs text-slate-600">{record.detail}</p>
                  <p className="mt-1 text-xs text-slate-500">{record.status}</p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2 sm:justify-end">
                <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Advance</button>
                <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
              </div>
            </article>
          ))}
        </div>
      </section>
${statusTabs('setFilter')}
${addRecordForm('submit')}`)}
}
`;
}

function plannerPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');

  const moveRecord = (id: string, offset: number): void => {
    const record = records.find((item) => item.id === id);
    if (!record) return;
    const nextIndex = Math.min(
      STATUSES.length - 1,
      Math.max(0, STATUSES.indexOf(record.status) + offset)
    );
    void updateRecordStatus(id, STATUSES[nextIndex]);
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STATUSES.map((status, statusIndex) => (
          <div key={status} className="space-y-2 rounded-lg border border-slate-200 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
              <h2 className="text-sm font-semibold text-slate-900">{status}</h2>
              <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{counts[statusIndex]}</span>
            </div>
            {records.filter((record) => record.status === status).length === 0 ? (
              <p className="text-xs text-slate-500">Nothing here yet.</p>
            ) : null}
            {records.filter((record) => record.status === status).map((record) => (
              <article key={record.id} className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
                <p className="text-xs text-slate-600">{record.detail}</p>
                <p className="text-xs text-slate-500">{FIELDS[2]}: {record.value}</p>
                <div className="flex flex-wrap gap-2">
                  {statusIndex > 0 ? (
                    <button type="button" onClick={() => moveRecord(record.id, -1)} className="${PAGE_STYLE.smallButton}">Back</button>
                  ) : null}
                  {statusIndex < STATUSES.length - 1 ? (
                    <button type="button" onClick={() => moveRecord(record.id, 1)} className="${PAGE_STYLE.smallButton}">Next</button>
                  ) : null}
                  <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
                </div>
              </article>
            ))}
          </div>
        ))}
      </section>
${addRecordForm('submit')}`)}
}
`;
}

function calculatorPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  const operation = spec.operation ?? 'add';
  const initialInputs = spec.inputs ?? ['0', '0'];
  const isContrast = operation === 'contrast';
  const calculationCode = isContrast
    ? `  const [inputs, setInputs] = useState<string[]>(${JSON.stringify(initialInputs)});
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');

  const hexToRgb = (hex: string): [number, number, number] | null => {
    const clean = hex.trim().replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
    ];
  };

  const luminance = (rgb: [number, number, number]): number => {
    const channels = rgb.map((value) => {
      const channel = value / 255;
      return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };

  const foreground = hexToRgb(inputs[0] ?? '');
  const background = hexToRgb(inputs[1] ?? '');
  let resultText = 'Enter two 6-digit hex colors';
  let verdict = 'Waiting for colors';
  if (foreground && background) {
    const first = luminance(foreground);
    const second = luminance(background);
    const ratio = (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
    resultText = ratio.toFixed(2) + ':1';
    verdict =
      ratio >= 4.5
        ? 'AA pass for body text'
        : ratio >= 3
          ? 'AA pass for large text only'
          : 'Needs a darker or lighter pair';
  }

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value || resultText);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };`
    : `  const [inputs, setInputs] = useState<string[]>(${JSON.stringify(initialInputs)});
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');

  const firstNumber = Number.parseFloat(inputs[0] ?? '0');
  const secondNumber = Number.parseFloat(inputs[1] ?? '0');
  const numericResult =
    !Number.isFinite(firstNumber) || !Number.isFinite(secondNumber)
      ? 0
      : ${operation === 'subtract' ? 'firstNumber - secondNumber' : operation === 'multiply' ? 'firstNumber * secondNumber' : 'firstNumber + secondNumber'};
  const resultText = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(numericResult);
  const verdict = 'Based on ' + FIELDS[0] + ' and ' + FIELDS[1] + '.';

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value || resultText);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };`;
  const inputsBlock = isContrast
    ? `        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs font-medium text-slate-600">
            <span>{FIELDS[0]}</span>
            <input value={inputs[0] ?? ''} onChange={(event) => setInputs((current) => current.map((item, index) => (index === 0 ? event.target.value : item)))} className="${PAGE_STYLE.input}" />
          </label>
          <label className="space-y-1 text-xs font-medium text-slate-600">
            <span>{FIELDS[1]}</span>
            <input value={inputs[1] ?? ''} onChange={(event) => setInputs((current) => current.map((item, index) => (index === 1 ? event.target.value : item)))} className="${PAGE_STYLE.input}" />
          </label>
        </div>`
    : `        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs font-medium text-slate-600">
            <span>{FIELDS[0]}</span>
            <input type="number" value={inputs[0] ?? ''} onChange={(event) => setInputs((current) => current.map((item, index) => (index === 0 ? event.target.value : item)))} className="${PAGE_STYLE.input}" />
          </label>
          <label className="space-y-1 text-xs font-medium text-slate-600">
            <span>{FIELDS[1]}</span>
            <input type="number" value={inputs[1] ?? ''} onChange={(event) => setInputs((current) => current.map((item, index) => (index === 1 ? event.target.value : item)))} className="${PAGE_STYLE.input}" />
          </label>
        </div>`;

  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
${calculationCode}

${pageShell(`      <section className="rounded-lg border border-slate-200 p-4">
        <div className="space-y-3">
${inputsBlock}
          <div className="${PAGE_STYLE.softCard}">
            <p className="text-xs font-medium text-slate-500">{RESULT_LABEL}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">${isContrast ? '{resultText}' : "{FIELDS[2] === 'Currency' ? '$' : ''}{resultText}"}</p>
            <p className="mt-1 text-xs text-slate-600">{verdict}</p>
          </div>
        </div>
      </section>
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STATUSES.map((status, index) => (
          <div key={status} className="${PAGE_STYLE.card}">
            <p className="text-xs text-slate-500">{status}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{counts[index]}</p>
          </div>
        ))}
      </section>
${addRecordForm('submit', {
  title: 'Scenario name',
  detail: 'Note',
  value: 'Result',
})}
      <ul className="space-y-2">
        {records.map((record) => (
          <li key={record.id} className="${PAGE_STYLE.card}">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
                <p className="mt-1 text-xs text-slate-600">{record.detail}</p>
              </div>
              <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.value}</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <span className="text-xs text-slate-500">Status: {record.status}</span>
              <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Next status</button>
              <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
            </div>
          </li>
        ))}
      </ul>`)}
}
`;
}

function studioPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [brief, setBrief] = useState('');
  const [tone, setTone] = useState(FIELDS[1]);
  const [format, setFormat] = useState(FIELDS[2]);
  const [sourceId, setSourceId] = useState(INITIAL_RECORDS[0].id);
  const [output, setOutput] = useState<string[]>([]);

  const generateDraft = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const source = records.find((record) => record.id === sourceId) ?? records[0] ?? INITIAL_RECORDS[0];
    const data = await callServerAction({
      mode: 'generate',
      brief: brief.trim() || APP_TAGLINE,
      tone: tone.trim() || FIELDS[1],
      format: format.trim() || FIELDS[2],
      sourceTitle: source.title,
      sourceDetail: source.detail,
    });
    if (!data || !Array.isArray(data.output)) return;
    setOutput(data.output.filter((item): item is string => typeof item === 'string'));
  };

  const saveDraft = async (): Promise<void> => {
    if (output.length === 0) return;
    await createRecord(
      'Draft - ' + (brief.trim() || APP_TAGLINE),
      output.join(' '),
      format.trim() || FIELDS[2]
    );
  };

${pageShell(`      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <form onSubmit={generateDraft} className="space-y-3 rounded-lg border border-slate-200 p-4">
          <h2 className="text-sm font-semibold text-slate-900">Draft workspace</h2>
          <input value={brief} onChange={(event) => setBrief(event.target.value)} placeholder={FIELDS[0]} className="${PAGE_STYLE.input}" />
          <input value={tone} onChange={(event) => setTone(event.target.value)} placeholder={FIELDS[1]} className="${PAGE_STYLE.input}" />
          <input value={format} onChange={(event) => setFormat(event.target.value)} placeholder={FIELDS[2]} className="${PAGE_STYLE.input}" />
          <label className="block space-y-1 text-xs font-medium text-slate-600">
            <span>Source block</span>
            <select value={sourceId} onChange={(event) => setSourceId(event.target.value)} className="${PAGE_STYLE.input}">
              {records.map((record) => (
                <option key={record.id} value={record.id}>{record.title}</option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={actionBusy} className="${PAGE_STYLE.primaryButton}">
            {actionBusy ? 'Working...' : 'Build draft'}
          </button>
        </form>
        <section className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Draft preview</h2>
            <button type="button" onClick={saveDraft} disabled={actionBusy} className="${PAGE_STYLE.smallButton}">
              Save draft
            </button>
          </div>
          {output.length === 0 ? (
            <p className="text-sm text-slate-500">Fill the brief and build a draft for {APP_NAME}.</p>
          ) : (
            <div className="space-y-2">
              {output.map((paragraph, index) => (
                <p key={index} className="text-sm text-slate-700">{paragraph}</p>
              ))}
            </div>
          )}
        </section>
      </section>
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STATUSES.map((status, index) => (
          <div key={status} className="${PAGE_STYLE.card}">
            <p className="text-xs text-slate-500">{status}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{counts[index]}</p>
          </div>
        ))}
      </section>
      <ul className="space-y-2">
        {records.map((record) => (
          <li key={record.id} className="${PAGE_STYLE.card}">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
                <p className="mt-1 text-xs text-slate-600">{record.detail}</p>
              </div>
              <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.status}</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Next status</button>
              <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
            </div>
          </li>
        ))}
      </ul>`)}
}
`;
}

function directoryPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('All');
  const query = search.trim().toLowerCase();
  const visible = records.filter((record) => {
    const matchesStatus = filter === 'All' || record.status === filter;
    const haystack = [record.title, record.detail, record.value, record.status].join(' ').toLowerCase();
    return matchesStatus && (query.length === 0 || haystack.includes(query));
  });

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={'Search ' + APP_ENTITY_PLURAL + '...'}
          className="w-full min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
${statusTabs('setFilter').trim()}
      </div>
${addRecordForm('submit')}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {visible.length === 0 ? (
          <p className="${PAGE_STYLE.card} text-sm text-slate-500">No {APP_ENTITY_PLURAL} match this search.</p>
        ) : null}
        {visible.map((record) => (
          <article key={record.id} className="${PAGE_STYLE.card}">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
              <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.status}</span>
            </div>
            <p className="mt-2 text-xs text-slate-600">{record.detail}</p>
            <p className="mt-2 text-xs font-medium text-slate-700">{FIELDS[2]}: {record.value}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Next status</button>
              <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
            </div>
          </article>
        ))}
      </section>`)}
}
`;
}

function portalPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <section className="rounded-lg border border-slate-200 p-4">
        <h2 className="text-sm font-semibold text-slate-900">Submit a new {APP_ENTITY}</h2>
        <p className="mt-1 text-xs text-slate-600">Every submission gets a reference ID so you can track it below.</p>
        <form onSubmit={submit} className="mt-3 space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={FIELDS[0]} className="${PAGE_STYLE.input}" />
            <input value={detail} onChange={(event) => setDetail(event.target.value)} placeholder={FIELDS[1]} className="${PAGE_STYLE.input}" />
            <input value={value} onChange={(event) => setValue(event.target.value)} placeholder={FIELDS[2]} className="${PAGE_STYLE.input}" />
          </div>
          <button type="submit" disabled={actionBusy} className="${PAGE_STYLE.primaryButton} w-full sm:w-auto">
            {actionBusy ? 'Working...' : APP_ACTION}
          </button>
        </form>
      </section>
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STATUSES.map((status, index) => (
          <div key={status} className="${PAGE_STYLE.card}">
            <p className="text-xs text-slate-500">{status}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{counts[index]}</p>
          </div>
        ))}
      </section>
      <div className="divide-y divide-slate-200 rounded-lg border border-slate-200">
        {records.map((record) => (
          <article key={record.id} className="p-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <h3 className="break-words text-sm font-semibold text-slate-900">{record.title}</h3>
                <p className="mt-1 break-words text-xs text-slate-600">{record.detail}</p>
                <p className="mt-1 break-words text-xs text-slate-500">{FIELDS[2]}: {record.value}</p>
                <p className="mt-1 break-words font-mono text-xs text-slate-500">Reference: {record.id}</p>
              </div>
              <span className="self-start rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.status}</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Advance status</button>
              <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
            </div>
          </article>
        ))}
      </div>`)}
}
`;
}

function dashboardPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState()}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');
  const [filter, setFilter] = useState('All');
  const visible = filter === 'All' ? records : records.filter((record) => record.status === filter);

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {STATUSES.map((status, index) => (
          <div key={status} className="${PAGE_STYLE.card}">
            <p className="text-xs font-medium text-slate-500">{status}</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{counts[index]}</p>
            <p className="mt-1 text-xs text-slate-500">{APP_ENTITY_PLURAL}</p>
          </div>
        ))}
      </section>
${statusTabs('setFilter')}
      <div className="overflow-hidden rounded-lg border border-slate-200">
        <div className="hidden grid-cols-4 gap-3 border-b border-slate-200 bg-slate-50 p-3 text-xs font-semibold text-slate-600 sm:grid">
          <span>{FIELDS[0]}</span>
          <span>{FIELDS[1]}</span>
          <span>{FIELDS[2]}</span>
          <span>Status</span>
        </div>
        <div className="divide-y divide-slate-200">
          {visible.length === 0 ? (
            <p className="p-4 text-sm text-slate-500">No rows in this view.</p>
          ) : null}
          {visible.map((record) => (
            <article key={record.id} className="grid grid-cols-1 items-start gap-2 p-3 text-xs sm:grid-cols-4 sm:gap-3">
              <span className="break-words font-semibold text-slate-900">{record.title}</span>
              <span className="break-words text-slate-600"><span className="font-medium text-slate-500 sm:hidden">{FIELDS[1]}: </span>{record.detail}</span>
              <span className="break-words text-slate-700"><span className="font-medium text-slate-500 sm:hidden">{FIELDS[2]}: </span>{record.value}</span>
              <span className="flex flex-wrap items-center gap-2">
                <span className="rounded-full border border-slate-200 px-2 py-0.5 text-slate-600">{record.status}</span>
                <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Advance</button>
                <button type="button" onClick={() => removeRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
              </span>
            </article>
          ))}
        </div>
      </div>
${addRecordForm('submit')}`)}
}
`;
}

function showcasePage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
${standardState({ resetTick: true })}
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const pickedRecords = records.filter((record) => picked.includes(record.id));

  useEffect(() => {
    if (resetTick > 0) setPicked([]);
  }, [resetTick]);

  const togglePicked = (id: string): void => {
    setPicked((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  const removePickedRecord = (id: string): void => {
    setPicked((current) => current.filter((item) => item !== id));
    removeRecord(id);
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const saved = await createRecord(title, detail, value);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

${pageShell(`      <section className="${PAGE_STYLE.softCard}">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Your selection</h2>
            <p className="mt-1 text-xs text-slate-600">
              {pickedRecords.length === 0
                ? 'Pick any ' + APP_ENTITY + ' to build a short list.'
                : pickedRecords.map((record) => record.title).join(', ')}
            </p>
          </div>
          <button type="button" onClick={() => setPicked([])} className="${PAGE_STYLE.smallButton}">Clear list</button>
        </div>
      </section>
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {records.map((record) => (
          <article key={record.id} className="${PAGE_STYLE.card}">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
              <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.status}</span>
            </div>
            <p className="mt-2 text-xs text-slate-600">{record.detail}</p>
            <p className="mt-2 text-lg font-bold text-slate-900">{record.value}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => togglePicked(record.id)} className="${PAGE_STYLE.smallButton}">
                {picked.includes(record.id) ? 'In selection' : 'Select item'}
              </button>
              <button type="button" onClick={() => advanceRecord(record.id)} className="${PAGE_STYLE.smallButton}">Next status</button>
              <button type="button" onClick={() => removePickedRecord(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
            </div>
          </article>
        ))}
      </section>
${addRecordForm('submit')}
      <p className="text-xs text-slate-500">
        {STATUSES.map((status, index) => status + ': ' + counts[index]).join(' | ')}
      </p>`)}
}
`;
}

function workspacePage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return `${pageHeaderConstants(app, spec)}export default function FoundingAppPage() {
  const { actionError, actionNotice, actionBusy, callServerAction, setActionError } = useActionRunner();
  const { records, notes, setNotes, storageMode, saveRecord, updateRecordStatus, removeRecord, resetRecords, saveNotes } =
    useWorkspaceRecords(setActionError);
  const { integrationState, offline, testing, tests, testError, testKeys } = useIntegrationKeys();
  const [title, setTitle] = useState('');
  const [detail, setDetail] = useState('');
  const [value, setValue] = useState('');

  const counts = useMemo(
    () => STATUSES.map((status) => records.filter((record) => record.status === status).length),
    [records]
  );
  const doneCount = records.filter((record) => record.status === STATUSES[STATUSES.length - 1]).length;

  const addItem = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (trimmedTitle.length < 2) return;
    const data = await callServerAction({
      mode: 'create',
      title: trimmedTitle,
      detail: detail.trim(),
      value: value.trim(),
    });
    if (!data || !data.record) return;
    const saved = await saveRecord(data.record);
    if (!saved) return;
    setTitle('');
    setDetail('');
    setValue('');
  };

  const markDone = (id: string): void => {
    void updateRecordStatus(id, STATUSES[STATUSES.length - 1]);
  };

  const reopenItem = (id: string): void => {
    void updateRecordStatus(id, STATUSES[0]);
  };

  const removeItem = (id: string): void => {
    void removeRecord(id);
  };

${pageShell(`      <section className="rounded-lg border border-slate-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900">Working notes</h2>
          <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{doneCount} of {records.length} done</span>
        </div>
        <textarea
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          onBlur={() => { void saveNotes(notes); }}
          rows={4}
          className="mt-3 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
        />
      </section>
      <section className="space-y-2 rounded-lg border border-slate-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">Checklist</h2>
          <span className="text-xs text-slate-500">
            {STATUSES.map((status, index) => status + ': ' + counts[index]).join(' | ')}
          </span>
        </div>
        <ul className="space-y-2">
          {records.map((record) => (
            <li key={record.id} className="rounded-lg border border-slate-200 p-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">{record.title}</h3>
                  <p className="mt-1 text-xs text-slate-600">{record.detail}</p>
                  <p className="mt-1 text-xs text-slate-500">{FIELDS[2]}: {record.value}</p>
                </div>
                <span className="rounded-full border border-slate-200 px-2 py-0.5 text-xs text-slate-600">{record.status}</span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => markDone(record.id)} className="${PAGE_STYLE.smallButton}">Mark done</button>
                <button type="button" onClick={() => reopenItem(record.id)} className="${PAGE_STYLE.smallButton}">Reopen</button>
                <button type="button" onClick={() => removeItem(record.id)} className="${PAGE_STYLE.smallButton}">Remove</button>
              </div>
            </li>
          ))}
        </ul>
      </section>
${addRecordForm('addItem')}`)}
}
`;
}

function bodyForArchetype(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  switch (spec.archetype) {
    case 'tracker':
      return trackerPage(app, spec);
    case 'inbox':
      return inboxPage(app, spec);
    case 'planner':
      return plannerPage(app, spec);
    case 'calculator':
      return calculatorPage(app, spec);
    case 'studio':
      return studioPage(app, spec);
    case 'directory':
      return directoryPage(app, spec);
    case 'portal':
      return portalPage(app, spec);
    case 'dashboard':
      return dashboardPage(app, spec);
    case 'showcase':
      return showcasePage(app, spec);
    case 'workspace':
      return workspacePage(app, spec);
  }
}

export function foundingAppPage(app: FoundingAppBlueprint, spec: FoundingAppSpec): string {
  return bodyForArchetype(app, spec);
}

