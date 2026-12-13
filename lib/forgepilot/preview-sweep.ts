export interface PreviewScriptInfo {
  name: string;
  /** Cloudflare's last modified time, null when it did not report one. */
  modifiedAt: string | null;
}

export interface PreviewSweepInput {
  /** Preview Worker names this workspace owns. */
  owned: Set<string>;
  /** Names of projects this workspace has not deleted. */
  live: Set<string>;
  /** What Cloudflare reports for the whole account. */
  scripts: PreviewScriptInfo[];
  maxAgeDays: number;
  now: number;
  /** Most Workers one sweep deletes; a request has limited subrequests. */
  limit?: number;
}

export const PREVIEW_MAX_AGE_DAYS = 30;
export const PREVIEW_SWEEP_LIMIT = 50;

/**
 * Picks the preview Workers a sweep may delete: only names this workspace
 * owns, and then only when the project was deleted or the last publish is older
 * than the limit. A Worker whose publish time Cloudflare omitted is kept, since
 * its age cannot be proven.
 */
export function selectPreviewSweep(input: PreviewSweepInput): string[] {
  const cutoff = input.now - input.maxAgeDays * 24 * 60 * 60 * 1000;
  const picked: string[] = [];

  for (const script of input.scripts) {
    if (!input.owned.has(script.name)) continue;

    if (!input.live.has(script.name)) {
      picked.push(script.name);
      continue;
    }

    if (!script.modifiedAt) continue;
    const modified = Date.parse(script.modifiedAt);
    if (Number.isNaN(modified) || modified >= cutoff) continue;

    picked.push(script.name);
  }

  return picked.sort().slice(0, input.limit ?? PREVIEW_SWEEP_LIMIT);
}

export interface PreviewCeiling {
  allowed: boolean;
  used: number;
  limit: number;
  /** When a sweep could free a slot; 0 while the workspace is under the cap. */
  retryAfterSeconds: number;
}

/**
 * Checks a workspace's preview count against its share of the account's Worker
 * limit. This is a plain check, not a locked reservation: the count lives at
 * Cloudflare, so a row lock could never make it atomic (a sweep or another
 * machine can delete a preview while the lock is held). A simultaneous double
 * publish can overshoot by one, which matters nothing against a share that is
 * far below the account limit.
 *
 * A refusal names when the sweep could free a slot: the moment the oldest
 * preview this workspace owns passes the sweep age. A slot held by a preview
 * with no publish time is reported an hour out.
 */
export function previewCeiling(input: {
  scripts: PreviewScriptInfo[];
  owned: Set<string>;
  limit: number;
  maxAgeDays: number;
  now: number;
}): PreviewCeiling {
  const ownedScripts = input.scripts.filter((script) =>
    input.owned.has(script.name)
  );
  const used = ownedScripts.length;
  if (used < input.limit) {
    return { allowed: true, used, limit: input.limit, retryAfterSeconds: 0 };
  }

  const ageMs = input.maxAgeDays * 24 * 60 * 60 * 1000;
  let freeableAt = Number.POSITIVE_INFINITY;
  for (const script of ownedScripts) {
    if (!script.modifiedAt) continue;
    const modified = Date.parse(script.modifiedAt);
    if (Number.isNaN(modified)) continue;
    freeableAt = Math.min(freeableAt, modified + ageMs);
  }

  const retryAfterSeconds = Number.isFinite(freeableAt)
    ? Math.max(60, Math.ceil((freeableAt - input.now) / 1000))
    : 60 * 60;

  return {
    allowed: false,
    used,
    limit: input.limit,
    retryAfterSeconds,
  };
}
