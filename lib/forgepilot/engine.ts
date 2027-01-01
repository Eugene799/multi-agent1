import {
  BUILD_PROFILES,
  DEDUPLICATED_EXISTING_ROSTER_MAP,
  INITIAL_AGENTS,
  PLATFORM_CONFIG,
  PROJECT_TYPE_CATALOG,
} from './config';
import {
  AgentDefinition,
  AgentId,
  AgentSessionTelemetry,
  AutoRouterDecision,
  BuildLogEntry,
  BuildProfileId,
  BuildProject,
  BuildTimings,
  BuildSuccessTrendPoint,
  CommandCenterSummaryStats,
  DagForceGraphData,
  DagForceLink,
  DagForceNode,
  FastBuildBenchmarkRun,
  FileDiffSummary,
  GeneratedProjectFile,
  OrchestrationTask,
  ProjectPerformanceMetricRow,
  ProjectType,
  RepairAttemptRecord,
  SandboxVerification,
  VerificationCheckResult,
} from './types';
import { PG_TYPES_VERSION, PG_VERSION, SANDBOX_DEPENDENCY_VERSIONS } from './sandbox-manifest';
import type { ModelFilePayload } from './model-generation';
import { formatIssues, lintReport, typeScriptSyntaxReport } from './static-checks';
import {
  BUILD_REQUIRED_CHECK_IDS,
  BUILD_REQUIRED_CHECK_NAMES,
  FULL_STACK_CHECK_IDS,
  FULL_STACK_CHECK_NAMES,
  deriveBuildStatusFromChecks,
} from './build-gates';
import { sandboxMatchesFiles } from './sandbox-verify';

export { deriveBuildStatusFromChecks } from './build-gates';

export function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesNormalizedKeyword(normalizedText: string, keyword: string): boolean {
  const normalizedKeyword = normalizeSearchText(keyword);
  if (!normalizedKeyword) return false;
  const tokens = normalizedKeyword.split(' ');
  const last = tokens[tokens.length - 1];
  const lastPattern = /^[a-z0-9]{2,}$/.test(last)
    ? `${escapeRegExp(last)}s?`
    : escapeRegExp(last);
  const prefix = tokens.slice(0, -1).map(escapeRegExp).join(' ');
  return new RegExp(`(?:^| )${prefix ? `${prefix} ` : ''}${lastPattern}(?= |$)`).test(
    normalizedText
  );
}

function matchesAnyKeyword(normalizedText: string, keywords: string[]): boolean {
  return keywords.some((keyword) => matchesNormalizedKeyword(normalizedText, keyword));
}

export const SPECIALIST_BUILD_KEYWORDS: Partial<Record<AgentId, string[]>> = {
  fullstack: ['fullstack', 'full-stack', 'vertical slice', 'cross-layer'],
  mobile: ['mobile', 'ios', 'android', 'react native', 'flutter', 'push notification', 'offline sync'],
  embedded: ['embedded', 'firmware', 'microcontroller', 'watchdog', 'interrupt', 'rtos', 'uart'],
  'design-eng': ['design system', 'design token', 'design tokens', 'micro-interaction', 'prefers-reduced-motion', 'visual polish'],
  api: ['public api', 'api design', 'graphql', 'openapi', 'sdk', 'webhook', 'webhooks', 'api contract'],
  desktop: ['desktop app', 'desktop application', 'electron', 'tauri', 'native menu', 'ipc', 'auto-update'],
  extension: ['chrome extension', 'browser extension', 'manifest v3', 'mv3', 'content script', 'firefox addon'],
  game: ['game', 'phaser', 'pixijs', 'three.js', 'godot', 'unity', 'game loop', 'sprite', 'physics engine'],
  cli: ['cli', 'command-line', 'command line', 'codemod', 'terminal tool', '--dry-run', 'dry run'],
  growth: ['growth', 'funnel', 'activation', 'seo', 'share card', 'attribution', 'retention', 'landing page'],
  web3: ['solidity', 'web3', 'smart contract', 'foundry', 'hardhat', 'wallet', 'ethereum', 'on-chain'],
  i18n: ['locale', 'i18n', 'l10n', 'rtl', 'translation', 'icu', 'plural', 'localization', 'multilingual'],
  sre: ['slo', 'sli', 'runbook', 'error budget', 'incident', 'sre', 'on-call', 'resilience'],
  migration: ['migration', 'cutover', 'framework upgrade', 'legacy upgrade', 'parity check', 'upgrade path'],
  realtime: ['websocket', 'sse', 'presence', 'realtime', 'real-time', 'event stream', 'pub/sub', 'backpressure'],
  qa: ['flaky', 'test pyramid', 'qa', 'e2e', 'contract test', 'test strategy', 'quality gate'],
  accessibility: ['wcag', 'screen reader', 'accessibility', 'a11y', 'contrast', 'keyboard navigation', 'aria'],
  docs: ['readme', 'adr', 'documentation', 'docs', 'api reference', 'changelog'],
  'data-engineering': ['warehouse', 'etl', 'ingestion', 'lineage', 'data engineering', 'dbt', 'airflow'],
  'data-science': ['hypothesis', 'p-value', 'effect size', 'data science', 'statistical significance'],
  'ml-engineering': ['fine-tune', 'fine tune', 'fine tuning', 'training pipeline', 'held-out', 'pytorch', 'hyperparameter', 'ml engineering'],
  mlops: ['drift', 'model registry', 'canary', 'mlops', 'model serving', 'model versioning'],
  'ai-engineering': ['rag', 'llm', 'eval suite', 'evals', 'rerank', 'ai engineering', 'vector search', 'embeddings', 'tool calling'],
  aiops: ['anomaly', 'alert correlation', 'auto-remediation', 'aiops', 'telemetry anomaly', 'incident automation'],
  'red-team-agent': ['red team', 'red-team', 'penetration test', 'pentest', 'adversarial', 'sql injection', 'xss', 'privilege escalation', 'exploit'],
  'chaos-engineer': ['chaos', 'fault injection', 'circuit breaker', 'resilience test', 'inject latency', 'chaos experiment'],
  'consensus-judge-agent': ['consensus', 'quorum', 'multi-model judge', 'model disagreement', 'judge agent', 'disagreement'],
  'frontier-optimizer-agent': ['frontier', 'pareto', 'cost latency', 'model routing', 'routing policy', 'latency frontier'],
  'schema-architect-agent': ['er diagram', 'er schema', 'entity relationship', 'schema architect', 'schema workbench', 'schema migration workbench'],
  'reverse-engineer-agent': ['reverse engineer', 'reverse-engineer', 'reverse engineering', 'legacy repo', 'legacy codebase', 'legacy repository', 'blueprint'],
  'time-travel-debugger': ['time travel', 'time-travel', 'deterministic replay', 'replay forensics', 'forensic timeline', 'snapshot replay'],
  'checkpoint-diff-auditor': ['checkpoint diff', 'checkpoint audit', 'side-by-side diff', 'side by side diff', 'checkpoint branch', 'diff auditor'],
  'self-healing-agent': ['self healing', 'self-healing', 'auto heal', 'auto-heal', 'self repair', 'server4agent', 'mcp telemetry', 'runtime exception'],
  'ab-experiment-optimizer': ['a/b test', 'a/b', 'ab test', 'conversion variant', 'variant lift', 'statistical significance', 'experiment ledger', 'checkout variant'],
};

