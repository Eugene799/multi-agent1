import { NextResponse } from 'next/server';
import { readPlatformState, writePlatformState } from '@/lib/forgepilot/store';
import { validatePlatformState } from '@/lib/forgepilot/state-validation';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  try {
    const state = readPlatformState();
    return NextResponse.json(state, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('Failed to read platform state', error);
    return NextResponse.json(
      { error: 'Could not load the workspace state. Please retry.' },
      { status: 503 }
    );
  }
}

export async function POST(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  const result = validatePlatformState(payload);
  if (!result.ok) {
    return NextResponse.json(
      { error: 'Workspace state failed validation.', issues: result.issues },
      { status: 400 }
    );
  }

  try {
    const saved = writePlatformState(result.state);
    return NextResponse.json({ ok: true, updatedAt: saved.updatedAt });
  } catch (error) {
    console.error('Failed to save platform state', error);
    return NextResponse.json(
      { error: 'Could not save the workspace state. Please retry.' },
      { status: 503 }
    );
  }
}
