import { all } from './db';
import {
  billingIsConfigured,
  creditPacksConfigured,
  effectivePlanForStored,
  billingRecordMatchesKey,
  isTestStripeKey,
  loadBillingConfig,
  type BillingConfig,
} from './billing';
import { resolveCloudflareCredentials, CLOUDFLARE_WORKER_NAME } from './deploy-credentials';
import { FOUNDING_APP_LIMIT, foundingAppById } from './founding-hundred';
import {
  resolveComposioApiKey,
  resolveComposioAuthConfig,
} from './composio';
import {
  PLANS,
  CREDIT_PACKS,
  PAID_PLAN_IDS,
  isPlanId,
  isCreditPackId,
  type PaidPlanId,
} from './plans';
import { platformAdminEmails } from './platform-admin';

type Row = Record<string, unknown>;
type AdminEnv = Record<string, string | undefined>;

export interface AdminBillingRow {
  workspace_id: string;
  plan: string;
  status: string;
  stripe_livemode: number | boolean | string | null;
  current_period_end?: string | null;
  updated_at?: string;
}

export interface AdminCreditPurchaseRow {
  session_id: string;
  workspace_id: string;
  pack_id: string;
  credits: number | string;
  stripe_livemode: number | boolean | string | null;
  created_at: string;
  amount_paid_cents: number | string | null;
  refunded_amount: number | string | null;
  revoked_credits: number | string | null;
}

export interface AdminDisputeRow {
  dispute_id: string;
  session_id: string;
  amount: number | string;
  held: number | boolean | string;
  closed: number | boolean | string;
  updated_at?: string;
}

export interface AdminRecentPurchase {
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  packId: string;
  packName: string;
  credits: number;
  amountCents: number;
  refundedCents: number;
  revokedCredits: number;
  createdAt: string;
  mode: 'live' | 'test';
}

export interface AdminRevenueSummary {
  stripeMode: 'live' | 'test' | 'unconfigured';
  mrrCents: number;
  arrCents: number;
  payingWorkspaces: number;
  /** Active monthly subscription revenue plus net one-time credit pack sales. */
  mrrPlusNetCreditSalesCents: number;
  planBreakdown: Array<{
    plan: PaidPlanId;
    name: string;
    priceMonthlyUsd: number;
    workspaces: number;
    mrrCents: number;
  }>;
  subscriptionStatus: Array<{ status: string; count: number }>;
  creditSales: {
    purchases: number;
    grossCents: number;
    refundedCents: number;
    netCents: number;
    refundedPurchases: number;
    creditsSold: number;
    revokedCredits: number;
    openDisputes: number;
    openDisputeAmountCents: number;
  };
  recentPurchases: AdminRecentPurchase[];
}

export interface AdminFoundingClaim {
  slot: number;
  appId: string;
  appName: string;
  userId: string;
  workspaceId: string;
  workspaceName: string;
  status: 'building' | 'ready';
  claimedAt: string;
  completedAt: string | null;
}

