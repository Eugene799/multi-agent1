import { NAVIGATION_TAB_IDS, type NavigationTabId } from './types';

export type EmptyWorkspaceContent =
  | 'new-project'
  | 'analytics'
  | 'integrations'
  | 'founding-100'
  | 'admin'
  | 'empty';

/** Reads a known tab from a URL query string, such as after an OAuth redirect. */
export function navigationTabFromSearch(search: string): NavigationTabId | null {
  const value = new URLSearchParams(search).get('tab');
  return value && (NAVIGATION_TAB_IDS as readonly string[]).includes(value)
    ? (value as NavigationTabId)
    : null;
}

/**
 * Which view the shell shows while the workspace has no active project.
 * Creating the first build must stay reachable from the empty state.
 */
export function emptyWorkspaceContent(activeTab: string): EmptyWorkspaceContent {
  if (activeTab === 'new-project') return 'new-project';
  if (activeTab === 'analytics') return 'analytics';
  if (activeTab === 'integrations') return 'integrations';
  if (activeTab === 'founding-100') return 'founding-100';
  if (activeTab === 'admin') return 'admin';
  return 'empty';
}

const BUILD_FORM_TABS = new Set(['new-project', 'workspace']);

/**
 * Build studio and Workspace share one build error. Moving between those two
 * forms starts a new form, so a failure from the other form must not follow.
 * Switching within the same form, such as opening Workspace from the sidebar
 * while already there, keeps the current error visible.
 */
export function switchesBuildForms(from: string, to: string): boolean {
  return from !== to && BUILD_FORM_TABS.has(from) && BUILD_FORM_TABS.has(to);
}
