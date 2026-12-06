import type { DeploymentRecord } from './types';

export interface LedgerDetail {
  /** The live URL, only when it is an https URL the row can link to. */
  url?: string;
  /** The verification time in UTC, only when it parses as a date. */
  verifiedAtLabel?: string;
}

/**
 * What a ledger row shows for one deployment record. A record from an older
 * publish may carry no URL or no verification time, and a stored value that
 * does not parse is left out rather than shown as an empty link or
 * "Invalid Date".
 */
export function ledgerDetail(
  record: Pick<DeploymentRecord, 'url' | 'verifiedAt'>
): LedgerDetail {
  const url =
    typeof record.url === 'string' && /^https:\/\/\S+$/.test(record.url)
      ? record.url
      : undefined;

  const verified =
    typeof record.verifiedAt === 'string' ? Date.parse(record.verifiedAt) : NaN;
  const verifiedAtLabel = Number.isNaN(verified)
    ? undefined
    : `Verified ${new Date(verified).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

  return { url, verifiedAtLabel };
}
