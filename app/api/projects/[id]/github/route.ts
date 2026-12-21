import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
} from '@/lib/forgepilot/auth';
import {
  fetchGithubRepo,
  parseGithubRepoInput,
} from '@/lib/forgepilot/github-api';
import {
  getGithubConnectionForUser,
  githubFailureResponse,
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import {
  deleteGithubRepoLink,
  getGithubRepoLink,
  saveGithubRepoLink,
} from '@/lib/forgepilot/github-store';
import {
  getProjectById,
  readPlatformState,
  recordAudit,
  writePlatformState,
} from '@/lib/forgepilot/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view the linked repository.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  const { id } = await context.params;
  try {
    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return NextResponse.json(
        { error: 'That build was not found in this workspace.', code: 'project_not_found' },
        { status: 404 }
      );
    }
    const link = await getGithubRepoLink(user.workspaceId, id);
    return noStoreJson({ link: link ?? null });
  } catch (error) {
    return githubFailureResponse(error);
  }
}

export async function POST(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to link a repository.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot link repositories.', code: 'forbidden' },
      { status: 403 }
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.', code: 'invalid_json' },
      { status: 400 }
    );
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return NextResponse.json(
      { error: 'A repository value is required.', code: 'invalid_input' },
      { status: 400 }
    );
  }
  const record = payload as Record<string, unknown>;
  const repository = typeof record.repository === 'string' ? record.repository : '';

  try {
    const { owner, name } = parseGithubRepoInput(repository);
    const { id } = await context.params;
    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return NextResponse.json(
        { error: 'That build was not found in this workspace.', code: 'project_not_found' },
        { status: 404 }
      );
    }
    const { config } = await loadGithubServerContext();
    if (!config) {
      return NextResponse.json(
        {
          error:
            'GitHub OAuth is not configured on the server. Set the GitHub OAuth client id and secret as Worker secrets.',
          code: 'github_not_configured',
        },
        { status: 503 }
      );
    }
    const connection = await getGithubConnectionForUser(
      user.workspaceId,
      user.id,
      config
    );
    if (!connection) {
      return NextResponse.json(
        { error: 'Connect GitHub before linking a repository.', code: 'github_not_connected' },
        { status: 409 }
      );
    }
    const info = await fetchGithubRepo(connection.accessToken, owner, name);
    if (info.archived) {
      return NextResponse.json(
        {
          error: 'This repository is archived. Unarchive it before linking.',
          code: 'github_repo_archived',
        },
        { status: 409 }
      );
    }
    if (!info.canPush) {
      return NextResponse.json(
        {
          error: 'Your GitHub account has read-only access to this repository.',
          code: 'github_repo_read_only',
        },
        { status: 403 }
      );
    }
    const link = await saveGithubRepoLink({
      workspaceId: user.workspaceId,
      projectId: id,
      repoId: info.id,
      owner: info.owner,
      name: info.name,
      defaultBranch: info.defaultBranch,
      htmlUrl: info.htmlUrl,
      privateRepo: info.privateRepo,
      linkedBy: user.id,
    });

    // A project that came from another repository must stop saying it was
    // imported from that repository. Its files still came from an existing
    // repo, so keep the manifest exemption even after the import origin clears.
    const importedRepo = project.importedFromGithub;
    const sameRepo = Boolean(
      importedRepo &&
        importedRepo.owner.toLowerCase() === info.owner.toLowerCase() &&
        importedRepo.name.toLowerCase() === info.name.toLowerCase()
    );
    if (importedRepo && !sameRepo) {
      const state = await readPlatformState(user.workspaceId);
      const updatedProject = {
        ...project,
        preservePackageManifest: true,
        updatedAt: new Date().toISOString(),
      };
      delete updatedProject.importedFromGithub;
      await writePlatformState(user.workspaceId, {
        agents: state.agents,
        projects: state.projects.map((entry) =>
          entry.id === id ? updatedProject : entry
        ),
        concurrencyLimit: state.concurrencyLimit,
        retentionDays: state.retentionDays,
      });
    }

    await recordAudit(
      user.workspaceId,
      user.id,
      'github.repo.linked',
      `Linked ${info.fullName} to ${id}`
    );
    return noStoreJson({ link });
  } catch (error) {
    return githubFailureResponse(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to unlink a repository.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot unlink repositories.', code: 'forbidden' },
      { status: 403 }
    );
  }
  try {
    const { id } = await context.params;
    const existing = await getGithubRepoLink(user.workspaceId, id);
    await deleteGithubRepoLink(user.workspaceId, id);
    if (existing) {
      await recordAudit(
        user.workspaceId,
        user.id,
        'github.repo.unlinked',
        `Unlinked ${existing.owner}/${existing.name} from ${id}`
      );
    }
    return noStoreJson({ ok: true });
  } catch (error) {
    return githubFailureResponse(error);
  }
}
