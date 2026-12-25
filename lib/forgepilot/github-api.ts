import { createHash } from 'node:crypto';
import { BUILD_FEEDBACK_MAX_CHARS } from './config';
import type { BuildProject } from './types';
import type { GithubRepoLink } from './github-store';
import { GITHUB_API_BASE, githubApiHeaders } from './github-oauth';

export type GithubFetch = typeof fetch;

const MAX_PUSH_FILES = 300;
const MAX_PUSH_FILE_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_FILES = 200;
const MAX_IMPORT_FILE_BYTES = 256 * 1024;
const MAX_IMPORT_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_SKIPPED_REPORTED = 25;
const IMPORT_FETCH_CONCURRENCY = 6;
const API_TIMEOUT_MS = 20_000;
const FEEDBACK_MAX_COMMENTS = 20;
const FEEDBACK_MAX_CHECKS = 20;
const FEEDBACK_COMMENT_MAX_CHARS = 1200;
const FEEDBACK_CHECK_DETAIL_MAX_CHARS = 1500;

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

export type GithubFileMode = '100644' | '100755';

export interface GithubPreparedFile {
  path: string;
  content: string;
  blobSha: string;
  mode?: GithubFileMode;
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
  previousBranch?: string;
  previousPrNumber?: number;
  previousPrState?: 'merged' | 'closed';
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
    size?: unknown;
  }>;
  truncated?: unknown;
}

interface RawGithubBlob {
  content?: unknown;
  encoding?: unknown;
  size?: unknown;
}

interface RawGithubPull {
  number?: unknown;
  html_url?: unknown;
  state?: unknown;
  merged?: unknown;
  draft?: unknown;
  mergeable?: unknown;
  mergeable_state?: unknown;
  requested_reviewers?: Array<{ login?: unknown }> | null;
  requested_teams?: Array<{ name?: unknown; slug?: unknown }> | null;
  head?: {
    ref?: unknown;
    sha?: unknown;
    repo?: { full_name?: unknown } | null;
  } | null;
}

interface RawGithubReview {
  state?: unknown;
  body?: unknown;
  html_url?: unknown;
  user?: { login?: unknown } | null;
}

interface RawGithubReviewComment {
  id?: unknown;
  body?: unknown;
  path?: unknown;
  line?: unknown;
  original_line?: unknown;
  html_url?: unknown;
  user?: { login?: unknown } | null;
}

interface RawGithubCheckRun {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  details_url?: unknown;
  output?: {
    title?: unknown;
    summary?: unknown;
    text?: unknown;
  } | null;
}

interface RawGithubCheckRunsResponse {
  check_runs?: RawGithubCheckRun[];
}

interface RawGithubCombinedStatus {
  state?: unknown;
  statuses?: Array<{
    context?: unknown;
    state?: unknown;
    description?: unknown;
    target_url?: unknown;
  }>;
}

export type GithubPullStatus = 'open' | 'merged' | 'closed';
export type GithubReviewState =
  | 'approved'
  | 'changes_requested'
  | 'review_requested'
  | 'commented'
  | 'none'
  | 'unknown';
export type GithubChecksState = 'success' | 'failure' | 'pending' | 'none' | 'unknown';

export interface GithubPullCheckItem {
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | 'unknown';
  conclusion: string;
  url?: string;
}

export interface GithubPullChecks {
  state: GithubChecksState;
  total: number;
  passed: number;
  failed: number;
  pending: number;
  items: GithubPullCheckItem[];
}

export interface GithubPullFeedbackComment {
  author: string;
  body: string;
  kind: 'review' | 'review_comment';
  state?: string;
  path?: string;
  line?: number;
  url?: string;
}

export interface GithubPullFeedbackCheck {
  name: string;
  conclusion: string;
  details?: string;
  url?: string;
}

export interface GithubPullFeedback {
  reviewComments: GithubPullFeedbackComment[];
  failedChecks: GithubPullFeedbackCheck[];
  prompt: string;
}

export interface GithubPullRequestDetails {
  state: GithubPullStatus;
  draft: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  conflicts: boolean | null;
  reviewState: GithubReviewState;
  requestedReviewers: string[];
  checks: GithubPullChecks;
  feedback: GithubPullFeedback;
}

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
    const message = typeof record.message === 'string' ? record.message.trim() : '';
    const errorMessages = Array.isArray(record.errors)
      ? record.errors
          .map((item) =>
            item && typeof item === 'object'
              ? (item as Record<string, unknown>).message
              : ''
          )
          .filter(
            (item): item is string => typeof item === 'string' && item.trim().length > 0
          )
          .map((item) => item.trim())
      : [];
    const detail = [message, ...errorMessages.filter((item) => item !== message)]
      .filter(Boolean)
      .join(': ');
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

