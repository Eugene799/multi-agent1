import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { INITIAL_AGENTS } from './config';
import {
  runDynamicSwarmSequentially,
  spawnDynamicAgentSwarm,
  type DynamicSwarmAgentInstance,
} from './software-factory';

test('Dynamic Agent Swarm runs one task at a time and marks failures', async () => {
  const instances = spawnDynamicAgentSwarm('Harden booking concurrency', INITIAL_AGENTS);
  const calls: string[] = [];
  const updates = new Map<
    string,
    Array<{
      status: DynamicSwarmAgentInstance['status'];
      durationMs: number;
      startedAt: number;
    }>
  >();
  let inFlight = 0;
  let maxInFlight = 0;
  let clock = 1000;

  const result = await runDynamicSwarmSequentially({
    instances,
    agents: INITIAL_AGENTS,
    now: () => clock,
    runTask: async (agent) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push(agent.id);
      clock += 25;
      try {
        await Promise.resolve();
        if (agent.id === 'backend-engineer') {
          return { ok: false };
        }
        if (agent.id === 'accessibility') {
          throw new Error('Model request failed');
        }
        return { ok: true };
      } finally {
        inFlight -= 1;
      }
    },
    onStatusChange: (instanceId, status, durationMs, startedAt) => {
      const list = updates.get(instanceId) ?? [];
      list.push({ status, durationMs, startedAt });
      updates.set(instanceId, list);
    },
  });

  assert.deepEqual(calls, [
    'database-engineer',
    'backend-engineer',
    'accessibility',
    'review-repair-agent',
  ]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(result, { succeeded: 2, failed: 2 });
  assert.deepEqual(
    instances.map((instance) => updates.get(instance.id)),
    [
      [
        { status: 'executing', durationMs: 0, startedAt: 1000 },
        { status: 'completed-and-terminated', durationMs: 25, startedAt: 1000 },
      ],
      [
        { status: 'executing', durationMs: 0, startedAt: 1025 },
        { status: 'failed', durationMs: 25, startedAt: 1025 },
      ],
      [
        { status: 'executing', durationMs: 0, startedAt: 1050 },
        { status: 'failed', durationMs: 25, startedAt: 1050 },
      ],
      [
        { status: 'executing', durationMs: 0, startedAt: 1075 },
        { status: 'completed-and-terminated', durationMs: 25, startedAt: 1075 },
      ],
    ]
  );
});

test('the software factory result has no preview approval without a real approval record', () => {
  const viewSource = fs.readFileSync(
    path.join(process.cwd(), 'components/forgepilot/SoftwareFactoryView.tsx'),
    'utf8'
  );
  const typeSource = fs.readFileSync(
    path.join(process.cwd(), 'lib/forgepilot/software-factory.ts'),
    'utf8'
  );
  assert.doesNotMatch(viewSource, /previewApproved/);
  assert.doesNotMatch(typeSource, /previewApproved/);
});

test('Dynamic Agent Swarm marks an unavailable specialist as failed without calling a model', async () => {
  const instances = spawnDynamicAgentSwarm('Check missing specialist', INITIAL_AGENTS).slice(0, 1);
  const updates: Array<{ status: string; durationMs: number }> = [];
  let called = false;
  let clock = 50;

  const result = await runDynamicSwarmSequentially({
    instances,
    agents: [],
    runTask: async () => {
      called = true;
      return { ok: true };
    },
    onStatusChange: (_instanceId, status, durationMs) => {
      updates.push({ status, durationMs });
    },
    now: () => {
      clock += 5;
      return clock;
    },
  });

  assert.equal(called, false);
  assert.deepEqual(result, { succeeded: 0, failed: 1 });
  assert.deepEqual(updates, [
    { status: 'executing', durationMs: 0 },
    { status: 'failed', durationMs: 5 },
  ]);
});
