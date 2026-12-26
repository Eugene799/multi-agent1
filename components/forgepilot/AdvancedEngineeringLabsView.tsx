'use client';

import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  FlaskConical,
  GitBranch,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import type {
  AgentDefinition,
  AgentId,
  BuildProject,
  NavigationTabId,
} from '@/lib/forgepilot/types';
import {
  addTableOrColumnToErSchema,
  calculatePlatformAgentCensus,
  parseErSchemaFromProject,
} from '@/lib/forgepilot/advanced-labs';
import {
  buildFrontierPlan,
  parseExternalIngest,
  scanProjectResilience,
  scanProjectSecurity,
  type AbVariantDto,
  type ConsensusDto,
  type ParsedIngestResult,
  type SelfHealResultDto,
} from '@/lib/forgepilot/labs-real';
import { applyControlledFilePatch, runVerificationPipeline } from '@/lib/forgepilot/engine';

interface AdvancedEngineeringLabsViewProps {
  activeProject: BuildProject;
  agents: AgentDefinition[];
  onUpdateProject: (updated: BuildProject) => void;
  onAdoptProject: (newProject: BuildProject, navigateTo?: NavigationTabId) => void;
  onApplyFrontierRoutingToAgents: (modelMap: Record<AgentId, string>) => void;
  onNavigate: (tab: NavigationTabId) => void;
}

async function postLab<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch('/api/labs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as
    | T
    | { error?: { message?: string } }
    | null;
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data && data.error?.message
        ? data.error.message
        : `The labs service responded with HTTP ${res.status}.`;
    throw new Error(message);
  }
  return data as T;
}

function applyFileContent(
  project: BuildProject,
  path: string,
  content: string,
  summary: string
): BuildProject | null {
  const file = project.files.find((f) => f.path === path);
  if (!file) return null;
  const checks = runVerificationPipeline(
    project.files.map((f) => (f.path === path ? { ...f, content } : f)),
    false
  );
  const failed = checks.filter((c) => c.status === 'failed');
  if (failed.length > 0) return null;
  const patched = applyControlledFilePatch(
    project.files,
    path,
    'review-repair-agent',
    content,
    summary
  );
  return {
    ...project,
    files: patched.updatedFiles,
    checks,
    checkpointVersion: project.checkpointVersion + 1,
    updatedAt: new Date().toISOString(),
  };
}

