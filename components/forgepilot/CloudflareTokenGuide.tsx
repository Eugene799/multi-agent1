import { ExternalLink } from 'lucide-react';
import { CLOUDFLARE_REQUIRED_PERMISSIONS } from '@/lib/forgepilot/cloudflare-connection';

const CLOUDFLARE_API_TOKENS_URL = 'https://dash.cloudflare.com/profile/api-tokens';

/**
 * Short token recipe shown beside the Connect Cloudflare and Reconnect
 * Cloudflare buttons. The permission names come from the same constant the
 * warning messages use, so the guide and the token check cannot drift apart.
 */
export function CloudflareTokenGuide() {
  const [workersScriptsEdit, accountSettingsRead] = CLOUDFLARE_REQUIRED_PERMISSIONS;
  return (
    <div
      data-testid="cloudflare-token-guide"
      className="min-w-0 flex-1 rounded-md border border-[#e2e8f0] bg-white px-3 py-2 text-[11px] leading-relaxed text-[#475569]"
    >
      <p className="font-semibold text-[#0f172a]">
        Needed Cloudflare token permissions:{' '}
        <span className="whitespace-nowrap">{workersScriptsEdit}</span> and{' '}
        <span className="whitespace-nowrap">{accountSettingsRead}</span>
      </p>
      <ol className="mt-1 list-decimal space-y-0.5 pl-4">
        <li>
          Open{' '}
          <a
            href={CLOUDFLARE_API_TOKENS_URL}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-blue-700 underline"
          >
            Cloudflare API Tokens
            <ExternalLink className="ml-0.5 inline h-3 w-3 align-[-2px]" aria-hidden="true" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>{' '}
          and click <strong>Create token</strong>.
        </li>
        <li>
          Click <strong>Start from scratch</strong>, then{' '}
          <strong>Start with an Account policy</strong>. Under <strong>Include</strong>, select{' '}
          <strong>All accounts</strong> or your account, then add both permissions above.
        </li>
        <li>
          Click <strong>Continue to summary</strong>, then <strong>Create token</strong>. Copy the
          token and paste it in Composio.
        </li>
      </ol>
    </div>
  );
}
