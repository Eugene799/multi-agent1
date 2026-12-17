import { createHash } from 'node:crypto';
import type { BuildProject } from './types';
import type { GithubRepoLink } from './github-store';
import { GITHUB_API_BASE, githubApiHeaders } from './github-oauth';

export type GithubFetch = typeof fetch;

const MAX_PUSH_FILES = 300;
const MAX_PUSH_FILE_BYTES = 5 * 1024 * 1024;
const API_TIMEOUT_MS = 20_000;

export class GithubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string = 'github_api_error',
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'GithubApiError';
  }
}

export class GithubOverwriteError extends Error {
  constructor(readonly collisions: string[]) {
    super(
      `The repository already has different files at these paths: ${collisions.join(', ')}. Confirm overwrite to replace them.`
    );
    this.name = 'GithubOverwriteError';
  }
}

export class GithubInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubInputError';
  }
}

export interface GithubRepoInfo {
  id: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  htmlUrl: string;
  privateRepo: boolean;
  archived: boolean;
  canPush: boolean;
}

export interface GithubRepoListResult {
  repos: GithubRepoInfo[];
  page: number;
  hasMore: boolean;
}

export interface GithubPreparedFile {
  path: string;
  content: string;
  blobSha: string;
}

export interface GithubFileBlock {
  path: string;
  reason: string;
}

export interface GithubFilePreparation {
  files: GithubPreparedFile[];
  skipped: string[];
  blocked: GithubFileBlock[];
  warnings: string[];
}

export interface GithubPushOutcome {
  pushed: boolean;
  noChanges: boolean;
  branch: string;
  commitSha?: string;
  commitUrl?: string;
  prUrl?: string;
  prNumber?: number;
  prCreated: boolean;
  filesChanged: string[];
  filesUnchanged: string[];
  deletedFiles: string[];
  collisions: string[];
  warnings: string[];
}

interface RawGithubRepo {
  id?: unknown;
  name?: unknown;
  full_name?: unknown;
  owner?: { login?: unknown } | null;
  default_branch?: unknown;
  html_url?: unknown;
  private?: unknown;
  archived?: unknown;
  permissions?: {
    admin?: unknown;
    maintain?: unknown;
    push?: unknown;
  } | null;
}

interface RawGithubRef {
  ref?: unknown;
  object?: { sha?: unknown } | null;
}

interface RawGithubCommit {
  sha?: unknown;
  html_url?: unknown;
  tree?: { sha?: unknown } | null;
}

interface RawGithubTree {
  sha?: unknown;
  tree?: Array<{
    path?: unknown;
    type?: unknown;
    sha?: unknown;
    mode?: unknown;
  }>;
  truncated?: unknown;
}

interface RawGithubPull {
  number?: unknown;
  html_url?: unknown;
  state?: unknown;
  merged?: unknown;
}

export type GithubPullStatus = 'open' | 'merged' | 'closed';

function longText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function waitLabel(seconds: number | undefined): string {
  const value = Math.max(1, Math.ceil(seconds ?? 60));
  if (value <= 90) return `${value} seconds`;
  return `${Math.ceil(value / 60)} minutes`;
}

function retryAfterSeconds(response: Response): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const numeric = Number(retryAfter);
    if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - Date.now()) / 1000));
  }
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    return Math.max(1, Math.ceil(reset - Date.now() / 1000));
  }
  return 60;
}

