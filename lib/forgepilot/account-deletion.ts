import {
  deleteWorkspaceData,
  isSoleOwner,
  purgeAccountIdentity,
  readAccountMemberships,
  resetTransferredWorkspacePlan,
  transferWorkspaceOwnership,
} from './account-data';
import {
  clearPasswordSignInRateLimit,
  consumePasswordSignInRateLimit,
} from './account-rate-limit';
import { verifyUserPassword } from './auth';
import {
  cancelSubscriptionImmediately,
  deleteStripeCustomer,
  isTestStripeKey,
  loadBillingConfig,
  readWorkspaceBilling,
  type WorkspaceBillingRecord,
} from './billing';
import {
  composioUserId,
  deleteComposioConnectedAccount,
  getComposioEnvironment,
  listComposioConnectedAccounts,
  resolveComposioApiKey,
} from './composio';
import {
  deleteCloudflareWorkerThroughComposio,
  isComposioCloudflareAccountToolkit,
  listComposioCloudflareAccounts,
} from './composio-cloudflare';
import {
  cleanupCnameResources,
  deleteCloudflareZone,
  detachWorkerDomainRecord,
} from './custom-domain';
import { resolveCloudflareCredentials } from './deploy-credentials';
import {
  deleteBuildPreview,
  deleteProductionWorker,
  previewWorkerName,
} from './deploy-publish';
import { all, isPostgres, transaction } from './db';
import {
  getGithubEnvironment,
  resolveGithubOAuthConfig,
  revokeGithubToken,
} from './github-oauth';
import { getGithubConnection } from './github-store';
import { logInfo, logWarn } from './logger';
import { dropPublishedSchema } from './published-db';

export const ACCOUNT_DELETION_CONFIRMATION = 'DELETE';

export class AccountDeletionError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'AccountDeletionError';
  }
}

export interface DeleteAccountInput {
  userId: string;
  password: string;
  confirm: string;
  request?: Request;
}

export interface AccountDeletionSummary {
  deletedWorkspaces: number;
  transferredWorkspaces: number;
  canceledSubscriptions: number;
  deletedCustomers: number;
}

interface ManagedWorkspace {
  workspaceId: string;
  deleteWorkspace: boolean;
  billing: WorkspaceBillingRecord | null;
  subscriptionToStop: string | null;
}

interface StripeCleanupResult {
  canceledSubscriptions: number;
  deletedCustomers: number;
  handledSubscriptionIds: Set<string>;
}

interface ExternalCleanupPlan {
  githubAccessTokens: string[];
  composioWorkspaceIds: string[];
  deletedProjectIds: string[];
  deletedDomains: Array<{ projectId: string; domainId: string | null }>;
  deletedCnameDomains: Array<{
    hostname: string;
    saasZoneId: string | null;
    customHostnameId: string | null;
    saasRouteId: string | null;
  }>;
  deletedZones: string[];
}

function hasSubscriptionToStop(billing: WorkspaceBillingRecord | null): boolean {
  if (!billing?.stripeSubscriptionId) return false;
  const status = String(billing.status || '').toLowerCase();
  return status !== 'canceled' && status !== 'incomplete_expired';
}

async function readManagedWorkspaces(userId: string): Promise<ManagedWorkspace[]> {
  const rows = await readAccountMemberships(all, userId);
  const managed: ManagedWorkspace[] = [];
  for (const row of rows) {
    if (!isSoleOwner(row)) continue;
    const workspaceId = String(row.workspace_id);
    const billing = await readWorkspaceBilling(workspaceId);
    managed.push({
      workspaceId,
      deleteWorkspace: Number(row.other_members) === 0,
      billing,
      subscriptionToStop: hasSubscriptionToStop(billing)
        ? billing!.stripeSubscriptionId
        : null,
    });
  }
  return managed;
}

/**
 * Stops Stripe billing before local data is deleted. Subscriptions owned by
 * the departing account are canceled at once; customers are deleted only when
 * no workspace that stays behind still points at them. Any Stripe failure
 * aborts account deletion so a retry can finish the job.
 */
