export type AgentId =
  | 'product-planner'
  | 'research-agent'
  | 'software-architect'
  | 'ui-ux-designer'
  | 'frontend-engineer'
  | 'backend-engineer'
  | 'database-engineer'
  | 'ai-integration-agent'
  | 'authentication-agent'
  | 'content-agent'
  | 'seo-agent'
  | 'testing-agent'
  | 'security-agent'
  | 'performance-agent'
  | 'devops-agent'
  | 'review-repair-agent'
  | 'fullstack'
  | 'mobile'
  | 'embedded'
  | 'design-eng'
  | 'api'
  | 'desktop'
  | 'extension'
  | 'game'
  | 'cli'
  | 'growth'
  | 'web3'
  | 'i18n'
  | 'sre'
  | 'migration'
  | 'realtime'
  | 'qa'
  | 'accessibility'
  | 'docs'
  | 'data-engineering'
  | 'data-science'
  | 'ml-engineering'
  | 'mlops'
  | 'ai-engineering'
  | 'aiops'
  | 'red-team-agent'
  | 'chaos-engineer'
  | 'consensus-judge-agent'
  | 'frontier-optimizer-agent'
  | 'schema-architect-agent'
  | 'reverse-engineer-agent'
  | 'time-travel-debugger'
  | 'checkpoint-diff-auditor'
  | 'self-healing-agent'
  | 'ab-experiment-optimizer';

export interface AutoRouterConfig {
  id: 'auto';
  name: string;
  description: string;
  systemPrompt: string;
  default: boolean;
}

export interface AutoRouterDecision {
  lead: string;
  supporting: string[];
  reason: string;
  order: string[];
  hasScreen: boolean;
}

export type ProjectType =
  | 'fullstack-web-app'
  | 'marketing-website'
  | 'blog-content-site'
  | 'sales-funnel'
  | 'saas-starter'
  | 'ai-powered-app'
  | 'business-ops-dashboard';

export type BuildProfileId = 'quick' | 'standard' | 'advanced';

export const NAVIGATION_TAB_IDS = [
  'dashboard',
  'analytics',
  'integrations',
  'software-factory',
  'founding-100',
  'advanced-labs',
  'new-project',
  'workspace',
  'agents',
  'models',
  'history',
  'files',
  'tests',
  'deployment',
  'operations',
  'dmarc',
  'account',
  'admin',
] as const;

export type NavigationTabId = (typeof NAVIGATION_TAB_IDS)[number];

export interface AgentDefinition {
  id: AgentId;
  index: number;
  name: string;
  category: 'Planning' | 'Engineering' | 'Specialists' | 'Verification';
  rosterCategory?:
    | 'Core Planning'
    | 'Product'
    | 'Platform'
    | 'Quality and security'
    | 'Data and AI'
    | 'Autonomous Labs';
  roleSummary: string;
  systemPrompt: string;
  responsibilities?: string[];
  standards?: string[];
  handoffs?: string[];
  inputSchema: string[];
  outputSchema: string[];
  acceptanceCriteria: string[];
  defaultModel: string;
  assignedModel: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  ownedPaths: string[];
  enabledByDefaultInQuickBuild: boolean;
  isNewlyAddedSpecialist?: boolean;
  isAdvancedLabSpecialist?: boolean;
  deduplicatedRosterAlias?: string;
}

export type TaskStatus =
  | 'planned'
  | 'pending'
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'repaired'
  | 'cancelled';