async function githubRequest<T>(
  token: string,
  method: string,
  path: string,
  body: unknown,
  fetchImpl: GithubFetch = fetch
): Promise<{ data: T; response: Response }> {
  const url = path.startsWith('https://') ? path : `${GITHUB_API_BASE}${path}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: githubApiHeaders(token, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw new GithubApiError(
      'Could not reach GitHub. Check the connection and try again.',
      502,
      'github_unreachable'
    );
  }

  const text = await response.text().catch(() => '');
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const record =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const detail = typeof record.message === 'string' ? record.message : '';
    const remaining = response.headers.get('x-ratelimit-remaining');
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (remaining === '0' || /rate limit/i.test(detail)));
    const retryAfter = rateLimited ? retryAfterSeconds(response) : undefined;
    if (rateLimited) {
      throw new GithubApiError(
        `GitHub rate limit reached. Try again in ${waitLabel(retryAfter)}.`,
        429,
        'github_rate_limited',
        retryAfter
      );
    }

    if (response.status === 401) {
      throw new GithubApiError(
        'GitHub rejected the connected account. Reconnect GitHub and try again.',
        401,
        'github_reconnect_required'
      );
    }
    if (response.status === 403) {
      throw new GithubApiError(
        detail
          ? `GitHub refused this action: ${detail}`
          : 'GitHub refused this action. Check that your account can write to this repository.',
        403,
        'github_forbidden'
      );
    }
    if (response.status === 404) {
      throw new GithubApiError(
        'The GitHub repository was not found, or your account cannot access it.',
        404,
        'github_not_found'
      );
    }
    if (response.status === 409) {
      throw new GithubApiError(
        detail || 'GitHub reported a conflict. The repository may be empty or busy.',
        409,
        'github_conflict'
      );
    }
    if (response.status === 422) {
      throw new GithubApiError(
        detail
          ? `GitHub rejected the change: ${detail}`
          : 'GitHub rejected the change. The branch may be protected or out of date.',
        422,
        'github_rejected'
      );
    }
    if (response.status >= 500) {
      throw new GithubApiError(
        'GitHub is having a problem right now. Try again soon.',
        502,
        'github_unavailable'
      );
    }
    throw new GithubApiError(
      detail ? `GitHub answered: ${detail}` : `GitHub request failed (HTTP ${response.status}).`,
      response.status,
      'github_api_error'
    );
  }

  return { data: parsed as T, response };
}

function toRepoInfo(
  raw: RawGithubRepo,
  fallbackOwner: string,
  fallbackName: string
): GithubRepoInfo | null {
  const fullName =
    longText(raw.full_name) || `${fallbackOwner}/${longText(raw.name) || fallbackName}`;
  const parts = fullName.split('/');
  const owner = longText(raw.owner?.login) || parts[0] || fallbackOwner;
  const name = longText(raw.name) || parts[1] || fallbackName;
  if (!owner || !name) return null;
  const rawId = raw.id;
  const id =
    typeof rawId === 'number' || typeof rawId === 'string'
      ? String(rawId)
      : `${owner}/${name}`.toLowerCase();
  const permissions = raw.permissions ?? null;
  const canPush = Boolean(
    permissions &&
      (permissions.push === true ||
        permissions.admin === true ||
        permissions.maintain === true)
  );
  return {
    id,
    owner,
    name,
    fullName: `${owner}/${name}`,
    defaultBranch: longText(raw.default_branch) || 'main',
    htmlUrl: longText(raw.html_url) || `https://github.com/${owner}/${name}`,
    privateRepo: raw.private === true,
    archived: raw.archived === true,
    canPush,
  };
}

export async function listGithubRepos(
  token: string,
  options: { page?: number; perPage?: number; fetchImpl?: GithubFetch } = {}
): Promise<GithubRepoListResult> {
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const perPage = Math.min(100, Math.max(1, Math.floor(options.perPage ?? 50)));
  const { data, response } = await githubRequest<RawGithubRepo[]>(
    token,
    'GET',
    `/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=${perPage}&page=${page}`,
    undefined,
    options.fetchImpl
  );
  const raw = Array.isArray(data) ? data : [];
  const repos = raw
    .map((repo) => toRepoInfo(repo, '', ''))
    .filter(
      (repo): repo is GithubRepoInfo =>
        repo !== null && repo.canPush && !repo.archived
    );
  const link = response.headers.get('link') ?? '';
  const hasMore = /rel="next"/.test(link) || (link === '' && raw.length === perPage);
  return { repos, page, hasMore };
}

function cleanRepoPart(value: string): string {
  return value.trim();
}

function validRepoPart(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 100 &&
    value !== '.' &&
    value !== '..' &&
    /^[A-Za-z0-9_.-]+$/.test(value)
  );
}

