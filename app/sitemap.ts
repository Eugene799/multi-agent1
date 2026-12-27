import type { MetadataRoute } from 'next';
import { publicSiteUrl } from '@/lib/forgepilot/site-url';

export const dynamic = 'force-dynamic';

export default function sitemap(): MetadataRoute.Sitemap {
  const base = publicSiteUrl();
  return [
    { url: base, changeFrequency: 'weekly', priority: 1 },
    { url: `${base}/privacy`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${base}/terms`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${base}/refunds`, changeFrequency: 'yearly', priority: 0.3 },
  ];
}
