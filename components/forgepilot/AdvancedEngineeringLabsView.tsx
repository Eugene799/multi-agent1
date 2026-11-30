'use client';

import React, { useMemo, useState } from 'react';
import type {
  AgentDefinition,
  AgentId,
  BuildProject,
  NavigationTabId,
} from '@/lib/forgepilot/types';
import {
  addTableOrColumnToErSchema,
  applyConsensusMergedPatch,
  applyRedTeamHardeningPatch,
  buildTimeTravelWaveSnapshots,
  calculatePlatformAgentCensus,
  ChaosScenarioId,
  compareCheckpointsSideBySide,
  computeCostLatencyFrontier,
  forkProjectFromWaveSnapshot,
  ingestExternalRepoOrOpenApiSpec,
  parseErSchemaFromProject,
  ProductionIncidentId,
  promoteWinningAbVariant,
  runAdversarialRedTeamSuite,
  runAutonomousAbExperiment,
  runChaosFaultSimulation,
  runMultiModelConsensusQuorum,
  Server4AgentSelfHealingReport,
  simulateServer4AgentTelemetryAndSelfHeal,
} from '@/lib/forgepilot/advanced-labs';
import {
  Activity,
  CheckCircle2,
  Cpu,
  Database,
  Flame,
  GitBranch,
  GitCompare,
  History,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  TrendingUp,
  Zap,
} from 'lucide-react';

interface AdvancedEngineeringLabsViewProps {
  activeProject: BuildProject;
  agents: AgentDefinition[];
  onUpdateProject: (updated: BuildProject) => void;
  onAdoptProject: (newProject: BuildProject, navigateTo?: NavigationTabId) => void;
  onApplyFrontierRoutingToAgents: (modelMap: Record<AgentId, string>) => void;
  onNavigate: (tab: NavigationTabId) => void;
}

type LabSuiteId =
  | 'suite-1-redteam-chaos'
  | 'suite-2-consensus-frontier'
  | 'suite-3-er-reverse-eng'
  | 'suite-4-timetravel-diff'
  | 'suite-5-selfheal-ab';