export interface AdminOverview {
  generatedAt: string;
  adminEmail: string;
  revenue: AdminRevenueSummary;
  users: {
    total: number;
    verified: number;
    unverified: number;
    new7d: number;
    new30d: number;
    recent: Array<{
      id: string;
      email: string;
      name: string | null;
      createdAt: string;
      verified: boolean;
      workspaceName: string;
    }>;
  };
  workspaces: {
    total: number;
    paid: number;
    noPaidPlan: number;
    memberships: number;
    activeSessions: number;
  };
  projects: {
    total: number;
    active: number;
    deleted: number;
    byStatus: Array<{ status: string; count: number }>;
    recent: Array<{
      id: string;
      name: string;
      status: string;
      workspaceId: string;
      workspaceName: string;
      updatedAt: string;
      deleted: boolean;
    }>;
  };
  deployments: {
    total: number;
    last30d: number;
    verified: number;
    byStatus: Array<{ status: string; count: number }>;
    recent: Array<{
      id: string;
      environment: string;
      status: string;
      provider: string;
      url: string | null;
      timestamp: string;
      projectId: string;
      projectName: string;
      workspaceId: string;
      workspaceName: string;
    }>;
  };
  releases: { total: number; active: number };
  domains: {
    total: number;
    active: number;
    byStatus: Array<{ status: string; count: number }>;
  };
  founding: {
    limit: number;
    claimed: number;
    remaining: number;
    building: number;
    ready: number;
    claims: AdminFoundingClaim[];
  };
  audit: Array<{
    id: string;
    action: string;
    detail: string;
    createdAt: string;
    workspaceName: string;
    userEmail: string;
  }>;
  config: {
    stripeMode: 'live' | 'test' | 'unconfigured';
    billingConfigured: boolean;
    creditPacksConfigured: boolean;
    webhookConfigured: boolean;
    missingStripeConfig: string[];
    cloudflarePlatformConfigured: boolean;
    cloudflareAccountConfigured: boolean;
    platformWorkerName: string;
    composioConfigured: boolean;
    composioCloudflareAuthConfigured: boolean;
    ollamaConfigured: boolean;
    databaseConfigured: boolean;
    emailConfigured: boolean;
    appUrlConfigured: boolean;
    adminEmails: string[];
  };
}

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function toLivemode(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return toFlag(value);
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function dateMs(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

function countBy(items: Iterable<string>): Array<{ status: string; count: number }> {
  const counts = new Map<string, number>();
  for (const key of items) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));
}

/**
 * Pure revenue summary used by the admin dashboard and its tests. Only rows
 * from the Stripe mode that matches the configured key count, so a live site
 * never adds test-mode purchases or subscriptions to revenue.
 */
