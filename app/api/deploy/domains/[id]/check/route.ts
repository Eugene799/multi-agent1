import { NextResponse } from 'next/server';
import {
  CustomDomainError,
  customDomainMessage,
  refreshCustomDomain,
} from '@/lib/forgepilot/custom-domain';
import {
  DOMAIN_RESPONSE_HEADERS,
  authorizeDomainRequest,
  domainFailure,
} from '@/lib/forgepilot/custom-domain-http';
import { logError } from '@/lib/forgepilot/logger';
import { getProjectById, recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Reads the Cloudflare state and finishes connecting the address. Name-server
 * addresses attach the Worker once the zone is active. CNAME addresses ensure
 * the validation bypass and Worker routes and wait for the custom hostname
 * and its HTTPS certificate to become active.
 */
export async function POST(request: Request, context: RouteContext) {
  const auth = await authorizeDomainRequest(request, { write: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  try {
    const domain = await refreshCustomDomain({
      workspaceId: auth.user.workspaceId,
      id,
      credentials: auth.credentials,
    });

    let auditRecorded = true;
    try {
      await recordAudit(
        auth.user.workspaceId,
        auth.user.id,
        'deploy.domain_checked',
        `${domain.hostname}: ${domain.status}, HTTPS ${domain.httpsStatus}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('deploy.domain_check_audit_failed', error, {
        workspaceId: auth.user.workspaceId,
        domainId: id,
      });
    }

    const project = await getProjectById(
      domain.projectId,
      auth.user.workspaceId
    );
    return NextResponse.json(
      {
        ok: true,
        domain,
        message: customDomainMessage(domain, project?.name ?? 'this app'),
        ...(domain.lastError ? { warning: domain.lastError } : {}),
        auditRecorded,
      },
      { headers: DOMAIN_RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof CustomDomainError) {
      return domainFailure(error.status, error.message, error.code);
    }
    logError('deploy.domain_check_failed', error, {
      workspaceId: auth.user.workspaceId,
      domainId: id,
    });
    return domainFailure(
      503,
      'Could not check the web address. Retry once the database is reachable.',
      'domain_unavailable'
    );
  }
}
