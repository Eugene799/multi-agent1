import type { AgentId } from './types';

export const AGENT_SWARM_SPECIALISTS: Array<{
  id: string;
  title: string;
  agentId: AgentId;
  model: string;
  focus: string;
}> = [
  {
    id: 'database',
    title: 'Database specialist',
    agentId: 'database-engineer',
    model: 'kimi-k2.7-code',
    focus: 'data model, transactions, consistency, and migrations',
  },
  {
    id: 'backend',
    title: 'Backend specialist',
    agentId: 'backend-engineer',
    model: 'glm-5.3-flash',
    focus: 'API behavior, security boundaries, reliability, and failure handling',
  },
  {
    id: 'quality',
    title: 'Quality and accessibility specialist',
    agentId: 'accessibility',
    model: 'deepseek-v4.1-flash',
    focus: 'testability, accessibility, edge cases, and user impact',
  },
  {
    id: 'testing',
    title: 'Testing specialist',
    agentId: 'testing-agent',
    model: 'qwen2.5-coder:32b',
    focus: 'test coverage, meaningful assertions, and repeatable verification',
  },
];
