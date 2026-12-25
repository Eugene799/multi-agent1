import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TWO_FACTOR_ISSUER = 'ForgePilot';
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW_STEPS = 1;
export const LOGIN_CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const LOGIN_CHALLENGE_MAX_ATTEMPTS = 5;
export const RECOVERY_CODE_COUNT = 10;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer | null {
  const clean = String(input ?? '')
    .toUpperCase()
    .replace(/[\s=]/g, '');
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpStepAt(timeMs: number): number {
  return Math.floor(timeMs / 1000 / TOTP_PERIOD_SECONDS);
}

export function totpCodeForStep(secret: string, step: number): string {
  const key = base32Decode(secret);
  if (!key) throw new Error('Invalid two-factor secret.');
  const counter = Buffer.alloc(8);
  const high = Math.floor(step / 0x100000000);
  counter.writeUInt32BE(high >>> 0, 0);
  counter.writeUInt32BE(step >>> 0, 4);
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function normalizeTotpCode(raw: string): string {
  return String(raw ?? '').replace(/\s+/g, '');
}

export function looksLikeTotpCode(raw: string): boolean {
  return /^\d{6}$/.test(normalizeTotpCode(raw));
}

/**
 * Checks a 6-digit authenticator code for the current 30-second step or one
 * step on either side. Returns the matched step, or null when no step matches.
 * A code at or before `minStep` is refused, so one code cannot sign in twice.
 */
export function verifyTotpCode(
  secret: string,
  rawCode: string,
  options: { time?: number; window?: number; minStep?: number } = {}
): number | null {
  const code = normalizeTotpCode(rawCode);
  if (!/^\d{6}$/.test(code)) return null;
  if (!base32Decode(secret)) return null;
  const now = options.time ?? Date.now();
  const window = options.window ?? TOTP_WINDOW_STEPS;
  const current = totpStepAt(now);
  const minStep = typeof options.minStep === 'number' ? options.minStep : null;
  const expected = Buffer.from(code, 'utf8');
  for (let offset = -window; offset <= window; offset += 1) {
    const step = current + offset;
    if (step < 0) continue;
    if (minStep !== null && step <= minStep) continue;
    const candidate = Buffer.from(totpCodeForStep(secret, step), 'utf8');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return step;
  }
  return null;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  const seen = new Set<string>();
  while (codes.length < count) {
    const bytes = randomBytes(10);
    let raw = '';
    for (const byte of bytes) raw += BASE32_ALPHABET[byte & 31];
    const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    if (seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes;
}

export function normalizeRecoveryCode(raw: string): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(userId: string, code: string): string {
  return createHash('sha256')
    .update(`forgepilot:recovery-code:v1:${userId}:${normalizeRecoveryCode(code)}`)
    .digest('hex');
}

export function hashChallengeToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function buildOtpauthUri(email: string, secret: string): string {
  const label = encodeURIComponent(`${TWO_FACTOR_ISSUER}:${email}`);
  const params = new URLSearchParams({
    secret,
    issuer: TWO_FACTOR_ISSUER,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