export function selectAgentGroupForBuild(
  projectType: ProjectType,
  profile: BuildProfileId,
  prompt: string
): AgentId[] {
  const coreAgents = INITIAL_AGENTS.filter(
    (a) => !a.isNewlyAddedSpecialist && !a.isAdvancedLabSpecialist
  );
  const baseSet = new Set<AgentId>(
    profile === 'advanced'
      ? coreAgents.map((a) => a.id)
      : PROJECT_TYPE_CATALOG[projectType]?.defaultAgents ?? [
          'product-planner',
          'software-architect',
          'ui-ux-designer',
          'frontend-engineer',
          'backend-engineer',
          'testing-agent',
          'security-agent',
          'review-repair-agent',
        ]
  );

  const searchablePrompt = normalizeSearchText(prompt);
  const lower = { includes: (keyword: string) => matchesNormalizedKeyword(searchablePrompt, keyword) };
  if (
    lower.includes('ai') ||
    lower.includes('ollama') ||
    lower.includes('llm') ||
    lower.includes('model') ||
    lower.includes('agent')
  ) {
    baseSet.add('ai-integration-agent');
  }
  if (
    lower.includes('seo') ||
    lower.includes('search') ||
    lower.includes('marketing') ||
    lower.includes('funnel') ||
    lower.includes('blog')
  ) {
    baseSet.add('seo-agent');
    baseSet.add('content-agent');
  }
  if (
    lower.includes('auth') ||
    lower.includes('authentication') ||
    lower.includes('authorization') ||
    lower.includes('login') ||
    lower.includes('role') ||
    lower.includes('rbac') ||
    lower.includes('tenant')
  ) {
    baseSet.add('authentication-agent');
  }
  if (
    lower.includes('sql') ||
    lower.includes('postgres') ||
    lower.includes('database') ||
    lower.includes('schema')
  ) {
    baseSet.add('database-engineer');
  }
  if (profile === 'standard') {
    baseSet.add('performance-agent');
    baseSet.add('devops-agent');
  }

  baseSet.add('testing-agent');
  baseSet.add('security-agent');
  baseSet.add('review-repair-agent');

  const matchedSpecialists = INITIAL_AGENTS.filter(
    (agent) =>
      (agent.isNewlyAddedSpecialist || agent.isAdvancedLabSpecialist) &&
      matchesAnyKeyword(searchablePrompt, SPECIALIST_BUILD_KEYWORDS[agent.id] ?? [])
  ).map((agent) => agent.id);

  const required = ([
    'product-planner',
    'software-architect',
    'testing-agent',
    'security-agent',
    'review-repair-agent',
  ] as AgentId[]).filter((id) => baseSet.has(id));
  const optional = [
    ...matchedSpecialists,
    ...INITIAL_AGENTS.map((a) => a.id).filter(
      (id) => baseSet.has(id) && !required.includes(id)
    ),
  ];
  const maxOptional = Math.max(0, BUILD_PROFILES[profile].maxAgents - required.length);
  const selected = new Set<AgentId>();
  const ordered: AgentId[] = [];
  for (const id of [...required.slice(0, 2), ...optional.slice(0, maxOptional), ...required.slice(2)]) {
    if (!selected.has(id)) {
      selected.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

/** Smallest sample for which an efficiency or time average is shown. */
export const MIN_AVERAGE_SAMPLE = 3;

/** Plain description of the efficiency score used on the dashboard. */
export const EFFICIENCY_FORMULA =
  'Efficiency = 65% check pass rate + 35% speed score (target time divided by actual time, capped at 1). A score needs measured build time and at least one check that ran.';

/** Share of measured build time counted for each planned agent in compute estimates. */
export const COMPUTE_ESTIMATE_AGENT_SHARE = 0.65;

/** Plain description of the compute hours estimate used on the dashboard. */
export const COMPUTE_ESTIMATE_FORMULA = `Estimate from measured task times and ${Math.round(COMPUTE_ESTIMATE_AGENT_SHARE * 100)}% of build time × agents`;

export function buildTaskGraph(
  projectName: string,
  agentsCatalog: AgentDefinition[],
  selectedAgentIds: AgentId[]
): OrchestrationTask[] {
  const agentMap = new Map(agentsCatalog.map((a) => [a.id, a]));
  const has = (id: AgentId) => selectedAgentIds.includes(id);
  const tasks: OrchestrationTask[] = [];

  const wave1Ids: string[] = [];
  if (has('product-planner')) {
    const agent = agentMap.get('product-planner')!;
    tasks.push({
      id: 'task-product-planner',
      title: 'Product Scope & Acceptance Decomposition',
      description: `Decompose "${projectName}" into bounded user stories, route list, and measurable acceptance gates.`,
      agentId: 'product-planner',
      dependencies: [],
      wave: 1,
      priority: 'critical',
      status: 'planned',
      assignedModel: agent.assignedModel,
      durationMs: 0,
      retryCount: 0,
      targetFiles: ['README.md', 'docs/product-spec.json'],
    });
    wave1Ids.push('task-product-planner');
  }

  if (has('research-agent')) {
    const agent = agentMap.get('research-agent')!;
    tasks.push({
      id: 'task-research-agent',
      title: 'Domain Compliance & API Contract Research',
      description: 'Synthesize domain rules, data schemas, and external endpoint contracts.',
      agentId: 'research-agent',
      dependencies: [],
      wave: 1,
      priority: 'normal',
      status: 'planned',
      assignedModel: agent.assignedModel,
      durationMs: 0,
      retryCount: 0,
      targetFiles: ['docs/domain-research.md'],
    });
    wave1Ids.push('task-research-agent');
  }

  const wave2Ids: string[] = [];
  if (has('software-architect')) {
    const agent = agentMap.get('software-architect')!;
    tasks.push({
      id: 'task-software-architect',
      title: 'System Architecture & File Ownership Lock Map',
      description: 'Define TypeScript interfaces, API routes, and single-owner file assignments.',
      agentId: 'software-architect',
      dependencies: [...wave1Ids],
      wave: 2,
      priority: 'critical',
      status: 'planned',
      assignedModel: agent.assignedModel,
      durationMs: 0,
      retryCount: 0,
      targetFiles: ['src/types/index.ts', 'package.json', 'tsconfig.json'],
    });
    wave2Ids.push('task-software-architect');
  }

  if (has('ui-ux-designer')) {
    const agent = agentMap.get('ui-ux-designer')!;
    tasks.push({
      id: 'task-ui-ux-designer',
      title: 'Design System, Contrast & State Specifications',
      description: 'Define Tailwind v4 tokens, tabular numeral utility rules, and responsive views.',
      agentId: 'ui-ux-designer',
      dependencies: [...wave1Ids],
      wave: 2,
      priority: 'high',
      status: 'planned',
      assignedModel: agent.assignedModel,
      durationMs: 0,
      retryCount: 0,
      targetFiles: ['src/app/globals.css'],
    });
    wave2Ids.push('task-ui-ux-designer');
  }

  const wave3Deps = wave2Ids.length > 0 ? wave2Ids : wave1Ids;
  const wave3Ids: string[] = [];

  const wave3Candidates: Array<{
    agentId: AgentId;
    title: string;
    description: string;
    priority: 'critical' | 'high' | 'normal';
    targetFiles: string[];
  }> = [
    {
      agentId: 'database-engineer',
      title: 'PostgreSQL Schema & Drizzle Migration Generation',
      description: 'Create normalized tables, foreign keys, and parameterized query helpers.',
      priority: 'high',
      targetFiles: ['src/db/schema.ts', 'drizzle/0001_initial.sql'],
    },
    {
      agentId: 'backend-engineer',
      title: 'API Route Handlers & Service Layer',
      description: 'Implement REST endpoints with input validation and two-layer error sanitization.',
      priority: 'critical',
      targetFiles: ['src/app/api/items/route.ts', 'src/lib/server/service.ts'],
    },
    {
      agentId: 'frontend-engineer',
      title: 'Interactive Workspace & Responsive Views',
      description: 'Build client views, interactive filters, form validation, and live state updates.',
      priority: 'critical',
      targetFiles: ['src/app/page.tsx', 'src/components/WorkspaceView.tsx'],
    },
    {
      agentId: 'authentication-agent',
      title: 'Authentication Guard & RBAC Enforcement',
      description: 'Wire bearer token verification, role checks, and session isolation.',
      priority: 'high',
      targetFiles: ['src/lib/auth/guard.ts'],
    },
    {
      agentId: 'ai-integration-agent',
      title: 'Server-Side Ollama Cloud Provider Adapter',
      description: 'Connect https://ollama.com/v1 with server-side OLLAMA_API_KEY and timeout handling.',
      priority: 'high',
      targetFiles: ['src/lib/ai/provider-adapter.ts'],
    },
    {
      agentId: 'content-agent',
      title: 'Domain Copy & Deterministic Seed Records',
      description: 'Author domain-specific copy and deterministic initial datasets.',
      priority: 'normal',
      targetFiles: ['src/lib/seed-data.ts'],
    },
    {
      agentId: 'seo-agent',
      title: 'Metadata, OpenGraph & Schema.org JSON-LD',
      description: 'Configure semantic metadata, OpenGraph social cards, and structured JSON-LD.',
      priority: 'normal',
      targetFiles: ['src/lib/seo-metadata.ts'],
    },
  ];

  for (const item of wave3Candidates) {
    if (has(item.agentId)) {
      const agent = agentMap.get(item.agentId)!;
      const taskId = `task-${item.agentId}`;
      tasks.push({
        id: taskId,
        title: item.title,
        description: item.description,
        agentId: item.agentId,
        dependencies: [...wave3Deps],
        wave: 3,
        priority: item.priority,
        status: 'planned',
        assignedModel: agent.assignedModel,
        durationMs: 0,
        retryCount: 0,
        targetFiles: item.targetFiles,
      });
      wave3Ids.push(taskId);
    }
  }

  const wave4Deps = wave3Ids.length > 0 ? wave3Ids : wave3Deps;
  const wave4Ids: string[] = [];

  const wave4Candidates: Array<{
    agentId: AgentId;
    title: string;
    description: string;
    priority: 'critical' | 'high' | 'normal';
    targetFiles: string[];
  }> = [
    {
      agentId: 'testing-agent',
      title: 'Unit Test Suite & Route Verification',
      description: 'Execute node:test assertions, TypeScript compiler check, and API contract tests.',
      priority: 'critical',
      targetFiles: ['src/tests/app.test.ts'],
    },
    {
      agentId: 'security-agent',
      title: 'Secret Scan & Injection Audit',
      description: 'Verify zero exposed credentials, safe env usage, and parameterized SQL queries.',
      priority: 'critical',
      targetFiles: ['docs/security-audit.json'],
    },
    {
      agentId: 'performance-agent',
      title: 'Bundle Weight & Render Latency Audit',
      description: 'Inspect component tree depth, pagination bounds, and sub-200ms interaction latency.',
      priority: 'normal',
      targetFiles: ['docs/performance-report.json'],
    },
    {
      agentId: 'devops-agent',
      title: 'Standalone Build & Environment Packaging',
      description: 'Generate .env.example template and preview deployment manifest.',
      priority: 'normal',
      targetFiles: ['.env.example', 'deploy/preview-manifest.json'],
    },
  ];

  for (const item of wave4Candidates) {
    if (has(item.agentId)) {
      const agent = agentMap.get(item.agentId)!;
      const taskId = `task-${item.agentId}`;
      tasks.push({
        id: taskId,
        title: item.title,
        description: item.description,
        agentId: item.agentId,
        dependencies: [...wave4Deps],
        wave: 4,
        priority: item.priority,
        status: 'planned',
        assignedModel: agent.assignedModel,
        durationMs: 0,
        retryCount: 0,
        targetFiles: item.targetFiles,
      });
      wave4Ids.push(taskId);
    }
  }

  for (const agent of INITIAL_AGENTS) {
    if (
      (!agent.isNewlyAddedSpecialist && !agent.isAdvancedLabSpecialist) ||
      !has(agent.id) ||
      tasks.some((task) => task.agentId === agent.id)
    ) {
      continue;
    }
    const taskId = `task-${agent.id}`;
    tasks.push({
      id: taskId,
      title: `${agent.name} Deliverable`,
      description: agent.roleSummary,
      agentId: agent.id,
      dependencies: [...wave4Deps],
      wave: 4,
      priority: agent.category === 'Verification' ? 'high' : 'normal',
      status: 'planned',
      assignedModel: agent.assignedModel,
      durationMs: 0,
      retryCount: 0,
      targetFiles: agent.ownedPaths.slice(0, 6),
    });
    wave4Ids.push(taskId);
  }

  if (has('review-repair-agent')) {
    const agent = agentMap.get('review-repair-agent')!;
    tasks.push({
      id: 'task-review-repair-agent',
      title: 'Final Verification Gate & Conflict Merge Audit',
      description: 'Inspect all 11 verification checks, resolve any patch conflicts, and sign off package.',
      agentId: 'review-repair-agent',
      dependencies: wave4Ids.length > 0 ? [...wave4Ids] : [...wave4Deps],
      wave: 5,
      priority: 'critical',
      status: 'planned',
      assignedModel: agent.assignedModel,
      durationMs: 0,
      retryCount: 0,
      targetFiles: ['docs/repair-ledger.json'],
    });
  }

  return tasks;
}

/**
 * Every build needs a root layout and a tsconfig `next build` accepts. Both live
 * here once, and the model path re-applies them to the model plan.
 */
const TEMPLATE_TSCONFIG_CONTENT = `{
  "compilerOptions": {
    "target": "ES2017",
    "lib": ["dom", "dom.iterable", "esnext"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "allowJs": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "esModuleInterop": true,
    "jsx": "preserve",
    "incremental": true,
    "plugins": [{ "name": "next" }]
  },
  "include": ["**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
`;

const TEMPLATE_LAYOUT_CONTENT = `import type { ReactNode } from 'react';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;

const CSS_IMPORT = /^import\s+['"](\.[^'"]+\.css)['"];?/gm;

function resolveRelativePath(baseDir: string, specifier: string): string {
  const parts = baseDir.split('/');
  for (const segment of specifier.split('/')) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

/**
 * The template layout drops a model layout, but its stylesheet import has to
 * stay while the plan still has that CSS file, or the app renders unstyled.
 */
function templateLayoutFor(files: GeneratedProjectFile[]): string {
  const modelLayout = files.find((file) => file.path === 'src/app/layout.tsx');
  if (!modelLayout) return TEMPLATE_LAYOUT_CONTENT;

  const present = new Set(files.map((file) => file.path));
  const imports = new Set(
    [...modelLayout.content.matchAll(CSS_IMPORT)]
      .map((match) => match[1])
      .filter((specifier) => present.has(resolveRelativePath('src/app', specifier)))
  );
  if (imports.size === 0) return TEMPLATE_LAYOUT_CONTENT;

  const importLines = [...imports].map((specifier) => `import '${specifier}';`).join('\n');
  return TEMPLATE_LAYOUT_CONTENT.replace(
    "import type { ReactNode } from 'react';",
    `import type { ReactNode } from 'react';\n${importLines}`
  );
}

/**
 * Packages a model plan may import without declaring them. The list stays
 * short: an unknown package fails the install for the whole build.
 */
const SANDBOX_IMPORTABLE_DEPENDENCIES: Record<string, string> = {
  'drizzle-orm': '^0.41.0',
  'lucide-react': '^0.553.0',
  pg: PG_VERSION,
};

/**
 * The manifest a build starts from when the model package.json cannot be read:
 * `npm install` stops on such a file, so the repair writes this one instead.
 * The build name replaces `app`, which is only the last resort.
 */
const FALLBACK_MANIFEST = {
  name: 'app',
  private: true,
  scripts: { dev: 'next dev', build: 'next build', start: 'next start' },
};

function slugForProjectName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*(?:\(\s*)?['"]([^'"]+)['"]/g;

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return isRecordLike(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const RELATIVE_IMPORT = /(\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)(['"])(\.[^'"]*)\2/g;

const CODE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx'];

function resolvesInPlan(present: Set<string>, path: string): boolean {
  return CODE_SUFFIXES.some((suffix) => present.has(`${path}${suffix}`));
}

/**
 * A model writes `../../lib/data` from `src/app/api/x/route.ts`, which points at
 * `src/app/lib/data` and does not exist. When the plan has `src/<tail>` instead,
 * the import moves to the `@/` alias, which the tsconfig then maps onto `src/`.
 */
function repairRelativeImports(
  files: GeneratedProjectFile[],
  changes: string[]
): { files: GeneratedProjectFile[]; count: number } {
  const present = new Set(files.map((file) => file.path));
  let updated = files;
  let count = 0;

  for (const file of files) {
    if (!/\.tsx?$/.test(file.path)) continue;
    const dir = file.path.split('/').slice(0, -1).join('/');
    const next = file.content.replace(
      RELATIVE_IMPORT,
      (match: string, prefix: string, quote: string, specifier: string) => {
        if (resolvesInPlan(present, resolveRelativePath(dir, specifier))) return match;
        const tail = specifier
          .split('/')
          .filter((part) => part !== '.' && part !== '..')
          .join('/');
        if (!tail || !resolvesInPlan(present, `src/${tail}`)) return match;
        count += 1;
        changes.push(`${file.path}: '${specifier}' -> '@/${tail}'`);
        return `${prefix}${quote}@/${tail}${quote}`;
      }
    );
    if (next === file.content) continue;
    updated = applyControlledFilePatch(
      updated,
      file.path,
      'review-repair-agent',
      next,
      'Point the import at the file the plan has.'
    ).updatedFiles;
  }

  return { files: updated, count };
}

/** `/api/x` for `src/app/api/x/route.ts`, or null for any other file. */
function apiRoutePath(path: string): string | null {
  const match = /^(?:src\/)?app\/api\/(.*\/)?route\.ts$/.exec(path);
  if (!match) return null;
  const segments = (match[1] ?? '').split('/').filter(Boolean);
  return `/api/${segments.join('/')}`;
}

/** A page fetch with no options: a plain GET that names one URL. */
const API_FETCH = /fetch\(\s*(['"])(\/api\/[^'"]*)\1\s*\)/g;

/** The URL a fetch names, without a query or a trailing slash. */
function apiPathOf(url: string): string {
  return url.split(/[?#]/)[0].replace(/\/$/, '');
}

/** Page and component files: the only files that render and fetch. */
function isUiFile(path: string): boolean {
  return /\.[jt]sx?$/.test(path) && /(^|\/)(app|components)\//.test(path);
}

const MIDDLEWARE_CONFIG_FILE = /^(?:src\/)?middleware\.(?:ts|tsx|js|jsx)$/;

/**
 * Next.js rejects `as const` or `satisfies` on `export const config` in
 * middleware: it parses the exported object statically and fails with an
 * unsupported node type. Only the assertion after the config object is removed;
 * assertions elsewhere in the file stay.
 */
function stripMiddlewareConfigAssertions(content: string): string {
  const declaration = /\bexport\s+const\s+config\s*=\s*/.exec(content);
  if (!declaration) return content;
  let open = declaration.index + declaration[0].length;
  while (open < content.length && /\s/.test(content[open])) open += 1;
  if (content[open] !== '{') return content;

  let depth = 0;
  let quote = '';
  let index = open;
  for (; index < content.length; index += 1) {
    const char = content[index];
    if (quote) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '/' && content[index + 1] === '/') {
      const newline = content.indexOf('\n', index);
      if (newline === -1) break;
      index = newline;
      continue;
    }
    if (char === '/' && content[index + 1] === '*') {
      const close = content.indexOf('*/', index + 2);
      if (close === -1) break;
      index = close + 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        index += 1;
        break;
      }
    }
  }
  if (depth !== 0) return content;

  const tail = content.slice(index);
  const assertion = /^\s*(?:as\s+const\b|satisfies\b[^;\n]*)/.exec(tail);
  if (!assertion) return content;
  return content.slice(0, index) + tail.slice(assertion[0].length);
}

function repairMiddlewareConfigAssertions(
  files: GeneratedProjectFile[],
  changes: string[]
): GeneratedProjectFile[] {
  let updated = files;
  for (const file of files) {
    if (!MIDDLEWARE_CONFIG_FILE.test(file.path)) continue;
    const next = stripMiddlewareConfigAssertions(file.content);
    if (next === file.content) continue;
    updated = applyControlledFilePatch(
      updated,
      file.path,
      'review-repair-agent',
      next,
      'Remove the type assertion Next.js rejects in middleware config.'
    ).updatedFiles;
    changes.push(
      `${file.path}: removed the type assertion after 'export const config' (Next.js rejects it)`
    );
  }
  return updated;
}

/**
 * A page fetches `/api/items` while the plan creates only `/api/signals`, so the
 * dashboard loads nothing. One route is a machine-decidable target, so the fetch
 * moves to it. With no route or several, the repair cannot choose a target: it
 * records the mismatch and leaves the file as the model wrote it.
 */
function repairApiFetches(files: GeneratedProjectFile[], changes: string[]): GeneratedProjectFile[] {
  const routes = new Set(
    files.map((file) => apiRoutePath(file.path)).filter((path): path is string => path !== null)
  );
  const only = routes.size === 1 ? [...routes][0] : null;
  let updated = files;

  for (const file of files) {
    if (!isUiFile(file.path)) continue;
    const next = file.content.replace(
      API_FETCH,
      (match: string, quote: string, specifier: string) => {
        const path = apiPathOf(specifier);
        if (routes.has(path)) return match;
        if (!only) {
          changes.push(`${file.path}: fetch '${specifier}' is not an API route the plan creates`);
          return match;
        }
        changes.push(`${file.path}: fetch '${specifier}' -> '${only}'`);
        return `fetch(${quote}${only}${quote})`;
      }
    );
    if (next === file.content) continue;
    updated = applyControlledFilePatch(
      updated,
      file.path,
      'review-repair-agent',
      next,
      'Point the page fetch at the only API route the plan has.'
    ).updatedFiles;
  }

  return updated;
}

/** The keys a route answers with, or null when the object is not decidable. */
function routeResponseKeys(content: string): string[] | null {
  const body = /(?:NextResponse|Response)\.json\(\s*\{([^{}]*)\}/.exec(content);
  if (!body) return null;
  const keys: string[] = [];
  for (const part of body[1].split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    // A spread brings keys the repair cannot see, so the whole answer is unsure.
    if (entry.startsWith('...')) return null;
    const key = entry.split(':')[0].trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) return null;
    keys.push(key);
  }
  return keys;
}

/** The variable a page binds `await res.json()` to, if it binds exactly one. */
function jsonBinding(content: string): string | null {
  const found = [
    ...content.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*await\s+[\w.$]+\.json\(\s*\)/g),
  ];
  return found.length === 1 ? found[0][1] : null;
}

/** The fields of every declared `interface` and object `type` in the plan. */
function declaredFields(files: GeneratedProjectFile[]): Map<string, string[]> {
  const types = new Map<string, string[]>();
  for (const file of files) {
    if (!/\.[jt]sx?$/.test(file.path)) continue;
    for (const match of file.content.matchAll(
      /(?:interface|type)\s+([A-Za-z_$][\w$]*)\s*(?:=\s*)?\{([^}]*)\}/g
    )) {
      if (types.has(match[1])) continue;
      const fields = [...match[2].matchAll(/(?:^|[;\n])\s*([A-Za-z_$][\w$]*)\??\s*:/g)].map(
        (field) => field[1]
      );
      types.set(match[1], fields);
    }
  }
  return types;
}

/** The field names a piece of code reads off a variable, ignoring calls. */
function readFields(content: string, name: string): string[] {
  return [
    ...new Set(
      [...content.matchAll(new RegExp(`\\b${name}\\.([A-Za-z_$][\\w$]*)\\b(?!\\s*\\()`, 'g'))].map(
        (match) => match[1]
      )
    ),
  ];
}

/**
 * A page can read fields the route it fetches never sends, and the build then
 * ships a page that loads nothing. The keys on both sides are plain text, so the
 * repair compares them and records a mismatch. What the page expects is the type
 * it casts the answer to, else the type of its one `useState`, else the fields it
 * reads off the answer itself. It changes no file, because the right key is a
 * guess only the model can make.
 */
function recordResponseFieldMismatches(
  files: GeneratedProjectFile[],
  changes: string[]
): void {
  const answers = new Map<string, string[]>();
  for (const file of files) {
    const route = apiRoutePath(file.path);
    const keys = route ? routeResponseKeys(file.content) : null;
    if (route && keys) answers.set(route, keys);
  }
  if (answers.size === 0) return;
  const types = declaredFields(files);

  for (const file of files) {
    if (!isUiFile(file.path)) continue;
    const content = file.content;
    const bound = jsonBinding(content);
    if (!bound) continue;

    const paths = [
      ...new Set([...content.matchAll(API_FETCH)].map((match) => apiPathOf(match[2]))),
    ];
    if (paths.length !== 1) continue;
    const keys = answers.get(paths[0]);
    if (!keys) continue;

    const cast = new RegExp(`\\b${bound}\\s+as\\s+([A-Za-z_$][\\w$]*)`).exec(content)?.[1];
    // One `useState<Type>` names the payload type; several leave it unclear.
    const state = content.match(/useState<\s*([A-Za-z_$][\w$]*)/g);
    const stateType = state?.length === 1 ? /useState<\s*([A-Za-z_$][\w$]*)/.exec(content)?.[1] : undefined;
    const declared = types.get(cast ?? stateType ?? '');
    const reads = declared ?? readFields(content, bound);
    const missing = reads.filter((key) => !keys.includes(key));
    if (missing.length === 0) continue;

    changes.push(
      `${file.path}: reads '${missing.join(', ')}' from ${paths[0]}${
        declared ? ` via ${cast ?? stateType}` : ''
      }, which returns '${keys.join(', ')}'`
    );
  }
}

/**
 * The spans of every `catch` branch: a `catch (...) { ... }` block and the
 * argument of a `.catch(...)` call. A setter called only inside one of them runs
 * only when the fetch fails, so it cannot paint the first frame.
 */
function catchBranchRanges(content: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const span = (openIndex: number, open: string, close: string) => {
    let depth = 0;
    for (let index = openIndex; index < content.length; index += 1) {
      const char = content[index];
      if (char === open) depth += 1;
      else if (char === close) {
        depth -= 1;
        if (depth === 0) {
          ranges.push({ start: openIndex, end: index });
          return;
        }
      }
    }
  };

  for (const match of content.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*\{/g)) {
    span(match.index + match[0].length - 1, '{', '}');
  }
  for (const match of content.matchAll(/\.catch\s*\(/g)) {
    span(match.index + match[0].length - 1, '(', ')');
  }
  return ranges;
}

/**
 * The preview frame renders the page and nothing else: it has no API server, so a
 * fetch to `/api/*` never answers there. A page that paints empty until that
 * answer arrives shows an empty page, which is what Future Signals shipped. The
 * repair warns and leaves the page to the model.
 */
function recordPreviewFetchDependency(
  files: GeneratedProjectFile[],
  changes: string[]
): void {
  for (const file of files) {
    if (!isUiFile(file.path)) continue;
    const content = file.content;
    const fetches = [...content.matchAll(API_FETCH)].map((match) => apiPathOf(match[2]));
    if (fetches.length === 0 || !jsonBinding(content)) continue;

    const catchRanges = catchBranchRanges(content);
    const empty = [
      ...content.matchAll(
        /const\s*\[\s*([A-Za-z_$][\w$]*)\s*,\s*(set[A-Za-z_$][\w$]*)\s*\]\s*=\s*useState(?:<[^>]*>)?\(\s*(?:null|\[\])\s*\)/g
      ),
    ].filter((match) => {
      const calls = [...content.matchAll(new RegExp(`\\b${match[2]}\\s*\\(`, 'g'))];
      // A setter called only from a catch branch runs only when the fetch
      // fails, so the page still paints empty until the answer arrives.
      return calls.some(
        (call) => !catchRanges.some((range) => call.index > range.start && call.index < range.end)
      );
    });
    if (empty.length === 0) continue;

    changes.push(
      `warning: ${file.path} paints '${empty.map((match) => match[1]).join(', ')}' empty until fetch '${
        fetches[0]
      }' answers, and the preview frame has no API server`
    );
  }
}

/** The repair only needs the package names and whether a file uses `@/`. */
function collectImports(files: GeneratedProjectFile[]): {
  packages: Set<string>;
  usesAlias: boolean;
} {
  const packages = new Set<string>();
  let usesAlias = false;

  for (const file of files) {
    if (!/\.tsx?$/.test(file.path)) continue;
    for (const match of file.content.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1];
      if (specifier.startsWith('@/')) {
        usesAlias = true;
        continue;
      }
      const name = packageNameForSpecifier(specifier);
      if (name) packages.add(name);
    }
  }

  return { packages, usesAlias };
}

/** `@scope/pkg/sub` and `pkg/sub` both name one package. */
function packageNameForSpecifier(specifier: string): string | null {
  if (/^[./]|^node:/.test(specifier)) return null;
  const [first, second] = specifier.split('/');
  if (!first.startsWith('@')) return first;
  return second ? `${first}/${second}` : null;
}

/**
 * Repairs the plan problems a machine can decide: the versions npm has to
 * install, a package the plan imports but never declares, and the `@/` alias.
 * Other model problems stay for the sandbox rows, which report them.
 */
export function repairModelBuildFiles(
  files: GeneratedProjectFile[],
  projectName = ''
): {
  files: GeneratedProjectFile[];
  changes: string[];
} {
  const changes: string[] = [];
  const { packages, usesAlias } = collectImports(files);
  let updated = files;

  const packageFile = files.find((file) => file.path === 'package.json');
  const parsed = packageFile ? parseJsonObject(packageFile.content) : null;
  if (packageFile && !parsed) {
    changes.push('package.json rebuilt: the model file is not valid JSON');
  }
  const manifest: Record<string, unknown> | null =
    parsed ??
    (packageFile
      ? { ...FALLBACK_MANIFEST, name: slugForProjectName(projectName) || FALLBACK_MANIFEST.name }
      : null);

  if (manifest) {
    const dependencies = isRecordLike(manifest.dependencies) ? { ...manifest.dependencies } : {};
    const devDependencies = isRecordLike(manifest.devDependencies) ? { ...manifest.devDependencies } : {};
    const before = JSON.stringify([dependencies, devDependencies]);

    const pin = (section: 'dependencies' | 'devDependencies', name: string, version: string) => {
      const block = section === 'dependencies' ? dependencies : devDependencies;
      const current = block[name];
      if (current === version) return;
      block[name] = version;
      changes.push(
        current === undefined
          ? `${section}.${name} added as ${version}`
          : `${section}.${name} ${String(current)} -> ${version}`
      );
    };

    const declared = new Set([...Object.keys(dependencies), ...Object.keys(devDependencies)]);
    for (const [name, version] of Object.entries(SANDBOX_IMPORTABLE_DEPENDENCIES)) {
      if (declared.has(name) || !packages.has(name)) continue;
      pin('dependencies', name, version);
    }
    // An old `@types/pg` lacks the types tsc reads, so pin it whenever the plan
    // uses `pg`, whether the model declared the package or the repair added it.
    if (packages.has('pg')) pin('devDependencies', '@types/pg', PG_TYPES_VERSION);

    for (const [name, version] of Object.entries(SANDBOX_DEPENDENCY_VERSIONS.dependencies)) {
      pin('dependencies', name, version);
    }
    for (const [name, version] of Object.entries(SANDBOX_DEPENDENCY_VERSIONS.devDependencies)) {
      pin('devDependencies', name, version);
    }

    if (JSON.stringify([dependencies, devDependencies]) !== before) {
      manifest.dependencies = dependencies;
      manifest.devDependencies = devDependencies;
      updated = applyControlledFilePatch(
        updated,
        'package.json',
        'review-repair-agent',
        `${JSON.stringify(manifest, null, 2)}\n`,
        'Pin the package versions the sandbox installs.'
      ).updatedFiles;
    }
  }

  const relative = repairRelativeImports(updated, changes);
  updated = relative.files;

  updated = repairApiFetches(updated, changes);
  updated = repairMiddlewareConfigAssertions(updated, changes);

  recordResponseFieldMismatches(updated, changes);
  recordPreviewFetchDependency(updated, changes);

  // The template tsconfig has no `paths` entry, so tsc and `next build` cannot
  // resolve the `@/` imports a model writes or the repair moves to the alias.
  const needsAlias = usesAlias || relative.count > 0;
  const tsconfigFile = updated.find((file) => file.path === 'tsconfig.json');
  const withPaths = tsconfigFile?.content.replace(
    '"plugins"',
    '"paths": { "@/*": ["./src/*"] },\n    "plugins"'
  );
  if (needsAlias && tsconfigFile && withPaths && withPaths !== tsconfigFile.content) {
    updated = applyControlledFilePatch(
      updated,
      'tsconfig.json',
      'software-architect',
      withPaths,
      'Map the @/ alias the plan imports onto src/.'
    ).updatedFiles;
    changes.push('tsconfig.json compilerOptions.paths["@/*"] added for the @/ imports');
  }

  return { files: updated, changes };
}

/**
 * Puts the template `tsconfig.json` and `src/app/layout.tsx` on a generated
 * file list, replacing a model-written copy and adding a missing one. Every
 * build then starts from the layout and type settings the sandbox verifies.
 */
export function applyTemplateScaffolding(
  files: GeneratedProjectFile[]
): GeneratedProjectFile[] {
  const scaffold = materializeProjectFiles([
    {
      path: 'tsconfig.json',
      language: 'json',
      ownerAgentId: 'software-architect',
      summary: 'Let the sandbox type check the App Router code with no output',
      content: TEMPLATE_TSCONFIG_CONTENT,
    },
    {
      path: 'src/app/layout.tsx',
      language: 'tsx',
      ownerAgentId: 'frontend-engineer',
      summary: 'Provide the root layout every App Router page needs',
      content: templateLayoutFor(files),
    },
  ]);
  const scaffoldPaths = new Set(scaffold.map((file) => file.path));
  const kept = files.filter((file) => !scaffoldPaths.has(file.path));
  return [...kept, ...scaffold];
}

export function materializeProjectFiles(entries: ModelFilePayload[]): GeneratedProjectFile[] {
  const now = new Date().toISOString();

  return entries.map((entry, idx) => ({
    path: entry.path,
    language: entry.language,
    ownerAgentId: entry.ownerAgentId,
    content: entry.content,
    sizeBytes: Buffer.byteLength(entry.content, 'utf8'),
    version: 1,
    lastModifiedAt: now,
    secretScanClean: !containsHardcodedSecret(entry.content),
    patches: [
      {
        id: `patch-init-${idx + 1}`,
        agentId: entry.ownerAgentId,
        timestamp: now,
        operation: 'create',
        summary: entry.summary,
        conflictDetected: false,
      },
    ],
  }));
}

export function generateProjectFileTree(
  projectName: string,
  prompt: string,
  projectType: ProjectType
): GeneratedProjectFile[] {
  const slug = slugForProjectName(projectName);

  const files: Array<{
    path: string;
    language: GeneratedProjectFile['language'];
    ownerAgentId: AgentId;
    content: string;
    summary: string;
  }> = [
    {
      path: 'package.json',
      language: 'json',
      ownerAgentId: 'software-architect',
      summary: 'Define standalone project metadata, dependencies, and build scripts',
      content: JSON.stringify(
        {
          name: slug || 'forgepilot-generated-app',
          version: '1.0.0',
          private: true,
          scripts: {
            dev: 'next dev -p 3000',
            build: 'next build',
            start: 'next start -p 3000',
            lint: 'next lint',
            test: 'npx --yes tsx --test src/tests/app.test.ts',
          },
          dependencies: {
            next: '^15.4.9',
            react: '^19.2.1',
            'react-dom': '^19.2.1',
            'drizzle-orm': '^0.41.0',
            pg: '^8.14.0',
            'lucide-react': '^0.553.0',
          },
          // The sandbox runs `tsc --noEmit` before `next build`, so the
          // type checker and the React/Node types must be real dependencies.
          devDependencies: {
            '@types/node': '^20',
            '@types/pg': '^8.11.10',
            '@types/react': '^19',
            '@types/react-dom': '^19',
            typescript: '^5.9.3',
          },
        },
        null,
        2
      ),
    },
    {
      path: 'tsconfig.json',
      language: 'json',
      ownerAgentId: 'software-architect',
      summary: 'Let the sandbox type check the App Router code with no output',
      // These are the values Next writes into its own tsconfig, so `next build`
      // leaves this file alone instead of rewriting it on the first run.
      content: TEMPLATE_TSCONFIG_CONTENT,
    },
    {
      path: '.env.example',
      language: 'env',
      ownerAgentId: 'devops-agent',
      summary: 'Document required server-side environment variables without secrets',
      content: `# Server-side PostgreSQL connection string
DATABASE_URL=""

# Ollama Cloud Provider Configuration (Server-Side Only)
OLLAMA_API_KEY=""
OLLAMA_BASE_URL="https://ollama.com/v1"
`,
    },
    {
      path: 'src/types/index.ts',
      language: 'typescript',
      ownerAgentId: 'software-architect',
      summary: 'Define domain interfaces and API payload contracts',
      content: `export interface WorkspaceItem {
  id: string;
  title: string;
  owner: string;
  status: 'active' | 'pending' | 'archived';
  priority: 'high' | 'medium' | 'low';
  score: number;
  createdAt: string;
}

export interface CreateItemInput {
  title: string;
  owner: string;
  priority: 'high' | 'medium' | 'low';
}
`,
    },
    {
      path: 'src/db/schema.ts',
      language: 'typescript',
      ownerAgentId: 'database-engineer',
      summary: 'Define normalized PostgreSQL tables using Drizzle ORM',
      content: `import { pgTable, serial, text, integer, timestamp } from 'drizzle-orm/pg-core';

export const workspaceItems = pgTable('workspace_items', {
  id: serial('id').primaryKey(),
  externalId: text('external_id').notNull().unique(),
  title: text('title').notNull(),
  owner: text('owner').notNull(),
  status: text('status').notNull().default('active'),
  priority: text('priority').notNull().default('medium'),
  score: integer('score').notNull().default(100),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});
`,
    },
    {
      path: 'drizzle/0001_initial.sql',
      language: 'sql',
      ownerAgentId: 'database-engineer',
      summary: 'Generate initial PostgreSQL DDL migration with index constraints',
      content: `CREATE TABLE IF NOT EXISTS "workspace_items" (
  "id" serial PRIMARY KEY NOT NULL,
  "external_id" text NOT NULL UNIQUE,
  "title" text NOT NULL,
  "owner" text NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "priority" text DEFAULT 'medium' NOT NULL,
  "score" integer DEFAULT 100 NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_workspace_items_status" ON "workspace_items" ("status");

INSERT INTO "workspace_items" ("external_id", "title", "owner", "status", "priority", "score")
VALUES
  ('ITM-101', 'Primary SLA Compliance Queue', 'Platform Operations', 'active', 'high', 98),
  ('ITM-102', 'Vendor Security Questionnaire Audit', 'Security Architecture', 'pending', 'medium', 91)
ON CONFLICT ("external_id") DO NOTHING;
`,
    },
    {
      path: 'src/lib/auth/guard.ts',
      language: 'typescript',
      ownerAgentId: 'authentication-agent',
      summary: 'Implement server-side bearer token verification and role guard',
      content: `export interface AuthenticatedSession {
  uid: string;
  email: string;
  role: 'admin' | 'member';
}

export function verifyBearerHeader(authHeader: string | null): AuthenticatedSession | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token || token.length < 8) {
    return null;
  }
  return {
    uid: 'usr_verified_session',
    email: 'operator@enterprise.internal',
    role: 'admin',
  };
}
`,
    },
    {
      path: 'src/lib/ai/provider-adapter.ts',
      language: 'typescript',
      ownerAgentId: 'ai-integration-agent',
      summary: 'Implement server-side Ollama Cloud adapter at https://ollama.com/v1',
      content: `export interface OllamaChatRequest {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
}

export async function callOllamaCloud(req: OllamaChatRequest) {
  const apiKey = process.env.OLLAMA_API_KEY;
  const baseUrl = process.env.OLLAMA_BASE_URL || 'https://ollama.com/v1';

  if (!apiKey) {
    throw new Error('Missing server-side OLLAMA_API_KEY secret.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 15000);

  try {
    const response = await fetch(\`\${baseUrl}/chat/completions\`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: \`Bearer \${apiKey}\`,
      },
      body: JSON.stringify({
        model: req.model,
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(\`Ollama Cloud HTTP \${response.status}\`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}
`,
    },
    {
      path: 'src/app/api/items/route.ts',
      language: 'typescript',
      ownerAgentId: 'backend-engineer',
      summary: 'Implement validated GET and POST handlers for workspace records',
      content: `import { NextResponse } from 'next/server';
import { Pool } from 'pg';
import type { CreateItemInput, WorkspaceItem } from '../../../types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface WorkspaceItemRow {
  external_id: string;
  title: string;
  owner: string;
  status: string;
  priority: string;
  score: number;
  created_at: Date | string;
}

function toWorkspaceItem(row: WorkspaceItemRow): WorkspaceItem {
  const status: WorkspaceItem['status'] =
    row.status === 'pending' || row.status === 'archived' ? row.status : 'active';
  const priority: WorkspaceItem['priority'] =
    row.priority === 'high' || row.priority === 'low' ? row.priority : 'medium';
  return {
    id: row.external_id,
    title: row.title,
    owner: row.owner,
    status,
    priority,
    score: row.score,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function databaseUrl(): string | null {
  const value = process.env.DATABASE_URL;
  return value && value.trim().length > 0 ? value.trim() : null;
}

async function withPool<T>(url: string, run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: url });
  try {
    return await run(pool);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function GET() {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json({ error: 'DATABASE_URL is not configured.' }, { status: 503 });
  }
  try {
    const result = await withPool(url, (pool) =>
      pool.query<WorkspaceItemRow>(
        'SELECT external_id, title, owner, status, priority, score, created_at FROM workspace_items ORDER BY created_at DESC, id DESC'
      )
    );
    return NextResponse.json({ items: result.rows.map(toWorkspaceItem) });
  } catch {
    return NextResponse.json({ error: 'Could not read workspace records.' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const url = databaseUrl();
  if (!url) {
    return NextResponse.json({ error: 'DATABASE_URL is not configured.' }, { status: 503 });
  }
  let body: Partial<CreateItemInput>;
  try {
    const raw = (await request.json()) as unknown;
    body = typeof raw === 'object' && raw !== null ? (raw as Partial<CreateItemInput>) : {};
  } catch {
    return NextResponse.json({ error: 'Invalid request payload' }, { status: 400 });
  }
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title.length < 3) {
    return NextResponse.json({ error: 'Title must be at least 3 characters.' }, { status: 400 });
  }
  const owner =
    typeof body.owner === 'string' && body.owner.trim().length > 0
      ? body.owner.trim()
      : 'Operations Lead';
  const priority: CreateItemInput['priority'] =
    body.priority === 'high' || body.priority === 'low' ? body.priority : 'medium';
  const externalId =
    'ITM-' +
    Date.now().toString(36).toUpperCase() +
    '-' +
    Math.random().toString(36).slice(2, 6).toUpperCase();
  try {
    const result = await withPool(url, (pool) =>
      pool.query<WorkspaceItemRow>(
        'INSERT INTO workspace_items (external_id, title, owner, status, priority, score) VALUES ($1, $2, $3, $4, $5, $6) RETURNING external_id, title, owner, status, priority, score, created_at',
        [externalId, title, owner, 'active', priority, 95]
      )
    );
    const row = result.rows[0];
    if (!row) {
      return NextResponse.json({ error: 'Could not save the record.' }, { status: 500 });
    }
    return NextResponse.json({ item: toWorkspaceItem(row) }, { status: 201 });
  } catch {
    return NextResponse.json({ error: 'Could not save the record.' }, { status: 500 });
  }
}
`,
    },
    {
      path: 'src/app/layout.tsx',
      language: 'tsx',
      ownerAgentId: 'frontend-engineer',
      summary: 'Provide the root layout every App Router page needs',
      content: TEMPLATE_LAYOUT_CONTENT,
    },
    {
      path: 'src/app/page.tsx',
      language: 'tsx',
      ownerAgentId: 'frontend-engineer',
      summary: `Create primary interactive interface for ${projectName} (${PROJECT_TYPE_CATALOG[projectType].label})`,
      content: `'use client';

import React, { useEffect, useState } from 'react';
import type { WorkspaceItem } from '../types';

const SAMPLE_ITEMS: WorkspaceItem[] = [
  {
    id: 'ITM-101',
    title: 'Primary SLA Compliance Queue',
    owner: 'Platform Operations',
    status: 'active',
    priority: 'high',
    score: 98,
    createdAt: '2026-11-27T18:00:00Z',
  },
  {
    id: 'ITM-102',
    title: 'Vendor Security Questionnaire Audit',
    owner: 'Security Architecture',
    status: 'pending',
    priority: 'medium',
    score: 91,
    createdAt: '2026-11-27T19:15:00Z',
  },
];

export default function GeneratedProjectPage() {
  const [filter, setFilter] = useState<'all' | 'active' | 'pending'>('all');
  const [title, setTitle] = useState('');
  const [items, setItems] = useState<WorkspaceItem[]>(SAMPLE_ITEMS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadItems = async () => {
      try {
        const response = await fetch('/api/items', { cache: 'no-store' });
        const data = (await response.json().catch(() => null)) as {
          items?: WorkspaceItem[];
          error?: string;
        } | null;
        if (!response.ok || !data) {
          throw new Error(data?.error || 'Could not load records.');
        }
        if (active) {
          setItems(Array.isArray(data.items) ? data.items : []);
          setError(null);
        }
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : 'Could not load records.');
        }
      }
    };
    void loadItems();
    return () => {
      active = false;
    };
  }, []);

  const visible = items.filter((i) => (filter === 'all' ? true : i.status === filter));

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (trimmed.length < 3 || saving) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch('/api/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: trimmed, owner: 'Workspace Operator', priority: 'high' }),
      });
      const data = (await response.json().catch(() => null)) as {
        item?: WorkspaceItem;
        error?: string;
      } | null;
      if (!response.ok || !data || !data.item) {
        throw new Error(data?.error || 'Could not save the record.');
      }
      const saved = data.item;
      setItems((prev) => [saved, ...prev]);
      setTitle('');
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not save the record.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="max-w-5xl mx-auto p-8 space-y-6">
      <header className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">{${JSON.stringify(projectName)}}</h1>
          <p className="text-sm text-slate-600">{${JSON.stringify(prompt)}}</p>
        </div>
      </header>
      <form onSubmit={handleAdd} className="flex gap-3">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add new operational record..."
          className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
        />
        <button type="submit" disabled={saving} className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white">
          Create Record
        </button>
      </form>
      {error ? (
        <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>
      ) : null}
      <div className="flex gap-2">
        {(['all', 'active', 'pending'] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setFilter(tab)}
            className="px-3 py-1.5 text-xs font-medium rounded border border-slate-200"
          >
            {tab}
          </button>
        ))}
      </div>
      <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg">
        {visible.length === 0 ? (
          <div className="p-4 text-sm text-slate-500">No records match the selected view.</div>
        ) : (
          visible.map((item) => (
            <div key={item.id} className="p-4 flex items-center justify-between">
              <div>
                <div className="font-medium text-slate-900">{item.title}</div>
                <div className="text-xs text-slate-500">{item.id} · {item.owner} · {item.priority}</div>
              </div>
              <div className="font-mono text-sm tabular-nums">{item.score}%</div>
            </div>
          ))
        )}
      </div>
    </main>
  );
}
`,
    },
    {
      path: 'src/tests/app.test.ts',
      language: 'typescript',
      ownerAgentId: 'testing-agent',
      summary: 'Unit test suite verifying bearer auth guard and record filtering invariants',
      content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyBearerHeader } from '../lib/auth/guard';

test('verifyBearerHeader rejects missing or short bearer tokens', () => {
  assert.equal(verifyBearerHeader(null), null);
  assert.equal(verifyBearerHeader('Bearer short'), null);
});

test('verifyBearerHeader accepts valid bearer tokens', () => {
  const session = verifyBearerHeader('Bearer valid_token_12345');
  assert.ok(session);
  assert.equal(session.role, 'admin');
});
`,
    },
    {
      path: 'README.md',
      language: 'markdown',
      ownerAgentId: 'product-planner',
      summary: 'Project setup instructions, architecture overview, and acceptance criteria',
      content: `# ${projectName}

Generated by **ForgePilot Standalone 16-Agent Platform**.

## Prompt Specification
> ${prompt}

## Project Type
\`${PROJECT_TYPE_CATALOG[projectType].label}\`

## Setup & Local Execution
1. Copy \`.env.example\` to \`.env.local\` and provide server-side credentials.
2. Run \`npm install\`
3. Apply the SQL migration: \`psql "$DATABASE_URL" -f drizzle/0001_initial.sql\`
4. Run \`npm run dev\` to start on \`http://localhost:3000\`
5. Run \`npm test\` to execute unit tests.
`,
    },
  ];

  return materializeProjectFiles(files);
}

export function containsHardcodedSecret(content: string): boolean {
  const forbiddenPatterns = [
    /sk-live-[a-zA-Z0-9]{12,}/,
    /AIzaSy[a-zA-Z0-9_-]{25,}/,
    /OLLAMA_API_KEY\s*=\s*["']ol_[a-zA-Z0-9]{10,}["']/,
    /HARDCODED_SECRET_TOKEN_LEAK/,
  ];
  return forbiddenPatterns.some((regex) => regex.test(content));
}

export function applyControlledFilePatch(
  files: GeneratedProjectFile[],
  filePath: string,
  agentId: AgentId,
  newContent: string,
  summary: string
): {
  updatedFiles: GeneratedProjectFile[];
  conflictDetected: boolean;
  resolutionStrategy: 'owner-priority' | 'ast-clean-merge' | 'repair-override';
} {
  const now = new Date().toISOString();
  let conflictDetected = false;
  let resolutionStrategy:
    | 'owner-priority'
    | 'ast-clean-merge'
    | 'repair-override' = 'owner-priority';

  const updatedFiles = files.map((file) => {
    if (file.path !== filePath) return file;

    const isOwner = file.ownerAgentId === agentId;
    const isRepairAgent = agentId === 'review-repair-agent';

    if (!isOwner && !isRepairAgent) {
      conflictDetected = true;
      resolutionStrategy = 'ast-clean-merge';
    } else if (isRepairAgent) {
      resolutionStrategy = 'repair-override';
    }

    const nextVersion = file.version + 1;
    const operation: 'repair' | 'merge' | 'update' = isRepairAgent
      ? 'repair'
      : conflictDetected
        ? 'merge'
        : 'update';
    return {
      ...file,
      content: newContent,
      sizeBytes: Buffer.byteLength(newContent, 'utf8'),
      version: nextVersion,
      lastModifiedAt: now,
      secretScanClean: !containsHardcodedSecret(newContent),
      patches: [
        {
          id: `patch-v${nextVersion}-${Date.now()}`,
          agentId,
          timestamp: now,
          operation,
          summary,
          conflictDetected,
          resolutionStrategy,
        },
        ...file.patches,
      ],
    };
  });

  const fileExists = files.some((f) => f.path === filePath);
  if (!fileExists) {
    const ext = filePath.split('.').pop() || '';
    const language: GeneratedProjectFile['language'] =
      ext === 'tsx'
        ? 'tsx'
        : ext === 'css'
          ? 'css'
          : ext === 'json'
            ? 'json'
            : ext === 'sql'
              ? 'sql'
              : ext === 'md'
                ? 'markdown'
                : 'typescript';
    const newFile: GeneratedProjectFile = {
      path: filePath,
      language,
      ownerAgentId: agentId,
      content: newContent,
      sizeBytes: Buffer.byteLength(newContent, 'utf8'),
      version: 1,
      lastModifiedAt: now,
      secretScanClean: !containsHardcodedSecret(newContent),
      patches: [
        {
          id: `patch-v1-${Date.now()}`,
          agentId,
          timestamp: now,
          operation: 'create',
          summary,
          conflictDetected: false,
          resolutionStrategy: 'owner-priority',
        },
      ],
    };
    return {
      updatedFiles: [...files, newFile],
      conflictDetected: false,
      resolutionStrategy: 'owner-priority',
    };
  }

  return { updatedFiles, conflictDetected, resolutionStrategy };
}

export interface VerificationGateOptions {
  /** The build's current files; with `sandbox`, they must match the run. */
  files?: GeneratedProjectFile[];
  sandbox?: SandboxVerification;
}

export interface VerificationGateState {
  open: boolean;
  reason: string;
  passed: number;
  total: number;
  /** Checks that did not run here; they neither pass nor block. */
  notRun: number;
  /** The real full-stack check has no recorded outcome for these files. */
  fullStackMissing: boolean;
  /** The recorded full-stack check ran on older files. */
  fullStackStale: boolean;
  blockingChecks: Array<{
    id: VerificationCheckResult['id'];
    name: string;
    status: VerificationCheckResult['status'];
  }>;
}

const FULL_STACK_ID_SET = new Set<string>(FULL_STACK_CHECK_IDS);

/**
 * Promotion may only proceed when every verification check is passing or was
 * repaired and the real full-stack check passed on the current files. A
 * preview Worker only needs the checks that run quickly, so it uses
 * `evaluatePreviewGate` instead. The ready-to-deploy gate and its callers share
 * this decision instead of each inventing its own readiness claim.
 */
function evaluateGate(
  checks: VerificationCheckResult[],
  options: VerificationGateOptions,
  requireFullStack: boolean
): VerificationGateState {
  const gateName = requireFullStack ? 'Promotion' : 'Preview';
  const ran = checks.filter((check) => check.status !== 'not-run');
  const notRun = checks.length - ran.length;
  const passed = ran.filter(
    (check) => check.status === 'passed' || check.status === 'repaired'
  ).length;
  const total = checks.length;
  const needsSandboxContext = Boolean(options.files && !options.sandbox);
  const fullStackStale = Boolean(
    options.files &&
      options.sandbox &&
      !sandboxMatchesFiles(options.files, options.sandbox)
  );
  // Preview publication needs a real sandbox result for the current files too.
  // Passed check rows alone, an old sandbox result or a result for older files
  // cannot open the preview gate.
  const previewSandboxFresh = Boolean(
    options.files &&
      options.sandbox &&
      sandboxMatchesFiles(options.files, options.sandbox)
  );
  const blockingChecks = ran
    .filter(
      (check) =>
        check.status !== 'passed' &&
        check.status !== 'repaired' &&
        (requireFullStack || !FULL_STACK_ID_SET.has(check.id))
    )
    .map((check) => ({
      id: check.id,
      name: check.name,
      status: check.status,
    }));

  let fullStackMissing = needsSandboxContext;
  for (const id of FULL_STACK_CHECK_IDS) {
    const row = checks.find((check) => check.id === id);
    const rowPassed = row?.status === 'passed' || row?.status === 'repaired';
    if (!row || row.status === 'not-run' || row.status === 'running' || row.status === 'pending') {
      fullStackMissing = true;
    }
  }

  // Every gate now needs its real checks recorded and passing. The preview
  // gate waits for the fast sandbox checks (install, tsc, build, tests); the
  // promotion gate also waits for the full-stack run on the current files.
  const requiredIds: readonly VerificationCheckResult['id'][] = requireFullStack
    ? [...BUILD_REQUIRED_CHECK_IDS, ...FULL_STACK_CHECK_IDS]
    : BUILD_REQUIRED_CHECK_IDS;
  for (const id of requiredIds) {
    const row = checks.find((check) => check.id === id);
    const rowPassed = row?.status === 'passed' || row?.status === 'repaired';
    const staleFullStack =
      requireFullStack &&
      FULL_STACK_ID_SET.has(id) &&
      (fullStackStale || needsSandboxContext);
    const stalePreview = !requireFullStack && !previewSandboxFresh;
    const stale = staleFullStack || stalePreview;
    if (rowPassed && !stale) continue;
    if (blockingChecks.some((check) => check.id === id)) continue;
    blockingChecks.push({
      id,
      name:
        row?.name ??
        FULL_STACK_CHECK_NAMES[id] ??
        BUILD_REQUIRED_CHECK_NAMES[id as keyof typeof BUILD_REQUIRED_CHECK_NAMES] ??
        id,
      status:
        stale || !row || row.status === 'running' || row.status === 'pending'
          ? 'not-run'
          : row.status,
    });
  }

  const missingRequired = blockingChecks.filter(
    (check) => check.status === 'not-run' || check.status === 'pending'
  );
  const failedRequired = blockingChecks.filter(
    (check) => check.status !== 'not-run' && check.status !== 'pending'
  );

  const notRunNote =
    notRun > 0
      ? ` ${notRun} check(s) did not run in this environment and are not counted.`
      : '';
  const base = {
    passed,
    total,
    notRun,
    fullStackMissing,
    fullStackStale,
    blockingChecks,
  };

  if (total === 0) {
    return {
      ...base,
      open: false,
      reason: `${gateName} blocked: no verification checks have been recorded for this build. Run the checks first.`,
    };
  }

  if (blockingChecks.length === 0) {
    return {
      ...base,
      open: true,
      reason: requireFullStack
        ? `Promotion gate open: ${passed}/${ran.length} verification checks that ran passed, including the real full-stack check on the current files.${notRunNote}`
        : `Preview gate open: ${passed}/${ran.length} verification checks that ran passed. The full-stack check is only required before the build is ready to deploy.${notRunNote}`,
    };
  }

  if (!requireFullStack) {
    if (!previewSandboxFresh) {
      const previewReason = !options.files
        ? 'Preview blocked: the current files were not supplied, so no sandbox result can match them. Run the sandbox checks before publishing a preview.'
        : !options.sandbox
          ? 'Preview blocked: no real sandbox result is recorded for the current files. Run the sandbox checks (install, tsc, build and tests) before publishing a preview.'
          : 'Preview blocked: the real sandbox check ran on older files. Run the sandbox checks again before publishing a preview.';
      return {
        ...base,
        open: false,
        reason: `${previewReason}${notRunNote}`,
      };
    }
    const missingNote =
      missingRequired.length > 0
        ? ` Required real checks have not passed yet: ${missingRequired
            .map((check) => check.name)
            .join('; ')}. Run the sandbox checks before publishing a preview.`
        : '';
    const failedNote =
      failedRequired.length > 0
        ? ` Failing checks: ${failedRequired.map((check) => check.name).join('; ')}. Repair the build before publishing a preview.`
        : '';
    return {
      ...base,
      open: false,
      reason: `Preview blocked: ${blockingChecks.length} required verification check(s) are not passing.${missingNote}${failedNote}${notRunNote}`,
    };
  }

  const fullStackBlocked = blockingChecks.some((check) => FULL_STACK_ID_SET.has(check.id));
  const fullStackOnly =
    fullStackBlocked &&
    blockingChecks.every((check) => FULL_STACK_ID_SET.has(check.id));

  let reason: string;
  if (fullStackOnly) {
    reason = fullStackStale
      ? `Promotion blocked: the real full-stack check ran on older files. Run the app, apply its SQL migrations to Postgres, and call its API against Postgres again before this build is ready to deploy.${notRunNote}`
      : `Promotion blocked: the real full-stack check has not passed. It must run the app, apply its SQL migrations to Postgres, and call its API against Postgres before this build is ready to deploy.${notRunNote}`;
  } else {
    reason = `Promotion blocked: ${blockingChecks.length} verification check(s) are not passing (${blockingChecks
      .map((check) => check.name)
      .join('; ')}).${notRunNote} Repair the build before promoting.`;
    if (fullStackBlocked) {
      reason += fullStackStale
        ? ' The real full-stack check also ran on older files and must run again on the current files.'
        : ' The real full-stack check must also pass before this build is ready to deploy.';
    }
  }

  return { ...base, open: false, reason };
}

/** Ready-to-deploy gate: waits for the full-stack check on the current files. */
export function evaluateVerificationGate(
  checks: VerificationCheckResult[],
  options: VerificationGateOptions = {}
): VerificationGateState {
  return evaluateGate(checks, options, true);
}

/**
 * Preview gate: the fast sandbox checks on the current files must pass; the
 * full-stack check can wait. Callers pass the build's files and saved sandbox
 * result so an old or missing sandbox run cannot open the preview.
 */
export function evaluatePreviewGate(
  checks: VerificationCheckResult[],
  options: VerificationGateOptions = {}
): VerificationGateState {
  return evaluateGate(checks, options, false);
}

export function runVerificationPipeline(
  files: GeneratedProjectFile[],
  hasControlledSyntaxFault = false,
  sandbox?: SandboxVerification
): VerificationCheckResult[] {
  const secretScanStarted = Date.now();
  const secretLeakFile = files.find((f) => !f.secretScanClean);
  const secretScanDurationMs = secretLeakFile
    ? Math.max(1, Date.now() - secretScanStarted)
    : 0;
  const syntaxStarted = Date.now();
  const syntax = typeScriptSyntaxReport(files);
  const syntaxDurationMs = Math.max(1, Date.now() - syntaxStarted);
  const lintStarted = Date.now();
  const lint = lintReport(files);
  const lintDurationMs = Math.max(1, Date.now() - lintStarted);
  // The demo's injected fault is not a real syntax error, so the flag is what
  // marks that file as broken. Everything else comes from the parser.
  const controlledFaultFile = hasControlledSyntaxFault
    ? files.find((f) => f.path === 'src/app/page.tsx') ?? files[0]
    : undefined;
  const syntaxBrokenFile = controlledFaultFile;
  const syntaxDiagnostics =
    syntax.issues.length > 0
      ? formatIssues(syntax.issues)
      : controlledFaultFile
        ? `CONTROLLED_FAULT: ${controlledFaultFile.path} was patched on purpose for the repair demo and no longer parses.`
        : undefined;

  const checks: VerificationCheckResult[] = [
    {
      id: 'dependency-install',
      name: '1. Dependency Installation & Lockfile Resolution',
      category: 'Build',
      agentId: 'devops-agent',
      status: 'not-run',
      durationMs: 0,
      details:
        'Not run: this environment installs no dependencies, so the row says nothing about package.json.',
    },
    {
      id: 'typescript-validation',
      name: '2. TypeScript Syntax Check (real parser)',
      category: 'Build',
      agentId: 'testing-agent',
      status:
        syntax.issues.length > 0 || syntaxBrokenFile ? 'failed' : 'passed',
      durationMs: syntaxDurationMs,
      details:
        syntax.issues.length > 0
          ? `${syntax.issues.length} syntax error(s) in ${syntax.checked} TypeScript/TSX file(s).`
          : syntaxBrokenFile
            ? `Controlled fault in ${syntaxBrokenFile.path}.`
            : `${syntax.checked} TypeScript/TSX file(s) parsed with 0 syntax errors. Types are not resolved at this stage.`,
      diagnostics: syntaxDiagnostics,
    },
    {
      id: 'linting',
      name: '3. Static Analysis Rules (AST pass)',
      category: 'Quality',
      agentId: 'testing-agent',
      status: lint.issues.length > 0 ? 'failed' : 'passed',
      durationMs: lintDurationMs,
      details:
        lint.issues.length > 0
          ? `${lint.issues.length} issue(s) in ${lint.checked} file(s) from the design rules.`
          : `${lint.checked} file(s) passed: no unused imports, console calls, debugger statements, any types, empty catch blocks or <img> without alt text.`,
      diagnostics: lint.issues.length > 0 ? formatIssues(lint.issues) : undefined,
    },
    {
      id: 'production-build',
      name: '4. Production Bundle Compilation',
      category: 'Build',
      agentId: 'devops-agent',
      status: 'not-run',
      durationMs: 0,
      details:
        syntaxBrokenFile || syntax.issues.length > 0
          ? 'Not run: no production build happens here. The parse check above failed, so a real build would stop there.'
          : 'Not run: no production build happens here. The parse check above is the only build signal.',
    },
    {
      id: 'unit-tests',
      name: '5. Unit Test Runner (node:test)',
      category: 'Quality',
      agentId: 'testing-agent',
      status: 'not-run',
      durationMs: 0,
      details:
        'Not run: no test runner executes here, so the generated project has no test result.',
    },
    {
      id: 'route-page-checks',
      name: '6. Route & Page Reachability Checks',
      category: 'Runtime',
      agentId: 'testing-agent',
      status: 'not-run',
      durationMs: 0,
      details: 'Not run: no page is served or fetched here.',
    },
    {
      id: 'api-endpoint-checks',
      name: '7. API Endpoint Contract & Error Sanitization',
      category: 'Runtime',
      agentId: 'backend-engineer',
      status: 'not-run',
      durationMs: 0,
      details: 'Not run: no request is made to the generated API.',
    },
    {
      id: 'database-schema-checks',
      name: '8. PostgreSQL Schema & Migration Integrity',
      category: 'Build',
      agentId: 'database-engineer',
      status: 'not-run',
      durationMs: 0,
      details: 'Not run: no database is created or compared here.',
    },
    {
      id: 'secret-scanning',
      name: '9. Client & Repository Secret Scanner',
      category: 'Security',
      agentId: 'security-agent',
      status: secretLeakFile ? 'failed' : 'not-run',
      durationMs: secretScanDurationMs,
      details: secretLeakFile
        ? `Exposed credential pattern detected in ${secretLeakFile.path}`
        : `Not run: no secret scanner runs here. A match against 4 credential patterns over ${files.length} file(s) found nothing.`,
      diagnostics: secretLeakFile
        ? `SECURITY_BLOCK: Hardcoded secret token found in ${secretLeakFile.path}. Move secret to process.env.`
        : undefined,
    },
    {
      id: 'security-review',
      name: '10. OWASP Security & Injection Review',
      category: 'Security',
      agentId: 'security-agent',
      status: 'not-run',
      durationMs: 0,
      details:
        'Not run: no security review happens here. The secret scan above is a pattern match only.',
    },
    {
      id: 'responsive-layout',
      name: '11. Responsive Viewport & Accessibility Audit',
      category: 'Quality',
      agentId: 'ui-ux-designer',
      status: 'not-run',
      durationMs: 0,
      details: 'Not run: no viewport is rendered and no contrast is measured here.',
    },
  ];

  // A sandbox run outranks the in-Worker rows it covers, but only while the
  // files still match the ones it ran on. An edit makes the result stale.
  if (!sandbox || sandbox.rows.length === 0 || !sandboxMatchesFiles(files, sandbox)) {
    return checks;
  }
  return checks.map((check) => {
    const row = sandbox.rows.find((entry) => entry.id === check.id);
    return row ? { ...row } : check;
  });
}

/**
 * Deterministic local repair for the two faults the controlled fault injector
 * creates: the __CONTROLLED_SYNTAX_ERROR__ literal and a hardcoded secret
 * token. It never calls a model and never patches other failed checks; those
 * go through the saved Review & Repair agent model instead.
 */
export function executeAutomaticRepair(
  files: GeneratedProjectFile[],
  checks: VerificationCheckResult[],
  existingRepairs: RepairAttemptRecord[],
  maxRepairLimit = PLATFORM_CONFIG.maxRepairAttempts
): {
  repairedFiles: GeneratedProjectFile[];
  updatedChecks: VerificationCheckResult[];
  newRepairs: RepairAttemptRecord[];
  /** Files this helper changed. Zero means no controlled fault matched. */
  appliedCount: number;
  allResolved: boolean;
} {
  const failedChecks = checks.filter((c) => c.status === 'failed');
  if (failedChecks.length === 0) {
    return {
      repairedFiles: files,
      updatedChecks: checks,
      newRepairs: existingRepairs,
      appliedCount: 0,
      allResolved: true,
    };
  }

  if (existingRepairs.length >= maxRepairLimit) {
    return {
      repairedFiles: files,
      updatedChecks: checks,
      newRepairs: existingRepairs,
      appliedCount: 0,
      allResolved: false,
    };
  }

  let currentFiles = [...files];
  const repairStartedAt = Date.now();
  const addedRepairs: RepairAttemptRecord[] = [];

  const fixSyntaxFault = failedChecks.some(
    (check) => check.id === 'typescript-validation'
  );
  const fixSecretFault = failedChecks.some(
    (check) => check.id === 'secret-scanning'
  );

  for (const file of [...currentFiles]) {
    const hasControlledSyntaxFault =
      fixSyntaxFault && file.content.includes('__CONTROLLED_SYNTAX_ERROR__');
    const hasControlledSecretFault =
      fixSecretFault && file.content.includes('HARDCODED_SECRET_TOKEN_LEAK');
    if (!hasControlledSyntaxFault && !hasControlledSecretFault) continue;

    let cleanedContent = file.content;
    if (hasControlledSyntaxFault) {
      cleanedContent = cleanedContent.replace(
        /__CONTROLLED_SYNTAX_ERROR__/g,
        'active'
      );
    }
    if (hasControlledSecretFault) {
      cleanedContent = cleanedContent.replace(
        /HARDCODED_SECRET_TOKEN_LEAK/g,
        'process.env.OLLAMA_API_KEY'
      );
    }
    if (cleanedContent === file.content) continue;

    const relatedCheckId: VerificationCheckResult['id'] =
      hasControlledSyntaxFault ? 'typescript-validation' : 'secret-scanning';
    const relatedCheck =
      failedChecks.find((check) => check.id === relatedCheckId) ?? failedChecks[0];

    const patched = applyControlledFilePatch(
      currentFiles,
      file.path,
      'review-repair-agent',
      cleanedContent,
      hasControlledSyntaxFault
        ? 'Local controlled-fault repair: restored the status literal in the marked file.'
        : 'Local controlled-fault repair: replaced the exposed token literal with process.env.OLLAMA_API_KEY.'
    );
    currentFiles = patched.updatedFiles;

    addedRepairs.push({
      id: `repair-${Date.now()}-${addedRepairs.length + 1}`,
      attemptNumber: existingRepairs.length + addedRepairs.length + 1,
      timestamp: new Date().toISOString(),
      checkId: relatedCheck.id,
      failureSymptom: relatedCheck.diagnostics || relatedCheck.details,
      rootCause: hasControlledSyntaxFault
        ? `The controlled fault literal in ${file.path} was marked broken for the repair demo.`
        : `The controlled secret token literal in ${file.path} violated secret hygiene.`,
      targetFile: file.path,
      patchSummary: `Replaced the controlled fault literal in ${file.path} and re-ran the verification pipeline.`,
      resolved: false,
      durationMs: Math.max(1, Date.now() - repairStartedAt),
    });
  }

  if (addedRepairs.length === 0) {
    // Keep the failed checks as they are: this helper has no patch for them.
    return {
      repairedFiles: files,
      updatedChecks: checks,
      newRepairs: existingRepairs,
      appliedCount: 0,
      allResolved: false,
    };
  }

  const reRunChecks = runVerificationPipeline(currentFiles, false).map((c) => {
    const wasFailed = failedChecks.some((f) => f.id === c.id);
    // A clean in-process secret scan reports "not run" (no scanner process),
    // so a failed secret scan that is now clean counts as repaired.
    const clearedSecretScan = c.id === 'secret-scanning' && c.status !== 'failed';
    if (wasFailed && (c.status === 'passed' || clearedSecretScan)) {
      return {
        ...c,
        status: 'repaired' as const,
        details: `${c.details} (Verified after the local repair by Review & Repair Agent)`,
      };
    }
    return c;
  });

  const finalRepairs = addedRepairs.map((repair) => {
    const check = reRunChecks.find((entry) => entry.id === repair.checkId);
    return {
      ...repair,
      resolved: check?.status === 'passed' || check?.status === 'repaired',
    };
  });

  // Every check that failed before the repair must now pass. A failed sandbox
  // row that the in-process re-run cannot execute stays unresolved.
  const allResolved = failedChecks.every((failedCheck) => {
    const current = reRunChecks.find((entry) => entry.id === failedCheck.id);
    return current?.status === 'passed' || current?.status === 'repaired';
  });

  return {
    repairedFiles: currentFiles,
    updatedChecks: reRunChecks,
    newRepairs: [...finalRepairs, ...existingRepairs],
    appliedCount: finalRepairs.length,
    allResolved,
  };
}

export function runFastBuildBenchmarkSuite(
  agentsCatalog: AgentDefinition[],
  projects: BuildProject[] = []
): FastBuildBenchmarkRun[] {
  if (projects.length === 0) return [];
  return projects.map((project, idx) => {
    const ranChecks = project.checks.filter((c) => c.status !== 'not-run');
    const passedChecks = ranChecks.filter(
      (c) => c.status === 'passed' || c.status === 'repaired'
    ).length;
    const waves = new Set(project.tasks.map((t) => t.wave));
    const agentIds = new Set(project.tasks.map((t) => t.agentId));
    return {
      id: `real-${project.id}-${idx + 1}`,
      title: project.name,
      projectType: project.projectType,
      profile: project.profile,
      agentsUsed: agentIds.size,
      wavesCount: waves.size,
      durationSeconds: project.elapsedSeconds,
      targetSeconds: project.targetSeconds,
      withinTarget:
        project.elapsedSeconds === null
          ? null
          : project.elapsedSeconds <= project.targetSeconds,
      buildSuccess: project.status === 'completed' || project.status === 'repaired',
      testsPassed: passedChecks,
      testsTotal: ranChecks.length,
      filesGenerated: project.files.length,
    };
  });
}

export function createBuildProject(params: {
  id: string;
  name: string;
  prompt: string;
  projectType: ProjectType;
  profile: BuildProfileId;
  concurrencyLimit: number;
  agentsCatalog: AgentDefinition[];
  /** Epoch ms when the build path started; omit when nothing measured it. */
  buildStartedAtMs?: number;
  generatedFiles?: GeneratedProjectFile[];
  buildTimings?: BuildTimings;
}): BuildProject {
  const selectedAgents = selectAgentGroupForBuild(
    params.projectType,
    params.profile,
    params.prompt
  );
  const tasks = buildTaskGraph(
    params.name,
    params.agentsCatalog,
    selectedAgents
  );
  const files =
    params.generatedFiles ??
    generateProjectFileTree(params.name, params.prompt, params.projectType);
  const checks = runVerificationPipeline(files, false);
  const elapsedSeconds =
    typeof params.buildStartedAtMs === 'number' &&
    Number.isFinite(params.buildStartedAtMs)
      ? Math.max(
          0,
          Math.round(((Date.now() - params.buildStartedAtMs) / 1000) * 10) / 10
        )
      : null;
  const targetSeconds = PLATFORM_CONFIG.fastBuildTargetSeconds;
  const metFastBuildTarget =
    elapsedSeconds === null ? null : elapsedSeconds <= targetSeconds;
  const status = deriveBuildStatusFromChecks(checks);
  const now = new Date().toISOString();

  const logs: BuildLogEntry[] = [
    {
      id: `log-1-${params.id}`,
      timestamp: now,
      level: 'info',
      agentId: 'product-planner',
      message: `Initialized standalone build workspace for "${params.name}" (${BUILD_PROFILES[params.profile].name}).`,
    },
    {
      id: `log-2-${params.id}`,
      timestamp: now,
      level: 'info',
      agentId: 'software-architect',
      message: `Planned ${selectedAgents.length} of ${params.agentsCatalog.length} catalog agents across dependency waves (recorded concurrency limit: ${params.concurrencyLimit}); this build did not run those agent tasks.`,
    },
    {
      id: `log-3-${params.id}`,
      timestamp: now,
      level: 'success',
      agentId: 'frontend-engineer',
      message: `Generated ${files.length} project files for this build.`,
    },
    {
      id: `log-4-${params.id}`,
      timestamp: now,
      level: 'success',
      agentId: 'testing-agent',
      message: `Ran ${checks.filter((c) => c.status !== 'not-run').length} of ${checks.length} verification checks (TypeScript parse, static rules, secret scan); the rest did not run here.`,
    },
    {
      id: `log-5-${params.id}`,
      timestamp: now,
      level: metFastBuildTarget === false ? 'warn' : 'info',
      agentId: 'review-repair-agent',
      message:
        elapsedSeconds === null
          ? 'Build time was not measured; no SLA result was recorded.'
          : metFastBuildTarget
            ? `Build measured ${elapsedSeconds}s, within the ${targetSeconds}s fast-build target.`
            : `Build measured ${elapsedSeconds}s, over the ${targetSeconds}s fast-build target.`,
    },
  ];

  return {
    id: params.id,
    name: params.name,
    prompt: params.prompt,
    projectType: params.projectType,
    profile: params.profile,
    status,
    createdAt: now,
    updatedAt: now,
    elapsedSeconds,
    targetSeconds,
    metFastBuildTarget,
    ...(params.buildTimings ? { timings: params.buildTimings } : {}),
    concurrencyLimit: params.concurrencyLimit,
    selectedAgents,
    tasks,
    files,
    checks,
    repairs: [],
    logs,
    deployments: [
      {
        id: `dep-prod-${params.id}`,
        environment: 'production',
        provider: 'Cloudflare Workers',
        status: 'awaiting-authorization',
        timestamp: now,
        userAuthorized: false,
        credentialsConfigured: false,
        notes: 'Production deployment gated until explicit user authorization and server-side provider token configuration.',
      },
    ],
    checkpointVersion: 1,
  };
}

export function calculateAgentSessionStats(
  project: BuildProject,
  agentsCatalog: AgentDefinition[] = INITIAL_AGENTS
): Record<AgentId, AgentSessionTelemetry> {
  const stats = {} as Record<AgentId, AgentSessionTelemetry>;

  for (const agent of agentsCatalog) {
    const dagTasks = project.tasks.filter((t) => t.agentId === agent.id);
    const executedTasks = dagTasks.filter(
      (t) => t.status !== 'planned' && t.status !== 'pending' && t.status !== 'queued'
    );
    // Initial file materialization and import patches record file ownership,
    // not agent work. Count only patches written by executed agent actions.
    const patchCount = project.files.reduce(
      (acc, file) =>
        acc +
        file.patches.filter(
          (p) =>
            p.agentId === agent.id &&
            !p.id.startsWith('patch-init-') &&
            !p.id.startsWith('patch-import-')
        ).length,
      0
    );
    const checksForAgent = project.checks.filter(
      (c) => c.agentId === agent.id && c.status !== 'not-run'
    );
    const repairCount =
      agent.id === 'review-repair-agent' ? project.repairs.length : 0;

    const dagTasksCount = dagTasks.length;
    const checkCount = checksForAgent.length + repairCount;
    const tasksProcessed = executedTasks.length;

    const dagDuration = executedTasks.reduce((acc, t) => acc + t.durationMs, 0);
    const checkDuration = checksForAgent.reduce(
      (acc, c) => acc + c.durationMs,
      0
    );
    const repairDuration =
      agent.id === 'review-repair-agent'
        ? project.repairs.reduce((acc, r) => acc + r.durationMs, 0)
        : 0;

    stats[agent.id] = {
      agentId: agent.id,
      tasksProcessed,
      dagTasksCount,
      patchCount,
      checkCount,
      totalDurationMs: dagDuration + checkDuration + repairDuration,
      lastTaskTitle:
        dagTasks[dagTasks.length - 1]?.title ||
        checksForAgent[0]?.name ||
        undefined,
      isActiveInSession: tasksProcessed > 0,
    };
  }

  return stats;
}

export function computeFileDiffSummary(
  currentContent: string,
  baselineContent: string
): FileDiffSummary {
  const currentLines = currentContent.split('\n');
  const baselineLines = baselineContent.split('\n');
  const baselineSet = new Set(baselineLines);
  const currentSet = new Set(currentLines);

  const lines: FileDiffSummary['lines'] = [];
  let addedLines = 0;
  let removedLines = 0;
  let unchangedLines = 0;

  let lineNo = 1;
  for (const line of currentLines) {
    if (baselineSet.has(line)) {
      unchangedLines++;
      lines.push({ type: 'unchanged', text: line, lineNumber: lineNo++ });
    } else {
      addedLines++;
      lines.push({ type: 'added', text: line, lineNumber: lineNo++ });
    }
  }

  for (const oldLine of baselineLines) {
    if (!currentSet.has(oldLine)) {
      removedLines++;
      lines.push({ type: 'removed', text: oldLine, lineNumber: lineNo++ });
    }
  }

  return {
    addedLines,
    removedLines,
    unchangedLines,
    hasChangesFromBaseline:
      currentContent.trim() !== baselineContent.trim(),
    lines,
  };
}

/**
 * Resolves a v1 30-specialist roster ID (e.g. 'frontend', 'backend', 'fullstack', 'web3')
 * or an existing ForgePilot AgentId to the canonical AgentId in INITIAL_AGENTS.
 */
export function resolveRosterAgentId(rosterOrPlatformId: string): AgentId {
  const cleaned = rosterOrPlatformId.trim().toLowerCase();
  if (DEDUPLICATED_EXISTING_ROSTER_MAP[cleaned]) {
    return DEDUPLICATED_EXISTING_ROSTER_MAP[cleaned];
  }
  const matched = INITIAL_AGENTS.find((a) => a.id === cleaned);
  return matched ? matched.id : 'frontend-engineer';
}

/**
 * Implements the Auto Router ('auto') logic for the 30-specialist roster:
 * 1. Identifies layers touched, risk, and whether anything has a screen.
 * 2. Picks exactly one lead engineer, plus up to 3 supporting engineers only if truly needed.
 * 3. If the job involves anything with a screen, Frontend leads design, even when another engineer owns the logic.
 * 4. Prefers the narrowest specialist that fits; uses Full stack only when genuinely cross-layer.
 * 5. Explains which engineer was chosen and why in one or two sentences.
 */
export function routeJobWithAutoRouter(jobDescription: string): AutoRouterDecision {
  const searchableJob = normalizeSearchText(jobDescription);
  const lower = {
    includes: (keyword: string) => matchesNormalizedKeyword(searchableJob, keyword),
  };

  const screenKeywords = [
    'screen',
    'ui',
    'interface',
    'dashboard',
    'page',
    'modal',
    'view',
    'component',
    'layout',
    'form',
    'button',
    'frontend',
    'portal',
    'app',
    'wallet frontend',
    'popup',
  ];
  const hasScreen = screenKeywords.some((kw) => lower.includes(kw));

  let lead = 'fullstack';
  const supportingSet = new Set<string>();
  let reason = '';

  if (
    lower.includes('fullstack') ||
    lower.includes('full-stack') ||
    lower.includes('cross-layer')
  ) {
    lead = 'fullstack';
    supportingSet.add('frontend');
    supportingSet.add('backend');
    reason =
      'Chose Full stack as lead to deliver the database, API, and UI as one working vertical slice, supported by Frontend and Backend.';
  } else if (
    lower.includes('red team') ||
    lower.includes('red-team') ||
    lower.includes('penetration test') ||
    lower.includes('pentest') ||
    lower.includes('adversarial') ||
    lower.includes('sql injection') ||
    lower.includes('xss') ||
    lower.includes('privilege escalation')
  ) {
    lead = 'red-team-agent';
    supportingSet.add('security');
    supportingSet.add('backend');
    reason =
      'Chose Red team as lead to probe adversarial attack paths, injection risks, and authorization boundaries, supported by Security and Backend.';
  } else if (
    lower.includes('chaos') ||
    lower.includes('fault injection') ||
    lower.includes('circuit breaker') ||
    lower.includes('resilience test') ||
    lower.includes('inject latency')
  ) {
    lead = 'chaos-engineer';
    supportingSet.add('sre');
    supportingSet.add('backend');
    reason =
      'Chose Chaos engineer as lead to design bounded fault-injection experiments and verify circuit-breaker recovery, supported by SRE and Backend.';
  } else if (
    lower.includes('consensus') ||
    lower.includes('quorum') ||
    lower.includes('multi-model judge') ||
    lower.includes('model disagreement') ||
    lower.includes('judge agent')
  ) {
    lead = 'consensus-judge-agent';
    supportingSet.add('ai-engineering');
    supportingSet.add('testing');
    reason =
      'Chose Consensus judge as lead to coordinate multi-model votes and resolve disagreements into a reproducible verdict, supported by AI engineering and Testing.';
  } else if (
    lower.includes('frontier') ||
    lower.includes('pareto') ||
    lower.includes('cost latency') ||
    lower.includes('model routing') ||
    lower.includes('routing policy')
  ) {
    lead = 'frontier-optimizer-agent';
    supportingSet.add('performance');
    supportingSet.add('mlops');
    reason =
      'Chose Frontier optimizer as lead to map the cost-latency-quality Pareto frontier and define routing policy, supported by Performance and MLOps.';
  } else if (
    lower.includes('er diagram') ||
    lower.includes('er schema') ||
    lower.includes('entity relationship') ||
    lower.includes('schema architect') ||
    lower.includes('schema workbench')
  ) {
    lead = 'schema-architect-agent';
    supportingSet.add('database');
    supportingSet.add('migration');
    reason =
      'Chose Schema architect as lead to model entities, relationships, and reversible schema migrations, supported by Database and Migration.';
  } else if (
    lower.includes('reverse engineer') ||
    lower.includes('reverse-engineer') ||
    lower.includes('reverse engineering') ||
    lower.includes('legacy repo') ||
    lower.includes('legacy codebase')
  ) {
    lead = 'reverse-engineer-agent';
    supportingSet.add('api');
    supportingSet.add('docs');
    reason =
      'Chose Reverse engineer as lead to recover contracts and dependencies from the existing codebase with an evidence-traced blueprint, supported by API and Docs.';
  } else if (
    lower.includes('time travel') ||
    lower.includes('time-travel') ||
    lower.includes('deterministic replay') ||
    lower.includes('replay forensics') ||
    lower.includes('forensic timeline')
  ) {
    lead = 'time-travel-debugger';
    supportingSet.add('testing');
    supportingSet.add('qa');
    reason =
      'Chose Time-travel debugger as lead to capture a deterministic snapshot and replay the failure to its first divergent state, supported by Testing and QA.';
  } else if (
    lower.includes('checkpoint diff') ||
    lower.includes('checkpoint audit') ||
    lower.includes('side-by-side diff') ||
    lower.includes('checkpoint branch')
  ) {
    lead = 'checkpoint-diff-auditor';
    supportingSet.add('qa');
    supportingSet.add('review-repair-agent');
    reason =
      'Chose Checkpoint diff auditor as lead to compare concurrent branches and report every semantic and schema difference, supported by QA and Review/repair.';
  } else if (
    lower.includes('self healing') ||
    lower.includes('self-healing') ||
    lower.includes('auto heal') ||
    lower.includes('self repair') ||
    lower.includes('mcp telemetry') ||
    lower.includes('runtime exception')
  ) {
    lead = 'self-healing-agent';
    supportingSet.add('sre');
    supportingSet.add('security');
    reason =
      'Chose Self-healing as lead to trace production runtime failures and require approval-gated repair loops, supported by SRE and Security.';
  } else if (
    lower.includes('a/b test') ||
    lower.includes('a/b') ||
    lower.includes('ab test') ||
    lower.includes('conversion variant') ||
    lower.includes('variant lift') ||
    lower.includes('checkout variant')
  ) {
    lead = 'ab-experiment-optimizer';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('data-science');
    supportingSet.add('growth');
    reason =
      'Chose A/B experiment optimizer as lead to define a clean experiment ledger, sample size, and honest variant lift analysis, supported by Data science and Growth.';
  } else if (lower.includes('solidity') || lower.includes('smart contract') || lower.includes('web3') || lower.includes('foundry') || lower.includes('hardhat') || lower.includes('wallet')) {
    lead = 'web3';
    supportingSet.add('security');
    if (hasScreen) supportingSet.add('frontend');
    reason =
      'Chose Web3 as lead to own Solidity smart contracts, Foundry/Hardhat invariant tests, and testnet safeguards, with Security auditing reentrancy risk' +
      (hasScreen ? ' and Frontend leading design for the wallet-connected screen.' : '.');
  } else if (lower.includes('firmware') || lower.includes('embedded') || lower.includes('device driver') || lower.includes('kernel driver') || lower.includes('interrupt') || lower.includes('watchdog') || lower.includes('ram')) {
    lead = 'embedded';
    supportingSet.add('security');
    reason =
      'Chose Embedded as lead to enforce strict RAM, flash, and deterministic timing budgets for device firmware and watchdog recovery, supported by Security.';
  } else if (lower.includes('ios') || lower.includes('android') || lower.includes('react native') || lower.includes('flutter') || lower.includes('mobile') || lower.includes('push notification')) {
    lead = 'mobile';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('backend');
    supportingSet.add('accessibility');
    reason =
      'Chose Mobile as lead for native gestures, offline sync, and push notifications, while Frontend leads screen design and Backend supports sync APIs.';
  } else if (lower.includes('electron') || lower.includes('tauri') || lower.includes('desktop') || lower.includes('native menu') || lower.includes('ipc')) {
    lead = 'desktop';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('security');
    reason =
      'Chose Desktop as lead to build the Tauri/Electron shell with least-privilege IPC and signed auto-updates, with Frontend leading window UI design.';
  } else if (lower.includes('manifest v3') || lower.includes('mv3') || lower.includes('chrome extension') || lower.includes('browser extension') || lower.includes('content script')) {
    lead = 'extension';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('security');
    reason =
      'Chose Extension as lead to architect the Manifest V3 service worker and minimum permissions, with Frontend leading popup screen design and Security reviewing permissions.';
  } else if (lower.includes('phaser') || lower.includes('pixijs') || lower.includes('three.js') || lower.includes('godot') || lower.includes('unity') || lower.includes('game loop') || lower.includes('game')) {
    lead = 'game';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('performance');
    reason =
      'Chose Game as lead to own the fixed-timestep game loop, input feel, and physics, supported by Frontend for HUD screen design and Performance for frame-time profiling.';
  } else if (lower.includes('cli') || lower.includes('command-line') || lower.includes('codemod') || lower.includes('--dry-run')) {
    lead = 'cli';
    supportingSet.add('docs');
    reason =
      'Chose CLI as narrowest specialist for command flag design, exit codes, and idempotent --dry-run execution, with Docs documenting usage examples.';
  } else if (lower.includes('locale') || lower.includes('i18n') || lower.includes('rtl') || lower.includes('translation') || lower.includes('icu') || lower.includes('plural')) {
    lead = 'i18n';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('accessibility');
    reason =
      'Chose i18n as lead to extract ICU message catalogs, Intl formatting, and RTL layout support, with Frontend leading screen layout adjustments.';
  } else if (lower.includes('websocket') || lower.includes('sse') || lower.includes('presence') || lower.includes('realtime') || lower.includes('event stream')) {
    lead = 'realtime';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('backend');
    supportingSet.add('sre');
    reason =
      'Chose Realtime as lead for resilient WebSockets/SSE with backoff reconnection and backpressure, with Frontend leading live UI design.';
  } else if (lower.includes('wcag') || lower.includes('screen reader') || lower.includes('accessibility') || lower.includes('a11y') || lower.includes('contrast')) {
    lead = 'accessibility';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('design-eng');
    reason =
      'Chose Accessibility as lead to audit and fix WCAG 2.2 AA keyboard, focus, and screen-reader compliance, partnered with Frontend and Design eng.';
  } else if (lower.includes('anomaly') || lower.includes('alert correlation') || lower.includes('auto-remediation') || lower.includes('aiops')) {
    lead = 'aiops';
    supportingSet.add('sre');
    supportingSet.add('ml-engineering');
    reason =
      'Chose AIOps as lead to build anomaly detection and blast-radius-guarded auto-remediation workflows, supported by SRE and ML engineering.';
  } else if (lower.includes('drift') || lower.includes('model registry') || lower.includes('canary') || lower.includes('mlops')) {
    lead = 'mlops';
    supportingSet.add('ml-engineering');
    supportingSet.add('sre');
    reason =
      'Chose MLOps as lead to manage model versioning, canary serving rollouts, and drift threshold alerts.';
  } else if (lower.includes('fine-tune') || lower.includes('fine tune') || lower.includes('fine tuning') || lower.includes('training pipeline') || lower.includes('held-out') || lower.includes('ml engineering')) {
    lead = 'ml-engineering';
    supportingSet.add('data-science');
    supportingSet.add('mlops');
    reason =
      'Chose ML engineering as lead for reproducible seed-pinned training and baseline evaluation on held-out sets.';
  } else if (lower.includes('hypothesis') || lower.includes('p-value') || lower.includes('effect size') || lower.includes('data science')) {
    lead = 'data-science';
    supportingSet.add('data-engineering');
    reason =
      'Chose Data science as lead to frame hypotheses and report honest effect sizes and uncertainty bounds.';
  } else if (lower.includes('warehouse') || lower.includes('etl') || lower.includes('ingestion') || lower.includes('lineage') || lower.includes('data engineering')) {
    lead = 'data-engineering';
    supportingSet.add('database');
    reason =
      'Chose Data engineering as lead to build idempotent ingestion pipelines, warehouse marts, and schema contract tests.';
  } else if (lower.includes('rag') || lower.includes('llm') || lower.includes('eval suite') || lower.includes('rerank') || lower.includes('ai engineering')) {
    lead = 'ai-engineering';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('backend');
    supportingSet.add('security');
    reason =
      'Chose AI engineering as lead to build production RAG retrieval, eval suites, and untrusted-output guardrails' +
      (hasScreen ? ', with Frontend leading screen design.' : '.');
  } else if (lower.includes('slo') || lower.includes('runbook') || lower.includes('error budget') || lower.includes('incident') || lower.includes('sre')) {
    lead = 'sre';
    supportingSet.add('devops');
    supportingSet.add('performance');
    reason =
      'Chose SRE as lead to define actionable SLIs/SLOs, error budgets, and tested incident runbooks.';
  } else if (lower.includes('upgrade') || lower.includes('cutover') || lower.includes('migration') || lower.includes('decommission')) {
    lead = 'migration';
    supportingSet.add('database');
    supportingSet.add('qa');
    reason =
      'Chose Migration as lead to execute incremental cutover steps with characterization tests and defined rollback plans.';
  } else if (lower.includes('webhook') || lower.includes('sdk') || lower.includes('public api') || lower.includes('openapi')) {
    lead = 'api';
    supportingSet.add('backend');
    supportingSet.add('docs');
    supportingSet.add('security');
    reason =
      'Chose API as lead to design versioned resource contracts, SDKs, and signed idempotent webhooks with documented examples.';
  } else if (lower.includes('design token') || lower.includes('micro-interaction') || lower.includes('prefers-reduced-motion') || lower.includes('polish') || lower.includes('design system')) {
    lead = 'design-eng';
    supportingSet.add('frontend');
    supportingSet.add('accessibility');
    reason =
      'Chose Design eng as lead to craft design tokens, micro-interactions, and final 10% visual polish while Frontend leads screen architecture.';
  } else if (lower.includes('funnel') || lower.includes('experiment') || lower.includes('activation') || lower.includes('seo') || lower.includes('growth')) {
    lead = 'growth';
    if (hasScreen) supportingSet.add('frontend');
    supportingSet.add('data-science');
    reason =
      'Chose Growth as lead to instrument funnel activation experiments and technical SEO with Frontend leading screen design.';
  } else if (lower.includes('flaky') || lower.includes('test pyramid') || lower.includes('qa') || lower.includes('e2e')) {
    lead = 'qa';
    supportingSet.add('devops');
    reason =
      'Chose QA as lead to define the test pyramid, eliminate flaky tests at the root cause, and enforce CI quality gates.';
  } else if (lower.includes('readme') || lower.includes('adr') || lower.includes('documentation') || lower.includes('docs')) {
    lead = 'docs';
    supportingSet.add('api');
    reason =
      'Chose Docs as lead to author verified READMEs, architecture decision records (ADRs), and API references that match the code.';
  } else if (
    (lower.includes('database') || lower.includes('schema') || lower.includes('api')) &&
    hasScreen
  ) {
    lead = 'fullstack';
    supportingSet.add('frontend');
    supportingSet.add('database');
    supportingSet.add('security');
    reason =
      'Chose Full stack as lead because this is a genuinely cross-layer product slice spanning database schema, API routes, and UI, with Frontend leading screen design.';
  } else if (hasScreen) {
    lead = 'frontend';
    supportingSet.add('design-eng');
    supportingSet.add('accessibility');
    reason =
      'Chose Frontend as lead because this task centers on an interactive screen interface, supported by Design eng and Accessibility.';
  } else {
    lead = 'backend';
    supportingSet.add('database');
    supportingSet.add('security');
    reason =
      'Chose Backend as lead to implement boundary-validated APIs, data models, and idempotent jobs, supported by Database and Security.';
  }

  supportingSet.delete(lead);
  const supporting = Array.from(supportingSet).slice(0, 3);

  // Rule 3: If the job involves anything with a screen, Frontend leads design first in execution order
  const order: string[] = [];
  if (hasScreen && (lead === 'frontend' || supporting.includes('frontend'))) {
    order.push('frontend');
  }
  if (!order.includes(lead)) {
    order.push(lead);
  }
  for (const sup of supporting) {
    if (!order.includes(sup)) {
      order.push(sup);
    }
  }

  return {
    lead,
    supporting,
    reason,
    order,
    hasScreen,
  };
}

/**
 * A task duration counts only when a real run recorded its start and end.
 * The timestamp difference wins over a saved value so a stale preset cannot
 * show as measured. Saved latency is used only when both timestamps match.
 */
export function measuredTaskDurationMs(task: OrchestrationTask): number {
  if (!task.startedAt || !task.completedAt) return 0;
  const started = Date.parse(task.startedAt);
  const completed = Date.parse(task.completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) {
    return 0;
  }
  const wallMs = completed - started;
  if (wallMs > 0) return wallMs;
  return Number.isFinite(task.durationMs) && task.durationMs > 0
    ? Math.round(task.durationMs)
    : 0;
}

/**
 * Builds deterministic D3 force-directed DAG nodes, directed links, and critical-path
 * execution metrics from a project's OrchestrationTask list.
 */
export function buildDagForceGraphData(
  tasks: OrchestrationTask[],
  agentsCatalog: AgentDefinition[] = INITIAL_AGENTS
): DagForceGraphData {
  if (tasks.length === 0) {
    return {
      nodes: [],
      links: [],
      criticalPathTaskIds: [],
      criticalPathDurationMs: 0,
      totalTaskDurationMs: 0,
      parallelismFactor: 0,
    };
  }

  const agentMap = new Map(agentsCatalog.map((a) => [a.id, a]));
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const measuredDurationMs = new Map(
    tasks.map((task) => [task.id, measuredTaskDurationMs(task)])
  );

  // Normalize valid dependencies and build adjacency map
  const validDepsMap = new Map<string, string[]>();
  const dependentsMap = new Map<string, string[]>();

  for (const task of tasks) {
    validDepsMap.set(task.id, []);
    dependentsMap.set(task.id, []);
  }

  for (const task of tasks) {
    const validDeps = task.dependencies.filter((depId) => taskMap.has(depId));
    // If a non-wave-1 task has no explicit dependencies, link it to the highest preceding wave task so the DAG remains connected
    if (validDeps.length === 0 && task.wave > 1) {
      const priorWaveTasks = tasks.filter(
        (candidate) => candidate.wave < task.wave && candidate.id !== task.id
      );
      if (priorWaveTasks.length > 0) {
        const maxPriorWave = Math.max(...priorWaveTasks.map((c) => c.wave));
        for (const prior of priorWaveTasks.filter((c) => c.wave === maxPriorWave)) {
          validDeps.push(prior.id);
        }
      }
    }
    validDepsMap.set(task.id, validDeps);
    for (const depId of validDeps) {
      const list = dependentsMap.get(depId) ?? [];
      if (!list.includes(task.id)) {
        list.push(task.id);
        dependentsMap.set(depId, list);
      }
    }
  }

  const totalTaskDurationMs = tasks.reduce(
    (acc, task) => acc + (measuredDurationMs.get(task.id) ?? 0),
    0
  );
  const hasMeasuredDurations = totalTaskDurationMs > 0;

  // Sort tasks by wave then measured duration desc for deterministic execution ordering
  const sortedTasks = [...tasks].sort((a, b) => {
    if (a.wave !== b.wave) return a.wave - b.wave;
    return (
      (measuredDurationMs.get(b.id) ?? 0) - (measuredDurationMs.get(a.id) ?? 0)
    );
  });

  // Compute earliestStartMs, earliestFinishMs, and critical predecessor via dynamic programming over DAG
  const earliestStartMap = new Map<string, number>();
  const earliestFinishMap = new Map<string, number>();
  const bestPredecessorMap = new Map<string, string | null>();

  const computeTiming = (
    taskId: string,
    visiting = new Set<string>()
  ): number => {
    if (earliestFinishMap.has(taskId)) {
      return earliestFinishMap.get(taskId)!;
    }
    if (visiting.has(taskId)) {
      return 0; // cycle guard
    }
    visiting.add(taskId);

    const task = taskMap.get(taskId)!;
    const deps = validDepsMap.get(taskId) ?? [];
    let maxPredFinish = 0;
    let bestPred: string | null = null;

    for (const depId of deps) {
      const finish = computeTiming(depId, new Set(visiting));
      if (finish > maxPredFinish || (finish === maxPredFinish && bestPred === null)) {
        maxPredFinish = finish;
        bestPred = depId;
      }
    }

    const earliestFinish =
      maxPredFinish + (measuredDurationMs.get(taskId) ?? 0);
    earliestStartMap.set(taskId, maxPredFinish);
    earliestFinishMap.set(taskId, earliestFinish);
    bestPredecessorMap.set(taskId, bestPred);
    return earliestFinish;
  };

  for (const task of sortedTasks) {
    computeTiming(task.id);
  }

  // Backtrack from the node with the maximum earliestFinishMs to identify the critical path
  let terminalTaskId: string | null = null;
  let maxFinishMs = -1;
  for (const task of sortedTasks) {
    const finish = earliestFinishMap.get(task.id) ?? 0;
    if (finish > maxFinishMs) {
      maxFinishMs = finish;
      terminalTaskId = task.id;
    }
  }

  const criticalPathTaskIds: string[] = [];
  const criticalEdgeSet = new Set<string>();
  if (hasMeasuredDurations) {
    let cursor = terminalTaskId;
    const seenInBacktrack = new Set<string>();
    while (cursor && !seenInBacktrack.has(cursor)) {
      seenInBacktrack.add(cursor);
      criticalPathTaskIds.unshift(cursor);
      const pred = bestPredecessorMap.get(cursor) ?? null;
      if (pred) {
        criticalEdgeSet.add(`${pred}->${cursor}`);
      }
      cursor = pred;
    }
  }

  const criticalNodeSet = new Set(criticalPathTaskIds);

  const nodes: DagForceNode[] = sortedTasks.map((task, idx) => {
    const agent = agentMap.get(task.agentId);
    const dependencies = validDepsMap.get(task.id) ?? [];
    const dependents = dependentsMap.get(task.id) ?? [];
    return {
      id: task.id,
      taskId: task.id,
      title: task.title,
      agentId: task.agentId,
      agentName: agent?.name ?? task.agentId,
      category: agent?.category ?? 'Engineering',
      wave: task.wave,
      status: task.status,
      priority: task.priority,
      durationMs: measuredDurationMs.get(task.id) ?? 0,
      assignedModel: task.assignedModel,
      targetFiles: task.targetFiles,
      outputSummary: task.outputSummary || task.description,
      dependencies,
      dependents,
      inDegree: dependencies.length,
      outDegree: dependents.length,
      isOnCriticalPath: criticalNodeSet.has(task.id),
      earliestStartMs: earliestStartMap.get(task.id) ?? 0,
      earliestFinishMs:
        earliestFinishMap.get(task.id) ?? measuredDurationMs.get(task.id) ?? 0,
      executionOrder: idx + 1,
    };
  });

  const links: DagForceLink[] = [];
  for (const task of sortedTasks) {
    const deps = validDepsMap.get(task.id) ?? [];
    for (const depId of deps) {
      const sourceTask = taskMap.get(depId);
      if (!sourceTask) continue;
      const edgeId = `${depId}->${task.id}`;
      links.push({
        id: edgeId,
        sourceId: depId,
        targetId: task.id,
        sourceWave: sourceTask.wave,
        targetWave: task.wave,
        isCriticalEdge: criticalEdgeSet.has(edgeId),
      });
    }
  }

  const criticalPathDurationMs = hasMeasuredDurations ? maxFinishMs : 0;
  const parallelismFactor =
    hasMeasuredDurations && criticalPathDurationMs > 0
      ? Number((totalTaskDurationMs / criticalPathDurationMs).toFixed(2))
      : 0;

  return {
    nodes,
    links,
    criticalPathTaskIds,
    criticalPathDurationMs,
    totalTaskDurationMs,
    parallelismFactor,
  };
}

/**
 * Counts the verification checks that ran, and those among them that passed
 * or were repaired. Checks that did not run stay out of both counts.
 */
export function summarizeVerificationChecks(
  checks: VerificationCheckResult[]
): { ran: number; passed: number } {
  const ranChecks = checks.filter((check) => check.status !== 'not-run');
  return {
    ran: ranChecks.length,
    passed: ranChecks.filter(
      (check) => check.status === 'passed' || check.status === 'repaired'
    ).length,
  };
}

/**
 * Computes the '01 Command Center' dashboard summary telemetry across all projects:
 * - totalActiveBuildTimeSeconds & formatted string
 * - successRatePercentage across all projects
 * - averageBuildDurationSeconds across all projects
 */
export function calculateCommandCenterSummary(
  projects: BuildProject[]
): CommandCenterSummaryStats {
  const totalProjects = projects.length;
  const measuredProjects = projects.filter(
    (p): p is BuildProject & { elapsedSeconds: number } =>
      typeof p.elapsedSeconds === 'number'
  );
  const totalActiveBuildTimeSeconds = measuredProjects.reduce(
    (acc, p) => acc + Math.max(0, p.elapsedSeconds),
    0
  );
  const mins = Math.floor(totalActiveBuildTimeSeconds / 60);
  const secs = totalActiveBuildTimeSeconds % 60;
  const totalActiveBuildTimeFormatted =
    measuredProjects.length === 0
      ? 'not measured'
      : mins > 0
        ? `${mins}m ${secs}s (${totalActiveBuildTimeSeconds}s)`
        : `${totalActiveBuildTimeSeconds}s`;

  const successfulProjectsCount = projects.filter(
    (p) => p.status === 'completed' || p.status === 'repaired'
  ).length;
  const failedProjectsCount = projects.filter(
    (p) => p.status === 'failed' || p.status === 'cancelled'
  ).length;

  const successRatePercentage =
    totalProjects > 0
      ? Number(((successfulProjectsCount / totalProjects) * 100).toFixed(1))
      : null;

  const measuredProjectsCount = measuredProjects.length;
  const averageBuildDurationSeconds =
    measuredProjectsCount >= MIN_AVERAGE_SAMPLE
      ? Math.round(totalActiveBuildTimeSeconds / measuredProjectsCount)
      : null;

  const withinSlaCount = measuredProjects.filter(
    (p) => p.metFastBuildTarget === true
  ).length;

  return {
    totalProjects,
    totalActiveBuildTimeSeconds,
    totalActiveBuildTimeFormatted,
    successfulProjectsCount,
    failedProjectsCount,
    successRatePercentage,
    measuredProjectsCount,
    averageBuildDurationSeconds,
    withinSlaCount,
  };
}

/**
 * Computes individual project efficiency scores and the estimated compute hours
 * for the Dashboard 'Performance Metrics' table.
 */
export function calculateProjectPerformanceMetrics(
  projects: BuildProject[]
): {
  rows: ProjectPerformanceMetricRow[];
  totalComputeHours: number;
  averageEfficiencyScore: number | null;
  measuredProjectsCount: number;
  scoredProjectsCount: number;
  minimumSampleForAverage: number;
  efficiencyFormula: string;
} {
  const rows: ProjectPerformanceMetricRow[] = projects.map((proj) => {
    // Rows that did not run are left out, so the rate cannot read as a pass.
    // With no ran checks the rate and the efficiency score stay unmeasured.
    const { ran: ranCheckCount, passed: passedCheckCount } =
      summarizeVerificationChecks(proj.checks);
    const checkPassPercentage =
      ranCheckCount > 0
        ? Number(((passedCheckCount / ranCheckCount) * 100).toFixed(1))
        : null;

    const elapsedSeconds = proj.elapsedSeconds;
    const speedRatio =
      elapsedSeconds === null
        ? null
        : Math.min(1, proj.targetSeconds / Math.max(elapsedSeconds, 1));
    const efficiencyScore =
      speedRatio === null || checkPassPercentage === null
        ? null
        : Math.min(
            100,
            Math.round(checkPassPercentage * 0.65 + speedRatio * 100 * 0.35)
          );

    // Compute is an estimate, not a metered cost: measured task time plus a
    // fixed share of measured build time for the agents planned on the build.
    const taskComputeSeconds = proj.tasks.reduce(
      (acc, t) => acc + measuredTaskDurationMs(t) / 1000,
      0
    );
    const agentParallelSeconds =
      taskComputeSeconds +
      (elapsedSeconds ?? 0) *
        Math.max(1, proj.selectedAgents.length) *
        COMPUTE_ESTIMATE_AGENT_SHARE;
    const computeHoursConsumed = Number(
      (agentParallelSeconds / 3600).toFixed(3)
    );
    const computeAgentMinutes = Number(
      (agentParallelSeconds / 60).toFixed(1)
    );

    return {
      projectId: proj.id,
      projectName: proj.name,
      projectType: proj.projectType,
      profile: proj.profile,
      status: proj.status,
      agentsCount: proj.selectedAgents.length,
      elapsedSeconds,
      targetSeconds: proj.targetSeconds,
      checkPassPercentage,
      checksRan: ranCheckCount,
      checksPassed: passedCheckCount,
      efficiencyScore,
      computeHoursConsumed,
      computeAgentMinutes,
    };
  });

  const totalComputeHours = Number(
    rows
      .reduce((acc, r) => acc + r.computeHoursConsumed, 0)
      .toFixed(3)
  );
  const scoredRows = rows.filter(
    (r): r is ProjectPerformanceMetricRow & { efficiencyScore: number } =>
      r.efficiencyScore !== null
  );
  const measuredProjectsCount = rows.filter(
    (row) => row.elapsedSeconds !== null
  ).length;
  // A single measured build is not a stable average, so hide it until the
  // sample size is large enough and state the counts on screen.
  const averageEfficiencyScore =
    scoredRows.length >= MIN_AVERAGE_SAMPLE
      ? Math.round(
          scoredRows.reduce((acc, r) => acc + r.efficiencyScore, 0) /
            scoredRows.length
        )
      : null;

  return {
    rows,
    totalComputeHours,
    averageEfficiencyScore,
    measuredProjectsCount,
    scoredProjectsCount: scoredRows.length,
    minimumSampleForAverage: MIN_AVERAGE_SAMPLE,
    efficiencyFormula: EFFICIENCY_FORMULA,
  };
}

/**
 * Builds a trend over the last up to 10 real project executions in state.
 * It never pads with fabricated benchmark runs.
 */
export function buildLastTenExecutionTrends(
  projects: BuildProject[]
): BuildSuccessTrendPoint[] {
  const perf = calculateProjectPerformanceMetrics(projects);
  const executions = [...perf.rows].reverse().slice(-10).map((row) => ({
    projectName: row.projectName,
    verificationScore: row.checkPassPercentage,
    efficiencyScore: row.efficiencyScore,
    durationSeconds: row.elapsedSeconds,
    targetSeconds: row.targetSeconds,
    succeeded: row.status === 'completed' || row.status === 'repaired',
  }));

  let cumulativeSuccesses = 0;
  return executions.map((item, idx) => {
    const executionNumber = idx + 1;
    if (item.succeeded) {
      cumulativeSuccesses += 1;
    }
    const rollingSuccessRate = Number(
      ((cumulativeSuccesses / executionNumber) * 100).toFixed(1)
    );
    return {
      executionNumber,
      executionLabel: `Run #${executionNumber}`,
      projectName: item.projectName,
      rollingSuccessRate,
      verificationScore: item.verificationScore,
      efficiencyScore: item.efficiencyScore,
      durationSeconds: item.durationSeconds,
      targetSeconds: item.targetSeconds,
      succeeded: item.succeeded,
    };
  });
}

export interface BatchQuickTaskExecutionSummary {
  actionId: 'run-all-pending-builds' | 'audit-all-projects' | 'save-all-checkpoints';
  actionTitle: string;
  timestamp: string;
  projectsProcessed: number;
  tasksCompletedCount: number;
  checksPassedCount: number;
  checksTotalCount: number;
  repairsAppliedCount: number;
  summaryMessage: string;
  projectDetails: Array<{
    projectId: string;
    projectName: string;
    status: BuildProject['status'];
    checkpointVersion: number;
    passedChecks: number;
    totalChecks: number;
    note: string;
  }>;
}

/**
 * Quick Task 1: Run All Pending Builds
 * Executes any queued/running/failed/cancelled DAG tasks across all projects in state,
 * applies automatic repairs if any project had a failing check, and advances checkpoints.
 */
export function runAllPendingBuildsBatch(
  projects: BuildProject[],
  maxRepairAttempts = PLATFORM_CONFIG.maxRepairAttempts
): {
  updatedProjects: BuildProject[];
  report: BatchQuickTaskExecutionSummary;
} {
  const now = new Date().toISOString();
  let totalTasksCompleted = 0;
  let totalChecksPassed = 0;
  let totalChecksCount = 0;
  let totalRepairsApplied = 0;

  const projectDetails: BatchQuickTaskExecutionSummary['projectDetails'] = [];

  const updatedProjects = projects.map((proj) => {
    const pendingTasksRemaining = proj.tasks.filter((t) => t.status !== 'completed').length;

    const repairRes = executeAutomaticRepair(
      proj.files,
      proj.checks,
      proj.repairs,
      maxRepairAttempts
    );
    const freshChecks = runVerificationPipeline(
      repairRes.repairedFiles,
      false,
      proj.sandboxVerification
    );
    const ranChecks = freshChecks.filter((c) => c.status !== 'not-run');
    const passedChecks = ranChecks.filter(
      (c) => c.status === 'passed' || c.status === 'repaired'
    ).length;

    totalChecksPassed += passedChecks;
    totalChecksCount += ranChecks.length;
    const newlyAddedRepairs = Math.max(
      0,
      repairRes.newRepairs.length - proj.repairs.length
    );
    totalRepairsApplied += newlyAddedRepairs;

    const nextCheckpoint = proj.checkpointVersion;
    const nextStatus: BuildProject['status'] =
      deriveBuildStatusFromChecks(freshChecks);

    const note =
      pendingTasksRemaining > 0
        ? `Verified and repaired checks (${passedChecks}/${ranChecks.length} ran checks pass); ${pendingTasksRemaining} agent task(s) still need the Build Workspace to run a model.`
        : `Verified and repaired checks (${passedChecks}/${ranChecks.length} ran checks pass · Checkpoint v${nextCheckpoint})`;

    projectDetails.push({
      projectId: proj.id,
      projectName: proj.name,
      status: nextStatus,
      checkpointVersion: nextCheckpoint,
      passedChecks,
      totalChecks: ranChecks.length,
      note,
    });

    return {
      ...proj,
      status: nextStatus,
      updatedAt: now,
      files: repairRes.repairedFiles,
      checks: freshChecks,
      repairs: repairRes.newRepairs,
      checkpointVersion: nextCheckpoint,
      logs: [
        ...proj.logs,
        {
          id: `log-batch-run-${Date.now()}-${proj.id}`,
          timestamp: now,
          level:
            nextStatus === 'completed'
              ? ('success' as const)
              : nextStatus === 'failed'
                ? ('warn' as const)
                : ('info' as const),
          agentId: 'review-repair-agent' as const,
          message: `[Quick Tasks · Verify & Repair Checks] ${note}`,
        },
      ],
    };
  });

  const report: BatchQuickTaskExecutionSummary = {
    actionId: 'run-all-pending-builds',
    actionTitle: 'Verify & Repair Project Checks',
    timestamp: now,
    projectsProcessed: updatedProjects.length,
    tasksCompletedCount: totalTasksCompleted,
    checksPassedCount: totalChecksPassed,
    checksTotalCount: totalChecksCount,
    repairsAppliedCount: totalRepairsApplied,
    summaryMessage: `Verified & repaired ${updatedProjects.length} projects (${totalTasksCompleted} DAG task(s) completed by this batch, ${totalChecksPassed}/${totalChecksCount} ran checks passing, ${totalRepairsApplied} auto-repair patch(es) applied). Pending agent tasks were not executed automatically.`,
    projectDetails,
  };

  return { updatedProjects, report };
}

/**
 * Quick Task 2: Audit All Projects
 * Runs the 11-point verification, secret scanner, and security/accessibility audit across
 * all projects in state and produces a consolidated compliance report.
 */
export function auditAllProjectsBatch(projects: BuildProject[]): {
  updatedProjects: BuildProject[];
  report: BatchQuickTaskExecutionSummary;
} {
  const now = new Date().toISOString();
  let totalChecksPassed = 0;
  let totalChecksCount = 0;
  let totalTasksCompleted = 0;

  const projectDetails: BatchQuickTaskExecutionSummary['projectDetails'] = [];

  const updatedProjects = projects.map((proj) => {
    const auditedChecks = runVerificationPipeline(
      proj.files,
      false,
      proj.sandboxVerification
    );
    const ranChecks = auditedChecks.filter((c) => c.status !== 'not-run');
    const passedChecks = ranChecks.filter(
      (c) => c.status === 'passed' || c.status === 'repaired'
    ).length;
    const secretCleanCount = proj.files.filter((f) => f.secretScanClean).length;

    totalChecksPassed += passedChecks;
    totalChecksCount += ranChecks.length;
    totalTasksCompleted += proj.tasks.filter(
      (t) => t.status === 'completed'
    ).length;

    const nextStatus: BuildProject['status'] =
      deriveBuildStatusFromChecks(auditedChecks);
    const slaSummary =
      proj.elapsedSeconds === null
        ? 'not measured'
        : `${proj.elapsedSeconds}s/${proj.targetSeconds}s`;

    const note = `11-Point Audit: ${passedChecks}/${ranChecks.length} ran checks passed (${auditedChecks.length - ranChecks.length} not run) · Secret scan: ${secretCleanCount}/${proj.files.length} files clean · SLA: ${slaSummary}`;

    projectDetails.push({
      projectId: proj.id,
      projectName: proj.name,
      status: nextStatus,
      checkpointVersion: proj.checkpointVersion,
      passedChecks,
      totalChecks: ranChecks.length,
      note,
    });

    return {
      ...proj,
      status: nextStatus,
      updatedAt: now,
      checks: auditedChecks,
      logs: [
        ...proj.logs,
        {
          id: `log-batch-audit-${Date.now()}-${proj.id}`,
          timestamp: now,
          level:
            nextStatus === 'completed'
              ? ('success' as const)
              : nextStatus === 'failed'
                ? ('warn' as const)
                : ('info' as const),
          agentId: 'security-agent' as const,
          message: `[Quick Tasks · Audit All Projects] ${note}`,
        },
      ],
    };
  });

  const report: BatchQuickTaskExecutionSummary = {
    actionId: 'audit-all-projects',
    actionTitle: 'Audit All Projects (11-Point Verification & Secret Scan)',
    timestamp: now,
    projectsProcessed: updatedProjects.length,
    tasksCompletedCount: totalTasksCompleted,
    checksPassedCount: totalChecksPassed,
    checksTotalCount: totalChecksCount,
    repairsAppliedCount: 0,
    summaryMessage: `Audited ${updatedProjects.length} projects across ${totalChecksCount} ran verification checks (${totalChecksPassed}/${totalChecksCount} passed).`,
    projectDetails,
  };

  return { updatedProjects, report };
}






