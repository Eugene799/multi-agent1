import type { AgentDefinition, BuildProject } from './types';

export interface SecurityFinding {
  id: string;
  title: string;
  owaspCategory: string;
  target: string;
  status: 'blocked' | 'exposed';
  detail: string;
  evidence: string;
  latencyMs: number;
}

export interface SecurityScanReport {
  scannedAt: string;
  probes: SecurityFinding[];
  blockedCount: number;
  vulnerableCount: number;
  securityPostureScore: number;
  filesScanned: number;
}

const RISKY_PATTERNS: Array<{
  id: string;
  title: string;
  owaspCategory: string;
  pattern: RegExp;
  blockedDetail: string;
  exposedDetail: string;
}> = [
  {
    id: 'xss-html-injection',
    title: 'Unsafe HTML injection sink',
    owaspCategory: 'A03:2021-Injection',
    pattern: /dangerouslySetInnerHTML|\binnerHTML\s*=|document\.write\(/,
    blockedDetail: 'No unsafe HTML sinks found in project files.',
    exposedDetail: 'Found raw HTML sink. Escape untrusted values or avoid dangerouslySetInnerHTML/innerHTML.',
  },
  {
    id: 'sql-string-concat',
    title: 'Raw SQL query construction',
    owaspCategory: 'A03:2021-Injection',
    pattern: /(?:SELECT|INSERT|UPDATE|DELETE)\s+[^;`'"]*\$\{|query\(\s*`[^`]*\$\{/i,
    blockedDetail: 'No interpolated SQL statements found.',
    exposedDetail: 'Found SQL text built with interpolation. Use parameterized queries.',
  },
  {
    id: 'client-secret-leak',
    title: 'Server secret exposure to client code',
    owaspCategory: 'A02:2021-Cryptographic Failures',
    pattern: /NEXT_PUBLIC_[A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD)|process\.env\.[A-Z_]*(?:KEY|SECRET|TOKEN).*['"`]use client['"]/,
    blockedDetail: 'No NEXT_PUBLIC secret-prefixed variables found.',
    exposedDetail: 'Found a secret-like value exposed through a public variable name.',
  },
  {
    id: 'unsafe-eval',
    title: 'Dynamic code execution (eval / new Function)',
    owaspCategory: 'A03:2021-Injection',
    pattern: /\beval\s*\(|new\s+Function\s*\(/,
    blockedDetail: 'No eval or new Function usage found.',
    exposedDetail: 'Found dynamic code execution. Remove eval/new Function.',
  },
  {
    id: 'unvalidated-json-body',
    title: 'Unvalidated request JSON body',
    owaspCategory: 'A04:2021-Insecure Design',
    pattern: /await\s+(?:request|req)\.json\(\)(?![\s\S]{0,200}(?:try|safeParse|parse|validate|if\s*\())/,
    blockedDetail: 'Request JSON parsing is either absent or guarded nearby.',
    exposedDetail: 'Found request.json() without nearby validation or error handling.',
  },
  {
    id: 'hardcoded-credentials',
    title: 'Hardcoded credential or private key',
    owaspCategory: 'A07:2021-Identification & Authentication Failures',
    pattern: /sk_live_[A-Za-z0-9]+|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY|(?:password|secret|apiKey)\s*[:=]\s*['"][^'"]{8,}['"]/,
    blockedDetail: 'No hardcoded credentials found.',
    exposedDetail: 'Found a hardcoded credential-like literal. Move it to an environment secret.',
  },
];

export function scanProjectSecurity(project: BuildProject): SecurityScanReport {
  const probes: SecurityFinding[] = RISKY_PATTERNS.map((rule) => {
    const started = Date.now();
    let hit: { path: string; line: string } | null = null;
    for (const file of project.files) {
      if (rule.id === 'client-secret-leak' && !/\.(tsx?|jsx?)$/.test(file.path)) continue;
      const content = file.content;
      const match = rule.pattern.exec(content);
      if (match) {
        const lineStart = content.lastIndexOf('\n', match.index) + 1;
        const lineEnd = content.indexOf('\n', match.index);
        hit = {
          path: file.path,
          line: content.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim().slice(0, 180),
        };
        break;
      }
    }
    const latencyMs = Math.max(0, Date.now() - started);
    return {
      id: rule.id,
      title: rule.title,
      owaspCategory: rule.owaspCategory,
      target: hit?.path ?? `${project.files.length} project file(s)`,
      status: hit ? 'exposed' : 'blocked',
      detail: hit ? rule.exposedDetail : rule.blockedDetail,
      evidence: hit?.line || 'No matching pattern found.',
      latencyMs,
    };
  });

  const blockedCount = probes.filter((p) => p.status === 'blocked').length;
  return {
    scannedAt: new Date().toISOString(),
    probes,
    blockedCount,
    vulnerableCount: probes.length - blockedCount,
    securityPostureScore: Math.round((blockedCount / probes.length) * 100),
    filesScanned: project.files.length,
  };
}

export interface ResilienceCheck {
  id: string;
  label: string;
  found: boolean;
  file?: string;
  detail: string;
}

export interface ResilienceReport {
  checkedAt: string;
  checks: ResilienceCheck[];
  passedCount: number;
  totalCount: number;
  grade: 'A' | 'B' | 'C' | 'D';
  score: number;
}

export function scanProjectResilience(project: BuildProject): ResilienceReport {
  const all = project.files;
  const find = (pattern: RegExp) => {
    for (const file of all) {
      if (pattern.test(file.content)) return file.path;
    }
    return undefined;
  };
  const checks: ResilienceCheck[] = [
    {
      id: 'try-catch',
      label: 'Error handling around async work',
      found: Boolean(find(/try\s*\{[\s\S]{0,600}catch\s*\(/)),
      file: find(/try\s*\{[\s\S]{0,600}catch\s*\(/),
      detail: 'Looks for try/catch blocks around async operations.',
    },
    {
      id: 'timeout-abort',
      label: 'Outbound timeout / AbortSignal support',
      found: Boolean(find(/AbortController|AbortSignal\.timeout|timeout\s*:/)),
      file: find(/AbortController|AbortSignal\.timeout|timeout\s*:/),
      detail: 'Looks for an explicit timeout on network or model calls.',
    },
    {
      id: 'retry-failover',
      label: 'Retry or model failover handling',
      found: Boolean(find(/retry|retries|failover|fallback/i)),
      file: find(/retry|retries|failover|fallback/i),
      detail: 'Looks for retry or failover logic.',
    },
    {
      id: 'rate-limit',
      label: 'Rate-limit handling (429)',
      found: Boolean(find(/429|rate[- ]?limit/i)),
      file: find(/429|rate[- ]?limit/i),
      detail: 'Looks for explicit 429 handling.',
    },
    {
      id: 'health-check',
      label: 'Health endpoint',
      found: all.some((f) => f.path.includes('/health') || /healthy|healthz/i.test(f.content)),
      file: all.find((f) => f.path.includes('/health'))?.path,
      detail: 'Looks for a health route or health check.',
    },
    {
      id: 'error-boundary',
      label: 'UI error boundary or error state',
      found: Boolean(find(/ErrorBoundary|error\.tsx|error\.ts|ErrorState|hasError|catch\s*\(/)),
      file: find(/ErrorBoundary|error\.tsx|error\.ts|ErrorState|hasError/),
      detail: 'Looks for a UI error boundary or error state.',
    },
  ];
  const passedCount = checks.filter((c) => c.found).length;
  const ratio = passedCount / checks.length;
  const grade = ratio === 1 ? 'A' : ratio >= 0.75 ? 'B' : ratio >= 0.5 ? 'C' : 'D';
  return {
    checkedAt: new Date().toISOString(),
    checks,
    passedCount,
    totalCount: checks.length,
    grade,
    score: Math.round(ratio * 100),
  };
}

export interface FrontierAllocation {
  agentId: AgentDefinition['id'];
  agentName: string;
  currentModel: string;
  recommendedModel: string;
  reason: string;
}

export function buildFrontierPlan(
  agents: AgentDefinition[],
  latencyTargetSeconds: number
): { allocations: FrontierAllocation[]; note: string } {
  const fastModels = ['glm-5.3-flash', 'deepseek-v4.1-flash'];
  const deepModels = ['kimi-k2.7-code', 'qwen3-coder-next'];
  const deepIds = new Set([
    'software-architect',
    'security-agent',
    'review-repair-agent',
    'database-engineer',
  ]);
  const allocations = agents.map((agent, index) => {
    const recommendedModel = deepIds.has(agent.id)
      ? deepModels[index % deepModels.length]
      : latencyTargetSeconds <= 120
        ? fastModels[index % fastModels.length]
        : agent.assignedModel;
    return {
      agentId: agent.id,
      agentName: agent.name,
      currentModel: agent.assignedModel,
      recommendedModel,
      reason: deepIds.has(agent.id)
        ? 'Architecture/security role: keep on a deep reasoning model.'
        : latencyTargetSeconds <= 120
          ? 'Tight latency target: route to a fast model.'
          : 'No change recommended for current target.',
    };
  });
  return {
    allocations,
    note: 'Routing is a planning heuristic, not a measured benchmark. Select Apply to persist these model assignments.',
  };
}

export interface ParsedIngestResult {
  sourceType: 'openapi-3.1' | 'github-repo-tree';
  mappedModules: string[];
  entries: Array<{ name: string; method?: string; summary?: string }>;
  readinessScore: number;
  note: string;
}

export function parseExternalIngest(
  input: string,
  sourceType: 'openapi-3.1' | 'github-repo-tree'
): ParsedIngestResult {
  const text = input.trim();
  if (!text) {
    return {
      sourceType,
      mappedModules: [],
      entries: [],
      readinessScore: 0,
      note: 'Provide an OpenAPI document or a repository file list.',
    };
  }
  if (sourceType === 'openapi-3.1') {
    const entries: ParsedIngestResult['entries'] = [];
    const lines = text.split(/\r?\n/);
    let currentPath = '';
    for (const line of lines) {
      const pathMatch = /^\s*(\/[^\s:]+):\s*$/.exec(line);
      if (pathMatch) currentPath = pathMatch[1];
      const methodMatch = /^\s*(get|post|put|patch|delete|head|options):\s*$/i.exec(line);
      if (currentPath && methodMatch) {
        entries.push({ name: currentPath, method: methodMatch[1].toUpperCase() });
      }
      const summaryMatch = /^\s*summary:\s*(.+)$/.exec(line);
      if (summaryMatch && entries.length > 0 && !entries[entries.length - 1].summary) {
        entries[entries.length - 1].summary = summaryMatch[1].trim();
      }
    }
    const modules = Array.from(
      new Set(
        entries.map((e) => {
          const first = e.name.split('/').filter(Boolean)[0] || 'root';
          return `API module: ${first}`;
        })
      )
    );
    return {
      sourceType,
      mappedModules: modules,
      entries,
      readinessScore: entries.length === 0 ? 0 : Math.min(100, 40 + entries.length * 10),
      note:
        entries.length > 0
          ? `Parsed ${entries.length} operation(s) across ${modules.length} module(s).`
          : 'No OpenAPI path+method operations were found in this document.',
    };
  }
  const files = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s|`-]+/, '').trim())
    .filter((l) => l && !l.startsWith('#'))
    .filter((l) => /\.[a-z0-9]+$/i.test(l));
  const modules = Array.from(
    new Set(
      files.map((f) => {
        const parts = f.split('/').filter(Boolean);
        return `Repo area: ${parts.slice(0, 2).join('/') || parts[0]}`;
      })
    )
  );
  return {
    sourceType,
    mappedModules: modules,
    entries: files.map((f) => ({ name: f })),
    readinessScore: files.length === 0 ? 0 : Math.min(100, 30 + modules.length * 10),
    note:
      files.length > 0
        ? `Found ${files.length} file(s) across ${modules.length} module(s).`
        : 'No repository file paths were found in this input.',
  };
}

export interface SelfHealResultDto {
  model: string;
  latencyMs: number;
  totalTokens: number;
  targetPath: string;
  originalContent: string;
  proposedContent: string;
  explanation: string;
  syntaxPassed: boolean;
  syntaxMessage: string;
}

export interface ConsensusDto {
  targetPath: string;
  judgeModel: string;
  winnerModel: string;
  reasoning: string;
  winnerContent: string;
  syntaxPassed: boolean;
  syntaxMessage: string;
  candidates: Array<{
    model: string;
    connected: boolean;
    latencyMs: number;
    totalTokens: number;
    score?: number;
    replyPreview: string;
    proposedContent: string;
    syntaxPassed: boolean;
  }>;
}

export interface AbVariantDto {
  name: string;
  content: string;
  syntaxPassed: boolean;
  syntaxMessage: string;
}