export function parseGithubRepoInput(input: string): { owner: string; name: string } {
  if (typeof input !== 'string') {
    throw new GithubInputError('Enter a repository as owner/name or a GitHub URL.');
  }
  let value = input.trim();
  if (!value) {
    throw new GithubInputError('Enter a repository as owner/name or a GitHub URL.');
  }
  if (/^https?:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new GithubInputError('Enter a valid GitHub repository URL.');
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      throw new GithubInputError('Only github.com repository URLs are supported.');
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) {
      throw new GithubInputError('Enter a GitHub repository URL such as https://github.com/owner/repository.');
    }
    value = `${parts[0]}/${parts[1]}`;
  } else if (/^github\.com\//i.test(value)) {
    value = value.slice('github.com/'.length);
  }
  value = value.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = value.split('/');
  if (parts.length !== 2) {
    throw new GithubInputError('Enter a repository as owner/name, for example octocat/hello-world.');
  }
  const owner = cleanRepoPart(parts[0]);
  const name = cleanRepoPart(parts[1]);
  if (!validRepoPart(owner) || !validRepoPart(name)) {
    throw new GithubInputError('The repository name or owner has characters GitHub does not allow.');
  }
  return { owner, name };
}

export async function fetchGithubRepo(
  token: string,
  owner: string,
  name: string,
  fetchImpl: GithubFetch = fetch
): Promise<GithubRepoInfo> {
  if (!validRepoPart(owner) || !validRepoPart(name)) {
    throw new GithubInputError('The repository name or owner is not valid.');
  }
  const { data } = await githubRequest<RawGithubRepo>(
    token,
    'GET',
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    undefined,
    fetchImpl
  );
  const info = toRepoInfo(data ?? {}, owner, name);
  if (!info) {
    throw new GithubApiError(
      'GitHub returned an incomplete repository record.',
      502,
      'github_incomplete_repo'
    );
  }
  return info;
}

export function gitBlobSha(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
}

function isSecretEnvFile(path: string): boolean {
  const base = path.split('/').pop() || '';
  if (!/^\.env/i.test(base)) return false;
  return !/^\.env\.(example|sample|template)$/i.test(base);
}

export function isSafeGithubPath(path: string): boolean {
  if (!path || path.length > 400) return false;
  if (path.includes('\\') || path.includes('\0')) return false;
  if (path.startsWith('/') || path.endsWith('/')) return false;
  const segments = path.split('/');
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment === '.git' ||
        segment === 'node_modules' ||
        segment === '.next' ||
        segment === '.open-next' ||
        segment === '.wrangler'
    )
  ) {
    return false;
  }
  return true;
}

export function prepareGithubFiles(project: BuildProject): GithubFilePreparation {
  if (project.files.length > MAX_PUSH_FILES) {
    throw new GithubInputError(
      `This build has ${project.files.length} files. GitHub pushes support at most ${MAX_PUSH_FILES} files at once.`
    );
  }
  const byPath = new Map<string, GithubPreparedFile>();
  const skipped: string[] = [];
  const blocked: GithubFileBlock[] = [];
  const warnings: string[] = [];

  for (const file of project.files) {
    const path = String(file.path ?? '').trim();
    if (!isSafeGithubPath(path)) {
      skipped.push(path || '(missing path)');
      continue;
    }
    if (isSecretEnvFile(path)) {
      skipped.push(path);
      continue;
    }
    if (file.secretScanClean !== true) {
      blocked.push({
        path,
        reason: 'The secret scan did not mark this file as clean.',
      });
      continue;
    }
    const content = typeof file.content === 'string' ? file.content : '';
    if (content.includes('\0')) {
      blocked.push({ path, reason: 'The file contains binary data.' });
      continue;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_PUSH_FILE_BYTES) {
      blocked.push({
        path,
        reason: `The file is larger than ${MAX_PUSH_FILE_BYTES / (1024 * 1024)} MB.`,
      });
      continue;
    }
    if (byPath.has(path)) {
      warnings.push(`Duplicate path ${path}: the last version was used.`);
    }
    byPath.set(path, { path, content, blobSha: gitBlobSha(content) });
  }

  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (files.length === 0 && blocked.length === 0) {
    throw new GithubInputError('This build has no safe files to push.');
  }
  return { files, skipped, blocked, warnings };
}

