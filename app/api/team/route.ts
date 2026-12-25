import { NextResponse } from 'next/server';
import { readSessionCookie, resolveSession } from '@/lib/forgepilot/auth';
import { DATABASE_NOT_CONFIGURED_MESSAGE, isDatabaseNotConfigured } from '@/lib/forgepilot/db';
import { logError } from '@/lib/forgepilot/logger';
import { listTeamInvites, listTeamMembers, listUserWorkspaces } from '@/lib/forgepilot/team';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };

/** Lists workspace members, pending invites for managers, and the account's workspaces. */
export async function GET(request: Request) {
  const user = await resolveSession(readSessionCookie(request.headers.get('cookie')));
  if (!user) {
    return NextResponse.json(
      { error: 'Sign in to view the team.', code: 'unauthenticated' },
      { status: 401, headers }
    );
  }
  const canManage = user.role === 'owner' || user.role === 'admin';
  try {
    const [members, invites, workspaces] = await Promise.all([
      listTeamMembers(user.workspaceId),
      canManage ? listTeamInvites(user.workspaceId) : Promise.resolve([]),
      listUserWorkspaces(user.id),
    ]);
    return NextResponse.json(
      {
        workspace: { id: user.workspaceId, name: user.workspaceName },
        role: user.role,
        canManage,
        members: members.map((member) => ({
          ...member,
          isYou: member.userId === user.id,
        })),
        invites,
        workspaces,
      },
      { headers }
    );
  } catch (error) {
    if (isDatabaseNotConfigured(error)) {
      return NextResponse.json(
        { error: DATABASE_NOT_CONFIGURED_MESSAGE, code: 'database_not_configured' },
        { status: 503, headers }
      );
    }
    logError('team.list_failed', error, { workspaceId: user.workspaceId });
    return NextResponse.json(
      { error: 'Could not load the team. Please retry.' },
      { status: 503, headers }
    );
  }
}