export function summarizeRevenue(input: {
  billingRows: AdminBillingRow[];
  purchases: AdminCreditPurchaseRow[];
  disputes: AdminDisputeRow[];
  config: Pick<BillingConfig, 'secretKey'>;
  workspaceNames?: Map<string, string>;
  recentLimit?: number;
}): AdminRevenueSummary {
  const secretKey = input.config.secretKey;
  const stripeMode: AdminRevenueSummary['stripeMode'] = !secretKey
    ? 'unconfigured'
    : isTestStripeKey(secretKey)
      ? 'test'
      : 'live';
  const targetLivemode = secretKey ? !isTestStripeKey(secretKey) : null;
  const workspaceNames = input.workspaceNames ?? new Map<string, string>();

  const planStats = new Map<PaidPlanId, { workspaces: number; mrrCents: number }>(
    PAID_PLAN_IDS.map((plan) => [plan, { workspaces: 0, mrrCents: 0 }])
  );
  const statusCounts = new Map<string, number>();
  let payingWorkspaces = 0;
  let mrrCents = 0;

  for (const row of input.billingRows) {
    const livemode = toLivemode(row.stripe_livemode);
    if (!billingRecordMatchesKey(livemode, secretKey)) continue;
    const storedPlan = isPlanId(row.plan) ? row.plan : 'free';
    const effective = effectivePlanForStored(storedPlan, row.status, livemode, secretKey);
    if (effective === 'free') continue;
    const plan = effective as PaidPlanId;
    const stat = planStats.get(plan);
    if (!stat) continue;
    stat.workspaces += 1;
    stat.mrrCents += PLANS[plan].priceMonthlyUsd * 100;
    payingWorkspaces += 1;
    mrrCents += PLANS[plan].priceMonthlyUsd * 100;
    const status = String(row.status || 'inactive').toLowerCase();
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
  }

  const planBreakdown = PAID_PLAN_IDS.map((plan) => {
    const stat = planStats.get(plan) ?? { workspaces: 0, mrrCents: 0 };
    return {
      plan,
      name: PLANS[plan].name,
      priceMonthlyUsd: PLANS[plan].priceMonthlyUsd,
      workspaces: stat.workspaces,
      mrrCents: stat.mrrCents,
    };
  });

  const modePurchases = input.purchases.filter(
    (purchase) => targetLivemode !== null && toLivemode(purchase.stripe_livemode) === targetLivemode
  );
  const purchaseById = new Map<string, AdminCreditPurchaseRow>();
  for (const purchase of input.purchases) purchaseById.set(purchase.session_id, purchase);

  let grossCents = 0;
  let refundedCents = 0;
  let refundedPurchases = 0;
  let creditsSold = 0;
  let revokedCredits = 0;

  const recentPurchases = modePurchases
    .map((purchase): AdminRecentPurchase => {
      const storedAmount = purchase.amount_paid_cents;
      const amountCents =
        storedAmount !== null && storedAmount !== undefined
          ? Math.max(0, Math.round(toNumber(storedAmount)))
          : isCreditPackId(purchase.pack_id)
            ? CREDIT_PACKS[purchase.pack_id].priceUsd * 100
            : 0;
      const refunded = Math.min(
        amountCents,
        Math.max(0, Math.round(toNumber(purchase.refunded_amount)))
      );
      const credits = Math.max(0, Math.round(toNumber(purchase.credits)));
      const revoked = Math.max(0, Math.round(toNumber(purchase.revoked_credits)));
      grossCents += amountCents;
      refundedCents += refunded;
      if (refunded > 0) refundedPurchases += 1;
      creditsSold += credits;
      revokedCredits += revoked;
      return {
        sessionId: purchase.session_id,
        workspaceId: purchase.workspace_id,
        workspaceName:
          workspaceNames.get(purchase.workspace_id) ??
          `Workspace ${purchase.workspace_id}`,
        packId: purchase.pack_id,
        packName: isCreditPackId(purchase.pack_id)
          ? CREDIT_PACKS[purchase.pack_id].name
          : purchase.pack_id,
        credits,
        amountCents,
        refundedCents: refunded,
        revokedCredits: revoked,
        createdAt: purchase.created_at,
        mode: toFlag(purchase.stripe_livemode) ? 'live' : 'test',
      };
    })
    .sort((a, b) => {
      const diff = dateMs(b.createdAt) - dateMs(a.createdAt);
      return Number.isFinite(diff) && diff !== 0 ? diff : b.createdAt.localeCompare(a.createdAt);
    });

  let openDisputes = 0;
  let openDisputeAmountCents = 0;
  for (const dispute of input.disputes) {
    const purchase = purchaseById.get(dispute.session_id);
    if (!purchase) continue;
    if (modePurchases.every((entry) => entry.session_id !== purchase.session_id)) continue;
    const open = toFlag(dispute.held) && !toFlag(dispute.closed);
    if (!open) continue;
    openDisputes += 1;
    openDisputeAmountCents += Math.max(0, Math.round(toNumber(dispute.amount)));
  }

  const netCents = Math.max(0, grossCents - refundedCents);
  return {
    stripeMode,
    mrrCents,
    arrCents: mrrCents * 12,
    payingWorkspaces,
    mrrPlusNetCreditSalesCents: mrrCents + netCents,
    planBreakdown,
    subscriptionStatus: [...statusCounts.entries()]
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count),
    creditSales: {
      purchases: modePurchases.length,
      grossCents,
      refundedCents,
      netCents,
      refundedPurchases,
      creditsSold,
      revokedCredits,
      openDisputes,
      openDisputeAmountCents,
    },
    recentPurchases: recentPurchases.slice(0, input.recentLimit ?? 15),
  };
}

interface AdminUserRow {
  id: string;
  email: string;
  name: string | null;
  created_at: string;
  email_verified_at: string | null;
  active_workspace_id: string | null;
}

interface AdminWorkspaceRow {
  id: string;
  name: string;
  created_at: string;
}

interface AdminMembershipRow {
  workspace_id: string;
  user_id: string;
  role: string;
}

interface AdminProjectRow {
  id: string;
  name: string;
  status: string;
  workspace_id: string;
  updated_at: string;
  deleted_at: string | null;
  data: unknown;
}

interface AdminReleaseRow {
  id: string;
  workspace_id: string;
  project_id: string;
  status: string;
  is_active: number | boolean | string | null;
  created_at: string;
}

interface AdminDomainRow {
  id: string;
  workspace_id: string;
  project_id: string;
  hostname: string;
  status: string;
  created_at: string;
}

