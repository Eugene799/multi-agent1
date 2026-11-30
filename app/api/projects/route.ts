import { NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { INITIAL_AGENTS } from '@/lib/forgepilot/config';
import { createInitialProjects } from '@/lib/forgepilot/engine';
import type { AgentDefinition, BuildProject } from '@/lib/forgepilot/types';

const STATE_FILE_PATH = path.join(process.cwd(), '.forgepilot-state.json');

interface PersistedPlatformState {
  agents: AgentDefinition[];
  projects: BuildProject[];
  concurrencyLimit: number;
  retentionDays: number;
  updatedAt: string;
}

function loadStateFromDisk(): PersistedPlatformState {
  try {
    if (fs.existsSync(STATE_FILE_PATH)) {
      const raw = fs.readFileSync(STATE_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as PersistedPlatformState;
      if (
        Array.isArray(parsed.agents) &&
        parsed.agents.length === INITIAL_AGENTS.length &&
        Array.isArray(parsed.projects)
      ) {
        return parsed;
      }
    }
  } catch {
    // Fall back to fresh default state if corrupted
  }

  const initial: PersistedPlatformState = {
    agents: INITIAL_AGENTS,
    projects: createInitialProjects(INITIAL_AGENTS),
    concurrencyLimit: 6,
    retentionDays: 90,
    updatedAt: new Date().toISOString(),
  };

  try {
    fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(initial, null, 2), 'utf8');
  } catch {
    // Ignore write failure on read-only fs
  }
  return initial;
}

function saveStateToDisk(state: PersistedPlatformState) {
  try {
    fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // Ignore write failure if filesystem is read-only
  }
}

export async function GET() {
  const state = loadStateFromDisk();
  return NextResponse.json(state);
}

export async function POST(request: Request) {
  try {
    const incoming = (await request.json()) as Partial<PersistedPlatformState>;
    const current = loadStateFromDisk();

    const updated: PersistedPlatformState = {
      agents:
        Array.isArray(incoming.agents) &&
        incoming.agents.length === INITIAL_AGENTS.length
          ? incoming.agents
          : current.agents,
      projects: Array.isArray(incoming.projects)
        ? incoming.projects
        : current.projects,
      concurrencyLimit:
        typeof incoming.concurrencyLimit === 'number'
          ? Math.min(16, Math.max(1, incoming.concurrencyLimit))
          : current.concurrencyLimit,
      retentionDays:
        typeof incoming.retentionDays === 'number'
          ? incoming.retentionDays
          : current.retentionDays,
      updatedAt: new Date().toISOString(),
    };

    saveStateToDisk(updated);
    return NextResponse.json(updated);
  } catch {
    return NextResponse.json(
      { error: 'Invalid state payload' },
      { status: 400 }
    );
  }
}
