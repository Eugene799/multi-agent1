export const TURNSTILE_ACTIONS = {
  signup: 'signup',
  resendVerification: 'resend_verification',
  forgotPassword: 'forgot_password',
} as const;

export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[keyof typeof TURNSTILE_ACTIONS];
