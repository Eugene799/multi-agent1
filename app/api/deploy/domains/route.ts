import { NextResponse } from 'next/server';
import {
  CUSTOM_DOMAIN_LIMIT,
  CustomDomainError,
  connectCustomDomain,
  listCustomDomains,
  resolveCnameSaasConfig,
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

/** Lists the custom web addresses saved for one of this workspace's apps. */
export async function GET(request: Request) {
  const auth = await authorizeDomainRequest(request, { write: false });
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const projectId = (url.searchParams.get('projectId') ?? '').trim();
  if (!projectId) {
    return domainFailure(
      400,
      'A project id is required to list custom web addresses.',
      'invalid_project'
    );
  }

  try {
    const project = await getProjectById(projectId, auth.user.workspaceId);
    if (!project) {
      return domainFailure(
        404,
        'This workspace has no such build.',
        'project_not_found'
      );
    }
    const domains = await listCustomDomains(auth.user.workspaceId, projectId);
    return NextResponse.json(
      {
        domains,
        limit: CUSTOM_DOMAIN_LIMIT,
        cnameAvailable: Boolean(resolveCnameSaasConfig()),
      },
      { headers: DOMAIN_RESPONSE_HEADERS }
    );
  } catch (error) {
    logError('deploy.domains_list_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
    });
    return domainFailure(
      503,
      'Could not read the custom web addresses. Retry once the database is reachable.',
      'domain_unavailable'
    );
  }
}

/**
 * Connects a web address the user owns to a published app. The default CNAME
 * method keeps the user's DNS: it creates a Cloudflare for SaaS custom hostname
 * and Worker routes on the platform SaaS zone, and returns the CNAME target to
 * add. The name-server method adds the domain's zone to the platform Cloudflare
 * account and waits for the registrar's name servers.
 */
export async function POST(request: Request) {
  const auth = await authorizeDomainRequest(request, { write: true });
  if (!auth.ok) return auth.response;

  let payload: {
    projectId?: unknown;
    hostname?: unknown;
    zone?: unknown;
    connection?: unknown;
  };
  try {
    payload = (await request.json()) as {
      projectId?: unknown;
      hostname?: unknown;
      zone?: unknown;
      connection?: unknown;
    };
  } catch {
    return domainFailure(400, 'Request body must be valid JSON.', 'invalid_json');
  }

  const projectId =
    typeof payload?.projectId === 'string' ? payload.projectId.trim() : '';
  const rawHostname =
    typeof payload?.hostname === 'string' ? payload.hostname.trim() : '';
  const zoneName =
    typeof payload?.zone === 'string' ? payload.zone.trim() : undefined;
  const connection =
    typeof payload?.connection === 'string'
      ? payload.connection.trim()
      : undefined;

  if (!projectId) {
    return domainFailure(
      400,
      'A saved project id is required to connect a web address.',
      'invalid_project'
    );
  }
  if (!rawHostname) {
    return domainFailure(
      400,
      'Enter the web address you own, for example app.example.com.',
      'invalid_hostname'
    );
  }
  if (rawHostname.length > 500) {
    return domainFailure(
      400,
      'That web address is too long. Enter a domain or subdomain, for example app.example.com.',
      'invalid_hostname'
    );
  }

  try {
    const project = await getProjectById(projectId, auth.user.workspaceId);
    if (!project) {
      return domainFailure(
        404,
        'This workspace has no such build.',
        'project_not_found'
      );
    }

    const result = await connectCustomDomain({
      workspaceId: auth.user.workspaceId,
      projectId,
      project,
      rawHostname,
      zoneName,
      connection,
      createdBy: auth.user.id,
      credentials: auth.credentials,
    });

    let auditRecorded = true;
    try {
      await recordAudit(
        auth.user.workspaceId,
        auth.user.id,
        'deploy.domain_connected',
        `${result.domain.hostname} (${result.domain.connectionMode}, ${result.domain.status}, HTTPS ${result.domain.httpsStatus}) connected to ${project.name} via ${result.domain.workerName}`
      );
    } catch (error) {
      auditRecorded = false;
      logError('deploy.domain_connect_audit_failed', error, {
        workspaceId: auth.user.workspaceId,
        projectId,
        hostname: result.domain.hostname,
      });
    }

    return NextResponse.json(
      {
        ok: true,
        domain: result.domain,
        createdZone: result.createdZone,
        message: result.message,
        ...(result.warning ? { warning: result.warning } : {}),
        auditRecorded,
      },
      { status: 201, headers: DOMAIN_RESPONSE_HEADERS }
    );
  } catch (error) {
    if (error instanceof CustomDomainError) {
      return domainFailure(error.status, error.message, error.code);
    }
    logError('deploy.domain_connect_failed', error, {
      workspaceId: auth.user.workspaceId,
      projectId,
    });
    return domainFailure(
      503,
      'Could not connect the web address. Retry once the database is reachable.',
      'domain_unavailable'
    );
  }
}