interface AdminAuditRow {
  id: string | number;
  workspace_id: string;
  user_id: string;
  action: string;
  detail: string;
  created_at: string;
}

interface AdminFoundingClaimRow {
  slot: number | string;
  app_id: string;
  user_id: string;
  workspace_id: string;
  status: string;
  claimed_at: string;
  completed_at: string | null;
}

interface AdminDeploymentRecord {
  id: string;
  environment: string;
  status: string;
  provider: string;
  url?: string | null;
  timestamp: string;
  verifiedAt?: string;
}

function parseProjectData(raw: unknown): Row | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseDeployments(raw: unknown): AdminDeploymentRecord[] {
  const data = parseProjectData(raw);
  const deployments = data?.deployments;
  if (!Array.isArray(deployments)) return [];
  return deployments.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    if (typeof entry.id !== 'string' || typeof entry.timestamp !== 'string') return [];
    return [
      {
        id: entry.id,
        environment: cleanString(entry.environment) || 'preview',
        status: cleanString(entry.status) || 'unknown',
        provider: cleanString(entry.provider) || 'Cloudflare Workers',
        url: typeof entry.url === 'string' ? entry.url : null,
        timestamp: entry.timestamp,
        verifiedAt: typeof entry.verifiedAt === 'string' ? entry.verifiedAt : undefined,
      },
    ];
  });
}

function countRecent<T>(entries: T[], limit: number): T[] {
  return entries.slice(0, limit);
}

