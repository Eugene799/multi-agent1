import {
  APP_SETTINGS_KEY_ENV,
  AppSettingsError,
  resolveAppSettingsKey,
  rotateAppSettingsKey,
  type RotateAppSettingsKeyResult,
} from './app-settings';
import {
  reissueProductionReleaseAppEnvTokens,
  type ReissueProductionReleaseAppEnvTokensInput,
  type ReissueProductionReleaseAppEnvTokensResult,
} from './production-releases';

export interface RotateAppSecretsInput {
  env?: Record<string, string | undefined>;
  /** New primary key. Defaults to the resolved environment key. */
  encryptionKey?: string;
  /** Previous fallback key. Defaults to the resolved environment old key. */
  oldEncryptionKey?: string | null;
  /** When set, active production Workers receive their rewritten release modules. */
  uploadActive?: ReissueProductionReleaseAppEnvTokensInput['uploadActive'];
  /** Set false to re-encrypt saved values without touching release tokens. */
  reissueTokens?: boolean;
}

export interface RotateAppSecretsResult {
  settings: RotateAppSettingsKeyResult;
  releaseTokens: ReissueProductionReleaseAppEnvTokensResult | null;
  ok: boolean;
}

/**
 * Completes one app secrets key rotation while the previous key is configured
 * as a fallback: re-encrypts saved values with the new key and reissues signed
 * app tokens in stored production release artifacts. With uploadActive set, it
 * also re-uploads each active production Worker so its live script carries the
 * new token. Rows or releases that cannot be processed are reported and make
 * ok false, so the old key remains as a fallback until they are fixed.
 */
export async function rotateAppSecrets(
  input: RotateAppSecretsInput = {}
): Promise<RotateAppSecretsResult> {
  let encryptionKey = input.encryptionKey;
  let oldEncryptionKey = input.oldEncryptionKey;
  if (encryptionKey === undefined || oldEncryptionKey === undefined) {
    const resolved = resolveAppSettingsKey(input.env);
    if (encryptionKey === undefined) {
      if (resolved.error) {
        throw new AppSettingsError(
          resolved.error,
          'settings_not_configured',
          503
        );
      }
      encryptionKey = resolved.key;
    }
    if (oldEncryptionKey === undefined) {
      if (resolved.oldKeyError) {
        throw new AppSettingsError(
          resolved.oldKeyError,
          'settings_not_configured',
          503
        );
      }
      oldEncryptionKey = resolved.oldKey;
    }
  }
  if (!encryptionKey) {
    throw new AppSettingsError(
      `${APP_SETTINGS_KEY_ENV} is not configured. Set it as a Worker secret to rotate app settings.`,
      'settings_not_configured',
      503
    );
  }

  const settings = await rotateAppSettingsKey({
    encryptionKey,
    oldEncryptionKey,
  });
  let releaseTokens: ReissueProductionReleaseAppEnvTokensResult | null = null;
  if (input.reissueTokens !== false) {
    releaseTokens = await reissueProductionReleaseAppEnvTokens({
      encryptionKey,
      uploadActive: input.uploadActive ?? null,
    });
  }
  const ok =
    settings.unreadable.length === 0 &&
    (!releaseTokens ||
      (releaseTokens.failed.length === 0 &&
        releaseTokens.uploadFailures.length === 0));
  return { settings, releaseTokens, ok };
}
