import { NextResponse } from 'next/server';
import {
  DEFAULT_E2E_PROJECT_NAME,
  DEFAULT_E2E_PROMPT,
  executeFullStackE2EBuild,
} from '@/lib/forgepilot/e2e-runner';
import type { BuildProfileId, ProjectType } from '@/lib/forgepilot/types';

export async function POST(request: Request) {
  let body: {
    projectName?: string;
    prompt?: string;
    projectType?: ProjectType;
    profile?: BuildProfileId;
    concurrencyLimit?: number;
  } = {};

  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const result = await executeFullStackE2EBuild({
    projectName: body.projectName || DEFAULT_E2E_PROJECT_NAME,
    prompt: body.prompt || DEFAULT_E2E_PROMPT,
    projectType: body.projectType || 'fullstack-web-app',
    profile: body.profile || 'quick',
    concurrencyLimit: body.concurrencyLimit,
  });

  return NextResponse.json(result, {
    status: result.project.status === 'failed' ? 502 : 200,
  });
}
