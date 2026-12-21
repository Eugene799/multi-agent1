import { NextResponse } from 'next/server';
import {
  CustomDomainError,
  disconnectCustomDomain,
} from '@/lib/forgepilot/custom-domain';
import {
  DOMAIN_RESPONSE_HEADERS,
  authorizeDomainRequest,
  domainFailure,
} from '@/lib/forgepilot/custom-domain-http';
import { logError } from '@/lib/forgepilot/logger';
import { recordAudit } from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

/** Disconnects a custom web address from its app and removes its route. */
export async function DELETE(request: Request, context: RouteContext) {
  const auth = await authorizeDomainRequest(request, { write: true });
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  try {
    const result = await disconnectCustomDomain({
      workspaceId: auth.user.workspaceId,
      id,
      credentials: auth.credentials,
    });

    let auditRecorded = true;
    try {
      await recordAudit(
        auth.user.workspaceId,
        auth.user.id,
        'deploy.domain_disconnected',
        `${result.domain.hostname} disconnected from ${result.domain.workerName}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('deploy.domain_disconnect_audit_failed', error, {
        workspaceId: auth.user.workspaceId,
        domainId: id,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        hostname: result.domain.hostname,
        detached: result.detached,
        message: result.message,
        auditRecorded,
      },
      { headers: DOMAIN_RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof CustomDomainError) {
      return domainFailure(error.status, error.message, error.code);
    }
    logError('deploy.domain_disconnect_failed', error, {
      workspaceId: auth.user.workspaceId,
      domainId: id,
    });
    return domainFailure(
      503,
      'Could not disconnect the web address. Retry once the database is reachable.',
      'domain_unavailable'
    );
  }
}
