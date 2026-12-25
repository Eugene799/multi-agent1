import {
  accountMailConfig,
  sendAccountEmail,
  type AccountMailConfig,
  type AccountMailResult,
} from './account-email';

export interface TeamInviteMailInput {
  to: string;
  workspaceName: string;
  inviterName: string;
  role: string;
  inviteUrl: string;
  expiresAt: number;
}

export function buildTeamInviteEmail(input: Omit<TeamInviteMailInput, 'to'>): {
  subject: string;
  text: string;
} {
  return {
    subject: `Join ${input.workspaceName} on ForgePilot`,
    text: [
      `${input.inviterName} invited you to join the ${input.workspaceName} workspace on ForgePilot as ${input.role}.`,
      '',
      'Open this link to accept the invite:',
      input.inviteUrl,
      '',
      'Sign in or create an account with this email address to accept.',
      `This invite expires at ${new Date(input.expiresAt).toISOString()}.`,
      'If you were not expecting this invite, ignore this email.',
    ].join('\n'),
  };
}

export async function sendTeamInviteEmail(
  input: TeamInviteMailInput,
  config: AccountMailConfig = accountMailConfig(),
  send: typeof fetch = fetch
): Promise<AccountMailResult> {
  const message = buildTeamInviteEmail(input);
  return sendAccountEmail(
    {
      kind: 'team_invite',
      to: input.to,
      subject: message.subject,
      text: message.text,
    },
    config,
    send
  );
}
