import type { MetadataRoute } from 'next';
import { publicSiteUrl } from '@/lib/forgepilot/site-url';

export const dynamic = 'force-dynamic';

export default function robots(): MetadataRoute.Robots {
  const base = publicSiteUrl();
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/review/'],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
  };
}
