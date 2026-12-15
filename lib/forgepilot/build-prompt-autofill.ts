import { BUILD_PROFILES } from './config';
import type { BuildProfileId, ProjectType } from './types';

export interface BuildPromptAutofill {
  name: string;
  projectType: ProjectType;
  profile: BuildProfileId;
  concurrency: number;
}

const PROJECT_TYPE_SIGNALS: Record<ProjectType, RegExp[]> = {
  'fullstack-web-app': [/\b(full[- ]stack|web app|web application|portal|platform)\b/i],
  'marketing-website': [/\b(marketing|landing page|product launch|brand website|seo)\b/i],
  'blog-content-site': [/\b(blog|publication|editorial|article site|content site|newsletter)\b/i],
  'sales-funnel': [/\b(sales funnel|conversion funnel|lead capture|lead generation|booking funnel|checkout flow)\b/i],
  'saas-starter': [/\b(saas|multi[- ]tenant|tenant isolation|subscription platform|developer api)\b/i],
  'ai-powered-app': [/\b(ai[- ]powered|artificial intelligence|machine learning|\bllm\b|chatbot|copilot|risk analyzer)\b/i],
  'business-ops-dashboard': [/\b(erp|operations console|ops dashboard|procurement|inventory|supply chain|vendor reconciliation)\b/i],
};

const ACRONYMS: Record<string, string> = {
  ai: 'AI', api: 'API', b2b: 'B2B', b2c: 'B2C', ci: 'CI', crm: 'CRM', erp: 'ERP', llm: 'LLM', oauth: 'OAuth', ops: 'Ops', saas: 'SaaS', seo: 'SEO', sql: 'SQL', ui: 'UI', ux: 'UX',
};

function titleCaseProjectName(value: string): string {
  return value
    .replace(/\b\w+\b/g, (word) => ACRONYMS[word.toLowerCase()] ?? `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function inferProjectName(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim().replace(/^#{1,6}\s*/, '') ?? '';
  let candidate = firstLine;
  if (candidate.length > 80 || !candidate) candidate = prompt;

  candidate = candidate
    .replace(/^(?:please\s+)?(?:build|create|make|develop|design|implement|generate)\s+(?:me\s+)?(?:a|an|the|new)\s+/i, '')
    .split(/\s+(?:with|that|which|including|featuring|using|where|so\s+users\s+can|so\s+that)\b|[,:;.!?\n]/i, 1)[0]
    .replace(/^(?:a|an|the|new)\s+/i, '')
    .split(/\s+/)
    .slice(0, 7)
    .join(' ');

  const name = titleCaseProjectName(candidate);
  return name.length >= 3 ? name : 'New Project';
}

function inferProjectType(prompt: string): ProjectType {
  const scores = (Object.entries(PROJECT_TYPE_SIGNALS) as [ProjectType, RegExp[]][])
    .map(([type, signals]) => ({ type, score: signals.reduce((score, signal) => score + Number(signal.test(prompt)), 0) }))
    .sort((left, right) => right.score - left.score || Number(left.type === 'fullstack-web-app') - Number(right.type === 'fullstack-web-app'));
  return scores[0]?.score ? scores[0].type : 'fullstack-web-app';
}

function inferProfile(prompt: string): BuildProfileId {
  if (/\b(enterprise|multi[- ]tenant|microservices?|distributed|high[- ]availability|production[- ]ready|full[- ]stack platform)\b/i.test(prompt)) {
    return 'advanced';
  }
  if (/\b(authentication|authorization|role[- ]based|database|postgres(?:ql)?|api|integrations?|payments?|billing|audit logs?|team workspaces?)\b/i.test(prompt)) {
    return 'standard';
  }
  return 'quick';
}

export function inferBuildFormFromPrompt(prompt: string): BuildPromptAutofill {
  const projectType = inferProjectType(prompt);
  const profile = inferProfile(prompt);
  return {
    name: inferProjectName(prompt),
    projectType,
    profile,
    concurrency: BUILD_PROFILES[profile].defaultConcurrency,
  };
}