export interface OrchestrationTask {
  id: string;
  title: string;
  description: string;
  agentId: AgentId;
  dependencies: string[];
  wave: number;
  priority: 'critical' | 'high' | 'normal';
  status: TaskStatus;
  assignedModel: string;
  startedAt?: string;
  completedAt?: string;
  durationMs: number;
  retryCount: number;
  targetFiles: string[];
  outputSummary?: string;
  providerSource?: 'ollama-cloud' | 'deterministic-engine';
  /** Why a task run failed; unset on a planned task. */
  failureReason?: string;
  /** Real provider token usage for this task run, when the provider reported it. */
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface FilePatchRecord {
  id: string;
  agentId: AgentId;
  timestamp: string;
  operation: 'create' | 'update' | 'merge' | 'repair';
  summary: string;
  conflictDetected: boolean;
  resolutionStrategy?: 'owner-priority' | 'ast-clean-merge' | 'repair-override';
}

export interface GeneratedProjectFile {
  path: string;
  language:
    | 'typescript'
    | 'tsx'
    | 'javascript'
    | 'css'
    | 'json'
    | 'sql'
    | 'markdown'
    | 'env'
    | 'config';
  ownerAgentId: AgentId;
  content: string;
  sizeBytes: number;
  version: number;
  lastModifiedAt: string;
  secretScanClean: boolean;
  /** Git file mode preserved for imported files and pushes. */
  gitMode?: '100644' | '100755';
  patches: FilePatchRecord[];
}

export type VerificationCheckId =
  | 'dependency-install'
  | 'typescript-validation'
  | 'linting'
  | 'production-build'
  | 'unit-tests'
  | 'route-page-checks'
  | 'api-endpoint-checks'
  | 'database-schema-checks'
  | 'secret-scanning'
  | 'security-review'
  | 'responsive-layout';

export interface VerificationCheckResult {
  id: VerificationCheckId;
  name: string;
  category: 'Build' | 'Quality' | 'Security' | 'Runtime';
  agentId: AgentId;
  status: 'passed' | 'failed' | 'repaired' | 'running' | 'pending' | 'not-run';
  durationMs: number;
  details: string;
  diagnostics?: string;
  /** True when the sandbox runner skipped this command on purpose (ran === false). */
  skipped?: boolean;
}

export interface RepairAttemptRecord {
  id: string;
  attemptNumber: number;
  timestamp: string;
  checkId: VerificationCheckId;
  failureSymptom: string;
  rootCause: string;
  targetFile: string;
  patchSummary: string;
  resolved: boolean;
  durationMs: number;
}

export interface PostPublishCheck {
  route: string;
  usesDatabase: boolean;
  ok: boolean;
  status: number | null;
  checkedAt: string;
  detail: string;
}

export interface DatabaseChanges {
  schema: string;
  /** Migration files applied by this publish; they remain in the schema. */
  applied: string[];
  /** Migration files already applied before this attempt; they remain too. */
  alreadyApplied: string[];
  /** Migration file that failed before completing, when one did. */
  failedMigration?: string;
  /** True when a retry keeps the schema and skips applied migrations. */
  retrySafe: boolean;
  /** Plain sentence about what remains and what a retry does. */
  detail: string;
}

export interface DeploymentRecord {
  id: string;
  environment: 'preview' | 'production';
  provider: 'ForgePilot Preview Sandbox' | 'Cloudflare Workers';
  status:
    | 'ready-for-preview'
    | 'awaiting-authorization'
    | 'blocked-missing-credentials'
    | 'deployed'
    | 'pending'
    | 'failed';
  url?: string;
  /** When the published URL answered with the app; only a verified publish sets it. */
  verifiedAt?: string;
  timestamp: string;
  userAuthorized: boolean;
  credentialsConfigured: boolean;
  notes: string;
  /** Result of the post-publish API route check, when one ran. */
  postPublishCheck?: PostPublishCheck;
  /** Database schema and migration state left by this publish, when it ran. */
  databaseChanges?: DatabaseChanges;
}

export interface BuildLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warn' | 'error';
  agentId?: AgentId;
  message: string;
  durationMs?: number;
}

export interface BuildTimingStep {
  id: string;
  label: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  outcome: 'ok' | 'failed' | 'skipped';
  detail?: string;
}

export interface BuildTimings {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  steps: BuildTimingStep[];
}

export interface BuildProject {
  id: string;
  name: string;
  prompt: string;
  projectType: ProjectType;
  profile: BuildProfileId;
  status: 'completed' | 'running' | 'failed' | 'repaired' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  /** Real measured build time in seconds, or null when nothing measured it. */
  elapsedSeconds: number | null;
  /** Where elapsedSeconds came from: the build path or sandbox timings. */
  elapsedSource?: 'measured-build' | 'sandbox-command-time';
  targetSeconds: number;
  /** Null when elapsed time was not measured, so no SLA claim is made. */
  metFastBuildTarget: boolean | null;
  /** Real server-side start, end and duration of each build step. */
  timings?: BuildTimings;
  /** Old stored values repaired or flagged when the record was loaded. */
  storedDataWarnings?: string[];
  concurrencyLimit: number;
  selectedAgents: AgentId[];
  tasks: OrchestrationTask[];
  files: GeneratedProjectFile[];
  checks: VerificationCheckResult[];
  repairs: RepairAttemptRecord[];
  logs: BuildLogEntry[];
  deployments: DeploymentRecord[];
  checkpointVersion: number;
  /**
   * The last real tsc and next build run on this build's files, done in a
   * sandbox. It stays here so re-running the in-app checks keeps these rows.
   */
  sandboxVerification?: SandboxVerification;
  /**
   * When the app last asked GitHub for a sandbox run, before its result came
   * back. The rows show a short note while this is newer than the result.
   */
  sandboxRunRequestedAt?: string;
  /**
   * Why GitHub refused the last request to run the sandbox, in its own words.
   * The tsc and build rows show it while they stay NOT RUN.
   */
  sandboxDispatchError?: string;
  generationSource?: 'model' | 'deterministic-fallback';
  generationModel?: string;
  generationNote?: string;
  /** Set when the project came from an imported GitHub repository. */
  importedFromGithub?: {
    owner: string;
    name: string;
    defaultBranch: string;
    htmlUrl: string;
    commitSha?: string;
    importedAt: string;
  };
  /** Keeps an imported project's package.json as it is on later saves. */
  preservePackageManifest?: boolean;
  /** Import notes shown in the workspace, such as skipped paths or limits. */
  importWarnings?: string[];
}