function isNormalGitMode(mode: string): boolean {
  return mode === '100644' || mode === '100755';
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
    byPath.set(path, {
      path,
      content,
      blobSha: gitBlobSha(content),
      mode: file.gitMode === '100755' ? '100755' : '100644',
    });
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

function projectBranchPrefix(projectId: string): string {
  return `forgepilot/${branchSegment(projectId)}-v`;
}

export function isGithubProjectBranch(projectId: string, branch: string): boolean {
  return branch.startsWith(projectBranchPrefix(projectId));
}

export function buildGithubBranchName(projectId: string, checkpointVersion: number): string {
  return `${projectBranchPrefix(projectId)}${Math.max(0, Math.trunc(checkpointVersion))}`;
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
  size?: number;
}

export interface GithubImportedFile {
  path: string;
  content: string;
  sizeBytes: number;
  mode: GithubFileMode;
}

export interface GithubRepoImport {
  repo: GithubRepoInfo;
  branch: string;
  commitSha: string;
  files: GithubImportedFile[];
  skipped: string[];
  skippedCount: number;
  warnings: string[];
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
    const size = Number(entry.size);
    entries.set(path, {
      sha,
      mode: typeof entry.mode === 'string' ? entry.mode : '100644',
      ...(Number.isFinite(size) && size >= 0 ? { size } : {}),
    });
  }
  return { entries, truncated: data?.truncated === true };
}

const IMPORT_IGNORED_SEGMENTS = new Set([
  'dist',
  'build',
  'coverage',
  'out',
  'target',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.idea',
  '.vscode',
  '.aws',
  '.ssh',
]);

const IMPORT_SKIPPED_FILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.dockercfg',
  '.git-credentials',
  '.htpasswd',
  'credentials.json',
  'secrets.json',
  'service-account.json',
  'serviceaccountkey.json',
  'id_rsa',
  'id_ed25519',
]);

const IMPORT_BINARY_EXTENSION =
  /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|svg|woff2?|ttf|otf|eot|mp[3-4]|wav|ogg|webm|mov|avi|pdf|zip|gz|tgz|tar|7z|rar|jar|class|so|dylib|dll|exe|bin|wasm|lockb|db|sqlite3?)$/i;

const IMPORT_SENSITIVE_EXTENSION = /\.(pem|key|p12|pfx|jks|keystore|p8|ppk)$/i;

function isSensitiveImportName(path: string): boolean {
  const base = (path.split('/').pop() || '').toLowerCase();
  return (
    IMPORT_SKIPPED_FILE_NAMES.has(base) ||
    IMPORT_SENSITIVE_EXTENSION.test(base) ||
    IMPORT_BINARY_EXTENSION.test(base) ||
    isSecretEnvFile(path)
  );
}

function importPathRank(path: string): number {
  if (!path.includes('/')) return 0;
  if (/^(src|app|lib|components|pages|server|api|cmd|internal)\//.test(path)) return 1;
  if (/^(\.github|docs|tests?|__tests__)\//.test(path)) return 3;
  return 2;
}

function decodeImportedBlob(data: RawGithubBlob | null):
  | { ok: true; content: string; sizeBytes: number }
  | { ok: false; reason: string } {
  const raw = longText(data?.content);
  const encoding = longText(data?.encoding).toLowerCase();
  if (!raw || (encoding !== 'base64' && encoding !== 'utf-8' && encoding !== 'utf8')) {
    return { ok: false, reason: 'binary' };
  }
  const bytes =
    encoding === 'base64'
      ? Buffer.from(raw.replace(/\s+/g, ''), 'base64')
      : Buffer.from(raw, 'utf8');
  if (bytes.length > MAX_IMPORT_FILE_BYTES) {
    return { ok: false, reason: 'large' };
  }
  if (bytes.includes(0)) return { ok: false, reason: 'binary' };
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'binary' };
  }
  if (content.includes('\0')) return { ok: false, reason: 'binary' };
  return { ok: true, content, sizeBytes: bytes.length };
}

/**
 * Loads a GitHub repository's default branch as text files the engine can edit.
 * Binary assets, secret files, generated folders, symlinks, submodules and
 * lockfiles are skipped. Files stay on GitHub when a later push does not name
 * them, so a skipped file is not deleted from the repository.
 */
