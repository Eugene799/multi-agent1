'use client';

import React, { useEffect, useState } from 'react';
import { InlineEmptyState } from './StateViews';
import {
  computeFileDiffSummary,
  generateProjectFileTree,
} from '@/lib/forgepilot/engine';
import type {
  AgentDefinition,
  AgentId,
  BuildProject,
} from '@/lib/forgepilot/types';
import {
  sandboxPendingLabel,
  sandboxRowsNote,
  sandboxRunLabel,
  type SandboxRowsNote,
  type SandboxSetup,
} from '@/lib/forgepilot/sandbox-verify';
import { PLATFORM_CONFIG } from '@/lib/forgepilot/config';
import { deriveBuildStatusFromChecks } from '@/lib/forgepilot/build-gates';
import { InteractiveProjectPreview } from './InteractiveProjectPreview';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  GitMerge,
  Lock,
  Play,
  RotateCcw,
  ShieldCheck,
  Wrench,
} from 'lucide-react';

interface ProjectFilesViewProps {
  project: BuildProject;
  agents: AgentDefinition[];
  onApplyFilePatch: (params: {
    filePath: string;
    agentId: AgentId;
    newContent: string;
    summary: string;
  }) => void;
}

export function ProjectFilesView({
  project,
  agents,
  onApplyFilePatch,
}: ProjectFilesViewProps) {
  const [selectedPath, setSelectedPath] = useState(
    project.files[0]?.path || 'src/app/page.tsx'
  );
  const [viewMode, setViewMode] = useState<'editor' | 'diff' | 'preview'>(
    'editor'
  );
  const [prevProjectId, setPrevProjectId] = useState(project.id);

  const currentFile =
    project.files.find((f) => f.path === selectedPath) || project.files[0];

  const [editorContent, setEditorContent] = useState(
    currentFile?.content || ''
  );
  const [patchAgentId, setPatchAgentId] = useState<AgentId>(
    currentFile?.ownerAgentId || 'frontend-engineer'
  );
  const [patchSummary, setPatchSummary] = useState(
    'Refine component handler and type safety contract'
  );
  const [patchNotice, setPatchNotice] = useState('');

  if (prevProjectId !== project.id) {
    setPrevProjectId(project.id);
    const firstFile = project.files[0];
    if (firstFile) {
      setSelectedPath(firstFile.path);
      setEditorContent(firstFile.content);
      setPatchAgentId(firstFile.ownerAgentId);
      setPatchNotice('');
    }
  }

  const agentMap = new Map(agents.map((a) => [a.id, a]));

  const baselineTree = generateProjectFileTree(
    project.name,
    project.prompt,
    project.projectType
  );
  const baselineFile = baselineTree.find((f) => f.path === currentFile?.path);
  const diffSummary = computeFileDiffSummary(
    editorContent,
    baselineFile?.content || currentFile?.content || ''
  );

  const handleSelectFile = (path: string) => {
    setSelectedPath(path);
    const target = project.files.find((f) => f.path === path);
    if (target) {
      setEditorContent(target.content);
      setPatchAgentId(target.ownerAgentId);
      setPatchNotice('');
    }
  };

  const handleCommitPatch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentFile) return;
    const isCrossOwner =
      patchAgentId !== currentFile.ownerAgentId &&
      patchAgentId !== 'review-repair-agent';
    onApplyFilePatch({
      filePath: currentFile.path,
      agentId: patchAgentId,
      newContent: editorContent,
      summary: patchSummary.trim() || 'Targeted file patch',
    });
    setPatchNotice(
      isCrossOwner
        ? `Cross-agent edit by ${patchAgentId} detected on file owned by ${currentFile.ownerAgentId} — merged safely via controlled AST merge.`
        : `Committed v${currentFile.version + 1} patch by owner agent (${patchAgentId}).`
    );
  };

  const handleRevertToBaseline = () => {
    if (!currentFile || !baselineFile) return;
    setEditorContent(baselineFile.content);
    onApplyFilePatch({
      filePath: currentFile.path,
      agentId: currentFile.ownerAgentId,
      newContent: baselineFile.content,
      summary: 'Reverted file content to v1 baseline template',
    });
    setPatchNotice(`Reverted ${currentFile.path} to v1 baseline content.`);
  };

  const handleDownloadSingleFile = () => {
    if (!currentFile) return;
    const blob = new Blob([editorContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = currentFile.path.replace(/\//g, '_');
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-xs font-medium text-muted">
            Phase 4 Coding Engine · Structured File Assembly, Line Diff & Conflict Merge
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
            Generated Project File Tree & Ownership Ledger
          </h1>
        </div>
        <div className="text-xs font-mono text-muted tabular-nums">
          Project: <strong className="text-text">{project.name}</strong> ·{' '}
          {project.files.length} files
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
        {/* Left Column: File Tree & Ownership Lock List */}
        <div className="surface p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-3 border-b border-line">
              <h2 className="text-sm font-semibold text-text">
                Workspace Files ({project.files.length})
              </h2>
              <span className="text-xs text-muted">Single-Owner Locks</span>
            </div>

            <ul className="mt-3 space-y-1.5">
              {project.files.length === 0 && (
                <li>
                  <InlineEmptyState
                    title="No files in this build yet"
                    hint="Generate a build from the Build studio and its files will appear here with owners and secret-scan results."
                  />
                </li>
              )}
              {project.files.map((file) => {
                const isSelected = file.path === currentFile?.path;
                const owner = agentMap.get(file.ownerAgentId);
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      onClick={() => handleSelectFile(file.path)}
                      className={`w-full text-left p-2.5 rounded-lg border transition-colors ${
                        isSelected
                          ? 'border-blue-600 bg-blue-50/50'
                          : 'border-transparent hover:bg-surface-2'
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-mono font-semibold text-text truncate">
                          {file.path}
                        </span>
                        <span className="font-mono text-muted tabular-nums shrink-0 ml-2">
                          v{file.version} · {file.sizeBytes}B
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-xs text-muted mt-1">
                        <span>Owner: {owner?.name || file.ownerAgentId}</span>
                        <span
                          className={
                            file.secretScanClean
                              ? 'text-emerald-700'
                              : 'text-red-700 font-semibold'
                          }
                        >
                          {file.secretScanClean ? 'Secret-Clean' : 'Secret Flag'}
                        </span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="mt-4 pt-3 border-t border-line text-xs text-muted">
            Non-owner edits automatically trigger conflict detection and controlled merge resolution.
          </div>
        </div>

        {/* Right 2 Columns: Source Editor, Line Diff Inspector & Patch History */}
        {currentFile && (
          <div className="lg:col-span-2 surface p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b border-line">
              <div>
                <div className="font-mono text-sm font-bold text-text">
                  {currentFile.path}
                </div>
                <div className="text-xs text-muted mt-0.5">
                  Primary Lock Owner:{' '}
                  <strong className="text-text">
                    {agentMap.get(currentFile.ownerAgentId)?.name ||
                      currentFile.ownerAgentId}
                  </strong>{' '}
                  · Version v{currentFile.version} · Language:{' '}
                  {currentFile.language}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <div className="flex items-center gap-1 p-1 bg-surface-2 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setViewMode('editor')}
                    className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                      viewMode === 'editor'
                        ? 'bg-surface text-text shadow-xs'
                        : 'text-muted'
                    }`}
                  >
                    Code Editor
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('diff')}
                    className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                      viewMode === 'diff'
                        ? 'bg-surface text-text shadow-xs'
                        : 'text-muted'
                    }`}
                  >
                    Line Diff (+{diffSummary.addedLines} / -{diffSummary.removedLines})
                  </button>
                  <button
                    type="button"
                    data-testid="files-live-preview-tab"
                    onClick={() => setViewMode('preview')}
                    className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                      viewMode === 'preview'
                        ? 'bg-surface text-text shadow-xs'
                        : 'text-muted'
                    }`}
                  >
                    Live App Preview
                  </button>
                </div>

                <button
                  type="button"
                  onClick={handleRevertToBaseline}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-line-strong text-xs font-medium text-text hover:bg-surface-2 whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Revert Baseline
                </button>
                <button
                  type="button"
                  onClick={handleDownloadSingleFile}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-line-strong text-xs font-medium text-text hover:bg-surface-2 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export File
                </button>
              </div>
            </div>

            {viewMode === 'editor' ? (
              <form onSubmit={handleCommitPatch} className="space-y-4">
                <div>
                  <label
                    htmlFor="file-code-editor"
                    className="block text-xs font-semibold text-text mb-1"
                  >
                    Structured File Content (Editable for Targeted Patch / Conflict Merge Testing)
                  </label>
                  <textarea
                    id="file-code-editor"
                    rows={13}
                    value={editorContent}
                    onChange={(e) => setEditorContent(e.target.value)}
                    className="w-full rounded-lg border border-line-strong bg-ink text-white p-4 font-mono text-xs leading-relaxed focus:border-blue-600 focus:outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label
                      htmlFor="patch-author-select"
                      className="block text-xs font-semibold text-text mb-1"
                    >
                      Authoring Agent
                    </label>
                    <select
                      id="patch-author-select"
                      value={patchAgentId}
                      onChange={(e) =>
                        setPatchAgentId(e.target.value as AgentId)
                      }
                      className="w-full rounded-lg border border-line-strong px-3 py-2 text-xs bg-surface"
                    >
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}{' '}
                          {a.id === currentFile.ownerAgentId ? '(Owner)' : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="sm:col-span-2">
                    <label
                      htmlFor="patch-summary-input"
                      className="block text-xs font-semibold text-text mb-1"
                    >
                      Patch Commit Summary
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="patch-summary-input"
                        type="text"
                        value={patchSummary}
                        onChange={(e) => setPatchSummary(e.target.value)}
                        className="flex-1 rounded-lg border border-line-strong px-3 py-2 text-xs"
                      />
                      <button
                        type="submit"
                        className="px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 whitespace-nowrap shrink-0"
                      >
                        Commit Patch
                      </button>
                    </div>
                  </div>
                </div>

                {patchNotice && (
                  <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-900 font-medium">
                    {patchNotice}
                  </div>
                )}
              </form>
            ) : viewMode === 'diff' ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs font-mono text-muted tabular-nums">
                  <span>
                    Baseline Comparison vs v1 Template:{' '}
                    {diffSummary.hasChangesFromBaseline
                      ? 'Modified in Current Session'
                      : 'Identical to v1 Baseline'}
                  </span>
                  <span>
                    +{diffSummary.addedLines} added · -{diffSummary.removedLines}{' '}
                    removed · {diffSummary.unchangedLines} unchanged
                  </span>
                </div>
                <div className="rounded-lg border border-line-strong bg-ink p-4 font-mono text-xs max-h-80 overflow-y-auto space-y-0.5">
                  {diffSummary.lines.map((line, idx) => (
                    <div
                      key={idx}
                      className={`px-2 py-0.5 rounded ${
                        line.type === 'added'
                          ? 'bg-emerald-950/80 text-emerald-300'
                          : line.type === 'removed'
                            ? 'bg-red-950/80 text-red-300'
                            : 'text-slate-300'
                      }`}
                    >
                      <span className="inline-block w-8 text-muted select-none tabular-nums">
                        {line.lineNumber}
                      </span>
                      <span className="inline-block w-4 select-none">
                        {line.type === 'added'
                          ? '+'
                          : line.type === 'removed'
                            ? '-'
                            : ' '}
                      </span>
                      <span>{line.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <InteractiveProjectPreview project={project} />
            )}

            {/* File Change & Conflict Merge History */}
            <div className="pt-4 border-t border-line">
              <h3 className="text-xs font-semibold text-text mb-2">
                File Change & Conflict Resolution History ({currentFile.patches.length})
              </h3>
              <div className="space-y-2">
                {currentFile.patches.map((patch) => (
                  <div
                    key={patch.id}
                    className="p-2.5 rounded border border-line bg-surface-2 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2"
                  >
                    <div>
                      <span className="font-semibold text-text">
                        [{patch.operation.toUpperCase()}]
                      </span>{' '}
                      <span className="text-text">{patch.summary}</span>
                      <span className="text-muted">
                        {' '}
                        · by {agentMap.get(patch.agentId)?.name || patch.agentId}
                      </span>
                    </div>
                    <div className="font-mono text-muted shrink-0">
                      {patch.conflictDetected
                        ? `Conflict Merged (${patch.resolutionStrategy})`
                        : patch.resolutionStrategy || 'Owner Direct Lock'}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

interface TestResultsViewProps {
  project: BuildProject;
  onInjectControlledError: () => void;
  onRunAutoRepair: () =>
    | Promise<{ ok: boolean; notice?: string; error?: string } | void>
    | void;
  onReRunChecks: () => void;
  onMeasureProject?: (
    projectId: string
  ) => Promise<{ ok: boolean; notice?: string; error?: string }>;
  /** Which sandbox secrets are set, or null while the panel does not know yet. */
  sandboxSetup?: SandboxSetup | null;
}

export function TestResultsView({
  project,
  onInjectControlledError,
  onRunAutoRepair,
  onReRunChecks,
  onMeasureProject,
  sandboxSetup,
}: TestResultsViewProps) {
  const passedCount = project.checks.filter(
    (c) => c.status === 'passed' || c.status === 'repaired'
  ).length;
  const failedCount = project.checks.filter(
    (c) => c.status === 'failed'
  ).length;
  const ranCount = project.checks.filter((c) => c.status !== 'not-run').length;
  const notRunCount = project.checks.length - ranCount;
  const buildStatus = deriveBuildStatusFromChecks(project.checks);
  // A verified banner needs at least one real run and every required build
  // check passing. Empty or all-not-run checks stay unverified.
  const verified = ranCount > 0 && buildStatus === 'completed';
  // The two rows a real sandbox run produced, and when it ran on which files.
  const sandboxLabel = sandboxRunLabel(project);
  const sandboxRowIds = new Set(
    project.sandboxVerification?.rows.map((row) => row.id) ?? []
  );
  // The pending note becomes "did not arrive" after 15 minutes, so tick along.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const sandboxRowNames = new Set([
    'dependency-install',
    'typescript-validation',
    'production-build',
    'unit-tests',
    'api-endpoint-checks',
    'database-schema-checks',
  ]);
  // One note for the sandbox-backed rows: waiting for a run, or why it cannot run.
  const [isMeasuring, setIsMeasuring] = useState(false);
  const [measureNotice, setMeasureNotice] = useState<string | null>(null);
  const [isRepairing, setIsRepairing] = useState(false);
  const [repairNotice, setRepairNotice] = useState<{
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);
  const handleRepair = async () => {
    if (isRepairing) return;
    setIsRepairing(true);
    try {
      const result = await onRunAutoRepair();
      if (result) {
        setRepairNotice(
          result.ok
            ? { tone: 'ok', text: result.notice ?? 'Repair finished.' }
            : { tone: 'error', text: result.error ?? 'Repair failed.' }
        );
      }
    } catch (error) {
      setRepairNotice({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Repair failed.',
      });
    } finally {
      setIsRepairing(false);
    }
  };
  const handleMeasure = async () => {
    if (!onMeasureProject || isMeasuring) return;
    setIsMeasuring(true);
    const result = await onMeasureProject(project.id);
    setMeasureNotice(
      result.ok
        ? result.notice ?? 'Checks measured.'
        : result.error ?? 'Could not measure this build.'
    );
    setIsMeasuring(false);
  };
  const pendingText = sandboxPendingLabel(project, now);
  const rowsNote: SandboxRowsNote | null = sandboxSetup
    ? sandboxRowsNote(sandboxSetup, project, now)
    : pendingText
      ? { text: pendingText, tone: 'waiting' }
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-line pb-5">
        <div>
          <p className="text-xs font-medium text-muted">
            Phase 6 Verification & Auto-Repair · Testing, Security & Review Agents
          </p>
          <h1 className="text-2xl font-bold tracking-tight text-text mt-1">
            11-Point Verification Pipeline & Traceable Auto-Repair
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onReRunChecks}
            className="px-3.5 py-2 text-xs font-medium text-text bg-surface border border-line-strong rounded-lg hover:bg-surface-2 transition-colors whitespace-nowrap shrink-0"
          >
            Re-Run All 11 Checks
          </button>
          {onMeasureProject && (
            <button
              type="button"
              disabled={isMeasuring}
              onClick={() => void handleMeasure()}
              className="px-3.5 py-2 text-xs font-medium text-text bg-surface border border-line-strong rounded-lg hover:bg-surface-2 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {isMeasuring ? 'Measuring…' : 'Measure Checks & Request Sandbox'}
            </button>
          )}
          <button
            type="button"
            onClick={onInjectControlledError}
            className="px-3.5 py-2 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-300 rounded-lg hover:bg-amber-100 transition-colors whitespace-nowrap shrink-0"
          >
            Inject Controlled Build Error
          </button>
          <button
            type="button"
            disabled={isRepairing}
            onClick={() => void handleRepair()}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Wrench className="w-3.5 h-3.5" />
            {isRepairing ? 'Repairing…' : 'Run Review & Repair Agent'}
          </button>
        </div>
      </div>

      {measureNotice && (
        <div
          role="status"
          data-testid="measure-notice"
          className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-xs leading-relaxed text-blue-950"
        >
          {measureNotice}
        </div>
      )}

      {repairNotice && (
        <div
          role={repairNotice.tone === 'error' ? 'alert' : 'status'}
          data-testid="repair-notice"
          className={`rounded-lg border p-4 text-xs leading-relaxed ${
            repairNotice.tone === 'error'
              ? 'border-red-200 bg-red-50 text-red-950'
              : 'border-emerald-200 bg-emerald-50 text-emerald-950'
          }`}
        >
          {repairNotice.text}
        </div>
      )}

      {project.storedDataWarnings && project.storedDataWarnings.length > 0 && (
        <div
          role="status"
          data-testid="stored-data-warnings"
          className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-950"
        >
          <p className="font-semibold">Stored record repairs and flags</p>
          {project.storedDataWarnings.map((warning, index) => (
            <p key={index}>{warning}</p>
          ))}
        </div>
      )}

      {/* Verification Status Summary Banner */}
      <div
        data-testid="verification-banner"
        className={`p-5 rounded-lg border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 ${
          failedCount > 0
            ? 'bg-red-50 border-red-200 text-red-900'
            : verified
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-amber-50 border-amber-200 text-amber-900'
        }`}
      >
        <div>
          <div className="text-sm font-bold">
            {failedCount > 0
              ? `Verification Blocked: ${failedCount} Check(s) Failed — Ready for Automated Repair`
              : verified
                ? `Build Verified: ${passedCount} / ${ranCount} Pipeline Checks Passed${
                    notRunCount > 0
                      ? ` · ${notRunCount} did not run in this environment`
                      : ''
                  }`
                : ranCount === 0
                  ? 'Not Verified: No Pipeline Checks Have Run'
                  : `Not Verified: ${passedCount} / ${ranCount} Pipeline Checks Passed${
                      notRunCount > 0
                        ? ` · ${notRunCount} did not run in this environment`
                        : ''
                    }`}
          </div>
          <p className="text-xs mt-1 opacity-90">
            {failedCount > 0
              ? 'Click "Run Review & Repair Agent". The two injected demo faults are fixed locally; other failed checks go to the saved Review & Repair agent model.'
              : verified
                ? `All required build checks passed${
                    notRunCount > 0
                      ? `. ${notRunCount} check(s) did not run in this environment`
                      : ''
                  }.`
                : ranCount === 0
                  ? 'No verification checks have run yet. Use "Measure Checks & Request Sandbox" to run the checks before treating this build as verified.'
                  : 'Some required build checks have not passed. Run the checks again or use the Review & Repair agent before treating this build as verified.'}
          </p>
        </div>
        <div className="font-mono text-xs font-semibold tabular-nums shrink-0">
          Repair Attempts Used: {project.repairs.length} / {PLATFORM_CONFIG.maxRepairAttempts} Max
        </div>
      </div>

      {/* 11 Verification Checks Table */}
      <div className="surface p-6">
        <h2 className="text-base font-semibold text-text pb-3 border-b border-line">
          Structured Verification Checks (11 Pipeline Gates)
        </h2>

        <div className="overflow-x-auto mt-3">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-line text-xs font-medium text-muted">
                <th className="py-2.5 pr-4">Verification Gate</th>
                <th className="py-2.5 px-3">Category</th>
                <th className="py-2.5 px-3">Inspecting Agent</th>
                <th className="py-2.5 px-3">Status</th>
                <th className="py-2.5 px-3 text-right">Duration</th>
                <th className="py-2.5 pl-3">Result & Diagnostics</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {project.checks.map((check) => (
                <tr key={check.id} className="hover:bg-surface-2">
                  <td className="py-3 pr-4 font-semibold text-text">
                    {check.name}
                  </td>
                  <td className="py-3 px-3 text-muted">{check.category}</td>
                  <td className="py-3 px-3 font-mono text-muted">
                    {check.agentId}
                  </td>
                  <td className="py-3 px-3 font-mono font-semibold">
                    <span
                      className={
                        check.status === 'passed'
                          ? 'text-emerald-700'
                          : check.status === 'repaired'
                            ? 'text-blue-700'
                            : check.status === 'not-run'
                              ? 'text-slate-500'
                              : 'text-red-700'
                      }
                    >
                      {check.status === 'not-run' ? 'NOT RUN' : check.status.toUpperCase()}
                    </span>
                  </td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums text-muted">
                    {check.durationMs}ms
                  </td>
                  <td className="py-3 pl-3">
                    <div className="text-text">{check.details}</div>
                    {rowsNote &&
                      sandboxRowNames.has(check.id) &&
                      (rowsNote.tone === 'waiting' || check.status === 'not-run') && (
                        <div
                          className={
                            rowsNote.tone === 'waiting'
                              ? 'mt-1 text-[11px] text-amber-800 font-medium'
                              : 'mt-1 text-[11px] text-slate-600'
                          }
                        >
                          {rowsNote.text}
                        </div>
                      )}
                    {!rowsNote && sandboxLabel && sandboxRowIds.has(check.id) && (
                      <div className="mt-1 text-[11px] text-muted">{sandboxLabel}</div>
                    )}
                    {check.diagnostics && (
                      <div className="mt-1 p-2 rounded bg-red-50 border border-red-200 font-mono text-red-800">
                        {check.diagnostics}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Traceable Automatic Repair Ledger */}
      <div className="surface p-6">
        <div className="flex items-center justify-between pb-3 border-b border-line">
          <div>
            <h2 className="text-base font-semibold text-text">
              Review & Repair Agent · Traceable Patch Ledger
            </h2>
            <p className="text-xs text-muted mt-0.5">
              Records every repair attempt: the failure symptom, the patch applied, and the re-verification outcome
            </p>
          </div>
          <span className="font-mono text-xs text-muted tabular-nums">
            {project.repairs.length} recorded repair(s)
          </span>
        </div>

        {project.repairs.length === 0 ? (
          <div className="py-6 text-xs text-muted">
            No repair attempts yet for this build. Use{' '}
            <strong>Inject Controlled Build Error</strong> followed by{' '}
            <strong>Run Review & Repair Agent</strong> to test the local
            controlled-fault repair. Other failed checks go to the saved Review &
            Repair agent model.
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            {project.repairs.map((rep) => (
              <div
                key={rep.id}
                className="p-4 rounded-lg border border-line bg-surface-2 text-xs space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold text-text">
                    Repair Attempt #{rep.attemptNumber} · Target File:{' '}
                    <code className="font-mono text-blue-700">
                      {rep.targetFile}
                    </code>
                  </span>
                  <span className="font-mono text-emerald-700 font-semibold">
                    {rep.resolved ? 'RESOLVED & RE-VERIFIED' : 'UNRESOLVED'} (
                    {rep.durationMs}ms)
                  </span>
                </div>
                <div className="text-text">
                  <strong>Symptom:</strong> {rep.failureSymptom}
                </div>
                <div className="text-text">
                  <strong>Root Cause:</strong> {rep.rootCause}
                </div>
                <div className="text-text font-mono">
                  <strong>Applied Patch:</strong> {rep.patchSummary}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