/** Builds the full admin dashboard payload from the live database. */
export async function buildAdminOverview(adminEmail: string): Promise<AdminOverview> {
  const { config, env } = await loadBillingConfig();
  const [
    users,
    workspaces,
    memberships,
    projects,
    billingRows,
    purchases,
    disputes,
    releases,
    domains,
    auditRows,
    sessionRows,
    foundingClaimRows,
  ] = await Promise.all([
      all<AdminUserRow>(
        'SELECT id, email, name, created_at, email_verified_at, active_workspace_id FROM users ORDER BY created_at DESC'
      ),
      all<AdminWorkspaceRow>('SELECT id, name, created_at FROM workspaces ORDER BY created_at DESC'),
      all<AdminMembershipRow>('SELECT workspace_id, user_id, role FROM memberships'),
      all<AdminProjectRow>(
        'SELECT id, name, status, workspace_id, updated_at, deleted_at, data FROM projects'
      ),
      all<AdminBillingRow>(
        `SELECT workspace_id, plan, status, stripe_livemode, current_period_end, updated_at
         FROM workspace_billing`
      ),
      all<AdminCreditPurchaseRow>(
        `SELECT session_id, workspace_id, pack_id, credits, stripe_livemode, created_at,
                amount_paid_cents, refunded_amount, revoked_credits
         FROM credit_purchases`
      ),
      all<AdminDisputeRow>(
        `SELECT dispute_id, session_id, amount, held, closed, updated_at
         FROM credit_pack_disputes`
      ),
      all<AdminReleaseRow>(
        'SELECT id, workspace_id, project_id, status, is_active, created_at FROM project_releases'
      ),
      all<AdminDomainRow>(
        'SELECT id, workspace_id, project_id, hostname, status, created_at FROM project_domains'
      ),
      all<AdminAuditRow>(
        `SELECT id, workspace_id, user_id, action, detail, created_at
         FROM audit_log ORDER BY id DESC LIMIT 25`
      ),
      all<{ count: string | number }>('SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?', [
        Date.now(),
      ]),
      all<AdminFoundingClaimRow>(
        `SELECT slot, app_id, user_id, workspace_id, status, claimed_at, completed_at
         FROM founding_claims ORDER BY slot ASC`
      ),
    ]);

  const workspaceNames = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  const userMap = new Map(users.map((user) => [user.id, user]));
  const firstWorkspaceByUser = new Map<string, string>();
  const memberWorkspaceIds = new Map<string, Set<string>>();
  for (const membership of memberships) {
    if (!firstWorkspaceByUser.has(membership.user_id)) {
      firstWorkspaceByUser.set(
        membership.user_id,
        workspaceNames.get(membership.workspace_id) ?? 'Workspace'
      );
    }
    const ids = memberWorkspaceIds.get(membership.user_id) ?? new Set<string>();
    ids.add(membership.workspace_id);
    memberWorkspaceIds.set(membership.user_id, ids);
  }
  const displayWorkspaceByUser = new Map<string, string>();
  for (const user of users) {
    const activeId = user.active_workspace_id;
    const activeName =
      activeId && memberWorkspaceIds.get(user.id)?.has(activeId)
        ? workspaceNames.get(activeId)
        : undefined;
    displayWorkspaceByUser.set(
      user.id,
      activeName ?? firstWorkspaceByUser.get(user.id) ?? 'Workspace'
    );
  }

  const revenue = summarizeRevenue({
    billingRows,
    purchases,
    disputes,
    config,
    workspaceNames,
  });

  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const cutoff7 = now - 7 * day;
  const cutoff30 = now - 30 * day;
  const usersNew7 = users.filter((user) => dateMs(user.created_at) >= cutoff7).length;
  const usersNew30 = users.filter((user) => dateMs(user.created_at) >= cutoff30).length;
  const verifiedUsers = users.filter((user) => Boolean(user.email_verified_at)).length;

  const userSummary: AdminOverview['users'] = {
    total: users.length,
    verified: verifiedUsers,
    unverified: users.length - verifiedUsers,
    new7d: usersNew7,
    new30d: usersNew30,
    recent: countRecent(
      users.map((user) => ({
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.created_at,
        verified: Boolean(user.email_verified_at),
        workspaceName: displayWorkspaceByUser.get(user.id) ?? 'Workspace',
      })),
      12
    ),
  };

  const activeProjects = projects.filter((project) => !project.deleted_at);
  const deletedProjects = projects.filter((project) => Boolean(project.deleted_at));
  const projectSummary: AdminOverview['projects'] = {
    total: projects.length,
    active: activeProjects.length,
    deleted: deletedProjects.length,
    byStatus: countBy(activeProjects.map((project) => project.status || 'unknown')),
    recent: countRecent(
      [...projects]
        .sort((a, b) => {
          const diff = dateMs(b.updated_at) - dateMs(a.updated_at);
          return Number.isFinite(diff) && diff !== 0 ? diff : b.updated_at.localeCompare(a.updated_at);
        })
        .map((project) => ({
          id: project.id,
          name: project.name,
          status: project.status || 'unknown',
          workspaceId: project.workspace_id,
          workspaceName: workspaceNames.get(project.workspace_id) ?? 'Workspace',
          updatedAt: project.updated_at,
          deleted: Boolean(project.deleted_at),
        })),
      12
    ),
  };

  const deploymentEntries: AdminOverview['deployments']['recent'] = [];
  const deploymentStatuses: string[] = [];
  let verifiedDeployments = 0;
  let deploymentsLast30 = 0;
  for (const project of activeProjects) {
    const entries = parseDeployments(project.data);
    for (const entry of entries) {
      deploymentStatuses.push(entry.status);
      if (entry.status === 'deployed' || entry.verifiedAt) verifiedDeployments += 1;
      if (dateMs(entry.timestamp) >= cutoff30) deploymentsLast30 += 1;
      deploymentEntries.push({
        id: entry.id,
        environment: entry.environment,
        status: entry.status,
        provider: entry.provider,
        url: entry.url ?? null,
        timestamp: entry.timestamp,
        projectId: project.id,
        projectName: project.name,
        workspaceId: project.workspace_id,
        workspaceName: workspaceNames.get(project.workspace_id) ?? 'Workspace',
      });
    }
  }
  deploymentEntries.sort((a, b) => {
    const diff = dateMs(b.timestamp) - dateMs(a.timestamp);
    return Number.isFinite(diff) && diff !== 0 ? diff : b.timestamp.localeCompare(a.timestamp);
  });

  const deploymentSummary: AdminOverview['deployments'] = {
    total: deploymentStatuses.length,
    last30d: deploymentsLast30,
    verified: verifiedDeployments,
    byStatus: countBy(deploymentStatuses),
    recent: countRecent(deploymentEntries, 12),
  };

  const releaseSummary: AdminOverview['releases'] = {
    total: releases.length,
    active: releases.filter((release) => toFlag(release.is_active)).length,
  };

  const activeDomains = domains.filter(
    (domain) => domain.status.toLowerCase() === 'active'
  ).length;
  const domainSummary: AdminOverview['domains'] = {
    total: domains.length,
    active: activeDomains,
    byStatus: countBy(domains.map((domain) => domain.status || 'unknown')),
  };

  const foundingClaims: AdminFoundingClaim[] = foundingClaimRows
    .map((row) => {
      const appId = String(row.app_id);
      const workspaceId = String(row.workspace_id);
      return {
        slot: toNumber(row.slot),
        appId,
        appName: foundingAppById(appId)?.name ?? appId,
        userId: String(row.user_id),
        workspaceId,
        workspaceName: workspaceNames.get(workspaceId) ?? 'Workspace',
        status: row.status === 'ready' ? ('ready' as const) : ('building' as const),
        claimedAt: row.claimed_at,
        completedAt: row.completed_at ?? null,
      };
    })
    .sort((a, b) => a.slot - b.slot);
  const foundingBuilding = foundingClaims.filter(
    (claim) => claim.status === 'building'
  ).length;
  const foundingSummary: AdminOverview['founding'] = {
    limit: FOUNDING_APP_LIMIT,
    claimed: foundingClaims.length,
    remaining: Math.max(0, FOUNDING_APP_LIMIT - foundingClaims.length),
    building: foundingBuilding,
    ready: foundingClaims.length - foundingBuilding,
    claims: foundingClaims,
  };

  const audit: AdminOverview['audit'] = auditRows.map((row) => ({
    id: String(row.id),
    action: row.action,
    detail: row.detail,
    createdAt: row.created_at,
    workspaceName: workspaceNames.get(row.workspace_id) ?? 'Workspace',
    userEmail: userMap.get(row.user_id)?.email ?? 'Unknown account',
  }));

  const cloudflare = resolveCloudflareCredentials(env as AdminEnv);
  const ollamaKey = (env.OLLAMA_API_KEY || '').trim();
  const stripeMode: AdminOverview['config']['stripeMode'] = !config.secretKey
    ? 'unconfigured'
    : isTestStripeKey(config.secretKey)
      ? 'test'
      : 'live';
  const configSummary: AdminOverview['config'] = {
    stripeMode,
    billingConfigured: billingIsConfigured(config),
    creditPacksConfigured: creditPacksConfigured(config),
    webhookConfigured: Boolean(config.webhookSecret),
    missingStripeConfig: config.missing,
    cloudflarePlatformConfigured: cloudflare.configured,
    cloudflareAccountConfigured: Boolean(cloudflare.accountId),
    platformWorkerName: CLOUDFLARE_WORKER_NAME,
    composioConfigured: Boolean(resolveComposioApiKey(env)),
    composioCloudflareAuthConfigured: Boolean(
      resolveComposioAuthConfig('cloudflare', env)
    ),
    ollamaConfigured: Boolean(
      ollamaKey && ollamaKey !== 'MY_OLLAMA_API_KEY'
    ),
    databaseConfigured: Boolean(env.DATABASE_URL || process.env.DATABASE_URL),
    emailConfigured: Boolean((env.RESEND_API_KEY || '').trim()),
    appUrlConfigured: Boolean((env.APP_URL || '').trim()),
    adminEmails: [...platformAdminEmails(env)],
  };

  return {
    generatedAt: new Date().toISOString(),
    adminEmail,
    revenue,
    users: userSummary,
    workspaces: {
      total: workspaces.length,
      paid: revenue.payingWorkspaces,
      noPaidPlan: Math.max(0, workspaces.length - revenue.payingWorkspaces),
      memberships: memberships.length,
      activeSessions: toNumber(sessionRows[0]?.count),
    },
    projects: projectSummary,
    deployments: deploymentSummary,
    releases: releaseSummary,
    domains: domainSummary,
    founding: foundingSummary,
    audit,
    config: configSummary,
  };
}