export function AdvancedEngineeringLabsView({
  activeProject,
  agents,
  onUpdateProject,
  onApplyFrontierRoutingToAgents,
}: AdvancedEngineeringLabsViewProps) {
  const [banner, setBanner] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const census = useMemo(() => calculatePlatformAgentCensus(agents), [agents]);
  const security = useMemo(() => scanProjectSecurity(activeProject), [activeProject]);
  const resilience = useMemo(() => scanProjectResilience(activeProject), [activeProject]);
  const [latencyTarget, setLatencyTarget] = useState(120);
  const frontier = useMemo(
    () => buildFrontierPlan(agents, latencyTarget),
    [agents, latencyTarget]
  );

  const [erGraph, setErGraph] = useState(() => parseErSchemaFromProject(activeProject));
  const [newTable, setNewTable] = useState('webhook_deliveries');
  const [newColumn, setNewColumn] = useState('payload_signature');
  const [newType, setNewType] = useState('VARCHAR(128)');

  const [ingestInput, setIngestInput] = useState(
    'openapi: 3.1.0\npaths:\n  /v1/orders/checkout:\n    post:\n      summary: Process order checkout\n'
  );
  const [ingestUrl, setIngestUrl] = useState('');
  const [ingestType, setIngestType] = useState<'openapi-3.1' | 'github-repo-tree'>('openapi-3.1');
  const [ingestResult, setIngestResult] = useState<ParsedIngestResult | null>(null);

  const [consensusPath, setConsensusPath] = useState(
    activeProject.files[0]?.path || 'package.json'
  );
  const [consensusInstruction, setConsensusInstruction] = useState(
    'Improve this file for correctness, security, and maintainability.'
  );
  const [consensusResult, setConsensusResult] = useState<ConsensusDto | null>(null);

  const [healPath, setHealPath] = useState(activeProject.files[0]?.path || 'package.json');
  const [incident, setIncident] = useState(
    'Harden request body handling and error responses against malformed input.'
  );
  const [healResult, setHealResult] = useState<SelfHealResultDto | null>(null);

  const [abPath, setAbPath] = useState(
    activeProject.files.find((f) => f.path === 'src/app/page.tsx')?.path ||
      activeProject.files[0]?.path ||
      'package.json'
  );
  const [abHypothesis, setAbHypothesis] = useState(
    'A clearer primary call-to-action increases completed task conversion.'
  );
  const [abVariants, setAbVariants] = useState<AbVariantDto[] | null>(null);
  const [abNote, setAbNote] = useState<string | null>(null);

  const fileContent = (path: string) =>
    activeProject.files.find((f) => f.path === path)?.content || '';

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setBanner(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The request failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleConsensus = () =>
    runAction('consensus', async () => {
      const result = await postLab<ConsensusDto>({
        action: 'consensus',
        path: consensusPath,
        content: fileContent(consensusPath),
        instruction: consensusInstruction,
      });
      setConsensusResult(result);
      setBanner(
        `Live consensus completed: ${result.winnerModel} won by judge ${result.judgeModel}. Syntax check: ${result.syntaxMessage}`
      );
    });

  const handleApplyConsensus = () => {
    if (!consensusResult?.syntaxPassed) return;
    const updated = applyFileContent(
      activeProject,
      consensusResult.targetPath,
      consensusResult.winnerContent,
      `Applied live consensus winner ${consensusResult.winnerModel}.`
    );
    if (!updated) {
      setError('Could not apply the consensus patch: verification failed.');
      return;
    }
    onUpdateProject(updated);
    setBanner(`Applied ${consensusResult.winnerModel}'s verified content to ${consensusResult.targetPath}.`);
  };

  const handleSelfHeal = () =>
    runAction('selfheal', async () => {
      const result = await postLab<SelfHealResultDto>({
        action: 'selfheal',
        path: healPath,
        content: fileContent(healPath),
        incident,
      });
      setHealResult(result);
      setBanner(
        `Self-heal proposal received (${result.model}, ${result.latencyMs}ms). Syntax check: ${result.syntaxMessage}`
      );
    });

  const handleApplyHeal = () => {
    if (!healResult?.syntaxPassed) return;
    const updated = applyFileContent(
      activeProject,
      healResult.targetPath,
      healResult.proposedContent,
      'Applied live model self-heal patch.'
    );
    if (!updated) {
      setError('Could not apply the self-heal patch: verification failed.');
      return;
    }
    onUpdateProject(updated);
    setBanner(`Applied the verified self-heal change to ${healResult.targetPath}.`);
  };

  const handleAb = () =>
    runAction('ab', async () => {
      const res = await postLab<{
        variants: AbVariantDto[];
        status: string;
        note: string;
      }>({
        action: 'ab',
        path: abPath,
        content: fileContent(abPath),
        hypothesis: abHypothesis,
      });
      setAbVariants(res.variants);
      setAbNote(res.note);
      setBanner('Generated real Variant B source. No traffic has been measured yet.');
    });

  const handleApplyVariantB = () => {
    const variantB = abVariants?.[1];
    if (!variantB?.syntaxPassed) return;
    const updated = applyFileContent(
      activeProject,
      abPath,
      variantB.content,
      'Applied generated A/B challenger Variant B.'
    );
    if (!updated) {
      setError('Could not apply Variant B: verification failed.');
      return;
    }
    onUpdateProject(updated);
    setBanner(`Applied generated Variant B to ${abPath}. Conversion is not measured; traffic data is still required.`);
  };

  const handleFetchIngest = () =>
    runAction('ingest', async () => {
      const fetched = await postLab<{ text: string }>({
        action: 'ingest',
        url: ingestUrl,
      });
      setIngestInput(fetched.text);
      setIngestResult(parseExternalIngest(fetched.text, ingestType));
      setBanner(`Fetched ${fetched.text.length} characters from the source and parsed it locally.`);
    });

  return (
    <div className="space-y-8" data-testid="advanced-engineering-labs-view">
      <div className="bg-ink text-white border border-slate-800 rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2 text-xs font-mono text-emerald-400">
          <Sparkles className="w-4 h-4" /> Advanced Engineering Labs · live tools, no simulated scores
        </div>
        <h1 className="text-xl font-bold">Real security, resilience, consensus, schema and model tools</h1>
        <p className="text-sm text-slate-300 max-w-3xl">
          Every result on this page comes from scanning your actual project files, parsing input you
          provide, or calling Ollama Cloud with your file as context. Metrics that require live
          production traffic say so instead of inventing numbers.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs" data-testid="platform-agent-census-grid">
          <div className="bg-ink-2 border border-slate-700 rounded-lg p-3">
            <div className="text-slate-400">Named agents</div>
            <div className="text-lg font-bold text-white">{census.namedPersistentRosterTotal}</div>
          </div>
          <div className="bg-ink-2 border border-slate-700 rounded-lg p-3">
            <div className="text-slate-400">Auto router</div>
            <div className="text-lg font-bold text-white">{census.metaRouterCount}</div>
          </div>
          <div className="bg-ink-2 border border-slate-700 rounded-lg p-3">
            <div className="text-slate-400">Swarm capacity</div>
            <div className="text-lg font-bold text-white">{census.ephemeralSwarmCapacity}</div>
          </div>
          <div className="bg-ink-2 border border-slate-700 rounded-lg p-3">
            <div className="text-slate-400">Total roster</div>
            <div className="text-lg font-bold text-white">{census.grandTotalPlatformAgents}</div>
          </div>
        </div>
      </div>

      {banner && (
        <div className="border border-emerald-300 bg-emerald-50 text-emerald-900 rounded-lg px-4 py-3 text-sm">
          {banner}
        </div>
      )}
      {error && (
        <div className="border border-red-300 bg-red-50 text-red-900 rounded-lg px-4 py-3 text-sm">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="surface p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-text flex items-center gap-2">
              <ShieldAlert className="w-4 h-4" /> Static security scan
            </h2>
            <span
              className={`text-xs font-mono px-2 py-1 rounded ${
                security.vulnerableCount > 0
                  ? 'bg-red-100 text-red-800'
                  : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              {security.securityPostureScore}/100 · {security.blockedCount}/{security.probes.length} clean
            </span>
          </div>
          <p className="text-xs text-muted">
            Scans {security.filesScanned} file(s) for concrete patterns (SQL interpolation, unsafe HTML
            sinks, eval, hardcoded secrets, exposed public secrets, unguarded request JSON).
          </p>
          <div className="space-y-2">
            {security.probes.map((probe) => (
              <div key={probe.id} className="border border-line rounded-lg p-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-text flex items-center gap-1.5">
                    {probe.status === 'blocked' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-red-600" />
                    )}
                    {probe.title}
                  </span>
                  <span className="font-mono text-[10px] text-muted">{probe.owaspCategory}</span>
                </div>
                <div className="text-muted">{probe.detail}</div>
                <div className="font-mono text-[11px] text-text">
                  {probe.target}: {probe.evidence}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="surface p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-text flex items-center gap-2">
              <Activity className="w-4 h-4" /> Static resilience audit
            </h2>
            <span className="text-xs font-mono px-2 py-1 rounded bg-surface-2 border border-line">
              Grade {resilience.grade} · {resilience.passedCount}/{resilience.totalCount}
            </span>
          </div>
          <p className="text-xs text-muted">
            Checks the project files for resilience patterns. This does not simulate live chaos or
            claim latency numbers.
          </p>
          <div className="space-y-2">
            {resilience.checks.map((check) => (
              <div key={check.id} className="flex items-start justify-between gap-3 border border-line rounded-lg p-3 text-xs">
                <div>
                  <div className="font-semibold text-text">{check.label}</div>
                  <div className="text-muted">{check.detail}</div>
                  {check.file && <div className="font-mono text-[11px] text-text">{check.file}</div>}
                </div>
                <span
                  className={`font-mono text-[10px] px-2 py-0.5 rounded ${
                    check.found
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {check.found ? 'found' : 'missing'}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="surface p-6 space-y-4">
          <h2 className="text-base font-bold text-text flex items-center gap-2">
            <GitBranch className="w-4 h-4" /> Live multi-model consensus
          </h2>
          <p className="text-xs text-muted">
            Sends the file to {['kimi-k2.7-code', 'deepseek-v4.1-flash', 'glm-5.3-flash'].join(', ')}
            , checks syntax of each proposal, then asks qwen3-coder-next to judge the real outputs.
          </p>
          <label className="block text-xs font-semibold text-text">
            Target file
            <select
              value={consensusPath}
              onChange={(e) => setConsensusPath(e.target.value)}
              className="mt-1 w-full border border-line-strong rounded px-2.5 py-1.5 font-mono bg-surface text-text"
            >
              {activeProject.files.map((f) => (
                <option key={f.path} value={f.path}>{f.path}</option>
              ))}
            </select>
          </label>
          <textarea
            value={consensusInstruction}
            onChange={(e) => setConsensusInstruction(e.target.value)}
            rows={2}
            className="w-full border border-line-strong rounded px-2.5 py-1.5 text-xs bg-surface text-text"
            aria-label="Consensus instruction"
          />
          <button
            type="button"
            disabled={busy !== null}
            onClick={handleConsensus}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-ink hover:bg-ink-2 rounded-lg disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5" />
            {busy === 'consensus' ? 'Running live consensus…' : 'Run live consensus'}
          </button>
          {consensusResult && (
            <div className="space-y-3 text-xs">
              <div className="border border-line rounded-lg p-3">
                <div className="font-semibold text-text">
                  Winner: {consensusResult.winnerModel} · Judge: {consensusResult.judgeModel}
                </div>
                <div className="text-muted mt-1">{consensusResult.reasoning}</div>
                <div className="font-mono text-[11px] mt-2">
                  Syntax: {consensusResult.syntaxMessage}
                </div>
              </div>
              {consensusResult.candidates.map((c) => (
                <div key={c.model} className="border border-line rounded-lg p-3 space-y-1">
                  <div className="flex justify-between font-mono text-[11px]">
                    <span>{c.model}</span>
                    <span>
                      {c.connected ? 'connected' : 'failed'} · {c.latencyMs}ms ·{' '}
                      {c.totalTokens} tokens
                      {typeof c.score === 'number' ? ` · judge score ${c.score}` : ''}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-muted">
                    Syntax: {c.syntaxPassed ? 'passed' : 'failed'}
                  </div>
                </div>
              ))}
              <button
                type="button"
                disabled={!consensusResult.syntaxPassed}
                onClick={handleApplyConsensus}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded disabled:opacity-50"
              >
                Apply verified winner to project
              </button>
            </div>
          )}
        </div>

        <div className="surface p-6 space-y-4">
          <h2 className="text-base font-bold text-text flex items-center gap-2">
            <FlaskConical className="w-4 h-4" /> Model routing planner (heuristic)
          </h2>
          <p className="text-xs text-muted">{frontier.note}</p>
          <label className="block text-xs font-semibold text-text">
            Tap latency target: {latencyTarget}s
            <input
              type="range"
              min={75}
              max={210}
              step={15}
              value={latencyTarget}
              onChange={(e) => setLatencyTarget(Number(e.target.value))}
              className="w-full mt-1"
            />
          </label>
          <div className="max-h-56 overflow-y-auto border border-line rounded-lg">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="border-b border-line text-left text-muted">
                  <th className="p-2">Agent</th>
                  <th className="p-2">Current</th>
                  <th className="p-2">Recommended</th>
                </tr>
              </thead>
              <tbody>
                {frontier.allocations.slice(0, 12).map((a) => (
                  <tr key={a.agentId} className="border-b border-line last:border-0">
                    <td className="p-2 text-text">{a.agentName}</td>
                    <td className="p-2 font-mono text-muted">{a.currentModel}</td>
                    <td className="p-2 font-mono text-text">{a.recommendedModel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            type="button"
            onClick={() => {
              const map = {} as Record<AgentId, string>;
              for (const item of frontier.allocations) map[item.agentId] = item.recommendedModel;
              onApplyFrontierRoutingToAgents(map);
              setBanner(`Applied heuristic routing to ${frontier.allocations.length} agents.`);
            }}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-ink hover:bg-ink-2 rounded-lg"
          >
            Apply routing to {agents.length} agents
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="surface p-6 space-y-4">
          <h2 className="text-base font-bold text-text flex items-center gap-2">
            <Database className="w-4 h-4" /> ER schema workbench
          </h2>
          <p className="text-xs text-muted">
            Parses real SQL/TypeScript table declarations in this project and writes migration files
            when you add a column.
          </p>
          <div className="flex flex-wrap gap-2 text-xs">
            <input
              value={newTable}
              onChange={(e) => setNewTable(e.target.value)}
              placeholder="Table name"
              aria-label="ER Table Name"
              className="border border-line-strong rounded px-2 py-1.5 font-mono bg-surface text-text"
            />
            <input
              value={newColumn}
              onChange={(e) => setNewColumn(e.target.value)}
              placeholder="Column name"
              aria-label="ER Column Name"
              className="border border-line-strong rounded px-2 py-1.5 font-mono bg-surface text-text"
            />
            <select
              value={newType}
              onChange={(e) => setNewType(e.target.value)}
              aria-label="ER SQL Type"
              className="border border-line-strong rounded px-2 py-1.5 font-mono bg-surface text-text"
            >
              <option>VARCHAR(128)</option>
              <option>TEXT</option>
              <option>INTEGER</option>
              <option>BOOLEAN</option>
              <option>JSONB</option>
              <option>TIMESTAMPTZ</option>
            </select>
            <button
              type="button"
              onClick={() => {
                const { updatedProject, updatedGraph } = addTableOrColumnToErSchema(
                  activeProject,
                  erGraph,
                  { tableName: newTable, columnName: newColumn, sqlType: newType }
                );
                setErGraph(updatedGraph);
                onUpdateProject(updatedProject);
                setBanner(`Added ${newTable}.${newColumn} and synced migration files.`);
              }}
              className="px-3 py-1.5 font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded"
            >
              Add column
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {erGraph.tables.map((tbl) => (
              <div key={tbl.tableName} className="border border-line rounded-lg overflow-hidden bg-surface">
                <div className="bg-ink text-white px-3 py-2 text-xs font-mono font-bold">
                  {tbl.tableName}
                </div>
                <div className="divide-y divide-slate-100 text-xs font-mono">
                  {tbl.columns.map((col) => (
                    <div key={col.name} className="px-3 py-1.5 flex justify-between">
                      <span>{col.name}</span>
                      <span className="text-muted">{col.sqlType}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="surface p-6 space-y-4">
          <h2 className="text-base font-bold text-text flex items-center gap-2">
            <Upload className="w-4 h-4" /> OpenAPI / repository ingest
          </h2>
          <div className="flex flex-wrap gap-2 text-xs">
            <select
              value={ingestType}
              onChange={(e) => setIngestType(e.target.value as 'openapi-3.1' | 'github-repo-tree')}
              className="border border-line-strong rounded px-2 py-1.5 bg-surface text-text"
            >
              <option value="openapi-3.1">OpenAPI document</option>
              <option value="github-repo-tree">Repository file list</option>
            </select>
            <input
              value={ingestUrl}
              onChange={(e) => setIngestUrl(e.target.value)}
              placeholder="https:// raw document URL (optional)"
              className="flex-1 min-w-[180px] border border-line-strong rounded px-2 py-1.5 bg-surface text-text"
            />
            <button
              type="button"
              disabled={!ingestUrl.trim() || busy !== null}
              onClick={handleFetchIngest}
              className="px-3 py-1.5 font-semibold text-white bg-ink rounded disabled:opacity-50"
            >
              {busy === 'ingest' ? 'Fetching…' : 'Fetch URL'}
            </button>
          </div>
          <textarea
            value={ingestInput}
            onChange={(e) => setIngestInput(e.target.value)}
            rows={5}
            className="w-full border border-line-strong rounded px-2.5 py-1.5 text-xs font-mono bg-surface text-text"
            aria-label="Ingest input"
          />
          <button
            type="button"
            onClick={() => setIngestResult(parseExternalIngest(ingestInput, ingestType))}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg inline-flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Parse input
          </button>
          {ingestResult && (
            <div className="text-xs border border-line rounded-lg p-3 space-y-2">
              <div className="font-semibold text-text">{ingestResult.note}</div>
              <div className="font-mono text-[11px]">Readiness heuristics: {ingestResult.readinessScore}/100</div>
              <ul className="list-disc pl-4 space-y-0.5">
                {ingestResult.mappedModules.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
              {ingestResult.entries.length > 0 && (
                <div className="font-mono text-[11px] text-muted">
                  {ingestResult.entries.slice(0, 12).map((e) => `${e.method ? `${e.method} ` : ''}${e.name}`).join(' · ')}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="surface p-6 space-y-4">
          <h2 className="text-base font-bold text-text flex items-center gap-2">
            <ShieldCheck className="w-4 h-4" /> Live model self-heal
          </h2>
          <p className="text-xs text-muted">
            Sends the selected file and incident description to Ollama, then validates syntax before
            you apply the real patch.
          </p>
          <select
            value={healPath}
            onChange={(e) => setHealPath(e.target.value)}
            aria-label="Self-heal file"
            className="w-full border border-line-strong rounded px-2.5 py-1.5 font-mono text-xs bg-surface text-text"
          >
            {activeProject.files.map((f) => (
              <option key={f.path} value={f.path}>{f.path}</option>
            ))}
          </select>
          <textarea
            value={incident}
            onChange={(e) => setIncident(e.target.value)}
            rows={2}
            aria-label="Incident description"
            className="w-full border border-line-strong rounded px-2.5 py-1.5 text-xs bg-surface text-text"
          />
          <button
            type="button"
            disabled={busy !== null}
            onClick={handleSelfHeal}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-ink rounded-lg disabled:opacity-50"
          >
            {busy === 'selfheal' ? 'Asking Ollama…' : 'Generate real fix'}
          </button>
          {healResult && (
            <div className="text-xs border border-line rounded-lg p-3 space-y-2">
              <div className="font-semibold text-text">
                {healResult.model} · {healResult.latencyMs}ms · {healResult.totalTokens} tokens
              </div>
              <div className="text-muted">{healResult.explanation}</div>
              <pre className="bg-ink text-emerald-300 p-2.5 rounded text-[11px] overflow-x-auto max-h-52">
                {healResult.proposedContent.slice(0, 2400)}
              </pre>
              <button
                type="button"
                disabled={!healResult.syntaxPassed}
                onClick={handleApplyHeal}
                className="px-3 py-1.5 font-semibold text-white bg-emerald-700 rounded disabled:opacity-50"
              >
                Apply verified patch
              </button>
            </div>
          )}
        </div>

        <div className="surface p-6 space-y-4">
          <h2 className="text-base font-bold text-text flex items-center gap-2">
            <Sparkles className="w-4 h-4" /> A/B challenger generation
          </h2>
          <p className="text-xs text-muted">
            Generates a real challenger file with Ollama. Live traffic is required to measure
            conversion, so no winner or lift percentage is invented.
          </p>
          <select
            value={abPath}
            onChange={(e) => setAbPath(e.target.value)}
            aria-label="A/B target file"
            className="w-full border border-line-strong rounded px-2.5 py-1.5 font-mono text-xs bg-surface text-text"
          >
            {activeProject.files.map((f) => (
              <option key={f.path} value={f.path}>{f.path}</option>
            ))}
          </select>
          <textarea
            value={abHypothesis}
            onChange={(e) => setAbHypothesis(e.target.value)}
            rows={2}
            aria-label="A/B hypothesis"
            className="w-full border border-line-strong rounded px-2.5 py-1.5 text-xs bg-surface text-text"
          />
          <button
            type="button"
            disabled={busy !== null}
            onClick={handleAb}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg disabled:opacity-50"
          >
            {busy === 'ab' ? 'Generating challenger…' : 'Generate Variant B'}
          </button>
          {abVariants && (
            <div className="text-xs border border-line rounded-lg p-3 space-y-2">
              <div className="text-muted">{abNote}</div>
              {abVariants.map((v) => (
                <div key={v.name} className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-text">{v.name}</span>
                  <span className="font-mono text-[11px]">
                    syntax: {v.syntaxPassed ? 'passed' : 'failed'}
                  </span>
                </div>
              ))}
              <button
                type="button"
                disabled={!abVariants[1]?.syntaxPassed}
                onClick={handleApplyVariantB}
                className="px-3 py-1.5 font-semibold text-white bg-blue-600 rounded disabled:opacity-50"
              >
                Apply generated Variant B
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
