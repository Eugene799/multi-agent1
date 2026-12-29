import {
  applyControlledFilePatch,
  applyTemplateScaffolding,
  createBuildProject,
  materializeProjectFiles,
  repairModelBuildFiles,
} from './engine';
import { chatWithOllamaCloud } from './ollama-client';
import {
  generateModelImprovementWithModel,
  generateProjectFilePlanWithModel,
  type ModelChatFn,
  type ModelChatRequest,
  type ModelChatReply,
} from './model-generation';
import type { AgentDefinition, AgentId, BuildLogEntry, BuildProject, BuildTimingStep, BuildTimings } from './types';

/**
 * Server-only build entry point.
 *
 * This module is the one place that combines the build engine with the Ollama
 * SDK, so `engine.ts` stays importable from the browser bundle. Import it from
 * server code (API routes, the E2E runner) only.
 */

/**
 * One file plan is 10,000-20,000 output tokens (observed: 26-45s), so the
 * generation call gets a longer deadline than the interactive 45s default.
 */
const MODEL_GENERATION_TIMEOUT_MS = 90_000;

function assignedModelFor(
  catalog: AgentDefinition[] | undefined,
  agentId: AgentId,
  override?: string
): string | undefined {
  const chosen = override?.trim();
  if (chosen) return chosen;
  const saved = catalog?.find((agent) => agent.id === agentId)?.assignedModel?.trim();
  if (!saved || saved === 'auto') return undefined;
  return saved;
}

function systemPromptFor(
  catalog: AgentDefinition[] | undefined,
  agentId: AgentId
): string | undefined {
  const prompt = catalog?.find((agent) => agent.id === agentId)?.systemPrompt?.trim();
  return prompt || undefined;
}

function timingStep(
  id: string,
  label: string,
  startedAtMs: number,
  endedAtMs: number,
  outcome: BuildTimingStep['outcome'],
  detail?: string
): BuildTimingStep {
  return {
    id,
    label,
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: Math.max(0, endedAtMs - startedAtMs),
    outcome,
    ...(detail ? { detail } : {}),
  };
}

function buildTimings(startedAtMs: number, endedAtMs: number, steps: BuildTimingStep[]): BuildTimings {
  return {
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: Math.max(0, endedAtMs - startedAtMs),
    steps,
  };
}

async function ollamaModelChat(request: ModelChatRequest): Promise<ModelChatReply> {
  const call = (strict: boolean) =>
    chatWithOllamaCloud(
      {
        model: request.model,
        systemPrompt: request.systemPrompt,
        prompt: request.prompt,
        // Constrained JSON and no reasoning are what the parser can read. A
        // provider that rejects either field answers 400 without generating,
        // so the retry below costs little.
        ...(strict ? { format: 'json' as const, think: false } : {}),
      },
      { timeoutMs: MODEL_GENERATION_TIMEOUT_MS }
    );

  let output = await call(true);
  if (!output.connected && output.statusCode === 400) {
    output = await call(false);
  }

  const repliedWithText = output.connected && output.reply.trim().length > 0;

  return {
    ok: repliedWithText,
    text: output.reply,
    model: output.model,
    latencyMs: output.latencyMs,
    failureReason:
      output.errorReason ?? (output.connected ? 'The model returned an empty reply.' : undefined),
    retryable: output.connected,
  };
}

/**
 * Builds a project whose file plan and contents come from a model, then runs the
 * verification checks that apply to those files. Any failure (no key, a
 * failed request, invalid JSON, an unsafe path) falls back to the deterministic
 * template tree, so a build is never blocked and never ships unverified files.
 */
