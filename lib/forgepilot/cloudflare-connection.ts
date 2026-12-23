/**
 * The Composio Cloudflare state the Deployment panel receives from the server.
 * `accounts` is empty when the connected token could not list accounts.
 */
export interface CloudflareConnectionSummary {
  configured: boolean;
  cloudflareAuthConfigured: boolean;
  connected: boolean;
  accounts: ReadonlyArray<unknown>;
}

export interface CloudflareConnectControl {
  /** True once the server returned a Composio status block. */
  visible: boolean;
  /** True when a connection exists, so the button starts a new one. */
  reconnect: boolean;
  /** True while the connection exists but lists no usable account. */
  actionNeeded: boolean;
  label: 'Connect Cloudflare' | 'Reconnect Cloudflare';
  disabled: boolean;
}

/**
 * The button that connects or reconnects the member's Cloudflare account.
 * A read-only token still passes the account lookup, so the reconnect button
 * must stay visible beside the account selector; the Worker upload error tells
 * the member to click Reconnect Cloudflare in that state too.
 */
export function resolveCloudflareConnectControl(
  composio: CloudflareConnectionSummary | null | undefined
): CloudflareConnectControl {
  const connected = Boolean(composio?.connected);
  return {
    visible: Boolean(composio),
    reconnect: connected,
    actionNeeded: Boolean(connected && composio?.accounts.length === 0),
    label: connected ? 'Reconnect Cloudflare' : 'Connect Cloudflare',
    disabled: !composio?.configured || !composio?.cloudflareAuthConfigured,
  };
}
