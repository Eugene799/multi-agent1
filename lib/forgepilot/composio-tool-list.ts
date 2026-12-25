export interface ComposioToolInfo {
  slug: string;
  name: string;
  description: string;
}

/** Maximum number of tools shown at once in the Integrations tool list. */
export const COMPOSIO_TOOL_LIST_LIMIT = 8;

/** Trims valid tool entries to the fields shown in the tool list. */
export function normalizeComposioTools(value: unknown): ComposioToolInfo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const tool = item as Record<string, unknown>;
    const slug = typeof tool.slug === 'string' ? tool.slug.trim() : '';
    if (!slug) return [];
    const name = typeof tool.name === 'string' && tool.name.trim() ? tool.name.trim() : slug;
    const description = typeof tool.description === 'string' ? tool.description.trim() : '';
    return [{ slug, name, description }];
  });
}

/** Finds tools by name, slug, or description, without case sensitivity. */
export function searchComposioTools(
  tools: ComposioToolInfo[],
  query: string
): { matching: ComposioToolInfo[]; visible: ComposioToolInfo[] } {
  const needle = query.trim().toLowerCase();
  const matching = needle
    ? tools.filter((tool) => `${tool.name} ${tool.slug} ${tool.description}`.toLowerCase().includes(needle))
    : tools;
  return { matching, visible: matching.slice(0, COMPOSIO_TOOL_LIST_LIMIT) };
}