export interface SandboxVerification {
  ranAt: string;
  /** Hash of the files the sandbox ran on. Rows are reused only on a match. */
  fingerprint: string;
  rows: VerificationCheckResult[];
}

export interface OllamaConnectionTestResult {
  connected: boolean;
  configured: boolean;
  endpoint: string;
  modelTested: string;
  statusCode: number;
  latencyMs: number;
  responsePreview: string;
  errorReason?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  timestamp: string;
}

export interface FastBuildBenchmarkRun {
  id: string;
  title: string;
  projectType: ProjectType;
  profile: BuildProfileId;
  agentsUsed: number;
  wavesCount: number;
  durationSeconds: number | null;
  targetSeconds: number;
  withinTarget: boolean | null;
  buildSuccess: boolean;
  testsPassed: number;
  testsTotal: number;
  filesGenerated: number;
}

export interface AgentSessionTelemetry {
  agentId: AgentId;
  tasksProcessed: number;
  dagTasksCount: number;
  patchCount: number;
  checkCount: number;
  totalDurationMs: number;
  lastTaskTitle?: string;
  isActiveInSession: boolean;
}

export interface FileDiffSummary {
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
  hasChangesFromBaseline: boolean;
  lines: Array<{
    type: 'added' | 'removed' | 'unchanged';
    text: string;
    lineNumber: number;
  }>;
}

export interface DagForceNode {
  id: string;
  taskId: string;
  title: string;
  agentId: AgentId;
  agentName: string;
  category: AgentDefinition['category'];
  wave: number;
  status: TaskStatus;
  priority: OrchestrationTask['priority'];
  durationMs: number;
  assignedModel: string;
  targetFiles: string[];
  outputSummary: string;
  dependencies: string[];
  dependents: string[];
  inDegree: number;
  outDegree: number;
  isOnCriticalPath: boolean;
  earliestStartMs: number;
  earliestFinishMs: number;
  executionOrder: number;
}

export interface DagForceLink {
  id: string;
  sourceId: string;
  targetId: string;
  sourceWave: number;
  targetWave: number;
  isCriticalEdge: boolean;
}

export interface DagForceGraphData {
  nodes: DagForceNode[];
  links: DagForceLink[];
  criticalPathTaskIds: string[];
  criticalPathDurationMs: number;
  totalTaskDurationMs: number;
  parallelismFactor: number;
}

export interface CommandCenterSummaryStats {
  totalProjects: number;
  totalActiveBuildTimeSeconds: number;
  totalActiveBuildTimeFormatted: string;
  successfulProjectsCount: number;
  failedProjectsCount: number;
  /** Null when the workspace has no builds to score. */
  successRatePercentage: number | null;
  measuredProjectsCount: number;
  averageBuildDurationSeconds: number | null;
  withinSlaCount: number;
}

export interface BuildSuccessTrendPoint {
  executionNumber: number;
  executionLabel: string;
  projectName: string;
  rollingSuccessRate: number;
  verificationScore: number | null;
  efficiencyScore: number | null;
  durationSeconds: number | null;
  targetSeconds: number;
  succeeded: boolean;
}

export interface ProjectPerformanceMetricRow {
  projectId: string;
  projectName: string;
  projectType: ProjectType;
  profile: BuildProfileId;
  status: BuildProject['status'];
  agentsCount: number;
  elapsedSeconds: number | null;
  targetSeconds: number;
  checkPassPercentage: number | null;
  /** Checks that actually ran on this build. */
  checksRan: number;
  /** Checks among those that ran that passed or were repaired. */
  checksPassed: number;
  efficiencyScore: number | null;
  computeHoursConsumed: number;
  computeAgentMinutes: number;
}