export function AdvancedEngineeringLabsView({
  activeProject,
  agents,
  onUpdateProject,
  onAdoptProject,
  onApplyFrontierRoutingToAgents,
  onNavigate,
}: AdvancedEngineeringLabsViewProps) {
  const [activeSuite, setActiveSuite] = useState<LabSuiteId>(
    'suite-1-redteam-chaos'
  );
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  // 0. Platform Agent Census (50 Named + 1 Auto Router + 4 Ephemeral Swarm = 55 Total)
  const census = useMemo(() => calculatePlatformAgentCensus(agents), [agents]);

  // Suite 1 state: Red-Team & Chaos
  const [redTeamReport, setRedTeamReport] = useState(() =>
    runAdversarialRedTeamSuite(activeProject)
  );
  const [chaosScenario, setChaosScenario] = useState<ChaosScenarioId>(
    'db-latency-spike-850ms'
  );
  const [chaosResult, setChaosResult] = useState(() =>
    runChaosFaultSimulation(activeProject, 'db-latency-spike-850ms')
  );

  // Suite 2 state: Multi-Model Consensus & Cost/Latency Frontier
  const [consensusFilePath, setConsensusFilePath] = useState<string>(
    activeProject.files[0]?.path || 'package.json'
  );
  const [quorumResult, setQuorumResult] = useState(() =>
    runMultiModelConsensusQuorum(
      activeProject,
      activeProject.files[0]?.path || 'package.json'
    )
  );
  const [slaTargetSeconds, setSlaTargetSeconds] = useState<number>(120);
  const [tokenBudgetK, setTokenBudgetK] = useState<number>(115);
  const frontierPlan = useMemo(
    () => computeCostLatencyFrontier(agents, slaTargetSeconds, tokenBudgetK),
    [agents, slaTargetSeconds, tokenBudgetK]
  );

  // Suite 3 state: Visual ER Workbench & Reverse-Engineering
  const [erGraph, setErGraph] = useState(() =>
    parseErSchemaFromProject(activeProject)
  );
  const [newErTable, setNewErTable] = useState<string>('webhook_deliveries');
  const [newErColumn, setNewErColumn] = useState<string>('payload_signature');
  const [newErType, setNewErType] = useState<string>('VARCHAR(128)');
  const [newErRefTable, setNewErRefTable] = useState<string>('tenants');

  const [ingestSourceType, setIngestSourceType] = useState<
    'openapi-3.1' | 'github-repo-tree'
  >('openapi-3.1');
  const [ingestSpecInput, setIngestSpecInput] = useState<string>(
    `openapi: 3.1.0\ninfo:\n  title: Enterprise Order & Ledger API\npaths:\n  /v1/orders/checkout:\n    post:\n      summary: Process multi-tenant order checkout\n  /v1/tenants/{tenantId}/metrics:\n    get:\n      summary: Query tenant SLA telemetry`
  );
  const [reverseReport, setReverseReport] = useState(() =>
    ingestExternalRepoOrOpenApiSpec(
      `openapi: 3.1.0\n/v1/orders/checkout`,
      'openapi-3.1',
      agents
    )
  );

  // Suite 4 state: Time-Travel Debugger & Side-by-Side Checkpoint Diff
  const waveSnapshots = useMemo(
    () => buildTimeTravelWaveSnapshots(activeProject),
    [activeProject]
  );
  const [selectedWaveNumber, setSelectedWaveNumber] = useState<number>(3);
  const [forkDirective, setForkDirective] = useState<string>(
    'Add optimistic UI concurrency locks, rate-limit retry headers, and strict RBAC audit logging'
  );
  const [diffLeftVersion, setDiffLeftVersion] = useState<number>(1);
  const [diffRightVersion, setDiffRightVersion] = useState<number>(
    Math.max(2, activeProject.checkpointVersion)
  );
  const checkpointComparison = useMemo(
    () =>
      compareCheckpointsSideBySide(
        activeProject,
        diffLeftVersion,
        Math.max(diffLeftVersion + 1, diffRightVersion)
      ),
    [activeProject, diffLeftVersion, diffRightVersion]
  );

  // Suite 5 state: Server4Agent MCP Self-Healing & A/B Optimizer
  const [selectedIncident, setSelectedIncident] =
    useState<ProductionIncidentId>('http-500-null-payload-deref');
  const [selfHealReport, setSelfHealReport] =
    useState<Server4AgentSelfHealingReport | null>(null);
  const [abHypothesis, setAbHypothesis] = useState<string>(
    'Replacing multi-field modal entry with a 1-click Quick-Action Command Bar + inline SLA proof strip increases completion conversion by >35%'
  );
  const [abExperiment, setAbExperiment] = useState(() =>
    runAutonomousAbExperiment(
      activeProject,
      'Replacing multi-field modal entry with a 1-click Quick-Action Command Bar + inline SLA proof strip increases completion conversion by >35%'
    )
  );

  const selectedWaveSnapshot =
    waveSnapshots.find((w) => w.waveNumber === selectedWaveNumber) ||
    waveSnapshots[0];

  return (
    <div className="space-y-8" data-testid="advanced-engineering-labs-view">
      {/* Header & Total Platform Agent Census Card */}
      <div className="bg-slate-900 text-slate-100 border border-slate-800 rounded-xl p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-slate-800 pb-5">
          <div>
            <div className="inline-flex items-center gap-2 text-xs font-mono text-emerald-400">
              <Sparkles className="w-3.5 h-3.5" />
              <span>
                12. Advanced Autonomous Engineering Labs · 5 Enterprise Suites · 55 Total Platform Agents
              </span>
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white mt-1">
              Red-Team &amp; Chaos · Multi-Model Consensus · Visual ER &amp; Reverse-Eng · Time-Travel DAG · Server4Agent Self-Healing
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              Active Target Repository:{' '}
              <span className="font-mono text-white font-semibold">
                {activeProject.name}
              </span>{' '}
              (Checkpoint v{activeProject.checkpointVersion} ·{' '}
              {activeProject.files.length} files ·{' '}
              {
                activeProject.checks.filter(
                  (c) => c.status === 'passed' || c.status === 'repaired'
                ).length
              }
              /11 gates verified)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('agents')}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap"
            >
              Inspect All {census.namedPersistentRosterTotal} Named Agents
            </button>
            <button
              type="button"
              onClick={() => onNavigate('files')}
              className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors whitespace-nowrap"
            >
              View Patched Repository Files
            </button>
          </div>
        </div>

        {/* Complete Platform Agent Census Breakdown */}
        <div
          data-testid="platform-agent-census-grid"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3"
        >
          <div className="bg-slate-800/80 border border-slate-700 rounded-lg p-3.5">
            <div className="text-[11px] font-mono text-slate-400">
              1. Core DAG Agents
            </div>
            <div className="text-2xl font-bold font-mono text-white mt-1 tabular-nums">
              {census.coreOrchestrationCount}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              #1–#16 Wave 1–5 Pipeline
            </div>
          </div>

          <div className="bg-slate-800/80 border border-slate-700 rounded-lg p-3.5">
            <div className="text-[11px] font-mono text-slate-400">
              2. Domain Specialists
            </div>
            <div className="text-2xl font-bold font-mono text-blue-400 mt-1 tabular-nums">
              {census.domainSpecialistCount}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              #17–#40 Deduplicated Roster
            </div>
          </div>

          <div className="bg-slate-800/80 border border-slate-700 rounded-lg p-3.5">
            <div className="text-[11px] font-mono text-slate-400">
              3. Autonomous Lab Agents
            </div>
            <div className="text-2xl font-bold font-mono text-amber-400 mt-1 tabular-nums">
              {census.advancedLabSpecialistCount}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              #41–#50 Advanced Lab Leads
            </div>
          </div>

          <div className="bg-slate-800/90 border border-blue-500/40 rounded-lg p-3.5">
            <div className="text-[11px] font-mono text-blue-300">
              Named Roster Total
            </div>
            <div
              data-testid="census-named-roster-total"
              className="text-2xl font-bold font-mono text-white mt-1 tabular-nums"
            >
              {census.namedPersistentRosterTotal}
            </div>
            <div className="text-[11px] text-slate-300 mt-0.5">
              16 Core + 24 Domain + 10 Lab
            </div>
          </div>

          <div className="bg-slate-800/80 border border-slate-700 rounded-lg p-3.5">
            <div className="text-[11px] font-mono text-slate-400">
              Meta-Router + Swarm
            </div>
            <div className="text-2xl font-bold font-mono text-purple-400 mt-1 tabular-nums">
              +{census.metaRouterCount + census.ephemeralSwarmCapacity}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              1 Auto Router + 4 Ephemeral Swarm
            </div>
          </div>

          <div className="bg-emerald-950/60 border border-emerald-500/50 rounded-lg p-3.5">
            <div className="text-[11px] font-mono text-emerald-300">
              Grand Total Agents
            </div>
            <div
              data-testid="census-grand-total-agents"
              className="text-2xl font-bold font-mono text-emerald-400 mt-1 tabular-nums"
            >
              {census.grandTotalPlatformAgents}
            </div>
            <div className="text-[11px] text-emerald-200/80 mt-0.5">
              All Platform Agents Active
            </div>
          </div>
        </div>
      </div>

      {/* Live Action Confirmation Toast / Banner */}
      {actionBanner && (
        <div
          data-testid="advanced-lab-action-banner"
          className="bg-emerald-950 text-emerald-100 border border-emerald-700 rounded-lg px-4 py-3 flex items-center justify-between text-xs font-mono"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{actionBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionBanner(null)}
            className="text-emerald-300 hover:text-white underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Suite Selector Bar (5 Advanced Engineering Suites) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        {[
          {
            id: 'suite-1-redteam-chaos' as const,
            number: 'Suite 01',
            title: 'Red-Team & Chaos Lab',
            subtitle: 'Agents #41 & #42 · OWASP + Faults',
            icon: ShieldAlert,
          },
          {
            id: 'suite-2-consensus-frontier' as const,
            number: 'Suite 02',
            title: 'Multi-Model Consensus Arena',
            subtitle: 'Agents #43 & #44 · 3-Model Quorum',
            icon: Cpu,
          },
          {
            id: 'suite-3-er-reverse-eng' as const,
            number: 'Suite 03',
            title: 'Visual ER & Reverse-Eng Studio',
            subtitle: 'Agents #45 & #46 · Schema + OpenAPI',
            icon: Database,
          },
          {
            id: 'suite-4-timetravel-diff' as const,
            number: 'Suite 04',
            title: 'Time-Travel & Checkpoint Diff',
            subtitle: 'Agents #47 & #48 · Wave Replay & Fork',
            icon: History,
          },
          {
            id: 'suite-5-selfheal-ab' as const,
            number: 'Suite 05',
            title: 'Server4Agent Self-Heal & A/B',
            subtitle: 'Agents #49 & #50 · Canary + Growth',
            icon: Activity,
          },
        ].map((tab) => {
          const Icon = tab.icon;
          const isSelected = activeSuite === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`lab-tab-${tab.id}`}
              onClick={() => setActiveSuite(tab.id)}
              className={`text-left p-4 rounded-xl border transition-all ${
                isSelected
                  ? 'bg-slate-900 text-white border-slate-900 shadow-md'
                  : 'bg-white text-slate-800 border-slate-200 hover:border-slate-300 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between">
                <span
                  className={`text-[11px] font-mono font-semibold ${
                    isSelected ? 'text-amber-400' : 'text-blue-700'
                  }`}
                >
                  {tab.number}
                </span>
                <Icon
                  className={`w-4 h-4 ${
                    isSelected ? 'text-emerald-400' : 'text-slate-500'
                  }`}
                />
              </div>
              <div className="text-sm font-bold mt-1">{tab.title}</div>
              <div
                className={`text-[11px] mt-0.5 ${
                  isSelected ? 'text-slate-300' : 'text-slate-500'
                }`}
              >
                {tab.subtitle}
              </div>
            </button>
          );
        })}
      </div>

      {/* =====================================================================
          SUITE 1: AUTONOMOUS RED-TEAM & CHAOS ENGINEERING LAB
         ===================================================================== */}
      {activeSuite === 'suite-1-redteam-chaos' && (
        <div
          className="grid grid-cols-1 lg:grid-cols-2 gap-6"
          data-testid="suite-1-panel"
        >
          {/* Left: Adversarial Attack Agent (#41) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-red-700 font-semibold">
                  Agent #41 · Red-Team Adversarial Agent (deepseek-r1:32b)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  Offensive OWASP API &amp; Auth Boundary Probe Suite
                </h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="run-redteam-probes-btn"
                  onClick={() => {
                    const fresh = runAdversarialRedTeamSuite(activeProject);
                    setRedTeamReport(fresh);
                    setActionBanner(
                      `Red-Team Adversarial Agent probed ${fresh.probes.length} attack vectors: ${fresh.blockedCount}/${fresh.probes.length} blocked (Posture Score: ${fresh.securityPostureScore}/100).`
                    );
                  }}
                  className="px-3 py-1.5 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Re-Probe Routes
                </button>
                <button
                  type="button"
                  data-testid="commit-redteam-guard-btn"
                  onClick={() => {
                    const updated = applyRedTeamHardeningPatch(
                      activeProject,
                      redTeamReport
                    );
                    onUpdateProject(updated);
                    setActionBanner(
                      `Committed src/lib/security-guard.ts to ${activeProject.name} (Checkpoint v${updated.checkpointVersion}).`
                    );
                  }}
                  className="px-3.5 py-1.5 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 rounded-lg"
                >
                  Commit Security Guard Patch
                </button>
              </div>
            </div>

            <div className="space-y-2.5">
              {redTeamReport.probes.map((probe) => (
                <div
                  key={probe.id}
                  className="border border-slate-200 rounded-lg p-3.5 text-xs space-y-1.5 bg-slate-50/60"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">
                      {probe.title}
                    </span>
                    <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">
                      HTTP {probe.httpResponseCode} · {probe.defenseStatus.toUpperCase()}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500">
                    {probe.owaspCategory} · Target: {probe.targetEndpointOrFile} ({probe.latencyMs}ms)
                  </div>
                  <div className="bg-slate-900 text-amber-300 font-mono text-[11px] px-2.5 py-1.5 rounded overflow-x-auto">
                    Payload: {probe.injectedPayload}
                  </div>
                  <p className="text-slate-600 text-[11px]">
                    <span className="font-semibold text-slate-800">Defense:</span>{' '}
                    {probe.mitigationMechanism}
                  </p>
                </div>
              ))}
            </div>
          </div>

          {/* Right: Chaos & Fault-Injection Simulator (#42) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-amber-700 font-semibold">
                  Agent #42 · Chaos &amp; Fault-Injection Engineer (qwen3-coder-next)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  Runtime Sandbox Chaos &amp; Circuit-Breaker Simulator
                </h2>
              </div>
              <span className="font-mono text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded">
                Resilience Grade: {chaosResult.resilienceGrade}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  {
                    id: 'db-latency-spike-850ms',
                    label: '1. DB Latency Spike (+850ms)',
                  },
                  {
                    id: 'ollama-429-rate-limit-burst',
                    label: '2. HTTP 429 Rate-Limit Storm',
                  },
                  {
                    id: 'webhook-drop-partition',
                    label: '3. Webhook 50% Packet Drop',
                  },
                  {
                    id: 'memory-pressure-gc-stall',
                    label: '4. 88% RSS Memory Burst',
                  },
                ] as const
              ).map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  data-testid={`chaos-scenario-${sc.id}`}
                  onClick={() => {
                    setChaosScenario(sc.id);
                    const res = runChaosFaultSimulation(activeProject, sc.id);
                    setChaosResult(res);
                    setActionBanner(
                      `Chaos Engineer simulated "${res.title}" — Circuit breaker tripped at ${res.circuitBreakerTrippedAtMs}ms with 0% data corruption.`
                    );
                  }}
                  className={`p-2.5 text-left text-xs font-semibold rounded-lg border transition-colors ${
                    chaosScenario === sc.id
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {sc.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-3 bg-slate-900 text-white rounded-lg p-4 text-xs">
              <div>
                <div className="text-slate-400 text-[11px]">Baseline P95</div>
                <div className="text-lg font-bold font-mono text-emerald-400 mt-0.5">
                  {chaosResult.baselineP95LatencyMs}ms
                </div>
              </div>
              <div>
                <div className="text-slate-400 text-[11px]">
                  Breaker Trip Time
                </div>
                <div className="text-lg font-bold font-mono text-amber-400 mt-0.5">
                  {chaosResult.circuitBreakerTrippedAtMs}ms
                </div>
              </div>
              <div>
                <div className="text-slate-400 text-[11px]">
                  Recovered P95 / Availability
                </div>
                <div className="text-lg font-bold font-mono text-blue-400 mt-0.5">
                  {chaosResult.recoveredP95LatencyMs}ms ·{' '}
                  {chaosResult.availabilityDuringFaultPercent}%
                </div>
              </div>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-lg p-3.5 text-xs text-amber-950">
              <div className="font-bold">Automatic Failover &amp; Self-Recovery Action:</div>
              <p className="mt-1 text-amber-900">
                {chaosResult.automaticFailoverAction}
              </p>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-700">
                5-Phase Circuit-Breaker Timeline
              </div>
              {chaosResult.timelineEvents.map((ev) => (
                <div
                  key={`${ev.offsetMs}-${ev.phase}`}
                  className="flex items-start gap-3 text-xs border-l-2 border-slate-300 pl-3 py-1"
                >
                  <span className="font-mono text-[11px] text-slate-500 w-16 shrink-0">
                    +{ev.offsetMs}ms
                  </span>
                  <span className="font-mono text-[11px] font-semibold text-blue-700 w-24 shrink-0">
                    [{ev.phase}]
                  </span>
                  <span className="text-slate-700">{ev.detail}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          SUITE 2: MULTI-MODEL CONSENSUS & SPECULATIVE DECODING ARENA
         ===================================================================== */}
      {activeSuite === 'suite-2-consensus-frontier' && (
        <div
          className="grid grid-cols-1 lg:grid-cols-2 gap-6"
          data-testid="suite-2-panel"
        >
          {/* Left: 3-Model Code Review Quorum (#43) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-blue-700 font-semibold">
                  Agent #43 · Multi-Model Consensus Judge (qwen3-coder-next)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  3-Model Speculative Code Review Quorum &amp; AST Merge
                </h2>
              </div>
              <button
                type="button"
                data-testid="apply-consensus-patch-btn"
                onClick={() => {
                  const updated = applyConsensusMergedPatch(
                    activeProject,
                    quorumResult
                  );
                  onUpdateProject(updated);
                  setActionBanner(
                    `Merged 3-Model Consensus AST patch into ${quorumResult.targetFilePath} (Checkpoint v${updated.checkpointVersion}).`
                  );
                }}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg whitespace-nowrap"
              >
                Merge Winning AST Diff
              </button>
            </div>

            <div className="flex items-center gap-3">
              <label className="text-xs font-semibold text-slate-700 shrink-0">
                Target Repository File:
              </label>
              <select
                value={consensusFilePath}
                onChange={(e) => {
                  setConsensusFilePath(e.target.value);
                  setQuorumResult(
                    runMultiModelConsensusQuorum(activeProject, e.target.value)
                  );
                }}
                className="flex-1 text-xs font-mono border border-slate-300 rounded-lg px-3 py-2 bg-white text-slate-900"
              >
                {activeProject.files.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path} (Owner: {f.ownerAgentId})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-3">
              {quorumResult.candidates.map((cand) => (
                <div
                  key={cand.modelId}
                  className={`border rounded-lg p-3.5 text-xs space-y-2 ${
                    cand.isQuorumWinner
                      ? 'border-emerald-500 bg-emerald-50/40'
                      : 'border-slate-200 bg-slate-50/50'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="font-mono font-bold text-slate-900">
                        {cand.modelId}
                      </span>{' '}
                      <span className="text-slate-500">· {cand.agentRole}</span>
                    </div>
                    <span className="font-mono font-bold text-emerald-700">
                      Score: {cand.compositeScore}/100 ({cand.latencyMs}ms)
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[11px] font-mono text-slate-600">
                    <div>AST Safety: {cand.astSafetyScore}%</div>
                    <div>Security: {cand.securityInvariantScore}%</div>
                    <div>Type Strictness: {cand.typeStrictnessScore}%</div>
                  </div>
                  <p className="text-slate-700 text-[11px]">
                    {cand.keyImprovementSummary}
                  </p>
                  <pre className="bg-slate-900 text-slate-100 font-mono text-[11px] p-2.5 rounded overflow-x-auto">
                    {cand.proposedCodeSnippet}
                  </pre>
                </div>
              ))}
            </div>

            <div className="bg-slate-900 text-slate-200 rounded-lg p-3.5 text-xs space-y-1">
              <div className="font-mono text-emerald-400 font-semibold">
                Judge Arbitration ({quorumResult.judgeModelId}):
              </div>
              <p className="text-slate-300">
                {quorumResult.judgeSynthesisReasoning}
              </p>
            </div>
          </div>

          {/* Right: Live Cost/Latency Frontier Optimizer (#44) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-purple-700 font-semibold">
                  Agent #44 · Cost/Latency Frontier Optimizer (glm-5.3-flash)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  50-Agent Pareto Frontier Router (Flash vs Deep Reasoning)
                </h2>
              </div>
              <button
                type="button"
                data-testid="apply-frontier-routing-btn"
                onClick={() => {
                  const map = {} as Record<AgentId, string>;
                  for (const item of frontierPlan.allocations) {
                    map[item.agentId] = item.recommendedModel;
                  }
                  onApplyFrontierRoutingToAgents(map);
                  setActionBanner(
                    `Applied Pareto Frontier routing across all ${frontierPlan.allocations.length} agents (Projected SLA: ${frontierPlan.projectedCriticalPathSeconds}s · Quality: ${frontierPlan.projectedQualityScore}/100).`
                  );
                }}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg whitespace-nowrap"
              >
                Apply Routing to All {agents.length} Agents
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs">
              <div>
                <div className="flex justify-between font-semibold text-slate-700 mb-1">
                  <span>Target Build SLA Ceiling:</span>
                  <span className="font-mono text-blue-700">
                    {slaTargetSeconds}s
                  </span>
                </div>
                <input
                  type="range"
                  min={75}
                  max={210}
                  step={15}
                  value={slaTargetSeconds}
                  onChange={(e) => setSlaTargetSeconds(Number(e.target.value))}
                  className="w-full"
                />
                <div className="text-[11px] text-slate-500 mt-1">
                  ≤110s shifts non-critical waves to sub-second Flash Speculative models
                </div>
              </div>

              <div>
                <div className="flex justify-between font-semibold text-slate-700 mb-1">
                  <span>Token Budget per Full Build:</span>
                  <span className="font-mono text-blue-700">
                    {tokenBudgetK}K tokens
                  </span>
                </div>
                <input
                  type="range"
                  min={60}
                  max={160}
                  step={10}
                  value={tokenBudgetK}
                  onChange={(e) => setTokenBudgetK(Number(e.target.value))}
                  className="w-full"
                />
                <div className="text-[11px] text-slate-500 mt-1">
                  ≥120K upgrades architecture &amp; security waves to kimi-k2.7-code
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 text-xs">
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Projected Critical Path</div>
                <div className="text-lg font-bold font-mono text-emerald-700 mt-0.5">
                  {frontierPlan.projectedCriticalPathSeconds}s
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Flash / Reasoning Split</div>
                <div className="text-lg font-bold font-mono text-slate-900 mt-0.5">
                  {frontierPlan.flashTierCount}F / {frontierPlan.deepReasoningTierCount}R
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Projected Quality</div>
                <div className="text-lg font-bold font-mono text-blue-700 mt-0.5">
                  {frontierPlan.projectedQualityScore}/100
                </div>
              </div>
            </div>

            <div className="max-h-72 overflow-y-auto border border-slate-200 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                  <tr>
                    <th className="py-2 px-3">Agent</th>
                    <th className="py-2 px-3">Frontier Tier</th>
                    <th className="py-2 px-3">Recommended Model</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {frontierPlan.allocations.slice(0, 18).map((row) => (
                    <tr key={row.agentId}>
                      <td className="py-2 px-3 font-medium text-slate-900">
                        {row.agentName}
                      </td>
                      <td className="py-2 px-3 text-slate-600">{row.tier}</td>
                      <td className="py-2 px-3 font-mono text-blue-700">
                        {row.recommendedModel}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          SUITE 3: VISUAL ARCHITECTURE & REVERSE-ENGINEERING STUDIO
         ===================================================================== */}
      {activeSuite === 'suite-3-er-reverse-eng' && (
        <div
          className="grid grid-cols-1 lg:grid-cols-2 gap-6"
          data-testid="suite-3-panel"
        >
          {/* Left: Live ER Diagram & Schema Workbench (#45) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="border-b border-slate-200 pb-4">
              <div className="text-xs font-mono text-emerald-700 font-semibold">
                Agent #45 · ER Schema &amp; Migration Architect (kimi-k2.7-code)
              </div>
              <h2 className="text-base font-bold text-slate-900 mt-0.5">
                Interactive Entity-Relationship Graph &amp; Drizzle Migration Workbench
              </h2>
            </div>

            {/* Interactive Add Table / Column Form */}
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3 text-xs">
              <div className="font-semibold text-slate-800">
                Add Table or Column to Visual ER Graph (Auto-Syncs src/db/schema.ts &amp; SQL Migration)
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <input
                  type="text"
                  value={newErTable}
                  onChange={(e) => setNewErTable(e.target.value)}
                  placeholder="Table name"
                  aria-label="ER Table Name"
                  className="border border-slate-300 rounded px-2.5 py-1.5 font-mono bg-white text-slate-900"
                />
                <input
                  type="text"
                  value={newErColumn}
                  onChange={(e) => setNewErColumn(e.target.value)}
                  placeholder="Column name"
                  aria-label="ER Column Name"
                  className="border border-slate-300 rounded px-2.5 py-1.5 font-mono bg-white text-slate-900"
                />
                <select
                  value={newErType}
                  onChange={(e) => setNewErType(e.target.value)}
                  aria-label="ER SQL Type"
                  className="border border-slate-300 rounded px-2 py-1.5 font-mono bg-white text-slate-900"
                >
                  <option value="VARCHAR(128)">VARCHAR(128)</option>
                  <option value="TEXT">TEXT</option>
                  <option value="INTEGER">INTEGER</option>
                  <option value="BOOLEAN">BOOLEAN</option>
                  <option value="JSONB">JSONB</option>
                  <option value="TIMESTAMPTZ">TIMESTAMPTZ</option>
                </select>
                <button
                  type="button"
                  data-testid="add-er-column-btn"
                  onClick={() => {
                    const { updatedProject, updatedGraph } =
                      addTableOrColumnToErSchema(activeProject, erGraph, {
                        tableName: newErTable,
                        columnName: newErColumn,
                        sqlType: newErType,
                        referencesTable: newErRefTable || undefined,
                      });
                    setErGraph(updatedGraph);
                    onUpdateProject(updatedProject);
                    setActionBanner(
                      `Added ${newErTable}.${newErColumn} (${newErType}) to Visual ER Graph and synced src/db/schema.ts + src/db/migrations/0002_er_workbench.sql.`
                    );
                  }}
                  className="px-3 py-1.5 font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                >
                  + Add &amp; Sync DDL
                </button>
              </div>
            </div>

            {/* Visual ER Nodes Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {erGraph.tables.map((tbl) => (
                <div
                  key={tbl.tableName}
                  className="border border-slate-300 rounded-lg overflow-hidden bg-white shadow-xs"
                >
                  <div className="bg-slate-900 text-white px-3 py-2 flex items-center justify-between text-xs">
                    <span className="font-mono font-bold">{tbl.tableName}</span>
                    <span className="text-[10px] font-mono text-emerald-400">
                      {tbl.ownerAgentId}
                    </span>
                  </div>
                  <div className="divide-y divide-slate-100 text-xs font-mono">
                    {tbl.columns.map((col) => (
                      <div
                        key={col.name}
                        className="px-3 py-1.5 flex items-center justify-between"
                      >
                        <span className="text-slate-800">
                          {col.name}{' '}
                          {col.isPrimaryKey && (
                            <span className="text-[10px] text-amber-700 font-bold">
                              [PK]
                            </span>
                          )}
                          {col.isForeignKey && (
                            <span className="text-[10px] text-blue-700 font-bold">
                              [FK→{col.referencesTable}]
                            </span>
                          )}
                        </span>
                        <span className="text-slate-500 text-[11px]">
                          {col.sqlType}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            <pre className="bg-slate-900 text-emerald-300 font-mono text-[11px] p-3.5 rounded-lg overflow-x-auto max-h-48">
              {erGraph.generatedSqlMigration}
            </pre>
          </div>

          {/* Right: GitHub Repo / OpenAPI Reverse-Engineering Engine (#46) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-blue-700 font-semibold">
                  Agent #46 · Legacy &amp; OpenAPI Reverse Engineer (qwen3-coder-next)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  GitHub Repository &amp; OpenAPI 3.1 Ingestion Workbench
                </h2>
              </div>
              <button
                type="button"
                data-testid="adopt-reverse-engineered-project-btn"
                onClick={() => {
                  onAdoptProject(reverseReport.synthesizedProject, 'workspace');
                }}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg whitespace-nowrap"
              >
                Adopt Modernized Build →
              </button>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() => setIngestSourceType('openapi-3.1')}
                className={`px-3 py-1.5 rounded-lg font-semibold ${
                  ingestSourceType === 'openapi-3.1'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700'
                }`}
              >
                OpenAPI 3.1 Spec
              </button>
              <button
                type="button"
                onClick={() => setIngestSourceType('github-repo-tree')}
                className={`px-3 py-1.5 rounded-lg font-semibold ${
                  ingestSourceType === 'github-repo-tree'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700'
                }`}
              >
                Legacy GitHub File Tree
              </button>
              <button
                type="button"
                data-testid="run-reverse-engineer-btn"
                onClick={() => {
                  const rep = ingestExternalRepoOrOpenApiSpec(
                    ingestSpecInput,
                    ingestSourceType,
                    agents
                  );
                  setReverseReport(rep);
                  setActionBanner(
                    `Reverse-Engineered ${rep.discoveredEndpointsCount} modules with single-owner agent locks (Modernization Readiness: ${rep.modernizationReadinessScore}/100).`
                  );
                }}
                className="ml-auto px-3.5 py-1.5 font-semibold text-emerald-900 bg-emerald-100 hover:bg-emerald-200 rounded-lg"
              >
                Analyze &amp; Map Ownership
              </button>
            </div>

            <textarea
              rows={3}
              value={ingestSpecInput}
              onChange={(e) => setIngestSpecInput(e.target.value)}
              aria-label="External Specification Input"
              className="w-full font-mono text-xs border border-slate-300 rounded-lg p-3 bg-slate-50 text-slate-900"
            />

            <div className="space-y-2">
              {reverseReport.mappedModules.map((mod) => (
                <div
                  key={mod.sourcePathOrEndpoint}
                  className="border border-slate-200 rounded-lg p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-bold text-slate-900">
                      {mod.sourcePathOrEndpoint}
                    </span>
                    <span className="font-mono text-[11px] text-blue-700 bg-blue-50 px-2 py-0.5 rounded">
                      Owner: {mod.assignedOwnerAgentId}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-emerald-700">
                    → {mod.targetModernPath}
                  </div>
                  <p className="text-slate-600 text-[11px]">
                    {mod.refactoringAction}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          SUITE 4: TIME-TRAVEL DEBUGGER & SIDE-BY-SIDE CHECKPOINT DIFF
         ===================================================================== */}
      {activeSuite === 'suite-4-timetravel-diff' && (
        <div
          className="grid grid-cols-1 lg:grid-cols-2 gap-6"
          data-testid="suite-4-panel"
        >
          {/* Left: Step-by-Step Wave Replay & Forking (#47) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="border-b border-slate-200 pb-4">
              <div className="text-xs font-mono text-blue-700 font-semibold">
                Agent #47 · Time-Travel Replay &amp; Forensics Agent (deepseek-v4.1-flash)
              </div>
              <h2 className="text-base font-bold text-slate-900 mt-0.5">
                Step-by-Step DAG Wave Scrubber &amp; Branch Forking Engine
              </h2>
            </div>

            {/* 5-Wave Scrubber Buttons */}
            <div className="grid grid-cols-5 gap-2">
              {waveSnapshots.map((snap) => (
                <button
                  key={snap.waveNumber}
                  type="button"
                  data-testid={`timetravel-wave-btn-${snap.waveNumber}`}
                  onClick={() => setSelectedWaveNumber(snap.waveNumber)}
                  className={`p-2.5 rounded-lg border text-center transition-colors ${
                    selectedWaveNumber === snap.waveNumber
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  <div className="text-xs font-bold font-mono">
                    Wave {snap.waveNumber}
                  </div>
                  <div className="text-[10px] opacity-80 mt-0.5">
                    {snap.filesAvailableAtWave.length} files
                  </div>
                </button>
              ))}
            </div>

            {selectedWaveSnapshot && (
              <div className="space-y-3 text-xs">
                <div className="bg-slate-900 text-slate-100 rounded-lg p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-emerald-400">
                      {selectedWaveSnapshot.waveTitle}
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      Cumulative: {selectedWaveSnapshot.cumulativeDurationMs}ms ·{' '}
                      {selectedWaveSnapshot.gatesPassedAtWave}/11 Gates
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-blue-300">
                    Prompt Sent: {selectedWaveSnapshot.promptSentToWave}
                  </div>
                  <div className="text-[11px] font-mono text-slate-300 border-t border-slate-800 pt-2">
                    Ollama Trace: {selectedWaveSnapshot.ollamaResponseTrace}
                  </div>
                </div>

                {/* Fork Branch at Selected Wave */}
                <div className="bg-blue-50/60 border border-blue-200 rounded-lg p-4 space-y-2.5">
                  <div className="font-bold text-slate-900">
                    Fork Build Branch from Wave {selectedWaveSnapshot.waveNumber}
                  </div>
                  <input
                    type="text"
                    value={forkDirective}
                    onChange={(e) => setForkDirective(e.target.value)}
                    aria-label="Time-Travel Fork Directive"
                    className="w-full text-xs font-mono border border-slate-300 rounded-lg px-3 py-2 bg-white text-slate-900"
                  />
                  <button
                    type="button"
                    data-testid="fork-wave-checkpoint-btn"
                    onClick={() => {
                      const forked = forkProjectFromWaveSnapshot(
                        activeProject,
                        selectedWaveSnapshot.waveNumber,
                        forkDirective,
                        agents
                      );
                      onUpdateProject(forked);
                      setDiffRightVersion(forked.checkpointVersion);
                      setActionBanner(
                        `Forked Checkpoint v${forked.checkpointVersion} from Wave ${selectedWaveSnapshot.waveNumber} and re-synthesized downstream waves.`
                      );
                    }}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg"
                  >
                    <GitBranch className="w-3.5 h-3.5" />
                    Fork New Checkpoint v{activeProject.checkpointVersion + 1} from Wave{' '}
                    {selectedWaveSnapshot.waveNumber}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Right: Visual Side-by-Side Checkpoint Diffing (#48) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-emerald-700 font-semibold">
                  Agent #48 · Side-by-Side Checkpoint Diff Auditor (glm-5.3-flash)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  Checkpoint v{checkpointComparison.leftCheckpointVersion} vs Checkpoint v
                  {checkpointComparison.rightCheckpointVersion} Side-by-Side Matrix
                </h2>
              </div>
              <span className="font-mono text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded">
                +{checkpointComparison.totalAddedLines} / -
                {checkpointComparison.totalRemovedLines} lines
              </span>
            </div>

            <div className="grid grid-cols-3 gap-3 text-xs">
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Files Compared</div>
                <div className="text-lg font-bold font-mono text-slate-900 mt-0.5">
                  {checkpointComparison.totalFilesCompared} files
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Verification Gates</div>
                <div className="text-lg font-bold font-mono text-emerald-700 mt-0.5">
                  {checkpointComparison.leftGatesPassed}/11 →{' '}
                  {checkpointComparison.rightGatesPassed}/11
                </div>
              </div>
              <div className="border border-slate-200 rounded-lg p-3">
                <div className="text-slate-500">Rollback Safety</div>
                <div className="text-lg font-bold font-mono text-blue-700 mt-0.5">
                  100% Verified
                </div>
              </div>
            </div>

            <div className="max-h-80 overflow-y-auto border border-slate-200 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 sticky top-0">
                  <tr>
                    <th className="py-2 px-3">Artifact Path</th>
                    <th className="py-2 px-3">Owner Lock</th>
                    <th className="py-2 px-3 text-right">
                      v{checkpointComparison.leftCheckpointVersion} → v
                      {checkpointComparison.rightCheckpointVersion}
                    </th>
                    <th className="py-2 px-3 text-right">Line Delta</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {checkpointComparison.fileDiffRows.map((row) => (
                    <tr key={row.path}>
                      <td className="py-2 px-3 text-slate-900">{row.path}</td>
                      <td className="py-2 px-3 text-slate-500">
                        {row.ownerAgentId}
                      </td>
                      <td className="py-2 px-3 text-right text-slate-600">
                        {row.leftVersionLines}L → {row.rightVersionLines}L
                      </td>
                      <td className="py-2 px-3 text-right">
                        <span className="text-emerald-700">
                          +{row.addedLines}
                        </span>{' '}
                        /{' '}
                        <span className="text-red-600">
                          -{row.removedLines}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          SUITE 5: SERVER4AGENT MCP SELF-HEALING & A/B CONVERSION OPTIMIZER
         ===================================================================== */}
      {activeSuite === 'suite-5-selfheal-ab' && (
        <div
          className="grid grid-cols-1 lg:grid-cols-2 gap-6"
          data-testid="suite-5-panel"
        >
          {/* Left: Server4Agent MCP Live Telemetry & Self-Healing Loop (#49) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-emerald-700 font-semibold">
                  Agent #49 · Server4Agent MCP Self-Healing Agent (kimi-k2.7-code)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  Post-Deploy Runtime Exception Interceptor &amp; Canary Hotfix Loop
                </h2>
              </div>
              <button
                type="button"
                data-testid="trigger-self-heal-btn"
                onClick={() => {
                  const { updatedProject, report } =
                    simulateServer4AgentTelemetryAndSelfHeal(
                      activeProject,
                      selectedIncident
                    );
                  setSelfHealReport(report);
                  onUpdateProject(updatedProject);
                  setActionBanner(
                    `Server4Agent MCP Self-Healing Agent patched "${report.localizedFile}" on branch ${report.hotfixBranchName} and completed 100% canary rollout in ${report.mttrSeconds}s.`
                  );
                }}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg whitespace-nowrap"
              >
                Simulate Incident &amp; Auto-Heal
              </button>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-700">
                Select Server4Agent MCP Production Telemetry Anomaly:
              </div>
              {(
                [
                  {
                    id: 'http-500-null-payload-deref',
                    label:
                      '1. HTTP 500 TypeError: Null JSON Body Dereference in POST /api/items',
                  },
                  {
                    id: 'p99-db-pool-leak-regression',
                    label:
                      '2. P99 Latency Spike (1,420ms): Unreleased PostgreSQL Client on Early Return',
                  },
                  {
                    id: 'webhook-signature-clock-skew',
                    label:
                      '3. HTTP 401 Webhook Rejection Spike: 35s NTP Clock Skew Tolerance Breach',
                  },
                ] as const
              ).map((inc) => (
                <button
                  key={inc.id}
                  type="button"
                  onClick={() => setSelectedIncident(inc.id)}
                  className={`w-full text-left p-2.5 rounded-lg border text-xs font-medium transition-colors ${
                    selectedIncident === inc.id
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-800 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {inc.label}
                </button>
              ))}
            </div>

            {selfHealReport ? (
              <div
                data-testid="self-heal-report-card"
                className="bg-slate-900 text-slate-100 rounded-lg p-4 space-y-3 text-xs"
              >
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <span className="font-mono text-emerald-400 font-bold">
                    Hotfix Branch: {selfHealReport.hotfixBranchName}
                  </span>
                  <span className="font-mono text-amber-300">
                    MTTR: {selfHealReport.mttrSeconds}s ·{' '}
                    {selfHealReport.gatesVerifiedAfterPatch}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-red-300">
                  Trace: {selfHealReport.httpErrorTrace}
                </div>
                <pre className="bg-slate-950 text-emerald-300 font-mono text-[11px] p-2.5 rounded overflow-x-auto">
                  {selfHealReport.generatedPatchCode}
                </pre>
                <div className="grid grid-cols-3 gap-2 pt-1">
                  {selfHealReport.canaryStages.map((st) => (
                    <div
                      key={st.stageLabel}
                      className="bg-slate-800 border border-slate-700 rounded p-2 text-[11px]"
                    >
                      <div className="font-semibold text-white">
                        {st.trafficPercent}% Traffic
                      </div>
                      <div className="font-mono text-emerald-400">
                        Err: {st.errorRatePercent}% · P95: {st.p95LatencyMs}ms
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 text-xs text-slate-600">
                Click <strong>Simulate Incident &amp; Auto-Heal</strong> above to stream a
                synthetic runtime exception from <code>https://mcp.server4agent.com</code>,
                generate a verified hotfix patch, and execute a 3-stage canary rollout.
              </div>
            )}
          </div>

          {/* Right: Autonomous A/B Experiment & Conversion Optimizer (#50) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-blue-700 font-semibold">
                  Agent #50 · Autonomous A/B Conversion Optimizer (gemma4:31b)
                </div>
                <h2 className="text-base font-bold text-slate-900 mt-0.5">
                  Cohort Conversion Simulator &amp; 1-Click Variant Auto-Promotion
                </h2>
              </div>
              <button
                type="button"
                data-testid="promote-ab-variant-btn"
                onClick={() => {
                  const { updatedProject, updatedExperiment } =
                    promoteWinningAbVariant(activeProject, abExperiment);
                  setAbExperiment(updatedExperiment);
                  onUpdateProject(updatedProject);
                  setActionBanner(
                    `Auto-promoted winning Variant ${updatedExperiment.winningVariantId} (+${updatedExperiment.relativeConversionLiftPercent}% lift at ${updatedExperiment.statisticalConfidencePercent}% confidence) into src/app/page.tsx.`
                  );
                }}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg whitespace-nowrap"
              >
                {abExperiment.promotedToCodebase
                  ? 'Variant B Promoted ✓'
                  : 'Auto-Promote Winning Variant B'}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              {[abExperiment.variantA, abExperiment.variantB].map((v) => {
                const isWinner = v.variantId === abExperiment.winningVariantId;
                return (
                  <div
                    key={v.variantId}
                    className={`border rounded-lg p-4 space-y-2 ${
                      isWinner
                        ? 'border-emerald-500 bg-emerald-50/40'
                        : 'border-slate-200 bg-slate-50/60'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-900">
                        Variant {v.variantId}
                      </span>
                      {isWinner && (
                        <span className="font-mono text-[10px] font-bold bg-emerald-700 text-white px-2 py-0.5 rounded">
                          WINNER (+{abExperiment.relativeConversionLiftPercent}%)
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-600">
                      {v.layoutArchitecture}
                    </div>
                    <div className="pt-2 border-t border-slate-200/80 grid grid-cols-2 gap-2 font-mono">
                      <div>
                        <div className="text-[10px] text-slate-500">
                          Conversion Rate
                        </div>
                        <div className="text-base font-bold text-slate-900">
                          {v.conversionRatePercent}%
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-slate-500">
                          Bounce / P95
                        </div>
                        <div className="text-sm font-semibold text-slate-700">
                          {v.bounceRatePercent}% · {v.p95InteractionLatencyMs}ms
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="bg-slate-900 text-slate-100 rounded-lg p-4 text-xs space-y-2">
              <div className="flex items-center justify-between font-mono">
                <span className="text-emerald-400 font-bold">
                  Statistical Confidence: {abExperiment.statisticalConfidencePercent}% (p ={' '}
                  {abExperiment.pValue})
                </span>
                <span className="text-slate-400">10,000 Simulated Cohort Visitors</span>
              </div>
              <pre className="bg-slate-950 text-blue-300 font-mono text-[11px] p-2.5 rounded overflow-x-auto">
                {abExperiment.promotionPatchSnippet}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