export async function createBuildProjectWithModel(
  params: Parameters<typeof createBuildProject>[0] & { feedback?: string },
  options?: { chat?: ModelChatFn; model?: string }
): Promise<BuildProject> {
  const buildStartedAtMs = Date.now();
  const steps: BuildTimingStep[] = [];
  const { feedback: rawFeedback, ...projectParams } = params;
  const feedback = rawFeedback?.trim() || '';
  const key = (process.env.OLLAMA_API_KEY ?? '').trim();
  const hasOllamaKey = Boolean(key && key !== 'MY_OLLAMA_API_KEY');
  // The saved Software Architect settings lead the generation call: its model
  // and system prompt are what the workspace saved in Agents & Models.
  const generationModel = assignedModelFor(
    params.agentsCatalog,
    'software-architect',
    options?.model
  );
  const generationSystemPrompt = systemPromptFor(params.agentsCatalog, 'software-architect');

  const generate = () =>
    generateProjectFilePlanWithModel(
      {
        projectName: params.name,
        prompt: params.prompt,
        projectType: params.projectType,
        ...(feedback ? { feedback } : {}),
      },
      {
        chat: options?.chat ?? (hasOllamaKey ? ollamaModelChat : undefined),
        model: generationModel,
        systemPrompt: generationSystemPrompt,
      }
    );

  const generationStartedAtMs = Date.now();
  let outcome = await generate();
  // A provider that answers with a broken file list usually answers a second
  // request correctly, and the deadline bounds that retry. A missing key or a
  // failed request is not retried: it would fail the same way.
  if (outcome.source !== 'model' && outcome.retryable) {
    outcome = await generate();
  }
  const generationEndedAtMs = Date.now();
  steps.push(
    timingStep(
      'model-generation',
      'Model file plan generation',
      generationStartedAtMs,
      generationEndedAtMs,
      outcome.source === 'model' ? 'ok' : 'skipped',
      outcome.source === 'model'
        ? `${outcome.model} returned a plan; provider call ${outcome.latencyMs}ms.`
        : outcome.failureReason ?? 'Model generation unavailable.'
    )
  );

  // The model may write its own root layout and tsconfig, so the template copies
  // replace them. The repair then fixes the plan problems a machine can decide:
  // a package version npm cannot install, a package the plan imports but does
  // not declare, and the `@/` alias.
  const repairStartedAtMs = Date.now();
  const repaired =
    outcome.source === 'model'
      ? repairModelBuildFiles(
          applyTemplateScaffolding(materializeProjectFiles(outcome.files)),
          params.name
        )
      : null;
  const repairEndedAtMs = Date.now();
  steps.push(
    timingStep(
      'plan-repair',
      'Plan repair and template scaffolding',
      repairStartedAtMs,
      repairEndedAtMs,
      repaired ? 'ok' : 'skipped',
      repaired
        ? repaired.changes.length > 0
          ? `${repaired.files.length} file(s); ${repaired.changes.length} repair(s).`
          : `${repaired.files.length} file(s); no plan repair was needed.`
        : 'No model plan to repair.'
    )
  );

  const verificationStartedAtMs = Date.now();
  const project = createBuildProject({
    ...projectParams,
    buildStartedAtMs,
    generatedFiles: repaired ? repaired.files : undefined,
  });
  const verificationEndedAtMs = Date.now();
  const ranChecks = project.checks.filter((check) => check.status !== 'not-run').length;
  steps.push(
    timingStep(
      'verification',
      'Verification checks and automatic repair',
      verificationStartedAtMs,
      verificationEndedAtMs,
      project.status === 'failed' ? 'failed' : 'ok',
      `${ranChecks} of ${project.checks.length} checks ran; ${project.repairs.length} repair(s).`
    )
  );
  const buildEndedAtMs = Date.now();
  project.timings = buildTimings(buildStartedAtMs, buildEndedAtMs, steps);

  project.generationSource = outcome.source;
  if (outcome.source === 'model') {
    project.generationModel = outcome.model;
    project.generationNote = `File plan and contents generated by ${outcome.model} in ${outcome.latencyMs}ms, then checked by the checks that ran.`;
  } else {
    project.generationNote =
      outcome.failureReason ?? 'Used the deterministic template tree because the model was unavailable.';
  }

  project.logs.unshift({
    id: `log-generation-${params.id}`,
    timestamp: new Date().toISOString(),
    level: outcome.source === 'model' ? 'success' : 'warn',
    agentId: 'ai-integration-agent',
    message:
      outcome.source === 'model'
        ? `Generated ${outcome.files.length} project files with ${outcome.model} and submitted them to the verification checks.`
        : `Model generation unavailable (${outcome.failureReason ?? 'no model reply'}); used the deterministic template tree.`,
    durationMs: outcome.latencyMs,
  });

  if (repaired && repaired.changes.length > 0) {
    project.logs.unshift({
      id: `log-repair-${params.id}`,
      timestamp: new Date().toISOString(),
      level: 'info',
      agentId: 'review-repair-agent',
      message: `Repaired the model plan before verification: ${repaired.changes.join('; ')}.`,
      durationMs: Math.max(0, repairEndedAtMs - repairStartedAtMs),
    });
  }

  if (feedback) {
    project.logs.unshift({
      id: `log-feedback-${params.id}`,
      timestamp: new Date().toISOString(),
      level: outcome.source === 'model' ? 'info' : 'warn',
      agentId: 'review-repair-agent',
      message:
        outcome.source === 'model'
          ? 'Included GitHub pull request review comments and failed check details in the model prompt.'
          : 'GitHub pull request feedback was requested, but model generation was unavailable. Review the fallback build before pushing.',
      durationMs: 0,
    });
  }

  return project;
}