function encodeRepo(owner: string, name: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function encodeBranchPath(branch: string): string {
  return branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function branchSegment(projectId: string): string {
  const cleaned = projectId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  return cleaned || 'project';
}

export function buildGithubBranchName(projectId: string, checkpointVersion: number): string {
  return `forgepilot/${branchSegment(projectId)}-v${Math.max(0, Math.trunc(checkpointVersion))}`;
}

async function getRef(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  fetchImpl: GithubFetch
): Promise<string | null> {
  try {
    const { data } = await githubRequest<RawGithubRef>(
      token,
      'GET',
      `${encodeRepo(owner, repo)}/git/ref/heads/${encodeBranchPath(branch)}`,
      undefined,
      fetchImpl
    );
    const sha = typeof data?.object?.sha === 'string' ? data.object.sha : '';
    return sha || null;
  } catch (error) {
    if (
      error instanceof GithubApiError &&
      (error.status === 404 || error.status === 409)
    ) {
      return null;
    }
    throw error;
  }
}

async function getCommitTreeSha(
  token: string,
  owner: string,
  repo: string,
  commitSha: string,
  fetchImpl: GithubFetch
): Promise<string> {
  const { data } = await githubRequest<RawGithubCommit>(
    token,
    'GET',
    `${encodeRepo(owner, repo)}/git/commits/${encodeURIComponent(commitSha)}`,
    undefined,
    fetchImpl
  );
  const treeSha = typeof data?.tree?.sha === 'string' ? data.tree.sha : '';
  if (!treeSha) {
    throw new GithubApiError(
      'GitHub returned a commit without a tree.',
      502,
      'github_incomplete_commit'
    );
  }
  return treeSha;
}

interface TreeEntry {
  sha: string;
  mode: string;
}

async function getTreeEntries(
  token: string,
  owner: string,
  repo: string,
  treeSha: string,
  fetchImpl: GithubFetch
): Promise<{ entries: Map<string, TreeEntry>; truncated: boolean }> {
  const { data } = await githubRequest<RawGithubTree>(
    token,
    'GET',
    `${encodeRepo(owner, repo)}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    undefined,
    fetchImpl
  );
  const entries = new Map<string, TreeEntry>();
  for (const entry of Array.isArray(data?.tree) ? data.tree : []) {
    if (entry.type !== 'blob') continue;
    const path = typeof entry.path === 'string' ? entry.path : '';
    const sha = typeof entry.sha === 'string' ? entry.sha : '';
    if (!path || !sha) continue;
    entries.set(path, {
      sha,
      mode: typeof entry.mode === 'string' ? entry.mode : '100644',
    });
  }
  return { entries, truncated: data?.truncated === true };
}

async function findOpenPullRequest(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  fetchImpl: GithubFetch
): Promise<{ number: number; htmlUrl: string } | null> {
  const { data } = await githubRequest<RawGithubPull[]>(
    token,
    'GET',
    `${encodeRepo(owner, repo)}/pulls?state=open&head=${encodeURIComponent(
      `${owner}:${branch}`
    )}&per_page=1`,
    undefined,
    fetchImpl
  );
  const first = Array.isArray(data) ? data[0] : null;
  if (!first) return null;
  const number = Number(first.number);
  const htmlUrl = longText(first.html_url);
  if (!Number.isFinite(number) || !htmlUrl) return null;
  return { number, htmlUrl };
}

export async function fetchGithubPullRequest(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch = fetch
): Promise<GithubPullStatus> {
  if (!Number.isInteger(number) || number <= 0) {
    throw new GithubInputError('The linked pull request number is not valid.');
  }
  let data: RawGithubPull | null;
  try {
    ({ data } = await githubRequest<RawGithubPull>(
      token,
      'GET',
      `${encodeRepo(owner, repo)}/pulls/${number}`,
      undefined,
      fetchImpl
    ));
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      throw new GithubApiError(
        'The linked pull request was not found in this repository.',
        404,
        'github_pull_not_found'
      );
    }
    throw error;
  }
  const rawState = longText(data?.state).toLowerCase();
  if (rawState !== 'open' && rawState !== 'closed') {
    throw new GithubApiError(
      'GitHub returned an incomplete pull request record.',
      502,
      'github_incomplete_pull'
    );
  }
  return data?.merged === true ? 'merged' : rawState;
}

async function createBlob(
  token: string,
  owner: string,
  repo: string,
  content: string,
  fetchImpl: GithubFetch
): Promise<string> {
  const { data } = await githubRequest<{ sha?: unknown }>(
    token,
    'POST',
    `${encodeRepo(owner, repo)}/git/blobs`,
    { content, encoding: 'utf-8' },
    fetchImpl
  );
  return longText(data?.sha);
}

function cleanCommitMessage(value: string | undefined, fallback: string): string {
  const cleaned = (value ?? '').replace(/\s+/g, ' ').trim();
  return (cleaned || fallback).slice(0, 200);
}

export interface GithubPushInput {
  token: string;
  link: Pick<
    GithubRepoLink,
    | 'owner'
    | 'name'
    | 'defaultBranch'
    | 'htmlUrl'
    | 'branchName'
    | 'lastCommitSha'
    | 'pushedPaths'
  >;
  project: Pick<BuildProject, 'id' | 'name' | 'checkpointVersion'>;
  files: GithubPreparedFile[];
  openPullRequest: boolean;
  commitMessage?: string;
  allowOverwrite?: boolean;
  warnings?: string[];
  fetchImpl?: GithubFetch;
  now?: number;
}

interface TreeChange {
  path: string;
  mode: string;
  type: 'blob';
  sha: string | null;
}

export async function pushProjectToGithub(input: GithubPushInput): Promise<GithubPushOutcome> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const token = input.token;
  const owner = input.link.owner;
  const repo = input.link.name;
  const now = input.now ?? Date.now();
  const warnings = [...(input.warnings ?? [])];

  const repoInfo = await fetchGithubRepo(token, owner, repo, fetchImpl);
  if (repoInfo.archived) {
    throw new GithubApiError(
      'This repository is archived. Unarchive it before pushing code.',
      409,
      'github_repo_archived'
    );
  }
  if (!repoInfo.canPush) {
    throw new GithubApiError(
      'Your GitHub account has read-only access to this repository.',
      403,
      'github_repo_read_only'
    );
  }

  const defaultBranch = repoInfo.defaultBranch || input.link.defaultBranch || 'main';
  const htmlRoot = repoInfo.htmlUrl.replace(/\/$/, '');
  const defaultRefSha = await getRef(token, owner, repo, defaultBranch, fetchImpl);
  let defaultTreeSha = '';
  let defaultTreeEntries = new Map<string, TreeEntry>();
  let defaultTreeTruncated = false;
  if (defaultRefSha) {
    defaultTreeSha = await getCommitTreeSha(token, owner, repo, defaultRefSha, fetchImpl);
    const tree = await getTreeEntries(token, owner, repo, defaultTreeSha, fetchImpl);
    defaultTreeEntries = tree.entries;
    defaultTreeTruncated = tree.truncated;
  }

  const collisions = defaultRefSha
    ? input.files
        .filter((file) => {
          const existing = defaultTreeEntries.get(file.path);
          if (!existing) return false;
          return existing.sha !== file.blobSha || existing.mode !== '100644';
        })
        .map((file) => file.path)
    : [];

  if (collisions.length > 0 && !input.allowOverwrite) {
    throw new GithubOverwriteError(collisions);
  }

  const plannedBranch = buildGithubBranchName(
    input.project.id,
    input.project.checkpointVersion
  );
  let branch = plannedBranch;
  let parentSha: string | null = null;
  let parentTreeSha = '';
  let parentTreeEntries = new Map<string, TreeEntry>();
  let parentTreeTruncated = false;
  let existingPr: { number: number; htmlUrl: string } | null = null;
  let updateExistingBranch = false;

  if (defaultRefSha) {
    const reusableCandidates: string[] = [plannedBranch];
    const savedBranch = input.link.branchName ?? '';
    const savedBranchMatchesPlan =
      savedBranch === plannedBranch || savedBranch.startsWith(`${plannedBranch}-`);
    if (savedBranch && savedBranch !== plannedBranch && savedBranchMatchesPlan) {
      reusableCandidates.push(savedBranch);
    }

    let reusedSha: string | null = null;
    if (input.link.lastCommitSha) {
      for (const candidate of reusableCandidates) {
        const candidateSha = await getRef(token, owner, repo, candidate, fetchImpl);
        if (candidateSha && candidateSha === input.link.lastCommitSha) {
          branch = candidate;
          reusedSha = candidateSha;
          break;
        }
      }
    }

    if (reusedSha) {
      parentSha = reusedSha;
      updateExistingBranch = true;
      existingPr = await findOpenPullRequest(token, owner, repo, branch, fetchImpl);
      parentTreeSha = await getCommitTreeSha(token, owner, repo, parentSha, fetchImpl);
      const tree = await getTreeEntries(token, owner, repo, parentTreeSha, fetchImpl);
      parentTreeEntries = tree.entries;
      parentTreeTruncated = tree.truncated;
    } else {
      parentSha = defaultRefSha;
      parentTreeSha = defaultTreeSha;
      parentTreeEntries = defaultTreeEntries;
      parentTreeTruncated = defaultTreeTruncated;
      branch = plannedBranch;
      const plannedTaken = await getRef(token, owner, repo, plannedBranch, fetchImpl);
      if (plannedTaken) {
        let chosen = '';
        for (let attempt = 2; attempt <= 5; attempt += 1) {
          const candidate = `${plannedBranch}-${attempt}`;
          const taken = await getRef(token, owner, repo, candidate, fetchImpl);
          if (!taken) {
            chosen = candidate;
            break;
          }
        }
        branch = chosen || `${plannedBranch}-${now.toString(36)}`;
      }
    }
  } else {
    // Empty repository: write the first commit to the default branch. GitHub
    // has no base branch yet, so a pull request cannot be opened.
    branch = defaultBranch;
    parentSha = null;
    parentTreeSha = '';
    parentTreeEntries = new Map();
  }

  if (defaultTreeTruncated || parentTreeTruncated) {
    warnings.push(
      'The repository tree was too large to check every path, so some overwrites or removed files may not be detected.'
    );
  }

  const treeEntries: TreeChange[] = [];
  const filesChanged: string[] = [];
  const filesUnchanged: string[] = [];

  for (const file of input.files) {
    const existing = parentTreeEntries.get(file.path);
    if (existing && existing.sha === file.blobSha && existing.mode === '100644') {
      filesUnchanged.push(file.path);
      continue;
    }
    let sha = existing && existing.sha === file.blobSha ? existing.sha : '';
    if (!sha) {
      sha = await createBlob(token, owner, repo, file.content, fetchImpl);
      if (!sha) {
        throw new GithubApiError(
          'GitHub did not return a blob id for an uploaded file.',
          502,
          'github_blob_failed'
        );
      }
    }
    treeEntries.push({ path: file.path, mode: '100644', type: 'blob', sha });
    filesChanged.push(file.path);
  }

  const currentPaths = new Set(input.files.map((file) => file.path));
  const deletedFiles: string[] = [];
  for (const path of input.link.pushedPaths ?? []) {
    if (currentPaths.has(path)) continue;
    if (!parentTreeEntries.has(path)) continue;
    treeEntries.push({ path, mode: '100644', type: 'blob', sha: null });
    deletedFiles.push(path);
  }

  if (treeEntries.length === 0) {
    const reportBranch = existingPr ? branch : defaultBranch;
    const reportCommitSha = existingPr ? input.link.lastCommitSha : defaultRefSha ?? undefined;
    return {
      pushed: false,
      noChanges: true,
      branch: reportBranch,
      commitSha: reportCommitSha,
      commitUrl: reportCommitSha ? `${htmlRoot}/commit/${reportCommitSha}` : undefined,
      prUrl: existingPr?.htmlUrl,
      prNumber: existingPr?.number,
      prCreated: false,
      filesChanged: [],
      filesUnchanged,
      deletedFiles: [],
      collisions,
      warnings,
    };
  }

  const treeResult = await githubRequest<{ sha?: unknown }>(
    token,
    'POST',
    `${encodeRepo(owner, repo)}/git/trees`,
    {
      ...(parentTreeSha ? { base_tree: parentTreeSha } : {}),
      tree: treeEntries,
    },
    fetchImpl
  );
  const newTreeSha = longText(treeResult.data?.sha);
  if (!newTreeSha) {
    throw new GithubApiError('GitHub did not return a tree id.', 502, 'github_tree_failed');
  }

  const commitMessage = cleanCommitMessage(
    input.commitMessage,
    `ForgePilot: ${input.project.name} checkpoint v${input.project.checkpointVersion}`
  );
  const commitResult = await githubRequest<RawGithubCommit>(
    token,
    'POST',
    `${encodeRepo(owner, repo)}/git/commits`,
    {
      message: commitMessage,
      tree: newTreeSha,
      parents: parentSha ? [parentSha] : [],
    },
    fetchImpl
  );
  const commitSha = longText(commitResult.data?.sha);
  if (!commitSha) {
    throw new GithubApiError('GitHub did not return a commit id.', 502, 'github_commit_failed');
  }

  if (updateExistingBranch) {
    await githubRequest(
      token,
      'PATCH',
      `${encodeRepo(owner, repo)}/git/refs/heads/${encodeBranchPath(branch)}`,
      { sha: commitSha, force: false },
      fetchImpl
    );
  } else {
    await githubRequest(
      token,
      'POST',
      `${encodeRepo(owner, repo)}/git/refs`,
      { ref: `refs/heads/${branch}`, sha: commitSha },
      fetchImpl
    );
  }

  let prUrl = existingPr?.htmlUrl;
  let prNumber = existingPr?.number;
  let prCreated = false;

  if (input.openPullRequest) {
    if (existingPr) {
      prUrl = existingPr.htmlUrl;
      prNumber = existingPr.number;
    } else if (parentSha === null) {
      warnings.push(
        `The repository was empty, so the first commit was pushed to "${branch}". A pull request needs an existing base branch.`
      );
    } else if (branch !== defaultBranch) {
      try {
        const { data: pr } = await githubRequest<RawGithubPull>(
          token,
          'POST',
          `${encodeRepo(owner, repo)}/pulls`,
          {
            title: cleanCommitMessage(
              input.commitMessage,
              `ForgePilot: ${input.project.name} (v${input.project.checkpointVersion})`
            ),
            head: branch,
            base: defaultBranch,
            body: [
              '## ForgePilot push',
              '',
              `- Project: ${input.project.name}`,
              `- Project id: ${input.project.id}`,
              `- Checkpoint: v${input.project.checkpointVersion}`,
              `- Files changed: ${filesChanged.length}`,
              `- Files removed: ${deletedFiles.length}`,
              '',
              'Generated by ForgePilot.',
            ].join('\n'),
          },
          fetchImpl
        );
        const createdNumber = Number(pr?.number);
        const createdUrl = longText(pr?.html_url);
        if (Number.isFinite(createdNumber) && createdUrl) {
          prNumber = createdNumber;
          prUrl = createdUrl;
          prCreated = true;
        } else {
          warnings.push('The pull request was created, but GitHub returned an incomplete record.');
        }
      } catch (error) {
        // The branch is already pushed. Do not hide that success; report why
        // the pull request did not open.
        const reason = error instanceof Error ? error.message : 'GitHub did not open the pull request.';
        warnings.push(
          `The branch was pushed, but the pull request could not be opened: ${reason}`
        );
      }
    }
  }

  return {
    pushed: true,
    noChanges: false,
    branch,
    commitSha,
    commitUrl: `${htmlRoot}/commit/${commitSha}`,
    prUrl,
    prNumber,
    prCreated,
    filesChanged,
    filesUnchanged,
    deletedFiles,
    collisions,
    warnings,
  };
}