async function stopStripeBilling(managed: ManagedWorkspace[]): Promise<StripeCleanupResult> {
  const handledSubscriptionIds = new Set<string>();
  let canceledSubscriptions = 0;
  let deletedCustomers = 0;

  const subscriptionWorkspaces = managed.filter((item) => item.subscriptionToStop);
  const managedIds = new Set(managed.map((item) => item.workspaceId));
  const customerModes = new Map<string, boolean | null>();
  for (const item of managed) {
    const customerId = item.billing?.stripeCustomerId;
    if (!customerId || customerModes.has(customerId)) continue;
    const refs = await all<{ workspace_id: string }>(
      'SELECT workspace_id FROM workspace_billing WHERE stripe_customer_id = ?',
      [customerId]
    );
    if (refs.some((ref) => !managedIds.has(String(ref.workspace_id)))) continue;
    customerModes.set(customerId, item.billing?.stripeLivemode ?? null);
  }

  if (subscriptionWorkspaces.length === 0 && customerModes.size === 0) {
    return { canceledSubscriptions, deletedCustomers, handledSubscriptionIds };
  }

  const { config } = await loadBillingConfig();
  const secretKey = config.secretKey;
  if (!secretKey) {
    throw new AccountDeletionError(
      'Active billing could not be stopped because billing is not set up on this server. Your account was not deleted. Please try again later.',
      'billing_unavailable',
      503
    );
  }
  const keyIsTest = isTestStripeKey(secretKey);

  for (const item of subscriptionWorkspaces) {
    const billing = item.billing!;
    const subscriptionId = item.subscriptionToStop!;
    // Older rows have no recorded Stripe mode. Sending them to whichever key
    // happens to be active could miss a live subscription under a test key.
    if (billing.stripeLivemode === null) {
      throw new AccountDeletionError(
        'Active billing uses an older record that cannot be matched to the current Stripe mode. Your account was not deleted. Please contact dmarc@network-x-ai.win.',
        'billing_unavailable',
        503
      );
    }
    // A test-mode record cannot charge real cards while a live key is active.
    if (billing.stripeLivemode === false && !keyIsTest) {
      handledSubscriptionIds.add(subscriptionId);
      continue;
    }
    if (billing.stripeLivemode === true && keyIsTest) {
      throw new AccountDeletionError(
        'Active live billing could not be stopped because live billing is not set up on this server. Your account was not deleted. Please try again later.',
        'billing_unavailable',
        503
      );
    }
    try {
      const result = await cancelSubscriptionImmediately(subscriptionId, secretKey);
      handledSubscriptionIds.add(subscriptionId);
      if (result === 'canceled') canceledSubscriptions += 1;
    } catch {
      throw new AccountDeletionError(
        'Active billing could not be stopped. Your account was not deleted. Please try again.',
        'billing_cancel_failed',
        502
      );
    }
  }

  for (const [customerId, stripeLivemode] of customerModes) {
    // A test-mode customer has no live record for a live key to delete.
    if (stripeLivemode === false && !keyIsTest) continue;
    if (stripeLivemode === true && keyIsTest) {
      throw new AccountDeletionError(
        'Billing could not be closed because live billing is not set up on this server. Your account was not deleted. Please try again later.',
        'billing_unavailable',
        503
      );
    }
    try {
      const result = await deleteStripeCustomer(customerId, secretKey);
      if (result === 'deleted') deletedCustomers += 1;
    } catch {
      throw new AccountDeletionError(
        'Billing could not be closed. Your account was not deleted. Please try again.',
        'billing_delete_failed',
        502
      );
    }
  }

  return { canceledSubscriptions, deletedCustomers, handledSubscriptionIds };
}

