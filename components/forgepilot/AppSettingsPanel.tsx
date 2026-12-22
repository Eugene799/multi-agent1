'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';

type AppSettingKind = 'setting' | 'secret';

interface AppSettingItem {
  name: string;
  kind: AppSettingKind;
  value?: string;
  unreadable?: boolean;
  updatedAt: string;
}

interface AppSettingsState {
  configured: boolean;
  configError?: string;
  keyEnvName: string;
  maxCount: number;
  maxValueLength: number;
  settings: AppSettingItem[];
}

interface AppSettingsPanelProps {
  projectId: string;
  projectName: string;
  role?: string;
  hasApiRoutes?: boolean;
}

type PanelState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: AppSettingsState };

type Busy = '' | 'refresh' | 'save' | 'delete';

async function fetchAppSettings(projectId: string): Promise<AppSettingsState> {
  const response = await fetch(
    `/api/deploy/app-settings?projectId=${encodeURIComponent(projectId)}`,
    { cache: 'no-store' }
  );
  const payload = (await response.json().catch(() => null)) as {
    configured?: unknown;
    configError?: unknown;
    keyEnvName?: unknown;
    settings?: unknown;
    limits?: { maxCount?: unknown; maxValueLength?: unknown };
    error?: string;
  } | null;
  if (!response.ok || !payload || !Array.isArray(payload.settings)) {
    throw new Error(
      payload?.error ||
        `Could not load app settings (HTTP ${response.status}).`
    );
  }
  return {
    configured: payload.configured === true,
    configError:
      typeof payload.configError === 'string' ? payload.configError : undefined,
    keyEnvName:
      typeof payload.keyEnvName === 'string'
        ? payload.keyEnvName
        : 'FORGEPILOT_APP_SECRETS_KEY',
    maxCount:
      typeof payload.limits?.maxCount === 'number'
        ? payload.limits.maxCount
        : 50,
    maxValueLength:
      typeof payload.limits?.maxValueLength === 'number'
        ? payload.limits.maxValueLength
        : 8192,
    settings: payload.settings as AppSettingItem[],
  };
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function kindTone(kind: AppSettingKind): string {
  return kind === 'secret'
    ? 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]'
    : 'border-[#bfdbfe] bg-[#eff6ff] text-[#1e40af]';
}

/**
 * Saves per-app settings and secret keys for one generated app. Only the
 * server runtime of the published app receives the values; secret key values
 * are write-only in this panel and are never returned by the API.
 */