/**
 * Improves a saved project with a model. The model returns only changed or new
 * files; every other file is kept byte for byte, so an imported repository is
 * never replaced by the Next.js template. When the model is unavailable the
 * files stay unchanged and the log says why.
 */
export async function improveBuildProjectWithModel(
  params: Parameters<typeof createBuildProject>[0] & {
    existingProject: BuildProject;
    feedback?: string;
  },
  options?: { chat?: ModelChatFn; model?: string }
): Promise<{ project: BuildProject; improvedFilePaths: string[] }> {
  const buildStartedAtMs = Date.now();
  const steps: BuildTimingStep[] = [];
  const { existingProject, feedback: rawFeedback, ...projectParams } = params;
  const feedback = rawFeedback?.trim() || '';
  const key = (process.env.OLLAMA_API_KEY ?? '').trim();
  const hasOllamaKey = Boolean(key && key !== 'MY_OLLAMA_API_KEY');
  // Improvements use the saved Review & Repair agent settings.
  const improvementModel = assignedModelFor(
    params.agentsCatalog,
    'review-repair-agent',
    options?.model
  );
  const improvementSystemPrompt = systemPromptFor(params.agentsCatalog, 'review-repair-agent');

  const generate = () =>
    generateModelImprovementWithModel(
      {
        projectName: params.name,
        prompt: params.prompt,
        projectType: params.projectType,
        ...(feedback ? { feedback } : {}),
        files: existingProject.files,
      },
      {
        chat: options?.chat ?? (hasOllamaKey ? ollamaModelChat : undefined),
        model: improvementModel,
        systemPrompt: improvementSystemPrompt,
      }
    );

  const generationStartedAtMs = Date.now();
  let outcome = await generate();
  if (outcome.source !== 'model' && outcome.retryable) {
    outcome = await generate();
  }
  const generationEndedAtMs = Date.now();
  steps.push(
    timingStep(
      'model-improvement',
      'Model improvement call',
      generationStartedAtMs,
      generationEndedAtMs,
      outcome.source === 'model' ? 'ok' : 'skipped',
      outcome.source === 'model'
        ? `${outcome.model} returned a patch; provider call ${outcome.latencyMs}ms.`
        : outcome.failureReason ?? 'Improvement model unavailable.'
    )
  );

  const patchStartedAtMs = Date.now();
  const changedPaths: string[] = [];
  let files = existingProject.files;
  if (outcome.source === 'model') {
    const existingByPath = new Map(existingProject.files.map((file) => [file.path, file]));
    for (const payload of outcome.files) {
      const existingFile = existingByPath.get(payload.path);
      if (existingFile?.content === payload.content) continue;
      if (existingFile) {
        files = applyControlledFilePatch(
          files,
          payload.path,
          payload.ownerAgentId,
          payload.content,
          payload.summary
        ).updatedFiles;
      } else {
        const [created] = materializeProjectFiles([payload]);
        if (created) files = [...files, created];
      }
      changedPaths.push(payload.path);
    }
  }
  const patchEndedAtMs = Date.now();
  steps.push(
    timingStep(
      'file-patch',
      'Apply model file changes',
      patchStartedAtMs,
      patchEndedAtMs,
      outcome.source === 'model' ? 'ok' : 'skipped',
      outcome.source === 'model'
        ? `${changedPaths.length} file(s) changed; ${files.length} file(s) kept in total.`
        : 'Existing files were kept unchanged.'
    )
  );

  const verificationStartedAtMs = Date.now();
  const fresh = createBuildProject({
    ...projectParams,
    id: existingProject.id,
    name: existingProject.name,
    prompt: params.prompt,
    projectType: params.projectType,
    profile: params.profile,
    concurrencyLimit: params.concurrencyLimit,
    agentsCatalog: params.agentsCatalog,
    buildStartedAtMs,
    generatedFiles: files,
  });
  const verificationEndedAtMs = Date.now();
  const ranChecks = fresh.checks.filter((check) => check.status !== 'not-run').length;
  steps.push(
    timingStep(
      'verification',
      'Verification checks and automatic repair',
      verificationStartedAtMs,
      verificationEndedAtMs,
      fresh.status === 'failed' ? 'failed' : 'ok',
      `${ranChecks} of ${fresh.checks.length} checks ran; ${fresh.repairs.length} repair(s).`
    )
  );

  const now = new Date().toISOString();
  const logs: BuildLogEntry[] = [];
  if (outcome.source === 'model') {
    logs.push({
      id: `log-improvement-${Date.now()}`,
      timestamp: now,
      level: changedPaths.length > 0 ? 'success' : 'warn',
      agentId: 'review-repair-agent',
      message:
        changedPaths.length > 0
          ? `Improved ${changedPaths.length} file(s) with ${outcome.model}: ${changedPaths.join(', ')}. Other files were kept unchanged.`
          : `The model (${outcome.model}) returned no file changes. Existing files were kept unchanged.`,
      durationMs: outcome.latencyMs,
    });
  } else {
    logs.push({
      id: `log-improvement-${Date.now()}`,
      timestamp: now,
      level: 'warn',
      agentId: 'ai-integration-agent',
      message: `Improvement model unavailable (${outcome.failureReason ?? 'no model reply'}). Existing files were kept unchanged.`,
      durationMs: outcome.latencyMs,
    });
  }
  if (feedback) {
    logs.push({
      id: `log-improvement-feedback-${Date.now()}`,
      timestamp: now,
      level: outcome.source === 'model' ? 'info' : 'warn',
      agentId: 'review-repair-agent',
      message:
        outcome.source === 'model'
          ? 'Included GitHub pull request feedback in the improvement prompt.'
          : 'GitHub pull request feedback was requested, but the improvement model was unavailable. Existing files were kept unchanged.',
      durationMs: 0,
    });
  }
  const staticChecks = fresh.checks.filter((check) => check.status !== 'not-run').length;
  logs.push({
    id: `log-improvement-checks-${Date.now()}`,
    timestamp: now,
    level: 'info',
    agentId: 'testing-agent',
    message: `Re-ran ${staticChecks} of ${fresh.checks.length} verification checks on ${files.length} file(s).`,
    durationMs: Math.max(0, verificationEndedAtMs - verificationStartedAtMs),
  });
  const buildEndedAtMs = Date.now();
  const timings = buildTimings(buildStartedAtMs, buildEndedAtMs, steps);

  const existingBase: BuildProject = { ...existingProject };
  delete existingBase.sandboxVerification;
  delete existingBase.sandboxRunRequestedAt;
  delete existingBase.sandboxDispatchError;

  const project: BuildProject = {
    ...existingBase,
    ...fresh,
    timings,
    id: existingProject.id,
    name: existingProject.name,
    prompt: params.prompt,
    createdAt: existingProject.createdAt,
    updatedAt: now,
    files,
    repairs: existingProject.repairs,
    logs: [...logs, ...existingProject.logs].slice(0, 200),
    deployments: existingProject.deployments,
    checkpointVersion: existingProject.checkpointVersion,
    ...(existingProject.importedFromGithub
      ? { importedFromGithub: existingProject.importedFromGithub }
      : {}),
    generationSource: outcome.source,
    generationModel: outcome.source === 'model' ? outcome.model : undefined,
    generationNote:
      outcome.source === 'model'
        ? changedPaths.length > 0
          ? `Model ${outcome.model} patched ${changedPaths.length} of ${existingProject.files.length} existing file(s) in ${outcome.latencyMs}ms; ${files.length} file(s) total.`
          : `Model ${outcome.model} returned no file changes in ${outcome.latencyMs}ms; existing files were kept.`
        : (outcome.failureReason ?? 'Improvement model unavailable; existing files were kept unchanged.'),
  };

  return { project, improvedFilePaths: changedPaths };
}