async function readExternalCleanupPlan(
  userId: string,
  managed: ManagedWorkspace[]
): Promise<ExternalCleanupPlan> {
  const workspaceRows = await all<{ workspace_id: string }>(
    'SELECT workspace_id FROM memberships WHERE user_id = ?',
    [userId]
  );
  // Read and decrypt GitHub tokens before the local rows are removed.
  const githubAccessTokens: string[] = [];
  try {
    const config = resolveGithubOAuthConfig(await getGithubEnvironment());
    if (config) {
      const githubRows = await all<{ workspace_id: string }>(
        'SELECT workspace_id FROM github_connections WHERE user_id = ?',
        [userId]
      );
      for (const row of githubRows) {
        const connection = await getGithubConnection(
          String(row.workspace_id),
          userId,
          config.tokenSecret
        );
        if (connection) githubAccessTokens.push(connection.accessToken);
      }
    }
  } catch {
    // Best effort: local deletion still removes the encrypted tokens.
  }
  const deletedProjectIds: string[] = [];
  const deletedDomains: Array<{ projectId: string; domainId: string | null }> = [];
  const deletedCnameDomains: ExternalCleanupPlan['deletedCnameDomains'] = [];
  const deletedZoneIds = new Set<string>();
  for (const item of managed) {
    if (!item.deleteWorkspace) continue;
    const projectRows = await all<{ id: string }>(
      'SELECT id FROM projects WHERE workspace_id = ?',
      [item.workspaceId]
    );
    deletedProjectIds.push(...projectRows.map((row) => String(row.id)));
    try {
      const domainRows = await all<{
        project_id: string;
        cloudflare_domain_id: string | null;
        connection_mode: string | null;
        hostname: string;
        saas_zone_id: string | null;
        custom_hostname_id: string | null;
        saas_route_id: string | null;
      }>(
        `SELECT project_id, cloudflare_domain_id, connection_mode, hostname,
                saas_zone_id, custom_hostname_id, saas_route_id
           FROM project_domains WHERE workspace_id = ?`,
        [item.workspaceId]
      );
      for (const row of domainRows) {
        if (String(row.connection_mode ?? 'nameservers') === 'cname') {
          deletedCnameDomains.push({
            hostname: String(row.hostname),
            saasZoneId: row.saas_zone_id ? String(row.saas_zone_id) : null,
            customHostnameId: row.custom_hostname_id
              ? String(row.custom_hostname_id)
              : null,
            saasRouteId: row.saas_route_id ? String(row.saas_route_id) : null,
          });
          continue;
        }
        deletedDomains.push({
          projectId: String(row.project_id),
          domainId: row.cloudflare_domain_id
            ? String(row.cloudflare_domain_id)
            : null,
        });
      }
      const zoneRows = await all<{ zone_id: string }>(
        'SELECT zone_id FROM domain_zones WHERE workspace_id = ?',
        [item.workspaceId]
      );
      for (const row of zoneRows) deletedZoneIds.add(String(row.zone_id));
    } catch {
      // Best effort: the database rows are removed even if this read fails.
    }
  }
  return {
    githubAccessTokens,
    composioWorkspaceIds: workspaceRows.map((row) => String(row.workspace_id)),
    deletedProjectIds,
    deletedDomains,
    deletedCnameDomains,
    deletedZones: [...deletedZoneIds],
  };
}

/**
 * Best-effort cleanup of data held by external providers for the closed
 * account. The local account is already gone, so a provider outage is logged
 * and never turns a completed deletion into an error.
 */