export async function fetchGithubRepoForImport(
  token: string,
  owner: string,
  name: string,
  fetchImpl: GithubFetch = fetch
): Promise<GithubRepoImport> {
  const repo = await fetchGithubRepo(token, owner, name, fetchImpl);
  if (repo.archived) {
    throw new GithubApiError(
      'This repository is archived. Unarchive it before importing.',
      409,
      'github_repo_archived'
    );
  }
  if (!repo.canPush) {
    throw new GithubApiError(
      'Your GitHub account has read-only access to this repository.',
      403,
      'github_repo_read_only'
    );
  }

  const branch = repo.defaultBranch || 'main';
  const commitSha = await getRef(token, repo.owner, repo.name, branch, fetchImpl);
  if (!commitSha) {
    throw new GithubApiError(
      'This repository is empty. Push a commit to it before importing.',
      409,
      'github_repo_empty'
    );
  }
  const treeSha = await getCommitTreeSha(token, repo.owner, repo.name, commitSha, fetchImpl);
  const tree = await getTreeEntries(token, repo.owner, repo.name, treeSha, fetchImpl);

  const warnings: string[] = [];
  const skipped: string[] = [];
  let skippedCount = 0;
  const skip = (path: string) => {
    skippedCount += 1;
    if (skipped.length < MAX_IMPORT_SKIPPED_REPORTED) skipped.push(path);
  };

  if (tree.truncated) {
    warnings.push(
      'GitHub marked the repository tree as truncated. Files beyond GitHub’s listing limit were not imported.'
    );
  }

  type ImportCandidate = TreeEntry & { path: string };
  const candidates: ImportCandidate[] = [];
  for (const [path, entry] of tree.entries) {
    if (entry.mode === '120000') {
      skip(path);
      continue;
    }
    if (!isSafeGithubPath(path)) {
      skip(path);
      continue;
    }
    const segments = path.split('/');
    if (segments.some((segment) => IMPORT_IGNORED_SEGMENTS.has(segment))) {
      skip(path);
      continue;
    }
    if (isSensitiveImportName(path)) {
      skip(path);
      continue;
    }
    if (entry.size !== undefined && entry.size > MAX_IMPORT_FILE_BYTES) {
      skip(path);
      continue;
    }
    candidates.push({ ...entry, path });
  }

  candidates.sort(
    (a, b) => importPathRank(a.path) - importPathRank(b.path) || a.path.localeCompare(b.path)
  );

  let limitOmitted = 0;
  let plannedBytes = 0;
  const selected: typeof candidates = [];
  for (const entry of candidates) {
    const size = entry.size ?? 0;
    if (
      selected.length >= MAX_IMPORT_FILES ||
      plannedBytes + size > MAX_IMPORT_TOTAL_BYTES
    ) {
      limitOmitted += 1;
      skip(entry.path);
      continue;
    }
    selected.push(entry);
    plannedBytes += size;
  }
  if (limitOmitted > 0) {
    warnings.push(
      `${limitOmitted} file(s) were left out because ForgePilot imports at most ${MAX_IMPORT_FILES} files or ${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MB of text at once. Those files stay on GitHub unchanged.`
    );
  }

  if (selected.length === 0) {
    throw new GithubInputError('This repository has no text files that ForgePilot can import.');
  }

  type Fetched = { entry: ImportCandidate; decoded: ReturnType<typeof decodeImportedBlob> };
  const fetched: Fetched[] = new Array(selected.length);
  let cursor = 0;
  let failure: unknown = null;
  const worker = async () => {
    while (failure === null) {
      const index = cursor;
      cursor += 1;
      if (index >= selected.length) return;
      const entry = selected[index];
      if (!entry) return;
      try {
        const { data } = await githubRequest<RawGithubBlob>(
          token,
          'GET',
          `${encodeRepo(repo.owner, repo.name)}/git/blobs/${encodeURIComponent(entry.sha)}`,
          undefined,
          fetchImpl
        );
        fetched[index] = { entry, decoded: decodeImportedBlob(data) };
      } catch (error) {
        failure = error;
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(IMPORT_FETCH_CONCURRENCY, selected.length) }, () => worker())
  );
  if (failure !== null) throw failure;

  const files: GithubImportedFile[] = [];
  let totalBytes = 0;
  let totalLimitHit = false;
  for (const item of fetched) {
    if (!item.decoded.ok) {
      skip(item.entry.path);
      continue;
    }
    if (totalBytes + item.decoded.sizeBytes > MAX_IMPORT_TOTAL_BYTES) {
      skip(item.entry.path);
      totalLimitHit = true;
      continue;
    }
    totalBytes += item.decoded.sizeBytes;
    files.push({
      path: item.entry.path,
      content: item.decoded.content,
      sizeBytes: item.decoded.sizeBytes,
      mode: item.entry.mode === '100755' ? '100755' : '100644',
    });
  }
  if (totalLimitHit) {
    warnings.push(
      `Some files were left out because the imported text reached ${MAX_IMPORT_TOTAL_BYTES / (1024 * 1024)} MB. Those files stay on GitHub unchanged.`
    );
  }
  if (files.length === 0) {
    throw new GithubInputError('This repository has no text files that ForgePilot can import.');
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    repo,
    branch,
    commitSha,
    files,
    skipped,
    skippedCount,
    warnings,
  };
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

function pullStatusFromRaw(data: RawGithubPull | null): GithubPullStatus {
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

function assertPullNumber(number: number): void {
  if (!Number.isInteger(number) || number <= 0) {
    throw new GithubInputError('The linked pull request number is not valid.');
  }
}

async function fetchRawGithubPullRequest(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch
): Promise<RawGithubPull | null> {
  assertPullNumber(number);
  try {
    const { data } = await githubRequest<RawGithubPull>(
      token,
      'GET',
      `${encodeRepo(owner, repo)}/pulls/${number}`,
      undefined,
      fetchImpl
    );
    return data;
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
}

export async function fetchGithubPullRequest(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch = fetch
): Promise<GithubPullStatus> {
  const data = await fetchRawGithubPullRequest(token, owner, repo, number, fetchImpl);
  return pullStatusFromRaw(data);
}

function emptyPullChecks(state: GithubChecksState = 'none'): GithubPullChecks {
  return { state, total: 0, passed: 0, failed: 0, pending: 0, items: [] };
}

function emptyPullFeedback(): GithubPullFeedback {
  return { reviewComments: [], failedChecks: [], prompt: '' };
}

function trimFeedbackText(value: unknown, maxChars: number): string {
  const text = longText(value).replace(/\r\n/g, '\n').trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

function feedbackLineNumber(value: unknown): number | undefined {
  const line = Number(value);
  return Number.isInteger(line) && line > 0 ? line : undefined;
}

function feedbackCommentsFromReviews(
  reviews: RawGithubReview[]
): GithubPullFeedbackComment[] {
  const comments: GithubPullFeedbackComment[] = [];
  for (const review of reviews) {
    const state = longText(review?.state).toLowerCase();
    if (state === 'pending') continue;
    const body = trimFeedbackText(review?.body, FEEDBACK_COMMENT_MAX_CHARS);
    if (!body) continue;
    const url = longText(review?.html_url).trim();
    comments.push({
      author: longText(review?.user?.login).trim() || 'reviewer',
      body,
      kind: 'review',
      ...(state ? { state } : {}),
      ...(url ? { url } : {}),
    });
  }
  return comments;
}

function feedbackCommentsFromReviewComments(
  comments: RawGithubReviewComment[]
): GithubPullFeedbackComment[] {
  const result: GithubPullFeedbackComment[] = [];
  for (const comment of comments) {
    const body = trimFeedbackText(comment?.body, FEEDBACK_COMMENT_MAX_CHARS);
    if (!body) continue;
    const path = longText(comment?.path).trim();
    const line =
      feedbackLineNumber(comment?.line) ?? feedbackLineNumber(comment?.original_line);
    const url = longText(comment?.html_url).trim();
    result.push({
      author: longText(comment?.user?.login).trim() || 'reviewer',
      body,
      kind: 'review_comment',
      ...(path ? { path } : {}),
      ...(line ? { line } : {}),
      ...(url ? { url } : {}),
    });
  }
  return result;
}

function isFailedCheckRun(run: RawGithubCheckRun): boolean {
  if (longText(run?.status).toLowerCase() !== 'completed') return false;
  const conclusion = longText(run?.conclusion).toLowerCase();
  return Boolean(conclusion) && !['success', 'neutral', 'skipped'].includes(conclusion);
}

function failedFeedbackChecks(
  checkRuns: RawGithubCheckRun[],
  combined: RawGithubCombinedStatus | null
): GithubPullFeedbackCheck[] {
  const failed: GithubPullFeedbackCheck[] = [];
  for (const run of checkRuns) {
    if (!isFailedCheckRun(run)) continue;
    const conclusion = longText(run?.conclusion).toLowerCase();
    const output = run.output ?? null;
    const details = trimFeedbackText(
      [
        trimFeedbackText(output?.title, 300),
        trimFeedbackText(output?.summary, 800),
        trimFeedbackText(output?.text, FEEDBACK_CHECK_DETAIL_MAX_CHARS),
      ]
        .filter(Boolean)
        .join('\n'),
      FEEDBACK_CHECK_DETAIL_MAX_CHARS
    );
    const url = longText(run?.html_url).trim() || longText(run?.details_url).trim();
    failed.push({
      name: longText(run?.name).trim() || 'Check',
      conclusion,
      ...(details ? { details } : {}),
      ...(url ? { url } : {}),
    });
  }
  for (const entry of Array.isArray(combined?.statuses) ? combined.statuses : []) {
    const state = longText(entry?.state).toLowerCase();
    if (state !== 'failure' && state !== 'error') continue;
    const details = trimFeedbackText(entry?.description, FEEDBACK_CHECK_DETAIL_MAX_CHARS);
    const url = longText(entry?.target_url).trim();
    failed.push({
      name: longText(entry?.context).trim() || 'Status',
      conclusion: state,
      ...(details ? { details } : {}),
      ...(url ? { url } : {}),
    });
  }
  return failed.slice(0, FEEDBACK_MAX_CHECKS);
}

export function buildGithubFeedbackPrompt(
  prNumber: number,
  comments: GithubPullFeedbackComment[],
  failedChecks: GithubPullFeedbackCheck[]
): string {
  if (comments.length === 0 && failedChecks.length === 0) return '';
  const lines: string[] = [`GitHub pull request #${prNumber} feedback to fix in this build.`];
  if (comments.length > 0) {
    lines.push('', 'Review comments:');
    for (const comment of comments) {
      const where =
        comment.kind === 'review_comment'
          ? `${comment.path ?? 'pull request'}${comment.line ? `:${comment.line}` : ''}`
          : comment.state
            ? `review (${comment.state.replace(/_/g, ' ')})`
            : 'review';
      lines.push(`- ${where} @${comment.author}: ${comment.body}`);
    }
  }
  if (failedChecks.length > 0) {
    lines.push('', 'Failed checks:');
    for (const check of failedChecks) {
      lines.push(
        `- ${check.name} (${check.conclusion.replace(/_/g, ' ')})${check.details ? `: ${check.details}` : ''}`
      );
    }
  }
  lines.push(
    '',
    'Fix every item above in this build. Keep existing behavior that works. If an item cannot be fixed, say why in the build logs.'
  );
  const prompt = lines.join('\n');
  if (prompt.length <= BUILD_FEEDBACK_MAX_CHARS) return prompt;
  return `${prompt.slice(0, BUILD_FEEDBACK_MAX_CHARS - 3).trimEnd()}...`;
}

function summarizePullReviews(
  reviews: RawGithubReview[],
  requestedReviewers: string[]
): GithubReviewState {
  const decisive = new Map<string, 'approved' | 'changes_requested'>();
  let commented = false;
  reviews.forEach((review, index) => {
    const author = longText(review?.user?.login).trim() || `reviewer-${index}`;
    const state = longText(review?.state).toUpperCase();
    if (state === 'APPROVED') {
      decisive.set(author, 'approved');
    } else if (state === 'CHANGES_REQUESTED') {
      decisive.set(author, 'changes_requested');
    } else if (state === 'DISMISSED') {
      decisive.delete(author);
    } else if (state === 'COMMENTED') {
      commented = true;
    }
  });
  const values = [...decisive.values()];
  if (values.includes('changes_requested')) return 'changes_requested';
  if (values.includes('approved')) return 'approved';
  if (requestedReviewers.length > 0) return 'review_requested';
  if (commented) return 'commented';
  return 'none';
}

function buildPullChecks(
  checkRuns: RawGithubCheckRun[],
  combined: RawGithubCombinedStatus | null
): GithubPullChecks {
  const items: GithubPullCheckItem[] = [];
  for (const run of checkRuns) {
    const rawStatus = longText(run?.status).toLowerCase();
    const status =
      rawStatus === 'queued' || rawStatus === 'in_progress' || rawStatus === 'completed'
        ? rawStatus
        : 'unknown';
    const url = longText(run?.html_url).trim() || longText(run?.details_url).trim();
    items.push({
      name: longText(run?.name).trim() || 'Check',
      status,
      conclusion: longText(run?.conclusion).toLowerCase(),
      ...(url ? { url } : {}),
    });
  }
  for (const entry of Array.isArray(combined?.statuses) ? combined.statuses : []) {
    const rawState = longText(entry?.state).toLowerCase();
    const url = longText(entry?.target_url).trim();
    items.push({
      name: longText(entry?.context).trim() || 'Status',
      status: rawState === 'pending' ? 'queued' : 'completed',
      conclusion: rawState === 'success' ? 'success' : rawState === 'pending' ? '' : 'failure',
      ...(url ? { url } : {}),
    });
  }
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const item of items) {
    if (item.status !== 'completed') {
      pending += 1;
    } else if (['success', 'neutral', 'skipped'].includes(item.conclusion)) {
      passed += 1;
    } else if (!item.conclusion) {
      pending += 1;
    } else {
      failed += 1;
    }
  }
  const state: GithubChecksState =
    items.length === 0
      ? 'none'
      : failed > 0
        ? 'failure'
        : pending > 0
          ? 'pending'
          : 'success';
  return {
    state,
    total: items.length,
    passed,
    failed,
    pending,
    items: items.slice(0, 20),
  };
}

export async function fetchGithubPullRequestDetails(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch = fetch
): Promise<GithubPullRequestDetails> {
  const data = await fetchRawGithubPullRequest(token, owner, repo, number, fetchImpl);
  const state = pullStatusFromRaw(data);
  const draft = data?.draft === true;
  const mergeable = data?.mergeable === true ? true : data?.mergeable === false ? false : null;
  const mergeableState = longText(data?.mergeable_state).toLowerCase() || 'unknown';
  const conflicts =
    mergeable === false || mergeableState === 'dirty'
      ? true
      : mergeable === true && mergeableState !== 'dirty'
        ? false
        : null;
  const requestedReviewers = [
    ...(Array.isArray(data?.requested_reviewers) ? data.requested_reviewers : [])
      .map((reviewer) => longText(reviewer?.login).trim())
      .filter(Boolean),
    ...(Array.isArray(data?.requested_teams) ? data.requested_teams : [])
      .map((team) => longText(team?.slug).trim() || longText(team?.name).trim())
      .filter(Boolean),
  ];
  const base: GithubPullRequestDetails = {
    state,
    draft,
    mergeable,
    mergeableState,
    conflicts,
    reviewState: requestedReviewers.length > 0 ? 'review_requested' : 'none',
    requestedReviewers,
    checks: emptyPullChecks(),
    feedback: emptyPullFeedback(),
  };
  if (state !== 'open') return base;

  const headSha = longText(data?.head?.sha).trim();
  const [reviewsResult, commentsResult, checksResult] = await Promise.allSettled([
    githubRequest<RawGithubReview[]>(
      token,
      'GET',
      `${encodeRepo(owner, repo)}/pulls/${number}/reviews?per_page=100`,
      undefined,
      fetchImpl
    ),
    githubRequest<RawGithubReviewComment[]>(
      token,
      'GET',
      `${encodeRepo(owner, repo)}/pulls/${number}/comments?per_page=100`,
      undefined,
      fetchImpl
    ),
    headSha
      ? Promise.all([
          githubRequest<RawGithubCheckRunsResponse>(
            token,
            'GET',
            `${encodeRepo(owner, repo)}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`,
            undefined,
            fetchImpl
          ),
          githubRequest<RawGithubCombinedStatus>(
            token,
            'GET',
            `${encodeRepo(owner, repo)}/commits/${encodeURIComponent(headSha)}/status`,
            undefined,
            fetchImpl
          ),
        ])
      : Promise.resolve(null),
  ]);

  const reviews =
    reviewsResult.status === 'fulfilled' && Array.isArray(reviewsResult.value.data)
      ? reviewsResult.value.data
      : [];
  const reviewState: GithubReviewState =
    reviewsResult.status === 'fulfilled'
      ? summarizePullReviews(reviews, requestedReviewers)
      : 'unknown';

  let checks = emptyPullChecks(headSha ? 'unknown' : 'none');
  let failedChecks: GithubPullFeedbackCheck[] = [];
  if (checksResult.status === 'fulfilled' && checksResult.value) {
    const [checkRunsResponse, combinedStatusResponse] = checksResult.value;
    const checkRuns = Array.isArray(checkRunsResponse.data?.check_runs)
      ? checkRunsResponse.data.check_runs
      : [];
    checks = buildPullChecks(checkRuns, combinedStatusResponse.data);
    failedChecks = failedFeedbackChecks(checkRuns, combinedStatusResponse.data);
  }

  const reviewComments = [
    ...(commentsResult.status === 'fulfilled' && Array.isArray(commentsResult.value.data)
      ? feedbackCommentsFromReviewComments(commentsResult.value.data)
      : []),
    ...feedbackCommentsFromReviews(reviews),
  ].slice(0, FEEDBACK_MAX_COMMENTS);
  const feedback: GithubPullFeedback = {
    reviewComments,
    failedChecks,
    prompt: buildGithubFeedbackPrompt(number, reviewComments, failedChecks),
  };

  return { ...base, reviewState, checks, feedback };
}

export async function mergeGithubPullRequest(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch = fetch
): Promise<GithubPullStatus> {
  assertPullNumber(number);
  try {
    const { data } = await githubRequest<RawGithubPull>(
      token,
      'PUT',
      `${encodeRepo(owner, repo)}/pulls/${number}/merge`,
      {},
      fetchImpl
    );
    if (data?.merged !== true) {
      return fetchGithubPullRequest(token, owner, repo, number, fetchImpl);
    }
    return 'merged';
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 405) {
      const reason = error.message.replace(/^GitHub answered:\s*/, '').trim();
      throw new GithubApiError(
        reason
          ? `GitHub could not merge this pull request: ${reason}`
          : 'GitHub could not merge this pull request. Resolve conflicts or wait for required checks, then try again.',
        405,
        'github_pull_not_mergeable'
      );
    }
    if (error instanceof GithubApiError && error.status === 409) {
      throw new GithubApiError(
        'The pull request branch changed on GitHub. Refresh the status and try again.',
        409,
        'github_pull_conflict'
      );
    }
    throw error;
  }
}

export async function updateGithubPullRequestBranch(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch = fetch
): Promise<{ state: GithubPullStatus; updated: boolean }> {
  assertPullNumber(number);
  const raw = await fetchRawGithubPullRequest(token, owner, repo, number, fetchImpl);
  const state = pullStatusFromRaw(raw);
  if (state !== 'open') {
    throw new GithubApiError(
      'Only an open pull request can update its branch.',
      409,
      'github_pull_not_open'
    );
  }
  const headSha = longText(raw?.head?.sha).trim();
  try {
    await githubRequest(
      token,
      'PUT',
      `${encodeRepo(owner, repo)}/pulls/${number}/update-branch`,
      headSha ? { expected_head_sha: headSha } : {},
      fetchImpl
    );
    return { state: 'open', updated: true };
  } catch (error) {
    if (error instanceof GithubApiError && (error.status === 422 || error.status === 409)) {
      const reason = error.message
        .replace(/^GitHub (?:rejected the change|answered|refused this action):\s*/i, '')
        .trim();
      const lower = reason.toLowerCase();
      if (
        lower.includes('merge conflict') ||
        lower.includes('conflict between base and head')
      ) {
        throw new GithubApiError(
          'GitHub could not update this branch because of merge conflicts. Push this checkpoint to a fresh branch instead.',
          409,
          'github_pull_update_conflict'
        );
      }
      if (
        lower.includes('no new commits') ||
        lower.includes('already up') ||
        lower.includes('up to date') ||
        lower.includes('up-to-date') ||
        lower.includes('not behind')
      ) {
        return { state: 'open', updated: false };
      }
      if (lower.includes('expected head sha') || lower.includes('head sha')) {
        throw new GithubApiError(
          'The pull request branch changed on GitHub. Refresh the status and try again.',
          409,
          'github_pull_conflict'
        );
      }
      throw new GithubApiError(
        reason
          ? `GitHub could not update this pull request branch: ${reason}`
          : 'GitHub could not update this pull request branch.',
        409,
        'github_pull_update_failed'
      );
    }
    throw error;
  }
}

function workflowRunIdFromUrl(owner: string, repo: string, value: unknown): number | null {
  const raw = longText(value).trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || (host !== 'github.com' && host !== 'www.github.com')) {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (
    parts.length < 5 ||
    parts[0].toLowerCase() !== owner.toLowerCase() ||
    parts[1].toLowerCase() !== repo.toLowerCase() ||
    parts[2] !== 'actions' ||
    parts[3] !== 'runs'
  ) {
    return null;
  }
  const id = Number(parts[4]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function mapRerunGithubError(error: GithubApiError, started: number): GithubApiError {
  if (
    error.code === 'github_reconnect_required' ||
    error.code === 'github_rate_limited' ||
    error.code === 'github_unreachable' ||
    error.code === 'github_unavailable'
  ) {
    return error;
  }
  const reason = error.message
    .replace(/^GitHub (?:rejected the change|answered|refused this action):\s*/i, '')
    .replace(/[.\s]+$/, '')
    .trim();
  const lower = reason.toLowerCase();
  const already =
    started > 0 ? ` ForgePilot already asked GitHub to rerun ${started} workflow run(s).` : '';
  if (lower.includes('already running') || lower.includes('already in progress')) {
    return new GithubApiError(
      `GitHub could not rerun the failed checks because this workflow is already running. Wait for it to finish, then try again.${already}`,
      409,
      'github_checks_rerun_running'
    );
  }
  if (lower.includes('current attempt')) {
    return new GithubApiError(
      `GitHub can only rerun failed jobs from the latest attempt of this workflow run. Open the workflow run on GitHub and rerun it there.${already}`,
      422,
      'github_checks_rerun_failed'
    );
  }
  if (error.status === 403) {
    return new GithubApiError(
      `GitHub refused to rerun the failed checks${reason ? `: ${reason}` : ''}. Check that your GitHub account can write Actions in this repository and that Actions is enabled.${already}`,
      403,
      'github_checks_rerun_forbidden'
    );
  }
  if (error.status === 404) {
    return new GithubApiError(
      `GitHub could not find the failed workflow run. Refresh the status and try again.${already}`,
      404,
      'github_checks_rerun_not_found'
    );
  }
  if (error.status === 409 || error.status === 422) {
    return new GithubApiError(
      `GitHub could not rerun the failed checks${reason ? `: ${reason}` : ''}.${already}`,
      422,
      'github_checks_rerun_failed'
    );
  }
  return error;
}

export async function rerunGithubFailedChecks(
  token: string,
  owner: string,
  repo: string,
  number: number,
  fetchImpl: GithubFetch = fetch
): Promise<{ state: GithubPullStatus; reruns: number; skipped: number; refusal?: string }> {
  assertPullNumber(number);
  const raw = await fetchRawGithubPullRequest(token, owner, repo, number, fetchImpl);
  const state = pullStatusFromRaw(raw);
  if (state !== 'open') {
    throw new GithubApiError(
      'Only an open pull request can rerun failed checks.',
      409,
      'github_pull_not_open'
    );
  }
  const headSha = longText(raw?.head?.sha).trim();
  if (!headSha) {
    throw new GithubApiError(
      'GitHub did not return the pull request commit, so ForgePilot cannot find failed checks to rerun.',
      502,
      'github_incomplete_pull'
    );
  }
  const commitPath = `${encodeRepo(owner, repo)}/commits/${encodeURIComponent(headSha)}`;
  const [checkRunsResponse, combinedResponse] = await Promise.all([
    githubRequest<RawGithubCheckRunsResponse>(
      token,
      'GET',
      `${commitPath}/check-runs?per_page=100`,
      undefined,
      fetchImpl
    ),
    githubRequest<RawGithubCombinedStatus>(
      token,
      'GET',
      `${commitPath}/status`,
      undefined,
      fetchImpl
    ),
  ]);
  const runs = Array.isArray(checkRunsResponse.data?.check_runs)
    ? checkRunsResponse.data.check_runs
    : [];
  const failedRuns = runs.filter(isFailedCheckRun);
  const failedStatuses = (
    Array.isArray(combinedResponse.data?.statuses) ? combinedResponse.data.statuses : []
  ).filter((entry) => {
    const statusState = longText(entry?.state).toLowerCase();
    return statusState === 'failure' || statusState === 'error';
  }).length;
  if (failedRuns.length === 0 && failedStatuses === 0) {
    throw new GithubApiError(
      'This pull request has no failed checks to rerun. Refresh the status and try again.',
      409,
      'github_no_failed_checks'
    );
  }
  const runIds: number[] = [];
  let skipped = failedStatuses;
  for (const run of failedRuns) {
    const id =
      workflowRunIdFromUrl(owner, repo, run.html_url) ??
      workflowRunIdFromUrl(owner, repo, run.details_url);
    if (!id) {
      skipped += 1;
      continue;
    }
    if (!runIds.includes(id)) runIds.push(id);
  }
  if (runIds.length === 0) {
    throw new GithubApiError(
      'GitHub does not let ForgePilot rerun these failed checks. Open the check on GitHub and rerun it there.',
      409,
      'github_checks_not_rerunnable'
    );
  }
  let started = 0;
  let refusal: string | undefined;
  for (const runId of runIds) {
    try {
      await githubRequest(
        token,
        'POST',
        `${encodeRepo(owner, repo)}/actions/runs/${runId}/rerun-failed-jobs`,
        undefined,
        fetchImpl
      );
      started += 1;
    } catch (error) {
      if (!(error instanceof GithubApiError)) throw error;
      const mapped = mapRerunGithubError(error, started);
      if (started > 0 && mapped !== error) {
        refusal = mapped.message;
        break;
      }
      throw mapped;
    }
  }
  return {
    state: 'open',
    reruns: started,
    skipped,
    ...(refusal ? { refusal } : {}),
  };
}

export async function setGithubPullRequestState(
  token: string,
  owner: string,
  repo: string,
  number: number,
  state: 'open' | 'closed',
  fetchImpl: GithubFetch = fetch
): Promise<GithubPullStatus> {
  assertPullNumber(number);
  const { data } = await githubRequest<RawGithubPull>(
    token,
    'PATCH',
    `${encodeRepo(owner, repo)}/pulls/${number}`,
    { state },
    fetchImpl
  );
  return pullStatusFromRaw(data);
}

export async function deleteGithubPullRequestBranch(
  token: string,
  owner: string,
  repo: string,
  number: number,
  options: { defaultBranch?: string } = {},
  fetchImpl: GithubFetch = fetch
): Promise<{ branch: string; state: GithubPullStatus }> {
  const data = await fetchRawGithubPullRequest(token, owner, repo, number, fetchImpl);
  const state = pullStatusFromRaw(data);
  const branch = longText(data?.head?.ref).trim();
  if (!branch) {
    throw new GithubApiError(
      'GitHub did not return the pull request branch.',
      502,
      'github_incomplete_pull'
    );
  }
  const headRepo = longText(data?.head?.repo?.full_name).trim();
  const [headOwner, headName] = headRepo.split('/');
  const targetOwner = headOwner || owner;
  const targetRepo = headName || repo;
  const sameRepo = targetOwner === owner && targetRepo === repo;
  await deleteGithubBranch(
    token,
    targetOwner,
    targetRepo,
    branch,
    sameRepo && options.defaultBranch ? { defaultBranch: options.defaultBranch } : {},
    fetchImpl
  );
  return { branch, state };
}

export async function deleteGithubBranch(
  token: string,
  owner: string,
  repo: string,
  branch: string,
  options: { defaultBranch?: string } = {},
  fetchImpl: GithubFetch = fetch
): Promise<{ branch: string }> {
  const name = branch.trim();
  if (!name) {
    throw new GithubInputError('Choose a branch to delete.');
  }
  if (name.includes('..') || name.startsWith('/') || name.endsWith('/')) {
    throw new GithubInputError('The branch name is not valid.');
  }
  if (options.defaultBranch && name === options.defaultBranch) {
    throw new GithubInputError('The default branch cannot be deleted.');
  }
  try {
    await githubRequest(
      token,
      'DELETE',
      `${encodeRepo(owner, repo)}/git/refs/heads/${encodeBranchPath(name)}`,
      undefined,
      fetchImpl
    );
  } catch (error) {
    if (error instanceof GithubApiError && error.status === 404) {
      throw new GithubApiError(
        'The branch was not found. It may already be deleted.',
        404,
        'github_branch_not_found'
      );
    }
    if (error instanceof GithubApiError && error.status === 422) {
      throw new GithubApiError(
        'GitHub could not delete this branch. It may be protected.',
        422,
        'github_branch_protected'
      );
    }
    throw error;
  }
  return { branch: name };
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
    | 'lastPrNumber'
    | 'pushedPaths'
  >;
  project: Pick<BuildProject, 'id' | 'name' | 'checkpointVersion'>;
  files: GithubPreparedFile[];
  openPullRequest: boolean;
  freshBranch?: boolean;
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
          if (existing.sha === file.blobSha) return !isNormalGitMode(existing.mode);
          return true;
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
  const linkedBranch = input.link.branchName ?? '';
  let reuseSavedBranch = input.freshBranch !== true;
  let previousBranch: string | undefined;
  let previousPrNumber: number | undefined;
  let previousPrState: 'merged' | 'closed' | undefined;
  if (linkedBranch && input.link.lastPrNumber) {
    let linkedState: GithubPullStatus;
    try {
      linkedState = await fetchGithubPullRequest(
        token,
        owner,
        repo,
        input.link.lastPrNumber,
        fetchImpl
      );
    } catch (error) {
      if (error instanceof GithubApiError && error.status === 404) {
        linkedState = 'closed';
      } else {
        throw error;
      }
    }
    if (linkedState !== 'open') {
      reuseSavedBranch = false;
      previousPrState = linkedState;
      previousPrNumber = input.link.lastPrNumber;
      if (linkedBranch !== defaultBranch) {
        const oldBranchSha = await getRef(token, owner, repo, linkedBranch, fetchImpl);
        if (oldBranchSha) previousBranch = linkedBranch;
      }
    }
  }
  let branch = plannedBranch;
  let parentSha: string | null = null;
  let parentTreeSha = '';
  let parentTreeEntries = new Map<string, TreeEntry>();
  let parentTreeTruncated = false;
  let existingPr: { number: number; htmlUrl: string } | null = null;
  let updateExistingBranch = false;

  if (defaultRefSha) {
    const reusableCandidates: string[] = [plannedBranch];
    const savedBranch = reuseSavedBranch ? linkedBranch : '';
    const savedBranchMatchesPlan =
      savedBranch === plannedBranch || savedBranch.startsWith(`${plannedBranch}-`);
    if (savedBranch && savedBranch !== plannedBranch && savedBranchMatchesPlan) {
      reusableCandidates.push(savedBranch);
    }

    let reusedSha: string | null = null;
    if (reuseSavedBranch && input.link.lastCommitSha) {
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
    if (existing && existing.sha === file.blobSha && isNormalGitMode(existing.mode)) {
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
    const mode: GithubFileMode =
      file.mode === '100755' || file.mode === '100644'
        ? file.mode
        : existing && isNormalGitMode(existing.mode)
          ? (existing.mode as GithubFileMode)
          : '100644';
    treeEntries.push({ path: file.path, mode, type: 'blob', sha });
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
      previousBranch,
      previousPrNumber,
      previousPrState,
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
    previousBranch,
    previousPrNumber,
    previousPrState,
    filesChanged,
    filesUnchanged,
    deletedFiles,
    collisions,
    warnings,
  };
}
