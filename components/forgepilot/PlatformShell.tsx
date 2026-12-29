'use client';

import React, { useEffect, useState } from 'react';
import {
  Boxes,
  Bot,
  ChevronRight,
  CircleAlert,
  Cpu,
  Crown,
  Factory,
  FileCode2,
  Gift,
  FlaskConical,
  Hammer,
  History,
  LayoutDashboard,
  Gauge,
  Mail,
  Plug,
  Menu,
  Activity,
  Plus,
  Rocket,
  Settings,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import type { BuildProject, NavigationTabId } from '@/lib/forgepilot/types';

export type SaveStatus = 'connecting' | 'saving' | 'saved' | 'error';

const NAV_GROUPS: Array<{
  label: string;
  items: Array<{
    id: NavigationTabId;
    label: string;
    icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  }>;
}> = [
  {
    label: 'Operate',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
      { id: 'analytics', label: 'Analytics', icon: Gauge },
      { id: 'new-project', label: 'Build studio', icon: Hammer },
      { id: 'workspace', label: 'Workspace', icon: Terminal },
    ],
  },
  {
    label: 'Factory',
    items: [
      { id: 'software-factory', label: 'Software factory', icon: Factory },
      { id: 'founding-100', label: 'Founding 100', icon: Gift },
      { id: 'advanced-labs', label: 'Advanced labs', icon: FlaskConical },
    ],
  },
  {
    label: 'Fleet',
    items: [
      { id: 'agents', label: 'Agents', icon: Bot },
      { id: 'models', label: 'Models', icon: Cpu },
    ],
  },
  {
    label: 'Deliver',
    items: [
      { id: 'files', label: 'Project files', icon: FileCode2 },
      { id: 'tests', label: 'Test results', icon: ShieldCheck },
      { id: 'deployment', label: 'Deployment', icon: Rocket },
      { id: 'integrations', label: 'Integrations', icon: Plug },
      { id: 'history', label: 'Build history', icon: History },
      { id: 'operations', label: 'Operations', icon: Activity },
      { id: 'dmarc', label: 'DMARC reports', icon: Mail },
      { id: 'account', label: 'Settings', icon: Settings },
    ],
  },
  {
    label: 'Platform',
    items: [{ id: 'admin', label: 'Admin', icon: Crown }],
  },
];

export const TAB_META: Record<NavigationTabId, { label: string; group: string }> = NAV_GROUPS.reduce(
  (acc, group) => {
    for (const item of group.items) {
      acc[item.id] = { label: item.label, group: group.label };
    }
    return acc;
  },
  {} as Record<NavigationTabId, { label: string; group: string }>
);

const STATUS_LABEL: Record<BuildProject['status'], string> = {
  completed: 'Complete',
  running: 'Building',
  failed: 'Failed',
  repaired: 'Repaired',
  cancelled: 'Cancelled',
};

function BrandMark() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="relative flex h-8 w-8 items-center justify-center rounded-control bg-accent">
        <Boxes className="h-4 w-4 text-white" strokeWidth={2} />
      </div>
      <div className="leading-none">
        <div className="text-[15px] font-semibold tracking-tight text-white">ForgePilot</div>
        <div className="mt-1 font-mono text-[10px] uppercase tracking-[0.16em] text-white/45">
          AI software factory
        </div>
      </div>
    </div>
  );
}

