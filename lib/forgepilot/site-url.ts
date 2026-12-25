const DEFAULT_SITE_URL = 'https://network-x-ai.win';

/**
 * Public origin for crawler files such as robots.txt and sitemap.xml, without a
 * trailing slash. It never falls back to localhost, so a build without APP_URL
 * cannot publish localhost links.
 */
export function publicSiteUrl(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>
): string {
  return (env.APP_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
}