async function cleanupExternalData(
  plan: ExternalCleanupPlan,
  userId: string
): Promise<void> {
  try {
    const config = resolveGithubOAuthConfig(await getGithubEnvironment());
    if (config && plan.githubAccessTokens.length > 0) {
      for (const accessToken of plan.githubAccessTokens) {
        await revokeGithubToken({ accessToken, config }).catch(() => false);
      }
    }
  } catch {
    logWarn('account.deletion_github_cleanup_failed', {});
  }

  try {
    const credentials = resolveCloudflareCredentials();
    if (
      credentials.configured &&
      credentials.accountId &&
      (plan.deletedProjectIds.length > 0 ||
        plan.deletedZones.length > 0 ||
        plan.deletedCnameDomains.length > 0)
    ) {
      const cf = { token: credentials.token, accountId: credentials.accountId };
      for (const projectId of plan.deletedProjectIds) {
        for (const domain of plan.deletedDomains) {
          if (domain.projectId !== projectId || !domain.domainId) continue;
          try {
            await detachWorkerDomainRecord(domain.domainId, cf);
          } catch {
            // Best effort. The local workspace and its project data are gone.
          }
        }
        try {
          await deleteBuildPreview(previewWorkerName(projectId), cf);
        } catch {
          // Best effort. The local workspace and its project data are gone.
        }
        try {
          await deleteProductionWorker(projectId, cf);
        } catch {
          // Best effort. The local workspace and its project data are gone.
        }
        try {
          await dropPublishedSchema(projectId);
        } catch {
          // Best effort. The operator can remove a leftover schema later.
        }
      }
      for (const domain of plan.deletedCnameDomains) {
        try {
          await cleanupCnameResources({
            hostname: domain.hostname,
            saasZoneId: domain.saasZoneId,
            customHostnameId: domain.customHostnameId,
            saasRouteId: domain.saasRouteId,
            credentials: cf,
          });
        } catch {
          // Best effort. The local workspace and its project data are gone.
        }
      }
      for (const zoneId of plan.deletedZones) {
        try {
          await deleteCloudflareZone(zoneId, cf);
        } catch {
          // Best effort. The zone stays in the Cloudflare account if this fails.
        }
      }
    }
  } catch {
    logWarn('account.deletion_preview_cleanup_failed', {});
  }

  try {
    const apiKey = resolveComposioApiKey(await getComposioEnvironment());
    if (apiKey && plan.composioWorkspaceIds.length > 0) {
      for (const workspaceId of plan.composioWorkspaceIds) {
        try {
          const memberUserId = composioUserId(workspaceId, userId);
          const accounts = await listComposioConnectedAccounts({
            apiKey,
            userId: memberUserId,
          });
          for (const account of accounts) {
            // Delete the preview Workers deployed through Composio before the
            // connection is revoked, so they do not stay live in the member's
            // Cloudflare account after local deletion.
            const toolkit = account.toolkit;
            if (
              isComposioCloudflareAccountToolkit(toolkit) &&
              account.status.toUpperCase() === 'ACTIVE'
            ) {
              const connection = {
                apiKey,
                userId: memberUserId,
                connectedAccountId: account.id,
                displayName: account.displayName,
                toolkit,
              };
              try {
                const cloudflareAccounts = await listComposioCloudflareAccounts({ connection });
                for (const cloudflareAccount of cloudflareAccounts) {
                  for (const projectId of plan.deletedProjectIds) {
                    try {
                      await deleteCloudflareWorkerThroughComposio({
                        connection,
                        accountId: cloudflareAccount.id,
                        workerName: previewWorkerName(projectId),
                      });
                    } catch {
                      // Best effort. The local workspace and its project data are gone.
                    }
                  }
                }
              } catch {
                logWarn('account.deletion_composio_cloudflare_cleanup_failed', {});
              }
            }
            await deleteComposioConnectedAccount({ apiKey, connectedAccountId: account.id });
          }
        } catch {
          logWarn('account.deletion_composio_cleanup_failed', {});
        }
      }
    }
  } catch {
    logWarn('account.deletion_composio_cleanup_failed', {});
  }
}

/**
 * Deletes one account. Workspaces where the account is the only member are
 * removed with their data. Workspaces with other members stay; ownership moves
 * to another member and any active paid plan on a workspace the account solely
 * owned is canceled first. Shared-workspace audit rows are anonymized.
 */