function StatusDot({ status }: { status: SaveStatus }) {
  const color =
    status === 'error'
      ? 'bg-danger'
      : status === 'saving' || status === 'connecting'
        ? 'bg-warn'
        : 'bg-success';
  return (
    <span className="relative flex h-1.5 w-1.5">
      {(status === 'saving' || status === 'connecting') && (
        <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${color}`} />
      )}
      <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${color}`} />
    </span>
  );
}

function SaveIndicator({
  status,
  onRetry,
}: {
  status: SaveStatus;
  onRetry: () => void;
}) {
  if (status === 'error') {
    return (
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex min-h-9 items-center gap-2 rounded-control border border-danger/25 bg-danger-soft px-2.5 text-xs font-medium text-danger transition-colors hover:bg-danger/10"
      >
        <CircleAlert className="h-3.5 w-3.5" />
        Save failed — retry
      </button>
    );
  }
  return (
    <span
      className="hidden items-center gap-2 rounded-control border border-line bg-surface px-2.5 py-1.5 text-xs text-muted sm:inline-flex"
      role="status"
      aria-live="polite"
    >
      <StatusDot status={status} />
      {status === 'connecting' ? 'Connecting…' : status === 'saving' ? 'Saving…' : 'All changes saved'}
    </span>
  );
}

function NavList({
  activeTab,
  onNavigate,
  isAdmin = false,
}: {
  activeTab: NavigationTabId;
  onNavigate: (tab: NavigationTabId) => void;
  isAdmin?: boolean;
}) {
  return (
    <nav aria-label="Primary" className="min-h-0 flex-1 overflow-y-auto scroll-thin px-3 pb-4">
      {NAV_GROUPS.map((group) => {
        const items = group.items.filter((item) => item.id !== 'admin' || isAdmin);
        if (items.length === 0) return null;
        return (
        <div key={group.label} className="pt-4 first:pt-2">
          <div className="px-2 pb-1.5 font-mono text-[10px] uppercase tracking-[0.16em] text-[#8f939a]">
            {group.label}
          </div>
          <ul className="space-y-0.5">
            {items.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => onNavigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`group flex min-h-9 w-full items-center gap-2.5 rounded-control px-2 text-[13px] transition-colors duration-150 ${
                      active
                        ? 'border-l-2 border-accent bg-white/[0.08] pl-1.5 text-white'
                        : 'border-l-2 border-transparent text-[#b6b9bf] hover:bg-white/[0.05] hover:text-white'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${active ? 'text-accent-soft' : 'text-[#8f939a] group-hover:text-white'}`}
                      strokeWidth={1.75}
                    />
                    <span className="truncate">{item.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        );
      })}
    </nav>
  );
}

function ActiveBuildCard({
  project,
  agentCount,
  onNavigate,
}: {
  project: BuildProject | undefined;
  agentCount: number;
  onNavigate: (tab: NavigationTabId) => void;
}) {
  if (!project) {
    return (
      <div className="rounded-card border border-dashed border-white/15 p-3 text-xs text-white/45">
        No build selected yet.
      </div>
    );
  }
  const elapsed = project.elapsedSeconds;
  const pct =
    elapsed === null
      ? 0
      : Math.min(100, Math.round((elapsed / Math.max(project.targetSeconds, 1)) * 100));
  return (
    <div className="rounded-card border border-white/10 bg-white/[0.04] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#b3b6bc]">
          Active build
        </span>
        <span className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-[#eceef0]">
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          {STATUS_LABEL[project.status]}
        </span>
      </div>
      <div className="mt-1.5 truncate text-[13px] font-medium text-white">{project.name}</div>
      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-white/10">
        {elapsed !== null && (
          <div
            className="h-full rounded-full bg-accent"
            style={{ width: `${Math.max(4, pct)}%` }}
          />
        )}
      </div>
      <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-white/45 tabular-nums">
        <span>
          {elapsed === null ? 'not measured' : `${elapsed}s`} / {project.targetSeconds}s
        </span>
        <span>{agentCount} agents</span>
      </div>
      <button
        type="button"
        onClick={() => onNavigate('workspace')}
        className="mt-3 inline-flex min-h-8 w-full items-center justify-between rounded-control border border-white/15 px-2.5 text-xs text-[#eceef0] transition-colors hover:border-white/30 hover:text-white"
      >
        Open workspace
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function Sidebar({
  activeTab,
  onNavigate,
  activeProject,
  agentCount,
  account,
  isAdmin = false,
}: {
  activeTab: NavigationTabId;
  onNavigate: (tab: NavigationTabId) => void;
  activeProject: BuildProject | undefined;
  agentCount: number;
  account?: { email: string; workspaceName: string; onSignOut: () => void };
  isAdmin?: boolean;
}) {
  return (
    <>
      <div className="shrink-0 px-5 pt-5 pb-2">
        <BrandMark />
      </div>
      <NavList activeTab={activeTab} onNavigate={onNavigate} isAdmin={isAdmin} />
      <div className="shrink-0 border-t border-white/10 p-3">
        <ActiveBuildCard project={activeProject} agentCount={agentCount} onNavigate={onNavigate} />
      </div>
      {account && (
        <div className="shrink-0 border-t border-white/10 px-3 py-3">
          <p className="truncate text-[11px] font-medium text-white">{account.email}</p>
          <p className="truncate text-[11px] text-[#b9bdc4]">{account.workspaceName}</p>
          <button
            type="button"
            onClick={account.onSignOut}
            className="mt-2 inline-flex min-h-8 w-full items-center justify-center rounded-control border border-white/15 px-2.5 text-xs text-[#eceef0] transition-colors hover:border-white/30 hover:text-white"
          >
            Sign out
          </button>
        </div>
      )}
    </>
  );
}

export function PlatformShell({
  activeTab,
  onNavigate,
  activeProject,
  agentCount,
  saveStatus,
  onRetrySave,
  account,
  isAdmin = false,
  children,
}: {
  activeTab: NavigationTabId;
  onNavigate: (tab: NavigationTabId) => void;
  activeProject: BuildProject | undefined;
  agentCount: number;
  saveStatus: SaveStatus;
  onRetrySave: () => void;
  account?: { email: string; workspaceName: string; onSignOut: () => void };
  isAdmin?: boolean;
  children: React.ReactNode;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButtonRef = React.useRef<HTMLButtonElement>(null);
  const drawerRef = React.useRef<HTMLDivElement>(null);
  const meta = TAB_META[activeTab];

  useEffect(() => {
    if (!drawerOpen) return;
    const drawer = drawerRef.current;
    const menuButton = menuButtonRef.current;
    const focusable = () => drawer?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    focusable()?.[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        menuButton?.focus();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusable();
      if (!items?.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      menuButton?.focus();
    };
  }, [drawerOpen]);

  const navigate = (tab: NavigationTabId) => {
    onNavigate(tab);
    setDrawerOpen(false);
  };

  return (
    <div className="min-h-screen bg-canvas text-text">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-control focus:bg-ink focus:px-4 focus:py-2 focus:text-sm focus:text-white"
      >
        Skip to content
      </a>

      {/* Mobile header */}
      <header className="sticky top-0 z-40 flex h-14 items-center justify-between bg-ink px-4 lg:hidden">
        <button
          ref={menuButtonRef}
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="inline-flex h-10 w-10 items-center justify-center rounded-control text-white/80 hover:bg-white/10"
          aria-label="Open navigation"
          aria-expanded={drawerOpen}
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="flex min-w-0 flex-1 items-center justify-center px-3">
          <span className="truncate text-sm font-semibold text-white">
            {meta.label}
          </span>
        </div>
        <div className="flex min-w-10 justify-end">
          {saveStatus === 'error' ? (
            <button
              type="button"
              onClick={onRetrySave}
              className="inline-flex items-center gap-1.5 text-[10px] text-white"
              aria-live="polite"
            >
              <StatusDot status={saveStatus} />
              Retry save
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[10px] text-white" role="status" aria-live="polite">
              <StatusDot status={saveStatus} />
              {saveStatus === 'saving' ? 'Saving' : saveStatus === 'connecting' ? 'Connecting' : 'Saved'}
            </span>
          )}
        </div>
      </header>

      {/* Desktop rail */}
      <div className="hidden overflow-hidden lg:fixed lg:inset-y-0 lg:left-0 lg:z-40 lg:flex lg:w-64 lg:flex-col lg:bg-ink">
        <Sidebar
          activeTab={activeTab}
          onNavigate={navigate}
          activeProject={activeProject}
          agentCount={agentCount}
          account={account}
          isAdmin={isAdmin}
        />
      </div>

      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 bg-ink/60 backdrop-blur-sm"
            onClick={() => setDrawerOpen(false)}
            aria-hidden
          />
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
            className="absolute inset-y-0 left-0 flex w-[288px] flex-col bg-ink shadow-pop"
          >
            <div className="flex items-center justify-between px-5 pt-5 pb-2">
              <BrandMark />
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                className="inline-flex h-10 w-10 items-center justify-center rounded-control text-white/70 hover:bg-white/10"
                aria-label="Close navigation"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <NavList activeTab={activeTab} onNavigate={navigate} isAdmin={isAdmin} />
            <div className="border-t border-white/10 p-3">
              <ActiveBuildCard
                project={activeProject}
                agentCount={agentCount}
                onNavigate={navigate}
              />
            </div>
            {account && (
              <div className="border-t border-white/10 px-3 py-3">
                <p className="truncate text-[11px] font-medium text-white">{account.email}</p>
                <p className="truncate text-[11px] text-[#b9bdc4]">{account.workspaceName}</p>
                <button
                  type="button"
                  onClick={account.onSignOut}
                  className="mt-2 inline-flex min-h-8 w-full items-center justify-center rounded-control border border-white/15 px-2.5 text-xs text-[#eceef0] transition-colors hover:border-white/30 hover:text-white"
                >
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="lg:pl-64">
        <div className="relative z-30 hidden h-14 items-center justify-between gap-6 border-b border-line bg-canvas px-8 lg:flex">
          <div className="flex min-w-0 items-center gap-2 text-[13px]">
            <span className="text-subtle">ForgePilot</span>
            <ChevronRight className="h-3.5 w-3.5 text-subtle" />
            <span className="text-subtle">{meta.group}</span>
            <ChevronRight className="h-3.5 w-3.5 text-subtle" />
            <span className="truncate font-medium text-text">{meta.label}</span>
          </div>
          <div className="flex items-center gap-3">
            <SaveIndicator status={saveStatus} onRetry={onRetrySave} />
            <button
              type="button"
              onClick={() => navigate('new-project')}
              className="btn-primary !min-h-9"
            >
              <Plus className="h-4 w-4" />
              New build
            </button>
          </div>
        </div>

        <main
          id="main-content"
          className="mx-auto w-full min-w-0 max-w-[1440px] overflow-x-hidden px-4 py-6 sm:px-6 lg:px-8 lg:py-8"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
