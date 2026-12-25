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

/**
 * The stable Worker that serves a project's active production release. Custom
 * web addresses point here, so a release or rollback replaces its script
 * without changing DNS or a Worker domain route.
 */
export function productionWorkerName(projectId: string): string {
  const slug = projectId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // A short hash of the exact id keeps two ids with the same slug or a shared
  // long prefix from sharing one production Worker and its custom addresses.
  let hash = 2166136261;
  for (let index = 0; index < projectId.length; index += 1) {
    hash ^= projectId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = `-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  const base = `${CLOUDFLARE_WORKER_NAME}-production-${slug || 'build'}`;
  return `${base.slice(0, 63 - suffix.length).replace(/-+$/, '')}${suffix}`;
}

/** True only for a production Worker this platform named. */
export function isProductionWorkerName(name: string): boolean {
  return new RegExp(
    `^${CLOUDFLARE_WORKER_NAME}-production-[a-z0-9][a-z0-9-]*$`
  ).test(name);
}
