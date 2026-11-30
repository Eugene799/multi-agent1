'use client';

import React, { useMemo, useState } from 'react';
import { PROJECT_TYPE_CATALOG } from '@/lib/forgepilot/config';
import type { BuildProject, NavigationTabId } from '@/lib/forgepilot/types';
import {
  CheckCircle2,
  Code2,
  Database,
  Eye,
  FileCode2,
  Laptop,
  Monitor,
  Play,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Tablet,
  Terminal,
} from 'lucide-react';

export interface PreviewRuntimeRecord {
  id: string;
  title: string;
  owner: string;
  status: 'active' | 'pending' | 'archived';
  priority: 'high' | 'medium' | 'low';
  score: number;
  createdAt: string;
}

export interface PreviewApiRequestLog {
  id: string;
  timestamp: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  endpoint: string;
  statusCode: number;
  latencyMs: number;
  payloadSummary: string;
}

interface InteractiveProjectPreviewProps {
  project: BuildProject;
  onNavigate?: (tab: NavigationTabId) => void;
  defaultSubMode?: 'app' | 'api' | 'database' | 'code';
}

export function extractInitialRecordsFromProjectFiles(
  project: BuildProject
): PreviewRuntimeRecord[] {
  const apiRouteFile = project.files.find(
    (f) => f.path === 'src/app/api/items/route.ts'
  );
  const pageFile = project.files.find((f) => f.path === 'src/app/page.tsx');
  const sourceContent = `${pageFile?.content || ''}\n${apiRouteFile?.content || ''}`;

  // Look for any custom patched title or banner inside src/app/page.tsx
  const customBannerMatch = pageFile?.content.match(
    /\/\/\s*E2E.*|\/\/\s*Patched.*|\/\/\s*Updated.*/g
  );
  const customNote =
    customBannerMatch && customBannerMatch.length > 0
      ? ` (${customBannerMatch[customBannerMatch.length - 1].replace(/^\/\/\s*/, '').slice(0, 48)})`
      : '';

  const baseRecords: PreviewRuntimeRecord[] = [
    {
      id: 'ITM-101',
      title: `Primary SLA & Webhook Compliance Queue — ${project.name}${customNote}`,
      owner: 'Platform Operations',
      status: 'active',
      priority: 'high',
      score: 98,
      createdAt: '2026-11-29T09:00:00Z',
    },
    {
      id: 'ITM-102',
      title: 'Automated Webhook Reconciliation & RBAC Guard Audit',
      owner: 'Core Security Engineering',
      status: 'pending',
      priority: 'medium',
      score: 94,
      createdAt: '2026-11-29T10:15:00Z',
    },
    {
      id: 'ITM-103',
      title: 'PostgreSQL Drizzle Schema & Row-Level Tenancy Sync',
      owner: 'Database Engineering',
      status: 'active',
      priority: 'high',
      score: 99,
      createdAt: '2026-11-29T11:30:00Z',
    },
  ];

  if (sourceContent.includes('Vendor Security Questionnaire Audit')) {
    baseRecords.push({
      id: 'ITM-104',
      title: 'Vendor Security Questionnaire Audit (Synced from /api/items)',
      owner: 'Security Architecture',
      status: 'pending',
      priority: 'medium',
      score: 91,
      createdAt: '2026-11-29T11:45:00Z',
    });
  }

  return baseRecords;
}

