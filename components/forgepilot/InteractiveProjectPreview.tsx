'use client';

import React, { useState } from 'react';
import { PROJECT_TYPE_CATALOG } from '@/lib/forgepilot/config';
import type { BuildProject, NavigationTabId } from '@/lib/forgepilot/types';
import { Monitor, ShieldCheck, Smartphone, Tablet } from 'lucide-react';
import { PreviewFrame } from './PreviewFrame';

interface InteractiveProjectPreviewProps {
  project: BuildProject;
  onNavigate?: (tab: NavigationTabId) => void;
}

const VIEWPORTS = [
  { id: 'desktop', label: 'Desktop', width: 'w-full', Icon: Monitor },
  {
    id: 'tablet',
    label: 'Tablet',
    width: 'mx-auto w-[820px] max-w-full',
    Icon: Tablet,
  },
  {
    id: 'mobile',
    label: 'Mobile',
    width: 'mx-auto w-[390px] max-w-full',
    Icon: Smartphone,
  },
] as const;

type ViewportId = (typeof VIEWPORTS)[number]['id'];

/**
 * The workspace's own view of a build: the saved checkpoint compiled into one
 * document and run in a frame that cannot reach this page. The panel no longer
 * draws stand-in records — what a reviewer sees here is the generated app.
 */
export function InteractiveProjectPreview({
  project,
  onNavigate,
}: InteractiveProjectPreviewProps) {
  const [viewport, setViewport] = useState<ViewportId>('desktop');
  const width =
    VIEWPORTS.find((option) => option.id === viewport)?.width ?? 'w-full';

  return (
    <div className="surface overflow-hidden rounded-xl border border-line shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-mono font-semibold text-blue-800">
              {PROJECT_TYPE_CATALOG[project.projectType]?.label ??
                project.projectType}
            </span>
            <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-mono font-semibold text-emerald-800">
              <ShieldCheck className="h-3 w-3" />
              Sandboxed frame
            </span>
          </div>
          <h2 className="mt-2 text-xl font-bold text-text">{project.name}</h2>
          <p className="mt-1 max-w-3xl text-xs text-muted">{project.prompt}</p>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-line bg-slate-50 p-1">
          {VIEWPORTS.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setViewport(id)}
              aria-pressed={viewport === id}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                viewport === id
                  ? 'bg-white text-text shadow-xs'
                  : 'text-muted hover:text-text'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-3 bg-[#f1f5f9] p-5">
        <div className={width}>
          <PreviewFrame
            projectId={project.id}
            checkpointVersion={project.checkpointVersion}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
          <p className="max-w-2xl">
            The generated app runs in a frame served from another site,
            sandboxed without same-origin access, so it cannot read this
            workspace&apos;s session, storage or page.
          </p>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('files')}
              className="font-medium text-blue-700 hover:underline"
            >
              Edit source in Project Files →
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
