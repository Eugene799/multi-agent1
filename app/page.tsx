import ForgePilotPlatformPage from './platform-client';

// The panel reads live workspace, build and deployment state, so serving it from
// the year-long prerender cache kept showing stale result after a deploy. A
// dynamic route renders per request and sends no-store.
export const dynamic = 'force-dynamic';

export default function Page() {
  return <ForgePilotPlatformPage />;
}
