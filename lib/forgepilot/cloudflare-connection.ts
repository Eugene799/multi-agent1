/**
 * Result of the connected Cloudflare token check. `ok` stays true when the
 * check could not run, so a provider outage never blocks a publish.
 */
export interface CloudflareTokenCheck {
  ok: boolean;
  /** Permissions Cloudflare denied for the checked Cloudflare account. */
  missingPermissions: string[];
  /** True when Cloudflare rejected the token itself, not only a permission. */
  tokenRejected: boolean;
  /** Member-facing explanation shown beside the connect control. */
  detail: string;
}

/**
 * Next step for a Cloudflare token that lacks a permission or was rejected.
 * `actionLabel` names the button in the panel that shows the guidance.
 */
export function cloudflareReconnectGuidance(
  actionLabel = 'Reconnect Cloudflare'
): string {
  return `Click ${actionLabel} and enter a new token that includes Workers Scripts: Edit and Account Settings: Read, then retry.`;
}

/**
 * Member-facing warning for a failed token check. The same check feeds the
 * Deployment panel and the Integrations panel, which name their own button.
 * An empty string means the check passed or did not run.
 */
export function describeCloudflareTokenCheckWarning(
  check: CloudflareTokenCheck | null | undefined,
  actionLabel = 'Reconnect Cloudflare'
): string {
  if (!check || check.ok) return '';
  const missing = check.missingPermissions.filter((item) => item.trim().length > 0);
  if (missing.length > 0) {
    return `The connected Cloudflare token is missing ${missing.join(' and ')}. ${cloudflareReconnectGuidance(actionLabel)}`;
  }
  return `Cloudflare rejected the connected API token. ${cloudflareReconnectGuidance(actionLabel)}`;
}

export interface CloudflareConnectionAccount {
  id?: string;
  name?: string;
  tokenCheck?: CloudflareTokenCheck | null;
}

/**
 * The Composio Cloudflare state the Deployment panel receives from the server.
 * `accounts` is empty when the connected token could not list accounts.
 */
export interface CloudflareConnectionSummary {
  configured: boolean;
  cloudflareAuthConfigured: boolean;
  connected: boolean;
  accounts: ReadonlyArray<CloudflareConnectionAccount>;
}

export interface CloudflareConnectControl {
  /** True once the server returned a Composio status block. */
  visible: boolean;
  /** True when a connection exists, so the button starts a new one. */
  reconnect: boolean;
  /** True while the connection exists but cannot deploy yet. */
  actionNeeded: boolean;
  label: 'Connect Cloudflare' | 'Reconnect Cloudflare';
  disabled: boolean;
}

/**
 * The button that connects or reconnects the member's Cloudflare account.
 * A read-only token still passes the account lookup, so the reconnect button
 * must stay visible beside the account selector; the Worker upload error tells
 * the member to click Reconnect Cloudflare in that state too. The selected
 * account carries the token check, so a token that lacks Workers Scripts: Edit
 * flags action needed before any publish attempt.
 */
export function resolveCloudflareConnectControl(
  composio: CloudflareConnectionSummary | null | undefined,
  selectedAccount?: CloudflareConnectionAccount | null
): CloudflareConnectControl {
  const connected = Boolean(composio?.connected);
  const tokenBlocked = selectedAccount?.tokenCheck?.ok === false;
  return {
    visible: Boolean(composio),
    reconnect: connected,
    actionNeeded: Boolean(
      connected && (composio?.accounts.length === 0 || tokenBlocked)
    ),
    label: connected ? 'Reconnect Cloudflare' : 'Connect Cloudflare',
    disabled: !composio?.configured || !composio?.cloudflareAuthConfigured,
  };
}
