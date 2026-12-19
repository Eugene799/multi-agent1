import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  totpCodeForStep,
  totpStepAt,
  verifyTotpCode,
} from './two-factor';

const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));

test('base32 encodes and decodes the RFC 6238 test secret', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(base32Decode(RFC_SECRET)?.toString('ascii'), '12345678901234567890');
  const random = generateTotpSecret();
  assert.match(random, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(random)?.length, 20);
  assert.equal(base32Decode('not base32!'), null);
});

test('authenticator codes match the RFC 6238 SHA-1 vectors', () => {
  const vectors: Array<[number, string]> = [
    [59, '287082'],
    [1111111109, '081804'],
    [1234567890, '005924'],
  ];
  for (const [seconds, expected] of vectors) {
    const step = totpStepAt(seconds * 1000);
    assert.equal(totpCodeForStep(RFC_SECRET, step), expected, `T=${seconds}`);
  }
});

test('a code is accepted for one step on either side and never twice', () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000_000;
  const step = totpStepAt(now);
  const current = totpCodeForStep(secret, step);

  assert.equal(verifyTotpCode(secret, current, { time: now }), step);
  assert.equal(verifyTotpCode(secret, current.replace(/(\d{3})(\d{3})/, '$1 $2'), { time: now }), step);
  assert.equal(verifyTotpCode(secret, totpCodeForStep(secret, step + 1), { time: now }), step + 1);
  assert.equal(verifyTotpCode(secret, totpCodeForStep(secret, step - 1), { time: now }), step - 1);
  assert.equal(verifyTotpCode(secret, totpCodeForStep(secret, step + 2), { time: now }), null);
  assert.equal(verifyTotpCode(secret, current, { time: now, minStep: step }), null);
  assert.equal(verifyTotpCode(secret, current, { time: now, minStep: step - 1 }), step);
  assert.equal(verifyTotpCode(secret, 'abcdef', { time: now }), null);
  assert.equal(verifyTotpCode('not-base32', '123456', { time: now }), null);
});

test('recovery codes are unique, formatted, and hash the same after normalization', () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const code of codes) assert.match(code, /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);

  const code = codes[0];
  assert.equal(normalizeRecoveryCode(code.toLowerCase().replace('-', ' ')), normalizeRecoveryCode(code));
  assert.equal(
    hashRecoveryCode('usr_a', code.toLowerCase()),
    hashRecoveryCode('usr_a', code.replace('-', ' '))
  );
  assert.notEqual(hashRecoveryCode('usr_a', code), hashRecoveryCode('usr_b', code));
});

test('the otpauth link names the issuer, account and parameters', () => {
  const secret = generateTotpSecret();
  const uri = buildOtpauthUri('ada@team.dev', secret);
  assert.match(uri, /^otpauth:\/\/totp\/ForgePilot%3Aada%40team\.dev\?/);
  const parsed = new URL(uri);
  assert.equal(parsed.searchParams.get('secret'), secret);
  assert.equal(parsed.searchParams.get('issuer'), 'ForgePilot');
  assert.equal(parsed.searchParams.get('digits'), '6');
  assert.equal(parsed.searchParams.get('period'), '30');
});