export function InteractiveProjectPreview({
  project,
  onNavigate,
  defaultSubMode = 'app',
}: InteractiveProjectPreviewProps) {
  const [subMode, setSubMode] = useState<'app' | 'api' | 'database' | 'code'>(
    defaultSubMode
  );
  const [viewportSize, setViewportSize] = useState<
    'desktop' | 'tablet' | 'mobile'
  >('desktop');
  const [previewRoute, setPreviewRoute] = useState<
    '/' | '/api/items' | '/db/workspace_items' | '/auth/guard'
  >('/');

  const initialRecords = useMemo(
    () => extractInitialRecordsFromProjectFiles(project),
    [project]
  );
  const [recordsByProject, setRecordsByProject] = useState<
    Record<string, PreviewRuntimeRecord[]>
  >({});

  const currentRecords = recordsByProject[project.id] ?? initialRecords;

  const setCurrentRecords = (
    updater: (prev: PreviewRuntimeRecord[]) => PreviewRuntimeRecord[]
  ) => {
    setRecordsByProject((prev) => ({
      ...prev,
      [project.id]: updater(prev[project.id] ?? initialRecords),
    }));
  };

  const [filter, setFilter] = useState<'all' | 'active' | 'pending' | 'archived'>(
    'all'
  );
  const [newTitle, setNewTitle] = useState('');
  const [newOwner, setNewOwner] = useState('Operations Lead');
  const [newPriority, setNewPriority] = useState<'high' | 'medium' | 'low'>(
    'high'
  );
  const [bearerToken, setBearerToken] = useState('Bearer valid_token_12345');
  const [apiLogs, setApiLogs] = useState<PreviewApiRequestLog[]>([
    {
      id: 'req-init-1',
      timestamp: new Date().toISOString(),
      method: 'GET',
      endpoint: '/api/items',
      statusCode: 200,
      latencyMs: 14,
      payloadSummary: '200 OK · Returned initial workspace_items collection',
    },
  ]);

  const pageFile = project.files.find((f) => f.path === 'src/app/page.tsx');
  const apiFile = project.files.find(
    (f) => f.path === 'src/app/api/items/route.ts'
  );
  const schemaFile = project.files.find((f) => f.path === 'src/db/schema.ts');
  const sqlFile = project.files.find(
    (f) => f.path === 'drizzle/0001_initial.sql'
  );
  const ollamaSynthesisFile = project.files.find(
    (f) => f.path === 'docs/ollama-e2e-synthesis.json'
  );

  const hasSyntaxFault = project.files.some((f) =>
    f.content.includes('__CONTROLLED_SYNTAX_ERROR__')
  );

  const passedChecksCount = project.checks.filter(
    (c) => c.status === 'passed' || c.status === 'repaired'
  ).length;

  const isBearerValid =
    bearerToken.startsWith('Bearer ') &&
    bearerToken.slice('Bearer '.length).trim().length >= 8;

  const appendApiLog = (
    method: PreviewApiRequestLog['method'],
    endpoint: string,
    statusCode: number,
    payloadSummary: string
  ) => {
    setApiLogs((prev) => [
      {
        id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        method,
        endpoint,
        statusCode,
        latencyMs: Math.floor(8 + (prev.length % 11)),
        payloadSummary,
      },
      ...prev.slice(0, 14),
    ]);
  };

  const handleCreateRecord = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isBearerValid) {
      appendApiLog(
        'POST',
        '/api/items',
        401,
        '401 Unauthorized · verifyBearerHeader rejected missing or short bearer token'
      );
      return;
    }
    if (!newTitle.trim() || newTitle.trim().length < 3) {
      appendApiLog(
        'POST',
        '/api/items',
        400,
        '400 Bad Request · Title must be at least 3 characters'
      );
      return;
    }

    const created: PreviewRuntimeRecord = {
      id: `ITM-${100 + currentRecords.length + 1}`,
      title: newTitle.trim(),
      owner: newOwner.trim() || 'Operations Lead',
      status: 'active',
      priority: newPriority,
      score: 97,
      createdAt: new Date().toISOString(),
    };

    setCurrentRecords((prev) => [created, ...prev]);
    appendApiLog(
      'POST',
      '/api/items',
      201,
      `201 Created · Inserted ${created.id} ("${created.title}") into workspace_items`
    );
    setNewTitle('');
  };

  const handleToggleStatus = (id: string) => {
    if (!isBearerValid) {
      appendApiLog(
        'PATCH',
        `/api/items/${id}`,
        401,
        '401 Unauthorized · Invalid Bearer header'
      );
      return;
    }
    setCurrentRecords((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const nextStatus =
          item.status === 'active'
            ? 'pending'
            : item.status === 'pending'
              ? 'archived'
              : 'active';
        appendApiLog(
          'PATCH',
          `/api/items/${id}`,
          200,
          `200 OK · Updated ${id} status to "${nextStatus}"`
        );
        return { ...item, status: nextStatus };
      })
    );
  };

  const handleResetSandbox = () => {
    setRecordsByProject((prev) => {
      const next = { ...prev };
      delete next[project.id];
      return next;
    });
    appendApiLog(
      'GET',
      '/api/items',
      200,
      `200 OK · Reloaded ${initialRecords.length} seed records from generated project files`
    );
  };

  const visibleRecords = currentRecords.filter((r) =>
    filter === 'all' ? true : r.status === filter
  );

  const viewportWidthClass =
    viewportSize === 'mobile'
      ? 'max-w-sm mx-auto'
      : viewportSize === 'tablet'
        ? 'max-w-2xl mx-auto'
        : 'w-full';

  return (
    <div
      data-testid="interactive-project-preview"
      className="border border-slate-200 rounded-lg overflow-hidden bg-slate-50"
    >
      {/* Top Browser Chrome Bar */}
      <div className="bg-slate-900 text-slate-100 px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="w-2.5 h-2.5 rounded-full bg-red-400 inline-block" />
            <span className="w-2.5 h-2.5 rounded-full bg-amber-400 inline-block" />
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 inline-block" />
          </div>

          {/* Interactive Route Bar */}
          <div className="flex items-center gap-2 bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1 text-xs font-mono text-slate-200 min-w-0">
            <span className="text-emerald-400 shrink-0">Sandbox</span>
            <span className="text-slate-600">|</span>
            <select
              aria-label="Preview Route Selector"
              data-testid="preview-route-select"
              value={previewRoute}
              onChange={(e) => {
                const route = e.target.value as typeof previewRoute;
                setPreviewRoute(route);
                if (route === '/') setSubMode('app');
                if (route === '/api/items' || route === '/auth/guard')
                  setSubMode('api');
                if (route === '/db/workspace_items') setSubMode('database');
              }}
              className="bg-slate-900 text-blue-300 border border-slate-700 rounded px-2 py-0.5 text-xs font-mono focus:outline-none max-w-56 truncate"
            >
              <option value="/">/ (src/app/page.tsx)</option>
              <option value="/api/items">/api/items (REST API)</option>
              <option value="/db/workspace_items">
                /db/workspace_items (Drizzle DB)
              </option>
              <option value="/auth/guard">/auth/guard (RBAC Guard)</option>
            </select>
          </div>

          <button
            type="button"
            onClick={handleResetSandbox}
            title="Reload Preview State from Generated Files"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors shrink-0 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Reload
          </button>
        </div>

        {/* Right Controls: Sub-Mode Tabs & Viewport Switcher */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center gap-1 bg-slate-800 p-1 rounded-lg">
            {(
              [
                { id: 'app', label: 'Live UI App' },
                { id: 'api', label: `API & Auth (${apiLogs.length})` },
                { id: 'database', label: `DB Rows (${currentRecords.length})` },
                { id: 'code', label: 'Compiled TSX' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                data-testid={`preview-mode-${tab.id}`}
                onClick={() => setSubMode(tab.id)}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  subMode === tab.id
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 bg-slate-800 p-1 rounded-lg shrink-0">
            {(
              [
                { id: 'desktop', label: 'Desktop', icon: Monitor },
                { id: 'tablet', label: 'Tablet', icon: Tablet },
                { id: 'mobile', label: 'Mobile', icon: Smartphone },
              ] as const
            ).map((vp) => {
              const Icon = vp.icon;
              return (
                <button
                  key={vp.id}
                  type="button"
                  title={`${vp.label} Viewport`}
                  onClick={() => setViewportSize(vp.id)}
                  className={`p-1.5 rounded text-xs transition-colors ${
                    viewportSize === vp.id
                      ? 'bg-slate-700 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Runtime Health & File Sync Strip */}
      <div className="bg-white border-b border-slate-200 px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-3 text-slate-600">
          <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Live Runtime Synced ({project.files.length} files · Checkpoint v
            {project.checkpointVersion})
          </span>
          <span className="text-slate-300">|</span>
          <span className="font-mono text-slate-600">
            Template: {PROJECT_TYPE_CATALOG[project.projectType]?.label}
          </span>
          <span className="text-slate-300">|</span>
          <span className="font-mono text-slate-600">
            Verification: {passedChecksCount}/{project.checks.length} checks passed
          </span>
        </div>

        <div className="flex items-center gap-3">
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('files')}
              className="text-blue-700 hover:underline font-medium"
            >
              Edit Source in Project Files →
            </button>
          )}
        </div>
      </div>

      {/* Controlled Syntax Fault Warning Overlay if user injected an error */}
      {hasSyntaxFault && (
        <div className="bg-red-950 text-red-100 px-5 py-3 border-b border-red-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
          <div className="font-mono">
            <strong className="text-red-300">
              Runtime Compilation Fault Detected:
            </strong>{' '}
            Controlled error token <code>__CONTROLLED_SYNTAX_ERROR__</code> is
            present in <code>src/app/page.tsx</code>.
          </div>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('tests')}
              className="px-3 py-1 rounded bg-red-700 hover:bg-red-600 text-white font-semibold shrink-0"
            >
              Open Test Results & Run Auto-Repair →
            </button>
          )}
        </div>
      )}

      {/* Main Viewport Container */}
      <div className="p-5 bg-slate-100/80">
        <div
          className={`${viewportWidthClass} bg-white border border-slate-200 rounded-lg shadow-xs overflow-hidden transition-all`}
        >
          {/* SUB-MODE 1: Live Rendered Full-Stack Application UI */}
          {subMode === 'app' && (
            <div className="p-6 space-y-6">
              {/* App Header rendered from project.name & project.prompt */}
              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 border-b border-slate-200 pb-5">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-blue-50 border border-blue-200 text-[11px] font-mono font-semibold text-blue-800">
                      {PROJECT_TYPE_CATALOG[project.projectType]?.label}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-[11px] font-mono font-semibold text-emerald-800">
                      RBAC Guard: {isBearerValid ? 'Admin Verified' : 'Locked'}
                    </span>
                  </div>
                  <h2 className="text-xl font-bold text-slate-900 mt-2">
                    {project.name}
                  </h2>
                  <p className="text-xs text-slate-600 mt-1 max-w-3xl">
                    {project.prompt}
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2.5 shrink-0 text-center">
                  <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
                    <div className="text-[11px] text-slate-500">Total Rows</div>
                    <div className="text-base font-bold font-mono text-slate-900 tabular-nums">
                      {currentRecords.length}
                    </div>
                  </div>
                  <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
                    <div className="text-[11px] text-slate-500">Active</div>
                    <div className="text-base font-bold font-mono text-emerald-700 tabular-nums">
                      {
                        currentRecords.filter((r) => r.status === 'active')
                          .length
                      }
                    </div>
                  </div>
                  <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
                    <div className="text-[11px] text-slate-500">Mean SLA</div>
                    <div className="text-base font-bold font-mono text-blue-700 tabular-nums">
                      {currentRecords.length > 0
                        ? Math.round(
                            currentRecords.reduce((a, b) => a + b.score, 0) /
                              currentRecords.length
                          )
                        : 100}
                      %
                    </div>
                  </div>
                </div>
              </div>

              {/* Live Ollama Cloud E2E Synthesis Banner if present in project files */}
              {ollamaSynthesisFile && (
                <div className="p-3.5 rounded-lg bg-slate-900 text-slate-100 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                  <div>
                    <span className="font-mono text-emerald-400 font-semibold">
                      Ollama Cloud Multi-Model Artifact Active:
                    </span>{' '}
                    <span className="text-slate-300">
                      <code>docs/ollama-e2e-synthesis.json</code> is bundled in
                      this build with 4 wave specialist transcripts.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSubMode('code')}
                    className="text-blue-300 hover:underline font-mono shrink-0"
                  >
                    Inspect Artifact →
                  </button>
                </div>
              )}

              {/* Interactive POST /api/items Form */}
              <form
                onSubmit={handleCreateRecord}
                className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-800">
                    Create Workspace Record (Dispatches{' '}
                    <code className="font-mono text-blue-700">
                      POST /api/items
                    </code>{' '}
                    → Drizzle <code className="font-mono">workspace_items</code>)
                  </span>
                  <span className="font-mono text-[11px] text-slate-500">
                    Auth: {isBearerValid ? '200 Bearer OK' : '401 Unauthorized'}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                  <input
                    type="text"
                    data-testid="preview-record-title-input"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="Enter operational record or SLA task title..."
                    className="sm:col-span-6 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <input
                    type="text"
                    value={newOwner}
                    onChange={(e) => setNewOwner(e.target.value)}
                    placeholder="Owner team"
                    className="sm:col-span-3 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                  <select
                    aria-label="Record Priority"
                    value={newPriority}
                    onChange={(e) =>
                      setNewPriority(
                        e.target.value as 'high' | 'medium' | 'low'
                      )
                    }
                    className="sm:col-span-1 rounded-lg border border-slate-300 bg-white px-2 py-2 text-xs text-slate-900"
                  >
                    <option value="high">High</option>
                    <option value="medium">Med</option>
                    <option value="low">Low</option>
                  </select>
                  <button
                    type="submit"
                    data-testid="preview-add-record-btn"
                    className="sm:col-span-2 inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white px-3 py-2 text-xs font-semibold transition-colors whitespace-nowrap"
                  >
                    <Send className="w-3 h-3" />
                    Add Record
                  </button>
                </div>
              </form>

              {/* Filter Bar & Records Table */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                    {(['all', 'active', 'pending', 'archived'] as const).map(
                      (st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => setFilter(st)}
                          className={`px-3 py-1 text-xs font-medium rounded-md transition-colors capitalize ${
                            filter === st
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {st === 'all'
                            ? `All (${currentRecords.length})`
                            : `${st} (${currentRecords.filter((r) => r.status === st).length})`}
                        </button>
                      )
                    )}
                  </div>
                  <div className="text-xs font-mono text-slate-500">
                    Click any row status badge to cycle status via{' '}
                    <code>PATCH /api/items/:id</code>
                  </div>
                </div>

                <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg overflow-hidden">
                  {visibleRecords.map((item) => (
                    <div
                      key={item.id}
                      className="p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 hover:bg-slate-50 transition-colors text-xs"
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold text-slate-900">
                          {item.title}
                        </div>
                        <div className="text-slate-500 font-mono text-[11px]">
                          {item.id} · Owner: {item.owner} · Priority:{' '}
                          <span className="uppercase">{item.priority}</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-3 self-start sm:self-center shrink-0">
                        <button
                          type="button"
                          onClick={() => handleToggleStatus(item.id)}
                          className={`px-2.5 py-1 rounded font-mono text-[11px] font-semibold uppercase transition-colors ${
                            item.status === 'active'
                              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100'
                              : item.status === 'pending'
                                ? 'bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100'
                                : 'bg-slate-100 text-slate-700 border border-slate-300 hover:bg-slate-200'
                          }`}
                        >
                          {item.status}
                        </button>
                        <span className="font-mono font-bold text-slate-900 tabular-nums">
                          SLA {item.score}%
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* SUB-MODE 2: API & RBAC Guard Inspector */}
          {subMode === 'api' && (
            <div className="p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    API Route & RBAC Authentication Sandbox (
                    <code className="font-mono text-blue-700">
                      src/app/api/items/route.ts
                    </code>
                    )
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Test live bearer token verification (
                    <code>src/lib/auth/guard.ts</code>) and inspect HTTP request
                    / response payloads
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    appendApiLog(
                      'GET',
                      '/api/items',
                      isBearerValid ? 200 : 401,
                      isBearerValid
                        ? `200 OK · Returned ${currentRecords.length} items from IN_MEMORY_ITEMS`
                        : '401 Unauthorized · verifyBearerHeader returned null'
                    )
                  }
                  className="px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shrink-0"
                >
                  Send GET /api/items
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
                  <label
                    htmlFor="preview-bearer-input"
                    className="block text-xs font-semibold text-slate-800"
                  >
                    Authorization Header (Tested by{' '}
                    <code className="font-mono">verifyBearerHeader</code>)
                  </label>
                  <input
                    id="preview-bearer-input"
                    type="text"
                    value={bearerToken}
                    onChange={(e) => setBearerToken(e.target.value)}
                    className="w-full rounded border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs text-slate-900"
                  />
                  <div className="flex items-center justify-between text-[11px] font-mono">
                    <span
                      className={
                        isBearerValid
                          ? 'text-emerald-700 font-semibold'
                          : 'text-red-700 font-semibold'
                      }
                    >
                      {isBearerValid
                        ? 'Session Valid: { uid: "usr_verified_session", role: "admin" }'
                        : 'Session Rejected: Token must start with "Bearer " and be >= 8 chars'}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setBearerToken(
                          isBearerValid
                            ? 'Bearer short'
                            : 'Bearer valid_token_12345'
                        )
                      }
                      className="text-blue-700 hover:underline"
                    >
                      {isBearerValid
                        ? 'Simulate 401 Token'
                        : 'Restore Valid Token'}
                    </button>
                  </div>
                </div>

                <div className="p-4 rounded-lg bg-slate-950 text-slate-100 font-mono text-xs space-y-1 overflow-x-auto">
                  <div className="text-slate-400 text-[11px]">
                    Live JSON Response Preview (GET /api/items):
                  </div>
                  <pre className="text-[11px] text-emerald-300 leading-relaxed">
                    {JSON.stringify(
                      isBearerValid
                        ? {
                            items: currentRecords.slice(0, 2),
                            count: currentRecords.length,
                          }
                        : {
                            error:
                              'Unauthorized: Missing or invalid Bearer token',
                          },
                      null,
                      2
                    )}
                  </pre>
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-800">
                  API Request Log ({apiLogs.length} requests in session)
                </div>
                <div className="divide-y divide-slate-800 rounded-lg bg-slate-900 text-slate-100 font-mono text-xs max-h-52 overflow-y-auto">
                  {apiLogs.map((log) => (
                    <div
                      key={log.id}
                      className="px-3.5 py-2 flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-blue-300 font-bold text-[11px]">
                          {log.method}
                        </span>
                        <span className="text-slate-300">{log.endpoint}</span>
                        <span className="text-slate-400 truncate">
                          {log.payloadSummary}
                        </span>
                      </div>
                      <span
                        className={`shrink-0 font-semibold ${
                          log.statusCode < 300
                            ? 'text-emerald-400'
                            : 'text-amber-400'
                        }`}
                      >
                        HTTP {log.statusCode} · {log.latencyMs}ms
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* SUB-MODE 3: PostgreSQL Drizzle Schema & Live Rows */}
          {subMode === 'database' && (
            <div className="p-6 space-y-5">
              <div className="border-b border-slate-200 pb-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    PostgreSQL Drizzle Schema & Live Table Inspector (
                    <code className="font-mono text-blue-700">
                      workspace_items
                    </code>
                    )
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Synced with <code>src/db/schema.ts</code> and{' '}
                    <code>drizzle/0001_initial.sql</code>
                  </p>
                </div>
                <span className="text-xs font-mono text-emerald-700 font-semibold">
                  {currentRecords.length} rows in workspace_items
                </span>
              </div>

              <div className="overflow-x-auto border border-slate-200 rounded-lg">
                <table className="w-full text-left border-collapse text-xs font-mono">
                  <thead>
                    <tr className="bg-slate-100 border-b border-slate-200 text-slate-600">
                      <th className="py-2 px-3">id (serial)</th>
                      <th className="py-2 px-3">external_id</th>
                      <th className="py-2 px-3">title</th>
                      <th className="py-2 px-3">owner</th>
                      <th className="py-2 px-3">status</th>
                      <th className="py-2 px-3">priority</th>
                      <th className="py-2 px-3 text-right">score</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {currentRecords.map((row, idx) => (
                      <tr key={row.id} className="hover:bg-slate-50">
                        <td className="py-2 px-3 text-slate-500">{idx + 1}</td>
                        <td className="py-2 px-3 font-semibold text-slate-900">
                          {row.id}
                        </td>
                        <td className="py-2 px-3 font-sans text-slate-900">
                          {row.title}
                        </td>
                        <td className="py-2 px-3 text-slate-600">{row.owner}</td>
                        <td className="py-2 px-3 text-emerald-700">
                          {row.status}
                        </td>
                        <td className="py-2 px-3 text-slate-700">
                          {row.priority}
                        </td>
                        <td className="py-2 px-3 text-right font-bold text-slate-900">
                          {row.score}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <div className="text-xs font-semibold text-slate-700 mb-1">
                    src/db/schema.ts (v{schemaFile?.version ?? 1})
                  </div>
                  <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 font-mono text-[11px] overflow-x-auto max-h-44">
                    {schemaFile?.content}
                  </pre>
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-700 mb-1">
                    drizzle/0001_initial.sql (v{sqlFile?.version ?? 1})
                  </div>
                  <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 font-mono text-[11px] overflow-x-auto max-h-44">
                    {sqlFile?.content}
                  </pre>
                </div>
              </div>
            </div>
          )}

          {/* SUB-MODE 4: Compiled TSX & Generated Source Inspector */}
          {subMode === 'code' && (
            <div className="p-6 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    Active Preview Source Modules
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Live code backing the current interactive preview (any
                    patches committed in Project Files immediately update this
                    bundle)
                  </p>
                </div>
                <span className="font-mono text-xs text-slate-600">
                  src/app/page.tsx (v{pageFile?.version ?? 1}) ·{' '}
                  src/app/api/items/route.ts (v{apiFile?.version ?? 1})
                </span>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <div className="text-xs font-semibold text-slate-800 mb-1 font-mono">
                    src/app/page.tsx (v{pageFile?.version ?? 1} · Owner:{' '}
                    {pageFile?.ownerAgentId})
                  </div>
                  <pre className="p-3.5 rounded-lg bg-slate-950 text-slate-100 font-mono text-[11px] overflow-x-auto max-h-80 leading-relaxed">
                    {pageFile?.content}
                  </pre>
                </div>
                <div>
                  <div className="text-xs font-semibold text-slate-800 mb-1 font-mono">
                    {ollamaSynthesisFile
                      ? 'docs/ollama-e2e-synthesis.json (Live Ollama Cloud Artifact)'
                      : `src/app/api/items/route.ts (v${apiFile?.version ?? 1})`}
                  </div>
                  <pre className="p-3.5 rounded-lg bg-slate-950 text-emerald-300 font-mono text-[11px] overflow-x-auto max-h-80 leading-relaxed">
                    {ollamaSynthesisFile
                      ? ollamaSynthesisFile.content
                      : apiFile?.content}
                  </pre>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
