import { PLATFORM_CONFIG } from './config';

const CLOUDFLARE_WORKER_NAME = PLATFORM_CONFIG.deployWorkerName;

/**
 * The Worker a build publishes to. It is derived from the saved project id and
 * prefixed, so a preview never replaces the platform's own Worker.
 */
export function previewWorkerName(projectId: string): string {
  const slug = projectId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${CLOUDFLARE_WORKER_NAME}-preview-${slug || 'build'}`
    .slice(0, 63)
    .replace(/-+$/, '');
}

/**
 * True only for a Worker this platform published: the `-preview-` infix is
 * what keeps a delete from reaching the platform's own Worker or a Worker the
 * operator created by hand.
 */
export function isPreviewWorkerName(name: string): boolean {
  // A slug is required after the prefix, and the character class also keeps a
  // name out of the API path: a slash or dot segment could otherwise reach a
  // Worker this platform never published.
  return new RegExp(
    `^${CLOUDFLARE_WORKER_NAME}-preview-[a-z0-9][a-z0-9-]*$`
  ).test(name);
}
