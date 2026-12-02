'use client';

import React from 'react';
import { CircleAlert, Plus, RotateCw, Boxes } from 'lucide-react';

export function DashboardSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading workspace dashboard">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-3">
          <div className="h-3 w-24 animate-pulse rounded bg-line" />
          <div className="h-8 w-64 animate-pulse rounded bg-line" />
          <div className="h-3 w-80 max-w-full animate-pulse rounded bg-line" />
        </div>
        <div className="flex gap-2">
          <div className="h-9 w-28 animate-pulse rounded-control bg-line" />
          <div className="h-9 w-28 animate-pulse rounded-control bg-line" />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-card border border-line bg-line xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-4 bg-surface p-5">
            <div className="h-3 w-20 animate-pulse rounded bg-line" />
            <div className="h-9 w-24 animate-pulse rounded bg-line" />
            <div className="h-1.5 w-full animate-pulse rounded bg-line" />
            <div className="h-3 w-32 animate-pulse rounded bg-line" />
          </div>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <div className="surface h-80 animate-pulse p-5" />
          <div className="surface h-72 animate-pulse p-5" />
        </div>
        <div className="space-y-6">
          <div className="surface h-64 animate-pulse p-5" />
          <div className="surface h-64 animate-pulse p-5" />
        </div>
      </div>
    </div>
  );
}

export function LoadErrorState({
  message,
  onRetry,
  retrying,
}: {
  message: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <div className="mx-auto max-w-lg py-16">
      <div className="surface p-8 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-danger-soft text-danger">
          <CircleAlert className="h-5 w-5" />
        </div>
        <h1 className="mt-4 text-xl font-semibold">The workspace didn&apos;t load</h1>
        <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-muted">{message}</p>
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="btn-primary mx-auto mt-6"
        >
          <RotateCw className={`h-4 w-4 ${retrying ? 'animate-spin' : ''}`} />
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
        <p className="mt-4 text-xs text-subtle">
          Nothing was lost. Your last saved state is still in the database.
        </p>
      </div>
    </div>
  );
}

export function InlineEmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="rounded-card border border-dashed border-line-strong bg-surface-2/60 px-4 py-6 text-center">
      <p className="text-sm font-medium text-text">{title}</p>
      {hint ? <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted">{hint}</p> : null}
    </div>
  );
}

export function EmptyWorkspaceState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="mx-auto max-w-xl py-16">
      <div className="surface p-8 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-card bg-accent-soft text-accent">
          <Boxes className="h-6 w-6" />
        </div>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">Start the first build</h1>
        <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-muted">
          This workspace has no builds yet. Describe what you want to ship and the agent roster
          will plan, generate and verify it. Once a build starts, the Workspace tab shows its
          Task Dependency Graph, live preview and build logs.
        </p>
        <button type="button" onClick={onCreate} className="btn-primary mx-auto mt-6">
          <Plus className="h-4 w-4" />
          Create a build
        </button>
      </div>
    </div>
  );
}