export async function deleteAccount(input: DeleteAccountInput): Promise<AccountDeletionSummary> {
  const confirm = String(input.confirm ?? '').trim();
  if (confirm !== ACCOUNT_DELETION_CONFIRMATION) {
    throw new AccountDeletionError(
      'Type DELETE to confirm account deletion.',
      'confirmation_required',
      400
    );
  }

  const users = await all<{ id: string; email: string }>(
    'SELECT id, email FROM users WHERE id = ?',
    [input.userId]
  );
  const user = users[0];
  if (!user) {
    throw new AccountDeletionError('This account no longer exists.', 'not_found', 404);
  }
  const email = String(user.email).toLowerCase();

  const limit = await consumePasswordSignInRateLimit(
    email,
    input.request ? { request: input.request } : {}
  );
  if (!limit.allowed) {
    throw new AccountDeletionError(
      `Too many attempts. Try again in ${limit.retryAfterSeconds} seconds.`,
      'rate_limited',
      429,
      limit.retryAfterSeconds
    );
  }
  if (!(await verifyUserPassword(input.userId, typeof input.password === 'string' ? input.password : ''))) {
    throw new AccountDeletionError('The password is not correct.', 'invalid_password', 400);
  }
  await clearPasswordSignInRateLimit(email);

  const managed = await readManagedWorkspaces(input.userId);
  const externalPlan = await readExternalCleanupPlan(input.userId, managed);
  const stripe = await stopStripeBilling(managed);
  const lock = (await isPostgres()) ? ' FOR UPDATE' : '';
  let deletedWorkspaces = 0;
  let transferredWorkspaces = 0;

  await transaction(async (tx) => {
    const freshUsers = await tx.all<{ id: string; email: string }>(
      `SELECT id, email FROM users WHERE id = ?${lock}`,
      [input.userId]
    );
    const freshUser = freshUsers[0];
    if (!freshUser) {
      throw new AccountDeletionError('This account no longer exists.', 'not_found', 404);
    }
    const freshEmail = String(freshUser.email).toLowerCase();
    const rows = await readAccountMemberships((sql, params) => tx.all(sql, params), input.userId);

    // A subscription created or changed while Stripe was being contacted must
    // not slip past this deletion. Abort and let the user retry.
    for (const row of rows) {
      if (!isSoleOwner(row)) continue;
      const workspaceId = String(row.workspace_id);
      const billingRows = await tx.all<{
        status: string;
        stripe_subscription_id: string | null;
      }>(
        'SELECT status, stripe_subscription_id FROM workspace_billing WHERE workspace_id = ?',
        [workspaceId]
      );
      const billing = billingRows[0];
      const subscriptionId = billing?.stripe_subscription_id
        ? String(billing.stripe_subscription_id)
        : null;
      const status = String(billing?.status || '').toLowerCase();
      if (
        subscriptionId &&
        status !== 'canceled' &&
        status !== 'incomplete_expired' &&
        !stripe.handledSubscriptionIds.has(subscriptionId)
      ) {
        throw new AccountDeletionError(
          'Account details changed while billing was closing. Your account was not deleted. Please try again.',
          'account_changed',
          409
        );
      }
    }

    const deletedIds: string[] = [];
    const transferredIds: string[] = [];
    for (const row of rows) {
      if (!isSoleOwner(row)) continue;
      const workspaceId = String(row.workspace_id);
      if (Number(row.other_members) === 0) deletedIds.push(workspaceId);
      else transferredIds.push(workspaceId);
    }

    for (const workspaceId of deletedIds) {
      await deleteWorkspaceData(tx, workspaceId);
    }

    for (const workspaceId of transferredIds) {
      await resetTransferredWorkspacePlan(tx, workspaceId);
      const nextOwner = await transferWorkspaceOwnership(tx, workspaceId, input.userId);
      if (!nextOwner) {
        throw new AccountDeletionError(
          'Workspace ownership could not be transferred. Your account was not deleted. Please try again.',
          'ownership_transfer_failed',
          409
        );
      }
    }
    deletedWorkspaces = deletedIds.length;
    transferredWorkspaces = transferredIds.length;

    await purgeAccountIdentity(tx, { userId: input.userId, email: freshEmail });
  });

  try {
    await cleanupExternalData(externalPlan, input.userId);
  } catch {
    logWarn('account.deletion_external_cleanup_failed', {});
  }

  logInfo('account.deleted', {
    deletedWorkspaces,
    transferredWorkspaces,
    canceledSubscriptions: stripe.canceledSubscriptions,
    deletedCustomers: stripe.deletedCustomers,
  });
  return {
    deletedWorkspaces,
    transferredWorkspaces,
    canceledSubscriptions: stripe.canceledSubscriptions,
    deletedCustomers: stripe.deletedCustomers,
  };
}