export function AppSettingsPanel({
  projectId,
  projectName,
  role,
  hasApiRoutes = true,
}: AppSettingsPanelProps) {
  const [state, setState] = useState<PanelState>({ kind: 'loading' });
  const [busy, setBusy] = useState<Busy>('');
  const [busyName, setBusyName] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [editingName, setEditingName] = useState<string | null>(null);
  const [editingKind, setEditingKind] = useState<AppSettingKind>('setting');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AppSettingKind>('setting');
  const [value, setValue] = useState('');
  const canEdit = role !== 'viewer';

  useEffect(() => {
    let active = true;
    void fetchAppSettings(projectId)
      .then((data) => {
        if (active) setState({ kind: 'ready', data });
      })
      .catch((loadError: unknown) => {
        if (!active) return;
        setState({
          kind: 'error',
          message:
            loadError instanceof Error
              ? loadError.message
              : 'Could not load app settings.',
        });
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  const reload = useCallback(async (): Promise<boolean> => {
    try {
      setState({ kind: 'ready', data: await fetchAppSettings(projectId) });
      return true;
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : 'Could not load app settings.'
      );
      return false;
    }
  }, [projectId]);

  const resetForm = () => {
    setEditingName(null);
    setEditingKind('setting');
    setName('');
    setKind('setting');
    setValue('');
  };

  const beginEdit = (item: AppSettingItem) => {
    setNotice('');
    setError('');
    setEditingName(item.name);
    setEditingKind(item.kind);
    setName(item.name);
    setKind(item.kind);
    setValue(item.kind === 'setting' ? item.value ?? '' : '');
  };

  const handleRefresh = async () => {
    setNotice('');
    setError('');
    setBusy('refresh');
    try {
      await reload();
    } finally {
      setBusy('');
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setNotice('');
    setError('');
    const settingName = name.trim();
    if (!settingName) {
      setError('Enter a setting name, for example STRIPE_SECRET_KEY.');
      return;
    }
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(settingName)) {
      setError(
        'Use capital letters, digits and underscores only, and start with a letter, for example STRIPE_SECRET_KEY.'
      );
      return;
    }
    if (!editingName && value.length === 0) {
      setError(`Enter a value for ${settingName}.`);
      return;
    }
    // A blank value during an edit means "keep the saved value" unless the
    // entry was already a visible setting, where an empty box is a real edit.
    const includeValue =
      !editingName || value.length > 0 || editingKind === 'setting';
    setBusy('save');
    try {
      const response = await fetch('/api/deploy/app-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId,
          name: settingName,
          kind,
          ...(includeValue ? { value } : {}),
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not save the app setting (HTTP ${response.status}).`
        );
        await reload();
        return;
      }
      setNotice(payload?.message || `${settingName} saved.`);
      resetForm();
      await reload();
    } catch {
      setError('Could not reach the server. The app setting was not saved.');
    } finally {
      setBusy('');
    }
  };

  const handleDelete = async (item: AppSettingItem) => {
    setNotice('');
    setError('');
    setBusy('delete');
    setBusyName(item.name);
    try {
      const response = await fetch(
        `/api/deploy/app-settings?projectId=${encodeURIComponent(
          projectId
        )}&name=${encodeURIComponent(item.name)}`,
        { method: 'DELETE' }
      );
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        error?: string;
      } | null;
      if (!response.ok) {
        setError(
          payload?.error ||
            `Could not remove the app setting (HTTP ${response.status}).`
        );
        await reload();
        return;
      }
      setNotice(payload?.message || `${item.name} removed.`);
      if (editingName === item.name) resetForm();
      await reload();
    } catch {
      setError('Could not reach the server. The app setting was not removed.');
    } finally {
      setBusy('');
      setBusyName('');
    }
  };

  const data = state.kind === 'ready' ? state.data : null;
  const configured = data?.configured ?? false;
  const formDisabled = !canEdit || !configured || busy !== '';

  return (
    <section className="surface p-6 space-y-4" data-testid="app-settings-panel">
      <div className="flex flex-col gap-3 border-b border-line pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow">App settings</p>
          <h2 className="mt-1 text-base font-semibold text-text">
            6. App settings &amp; secret keys
          </h2>
          <p className="mt-0.5 max-w-2xl text-xs text-muted">
            Give {projectName}&apos;s server-side API routes settings and secret
            keys. Values are encrypted at rest and load only on the server, so
            browser code cannot read them. API routes read them as{' '}
            <code className="font-mono">process.env.NAME</code>. Save changes
            apply on the next API request without a redeploy. Publish or
            release an app again once so its API routes can load saved values.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRefresh()}
          disabled={busy !== ''}
          className="btn-secondary px-3 py-1.5 text-xs"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${
              busy === 'refresh' || state.kind === 'loading' ? 'animate-spin' : ''
            }`}
          />
          Refresh
        </button>
      </div>

      {notice && (
        <p
          role="status"
          className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-medium text-blue-900"
        >
          {notice}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900"
        >
          {error}
        </p>
      )}

      {role === 'viewer' && (
        <p className="text-[11px] text-muted">
          Read-only accounts can view settings and secret key names, but cannot
          add, edit or remove them. Secret key values are never shown.
        </p>
      )}

      {!hasApiRoutes && (
        <p className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[11px] text-muted">
          This build has no server-side API routes yet. Settings and secret keys
          are stored for the app, but only API routes can read them.
        </p>
      )}

      {state.kind === 'loading' && (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-3 py-3 text-xs text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading app settings…
        </div>
      )}

      {state.kind === 'error' && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900"
        >
          {state.message}
        </div>
      )}

      {data && !data.configured && (
        <div
          role="status"
          data-testid="app-settings-not-configured"
          className="space-y-1 rounded-lg border border-[#fde68a] bg-[#fffbeb] px-3 py-2 text-xs text-[#92400e]"
        >
          <p className="font-semibold">
            App settings are locked until the encryption key is set.
          </p>
          <p>
            {data.configError ||
              `${data.keyEnvName} is not set. Set it as a Worker secret to save and read app settings and secret keys.`}{' '}
            After the key is set, reload this page. Saved entries stay listed,
            and an unreadable value can be replaced or removed.
          </p>
        </div>
      )}

      {canEdit && state.kind !== 'error' && (
        <form
          onSubmit={handleSave}
          className="space-y-3 rounded-lg border border-line bg-surface-2 p-4"
        >
          <h3 className="text-xs font-semibold text-text">
            {editingName
              ? `Edit ${editingName}`
              : 'Add a setting or secret key'}
          </h3>

          <div className="grid gap-3 sm:grid-cols-2">
            <label
              htmlFor="app-setting-name"
              className="block text-xs font-semibold text-text"
            >
              Name
              <input
                id="app-setting-name"
                data-testid="app-setting-name-input"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={name}
                onChange={(event) => setName(event.target.value.toUpperCase())}
                readOnly={Boolean(editingName)}
                placeholder="STRIPE_SECRET_KEY"
                disabled={formDisabled}
                className="mt-1 block w-full rounded-lg border border-line-strong bg-surface px-3 py-2 font-mono text-xs text-text read-only:opacity-70 disabled:opacity-60"
              />
            </label>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-semibold text-text">Type</legend>
              <div className="grid grid-cols-2 gap-2">
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-xs ${
                    kind === 'setting'
                      ? 'border-accent bg-[#eff6ff]'
                      : 'border-line bg-surface'
                  }`}
                >
                  <input
                    type="radio"
                    name="app-setting-kind"
                    value="setting"
                    data-testid="app-setting-kind-setting"
                    checked={kind === 'setting'}
                    onChange={() => setKind('setting')}
                    disabled={formDisabled}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block font-semibold text-text">
                      Setting
                    </span>
                    <span className="mt-0.5 block text-[11px] text-muted">
                      Visible to workspace members.
                    </span>
                  </span>
                </label>
                <label
                  className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-xs ${
                    kind === 'secret'
                      ? 'border-accent bg-[#eff6ff]'
                      : 'border-line bg-surface'
                  }`}
                >
                  <input
                    type="radio"
                    name="app-setting-kind"
                    value="secret"
                    data-testid="app-setting-kind-secret"
                    checked={kind === 'secret'}
                    onChange={() => setKind('secret')}
                    disabled={formDisabled}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1 font-semibold text-text">
                      <Lock className="h-3 w-3" />
                      Secret key
                    </span>
                    <span className="mt-0.5 block text-[11px] text-muted">
                      Encrypted and never shown again.
                    </span>
                  </span>
                </label>
              </div>
            </fieldset>
          </div>

          <label
            htmlFor="app-setting-value"
            className="block text-xs font-semibold text-text"
          >
            {kind === 'secret' ? 'Secret value' : 'Value'}
            <input
              id="app-setting-value"
              data-testid="app-setting-value-input"
              type={kind === 'secret' ? 'password' : 'text'}
              autoComplete="off"
              spellCheck={false}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder={
                kind === 'secret'
                  ? editingName
                    ? 'Leave blank to keep the saved secret'
                    : 'Enter the secret value'
                  : editingName
                    ? 'Setting value'
                    : 'my-app'
              }
              disabled={formDisabled}
              className="mt-1 block w-full rounded-lg border border-line-strong bg-surface px-3 py-2 font-mono text-xs text-text disabled:opacity-60"
            />
          </label>

          <p className="text-[11px] text-muted">
            {kind === 'secret'
              ? editingName
                ? 'Leave the value blank to keep the saved secret. Enter a new value to replace it.'
                : 'The value is encrypted before storage and is never returned after you save it.'
              : 'Settings are encrypted at rest and shown to workspace members. Choose Secret key for API keys and passwords.'}{' '}
            Use up to {data?.maxValueLength ?? 8192} characters, with up to{' '}
            {data?.maxCount ?? 50} entries per app.
          </p>

          <div className="flex items-center gap-2">
            <button
              type="submit"
              data-testid="app-setting-save"
              disabled={formDisabled}
              className="btn-primary inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs disabled:opacity-50"
            >
              {busy === 'save' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : editingName ? (
                <Pencil className="h-3.5 w-3.5" />
              ) : (
                <Plus className="h-3.5 w-3.5" />
              )}
              {busy === 'save'
                ? 'Saving…'
                : editingName
                  ? 'Save changes'
                  : `Save ${kind === 'secret' ? 'secret key' : 'setting'}`}
            </button>
            {editingName && (
              <button
                type="button"
                onClick={resetForm}
                disabled={busy !== ''}
                className="btn-secondary px-3 py-2 text-xs disabled:opacity-50"
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {data && data.settings.length === 0 && (
        <p className="text-xs text-muted">
          No app settings or secret keys are saved for this app yet.
        </p>
      )}

      {data && data.settings.length > 0 && (
        <ul className="space-y-2">
          {data.settings.map((item) => {
            const removing = busy === 'delete' && busyName === item.name;
            return (
              <li
                key={item.name}
                data-testid="app-setting-row"
                className="space-y-2 rounded-lg border border-line bg-surface-2 p-3 text-xs"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted" />
                      <span className="break-all font-mono text-sm font-semibold text-text">
                        {item.name}
                      </span>
                      <span
                        data-testid="app-setting-kind-badge"
                        className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold ${kindTone(
                          item.kind
                        )}`}
                      >
                        {item.kind === 'secret' && (
                          <Lock className="h-3 w-3" />
                        )}
                        {item.kind === 'secret' ? 'Secret key' : 'Setting'}
                      </span>
                    </div>
                    <p className="text-[11px] text-muted">
                      Updated {formatTime(item.updatedAt)}
                    </p>
                  </div>
                  {canEdit && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="app-setting-edit"
                        onClick={() => beginEdit(item)}
                        disabled={busy !== '' || !data.configured}
                        className="btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px] disabled:opacity-50"
                      >
                        <Pencil className="h-3 w-3" />
                        Edit
                      </button>
                      <button
                        type="button"
                        data-testid="app-setting-delete"
                        onClick={() => void handleDelete(item)}
                        disabled={busy !== ''}
                        className="btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px] text-[#991b1b] disabled:opacity-50"
                      >
                        {removing ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Trash2 className="h-3 w-3" />
                        )}
                        {removing ? 'Removing…' : 'Remove'}
                      </button>
                    </div>
                  )}
                </div>

                {item.unreadable ? (
                  <p className="rounded border border-[#fde68a] bg-[#fffbeb] px-2.5 py-2 text-[11px] text-[#92400e]">
                    The saved value cannot be read with the current{' '}
                    {data.keyEnvName}. Save a new value to replace it.
                  </p>
                ) : item.kind === 'secret' ? (
                  <p className="flex items-start gap-1.5 rounded border border-line bg-surface px-2.5 py-2 font-mono text-[11px] text-muted">
                    <Lock className="mt-0.5 h-3 w-3 shrink-0" />
                    Hidden. The saved secret is never shown again.
                  </p>
                ) : (
                  <div className="rounded border border-line bg-surface px-2.5 py-2">
                    <span className="block text-[10px] font-semibold uppercase tracking-wide text-muted">
                      Value
                    </span>
                    <code className="mt-0.5 block whitespace-pre-wrap break-all font-mono text-[11px] text-text">
                      {item.value === '' ? '(empty)' : item.value}
                    </code>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
