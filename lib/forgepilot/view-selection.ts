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
