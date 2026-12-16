export type EmptyWorkspaceContent = 'new-project' | 'analytics' | 'integrations' | 'empty';

/**
 * Which view the shell shows while the workspace has no active project.
 * Creating the first build must stay reachable from the empty state.
 */
export function emptyWorkspaceContent(activeTab: string): EmptyWorkspaceContent {
  if (activeTab === 'new-project') return 'new-project';
  if (activeTab === 'analytics') return 'analytics';
  if (activeTab === 'integrations') return 'integrations';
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
