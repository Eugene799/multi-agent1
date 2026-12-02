export type EmptyWorkspaceContent = 'new-project' | 'empty';

/**
 * Which view the shell shows while the workspace has no active project.
 * Creating the first build must stay reachable from the empty state.
 */
export function emptyWorkspaceContent(activeTab: string): EmptyWorkspaceContent {
  return activeTab === 'new-project' ? 'new-project' : 'empty';
}
