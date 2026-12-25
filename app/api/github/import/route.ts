import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  canWrite,
  readSessionCookie,
  resolveSession,
} from '@/lib/forgepilot/auth';
import { INITIAL_AGENTS } from '@/lib/forgepilot/config';
import {
  createBuildProject,
  containsHardcodedSecret,
} from '@/lib/forgepilot/engine';
import {
  fetchGithubRepoForImport,
  parseGithubRepoInput,
} from '@/lib/forgepilot/github-api';
import {
  getGithubConnectionForUser,
  githubFailureResponse,
  loadGithubServerContext,
  noStoreJson,
} from '@/lib/forgepilot/github-server';
import { saveGithubRepoLink } from '@/lib/forgepilot/github-store';
import {
  inferOwnerForPath,
  languageForPath,
} from '@/lib/forgepilot/model-generation';
import {
  readPlatformState,
  recordAudit,
  writePlatformState,
} from '@/lib/forgepilot/store';
import type { BuildLogEntry, GeneratedProjectFile } from '@/lib/forgepilot/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to import a repository.', code: 'unauthenticated' },
      { status: 401 }
    );
  }
  if (!canWrite(user.role)) {
    return NextResponse.json(
      { error: 'Read-only accounts cannot import repositories.', code: 'forbidden' },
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
  const repository = (payload as Record<string, unknown>).repository;
  if (typeof repository !== 'string') {
    return NextResponse.json(
      { error: 'A repository value is required.', code: 'invalid_input' },
      { status: 400 }
    );
  }

  try {
    const { owner, name } = parseGithubRepoInput(repository);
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
        { error: 'Connect GitHub before importing a repository.', code: 'github_not_connected' },
        { status: 409 }
      );
    }

    const imported = await fetchGithubRepoForImport(connection.accessToken, owner, name);
    const state = await readPlatformState(user.workspaceId);
    const now = new Date().toISOString();
    const id = `proj-import-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const repo = imported.repo;
    const branch = imported.branch;
    const commitLabel = imported.commitSha.slice(0, 7);
    const prompt = `Imported from GitHub repository ${repo.fullName} (${branch}). Keep the existing architecture and improve this project.`;

    const files: GeneratedProjectFile[] = imported.files.map((file, index) => {
      const ownerAgentId = inferOwnerForPath(file.path);
      return {
        path: file.path,
        language: languageForPath(file.path),
        ownerAgentId,
        content: file.content,
        sizeBytes: file.sizeBytes,
        version: 1,
        lastModifiedAt: now,
        secretScanClean: !containsHardcodedSecret(file.content),
        gitMode: file.mode,
        patches: [
          {
            id: `patch-import-${index + 1}`,
            agentId: ownerAgentId,
            timestamp: now,
            operation: 'create',
            summary: `Imported from ${repo.fullName}.`,
            conflictDetected: false,
          },
        ],
      };
    });

    const project = createBuildProject({
      id,
      name: repo.name.slice(0, 120),
      prompt,
      projectType: 'fullstack-web-app',
      profile: 'quick',
      concurrencyLimit: state.concurrencyLimit,
      agentsCatalog: state.agents.length > 0 ? state.agents : INITIAL_AGENTS,
      generatedFiles: files,
    });

    const logs: BuildLogEntry[] = [
      {
        id: `log-import-${id}-1`,
        timestamp: now,
        level: 'info',
        agentId: 'product-planner',
        message: `Imported GitHub repository ${repo.fullName} (${branch} at ${commitLabel}).`,
      },
      {
        id: `log-import-${id}-2`,
        timestamp: now,
        level: 'success',
        agentId: 'software-architect',
        message: `Loaded ${files.length} text file(s). Skipped ${imported.skippedCount} path(s) such as binaries, secrets, lockfiles, generated folders or files over the import limit.`,
      },
      ...imported.warnings.map(
        (warning, index): BuildLogEntry => ({
          id: `log-import-${id}-warn-${index}`,
          timestamp: now,
          level: 'warn',
          agentId: 'devops-agent',
          message: warning,
        })
      ),
      {
        id: `log-import-${id}-3`,
        timestamp: now,
        level: 'info',
        agentId: 'review-repair-agent',
        message:
          'Open the Workspace and describe an improvement. ForgePilot patches only the files the model changes. Push or open a pull request from Integrations when ready.',
      },
    ];

    const agentsById = new Map(state.agents.map((agent) => [agent.id, agent]));
    const modelFor = (agentId: string) =>
      agentsById.get(agentId as (typeof state.agents)[number]['id'])?.assignedModel ??
      'auto';
    const importedTaskIds = [
      `task-import-${id}-1`,
      `task-import-${id}-2`,
    ];
    project.tasks = [
      {
        id: importedTaskIds[0],
        title: 'Load repository files from GitHub',
        description: `Imported ${files.length} text file(s) from ${repo.fullName} at ${branch} (${commitLabel}).`,
        agentId: 'software-architect',
        dependencies: [],
        wave: 1,
        priority: 'critical',
        status: 'completed',
        assignedModel: modelFor('software-architect'),
        startedAt: now,
        completedAt: now,
        durationMs: 0,
        retryCount: 0,
        targetFiles: files.slice(0, 8).map((file) => file.path),
        outputSummary: `${files.length} text file(s) ready to improve in the workspace.`,
        acceptancePassed: true,
        providerSource: 'deterministic-engine',
      },
      {
        id: importedTaskIds[1],
        title: 'Run local repository checks',
        description:
          'Static checks ran on the imported files. Sandbox checks run separately when configured.',
        agentId: 'testing-agent',
        dependencies: [importedTaskIds[0]],
        wave: 2,
        priority: 'high',
        status: 'completed',
        assignedModel: modelFor('testing-agent'),
        startedAt: now,
        completedAt: now,
        durationMs: 0,
        retryCount: 0,
        targetFiles: files.slice(0, 8).map((file) => file.path),
        outputSummary: `${project.checks.filter((check) => check.status !== 'not-run').length} static check(s) ran on the imported files.`,
        acceptancePassed: true,
        providerSource: 'deterministic-engine',
      },
    ];
    project.selectedAgents = ['software-architect', 'testing-agent'];
    project.elapsedSeconds = 0;
    project.logs = logs;
    project.repairs = [];
    project.generationNote = `Imported ${files.length} text file(s) from ${repo.fullName} at ${branch} (${commitLabel}).`;
    project.preservePackageManifest = true;
    const importWarnings = [
      ...(imported.skippedCount > 0
        ? [
            `Imported ${files.length} text file(s) and skipped ${imported.skippedCount} path(s) (binaries, secrets, lockfiles, generated folders, symlinks, submodules or files over the import limit). Skipped files stay on GitHub unchanged.`,
          ]
        : []),
      ...imported.warnings,
    ];
    if (importWarnings.length > 0) project.importWarnings = importWarnings;
    project.importedFromGithub = {
      owner: repo.owner,
      name: repo.name,
      defaultBranch: branch,
      htmlUrl: repo.htmlUrl,
      commitSha: imported.commitSha,
      importedAt: now,
    };

    await writePlatformState(user.workspaceId, {
      agents: state.agents,
      projects: [project, ...state.projects.filter((entry) => entry.id !== id)],
      concurrencyLimit: state.concurrencyLimit,
      retentionDays: state.retentionDays,
    });

    const link = await saveGithubRepoLink({
      workspaceId: user.workspaceId,
      projectId: id,
      repoId: repo.id,
      owner: repo.owner,
      name: repo.name,
      defaultBranch: branch,
      htmlUrl: repo.htmlUrl,
      privateRepo: repo.privateRepo,
      linkedBy: user.id,
    });

    await recordAudit(
      user.workspaceId,
      user.id,
      'github.repo.imported',
      `Imported ${repo.fullName} (${branch} at ${commitLabel}) as ${id} with ${files.length} files`
    );

    return noStoreJson(
      {
        project,
        link,
        summary: {
          importedFiles: files.length,
          skippedCount: imported.skippedCount,
          skippedPaths: imported.skipped,
          warnings: imported.warnings,
          branch,
          commitSha: imported.commitSha,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    return githubFailureResponse(error);
  }
}
