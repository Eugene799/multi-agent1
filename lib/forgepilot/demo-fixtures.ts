import { INITIAL_AGENTS } from './config';
import { createBuildProject } from './engine';
import type { AgentDefinition, BuildProject } from './types';

/**
 * Test-only demo projects. Runtime code and the first-run seed must not use
 * this module: these four builds exist only for unit tests that need a set of
 * stored projects to work on. The ids match the old seeded rows so cleanup
 * tests can name them.
 */
export function createInitialProjects(
  agentsCatalog: AgentDefinition[] = INITIAL_AGENTS
): BuildProject[] {
  return [
    createBuildProject({
      id: 'proj-sla-portal',
      name: 'Sentinel SLA & Incident Portal',
      prompt:
        'Build a customer onboarding & SLA tracking portal with team workspaces, role-based access, PostgreSQL schema migrations, and webhook alerts.',
      projectType: 'fullstack-web-app',
      profile: 'quick',
      concurrencyLimit: 6,
      agentsCatalog,
    }),
    createBuildProject({
      id: 'proj-contract-ai',
      name: 'ClauseGuard AI Risk Analyzer',
      prompt:
        'Build a contract clause risk analyzer that extracts obligations into structured tables using server-side Ollama Cloud routing and redline export.',
      projectType: 'ai-powered-app',
      profile: 'quick',
      concurrencyLimit: 6,
      agentsCatalog,
    }),
    createBuildProject({
      id: 'proj-apex-robotics',
      name: 'Apex Robotics Industrial Launch',
      prompt:
        'Create a B2B industrial robotics product launch website with interactive spec comparison, ROI calculator, and structured JSON-LD schema.',
      projectType: 'marketing-website',
      profile: 'quick',
      concurrencyLimit: 6,
      agentsCatalog,
    }),
    createBuildProject({
      id: 'proj-global-erp',
      name: 'OmniSupply Global Procurement Suite',
      prompt:
        'Build a multi-region supply chain procurement & vendor reconciliation system with full 16-agent security audit, database migrations, and CI/CD packaging.',
      projectType: 'business-ops-dashboard',
      profile: 'advanced',
      concurrencyLimit: 12,
      agentsCatalog,
    }),
  ];
}
