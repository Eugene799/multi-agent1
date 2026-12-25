export const DMARC_REPORT_DOMAIN = 'network-x-ai.win';
export const MAX_DMARC_MESSAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DMARC_XML_BYTES = 2 * 1024 * 1024;

export class DmarcParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DmarcParseError';
  }
}

export interface DmarcDkimAuth {
  domain: string;
  selector: string | null;
  result: string;
  humanResult: string | null;
}

export interface DmarcSpfAuth {
  domain: string;
  scope: string | null;
  result: string;
}

export interface DmarcRecord {
  sourceIp: string;
  count: number;
  disposition: string;
  dkim: string;
  spf: string;
  headerFrom: string;
  envelopeFrom: string | null;
  envelopeTo: string | null;
  reasons: string[];
  dkimAuth: DmarcDkimAuth[];
  spfAuth: DmarcSpfAuth[];
}

export interface DmarcPolicy {
  p: string | null;
  sp: string | null;
  pct: number | null;
  adkim: string | null;
  aspf: string | null;
  fo: string | null;
}

export interface DmarcReport {
  reportId: string;
  orgName: string;
  orgEmail: string | null;
  domain: string;
  dateBegin: number;
  dateEnd: number;
  policy: DmarcPolicy;
  records: DmarcRecord[];
}

export interface ExtractedDmarcReport {
  filename: string | null;
  xml: string;
}

const XML_PREFIX = '(?:[A-Za-z_][\\w.-]*:)?';

function elementPattern(tag: string): RegExp {
  return new RegExp(
    `<${XML_PREFIX}${tag}\\b[^>]*>([\\s\\S]*?)<\\/${XML_PREFIX}${tag}\\s*>`,
    'i'
  );
}

function firstBlock(xml: string, tag: string): string | null {
  const match = elementPattern(tag).exec(xml);
  return match ? match[1] : null;
}

function allBlocks(xml: string, tag: string): string[] {
  const pattern = new RegExp(elementPattern(tag).source, 'gi');
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null) blocks.push(match[1]);
  return blocks;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (whole, hex: string) => {
      const code = Number.parseInt(hex, 16);
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    })
    .replace(/&#(\d+);/g, (whole, digits: string) => {
      const code = Number.parseInt(digits, 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function cleanText(raw: string | null | undefined): string {
  if (!raw) return '';
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return decodeXmlEntities(withoutCdata.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function tagText(xml: string, tag: string): string | null {
  const value = cleanText(firstBlock(xml, tag));
  return value || null;
}

function requiredText(xml: string, tag: string, label: string): string {
  const value = tagText(xml, tag);
  if (!value) throw new DmarcParseError(`The DMARC report has no ${label}.`);
  return value;
}

function parseEpoch(raw: string | null, label: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new DmarcParseError(`The DMARC report has an invalid ${label}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new DmarcParseError(`The DMARC report has an invalid ${label}.`);
  }
  return value;
}

function parseCount(raw: string | null): number {
  if (raw === null) return 1;
  if (!/^\d+$/.test(raw)) throw new DmarcParseError('The DMARC report has an invalid record count.');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DmarcParseError('The DMARC report has an invalid record count.');
  }
  return value;
}

function lowerOrNull(value: string | null): string | null {
  return value ? value.toLowerCase() : null;
}

function parseAuthResults(block: string): {
  dkimAuth: DmarcDkimAuth[];
  spfAuth: DmarcSpfAuth[];
} {
  const dkimAuth = allBlocks(block, 'dkim')
    .map((entry) => ({
      domain: (tagText(entry, 'domain') ?? '').toLowerCase(),
      selector: tagText(entry, 'selector'),
      result: (tagText(entry, 'result') ?? 'unknown').toLowerCase(),
      humanResult: tagText(entry, 'human_result'),
    }))
    .filter((entry) => entry.domain !== '' || entry.result !== 'unknown');
  const spfAuth = allBlocks(block, 'spf')
    .map((entry) => ({
      domain: (tagText(entry, 'domain') ?? '').toLowerCase(),
      scope: lowerOrNull(tagText(entry, 'scope')),
      result: (tagText(entry, 'result') ?? 'unknown').toLowerCase(),
    }))
    .filter((entry) => entry.domain !== '' || entry.result !== 'unknown');
  return { dkimAuth, spfAuth };
}

/**
 * Reads a DMARC aggregate report (the XML attachment) without resolving
 * external entities. The parser accepts namespaced tags and standard DMARC
 * report layouts. It rejects DTD declarations and malformed values.
 */
export function parseDmarcXml(xml: string): DmarcReport {
  if (typeof xml !== 'string') throw new DmarcParseError('The DMARC report is not text.');
  const source = xml.replace(/^\uFEFF/, '').trim();
  if (!source) throw new DmarcParseError('The DMARC report is empty.');
  if (xml.length > MAX_DMARC_XML_BYTES) {
    throw new DmarcParseError('The DMARC report is too large.');
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) {
    throw new DmarcParseError('The DMARC report contains a DTD declaration.');
  }
  if (!new RegExp(`<${XML_PREFIX}feedback\\b[^>]*>`, 'i').test(source)) {
    throw new DmarcParseError('The XML is not a DMARC feedback report.');
  }

  const metadata = firstBlock(source, 'report_metadata') ?? source;
  const orgName = requiredText(metadata, 'org_name', 'reporting organization');
  const orgEmail = tagText(metadata, 'email');
  const reportId = tagText(metadata, 'report_id') ?? 'unknown';
  const dateRange = firstBlock(metadata, 'date_range');
  if (!dateRange) throw new DmarcParseError('The DMARC report has no date range.');
  const dateBegin = parseEpoch(tagText(dateRange, 'begin'), 'date range start');
  const dateEnd = parseEpoch(tagText(dateRange, 'end'), 'date range end');
  if (dateEnd < dateBegin) {
    throw new DmarcParseError('The DMARC report date range runs backwards.');
  }

  const policyBlock = firstBlock(source, 'policy_published');
  if (!policyBlock) throw new DmarcParseError('The DMARC report has no published policy.');
  const domain = requiredText(policyBlock, 'domain', 'published domain')
    .toLowerCase()
    .replace(/\.$/, '');
  const policyP = lowerOrNull(tagText(policyBlock, 'p'));
  const pctText = tagText(policyBlock, 'pct');
  let pct: number | null = null;
  if (pctText !== null) {
    if (!/^\d+$/.test(pctText)) throw new DmarcParseError('The DMARC report has an invalid pct.');
    pct = Number(pctText);
  }
  const policy: DmarcPolicy = {
    p: policyP,
    sp: lowerOrNull(tagText(policyBlock, 'sp')),
    pct,
    adkim: lowerOrNull(tagText(policyBlock, 'adkim')),
    aspf: lowerOrNull(tagText(policyBlock, 'aspf')),
    fo: tagText(policyBlock, 'fo'),
  };

  const records = allBlocks(source, 'record').map((recordBlock): DmarcRecord => {
    const row = firstBlock(recordBlock, 'row') ?? recordBlock;
    const evaluated = firstBlock(row, 'policy_evaluated') ?? row;
    const identifiers = firstBlock(recordBlock, 'identifiers') ?? recordBlock;
    const authBlock = firstBlock(recordBlock, 'auth_results') ?? '';
    const { dkimAuth, spfAuth } = parseAuthResults(authBlock);
    const reasons = allBlocks(evaluated, 'reason')
      .map((reasonBlock) => {
        const type = tagText(reasonBlock, 'type');
        if (type) return type.toLowerCase();
        const comment = tagText(reasonBlock, 'comment');
        return (comment ?? cleanText(reasonBlock)).toLowerCase();
      })
      .filter(Boolean);

    return {
      sourceIp: tagText(row, 'source_ip') ?? 'unknown',
      count: parseCount(tagText(row, 'count')),
      disposition: (tagText(evaluated, 'disposition') ?? 'none').toLowerCase(),
      dkim: (tagText(evaluated, 'dkim') ?? 'unknown').toLowerCase(),
      spf: (tagText(evaluated, 'spf') ?? 'unknown').toLowerCase(),
      headerFrom: (tagText(identifiers, 'header_from') ?? domain).toLowerCase(),
      envelopeFrom: lowerOrNull(tagText(identifiers, 'envelope_from')),
      envelopeTo: lowerOrNull(tagText(identifiers, 'envelope_to')),
      reasons,
      dkimAuth,
      spfAuth,
    };
  });

  return {
    reportId,
    orgName,
    orgEmail,
    domain,
    dateBegin,
    dateEnd,
    policy,
    records,
  };
}

function bytesToBinaryString(bytes: Uint8Array): string {
  let result = '';
  const chunkSize = 0x4000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    result += String.fromCharCode(...chunk);
  }
  return result;
}

function binaryStringToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    bytes[index] = value.charCodeAt(index) & 0xff;
  }
  return bytes;
}

function hasMagic(bytes: Uint8Array, magic: number[]): boolean {
  if (bytes.length < magic.length) return false;
  return magic.every((value, index) => bytes[index] === value);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function decompress(bytes: Uint8Array, format: 'gzip' | 'deflate-raw'): Promise<Uint8Array> {
  const stream = new Blob([toArrayBuffer(bytes)])
    .stream()
    .pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface ZipEntry {
  filename: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  if (bytes.length < 22) throw new DmarcParseError('The ZIP attachment is too short.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let eocd = -1;
  const earliest = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= earliest; offset -= 1) {
    if (u32(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new DmarcParseError('The ZIP attachment has no central directory.');

  const entryCount = Math.min(u16(eocd + 10), 100);
  const directoryOffset = u32(eocd + 16);
  if (directoryOffset >= bytes.length) {
    throw new DmarcParseError('The ZIP attachment central directory is invalid.');
  }
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > bytes.length || u32(cursor) !== 0x02014b50) break;
    const method = u16(cursor + 10);
    const compressedSize = u32(cursor + 20);
    const uncompressedSize = u32(cursor + 24);
    const nameLength = u16(cursor + 28);
    const extraLength = u16(cursor + 30);
    const commentLength = u16(cursor + 32);
    const localHeaderOffset = u32(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > bytes.length) break;
    const filename = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      filename,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nameEnd + extraLength + commentLength;
  }
  return entries;
}

async function extractZipXml(bytes: Uint8Array): Promise<ExtractedDmarcReport[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = readZipEntries(bytes);
  const decoder = new TextDecoder();
  const reports: ExtractedDmarcReport[] = [];
  for (const entry of entries) {
    if (entry.filename.endsWith('/')) continue;
    if (!/\.xml$/i.test(entry.filename)) continue;
    if (entry.uncompressedSize > MAX_DMARC_XML_BYTES) continue;
    const offset = entry.localHeaderOffset;
    if (offset + 30 > bytes.length || view.getUint32(offset, true) !== 0x04034b50) continue;
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const dataStart = offset + 30 + nameLength + extraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > bytes.length) continue;
    const compressed = bytes.subarray(dataStart, dataEnd);
    let xmlBytes: Uint8Array;
    if (entry.method === 0) {
      xmlBytes = compressed;
    } else if (entry.method === 8) {
      try {
        xmlBytes = await decompress(compressed, 'deflate-raw');
      } catch {
        continue;
      }
    } else {
      continue;
    }
    if (xmlBytes.byteLength > MAX_DMARC_XML_BYTES) continue;
    reports.push({
      filename: entry.filename,
      xml: decoder.decode(xmlBytes).replace(/^\uFEFF/, '').trim(),
    });
  }
  return reports;
}

function looksLikeDmarcXml(text: string): boolean {
  return (
    new RegExp(`<${XML_PREFIX}feedback\\b`, 'i').test(text) &&
    new RegExp(`<${XML_PREFIX}report_metadata\\b`, 'i').test(text)
  );
}

function xmlFromPlainBytes(bytes: Uint8Array, filename: string | null): ExtractedDmarcReport[] {
  if (bytes.byteLength > MAX_DMARC_XML_BYTES) return [];
  const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '').trim();
  if (!looksLikeDmarcXml(text)) return [];
  return [{ filename, xml: text }];
}

async function xmlFromAttachmentBytes(
  bytes: Uint8Array,
  filename: string | null
): Promise<ExtractedDmarcReport[]> {
  if (hasMagic(bytes, [0x1f, 0x8b])) {
    if (bytes.byteLength > MAX_DMARC_MESSAGE_BYTES) return [];
    const inflated = await decompress(bytes, 'gzip');
    return xmlFromPlainBytes(inflated, filename);
  }
  if (hasMagic(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    return extractZipXml(bytes);
  }
  return xmlFromPlainBytes(bytes, filename);
}

interface MimeHeaders {
  [name: string]: string;
}

interface MimeLeaf {
  filename: string | null;
  contentType: string;
  encoding: string;
  body: string;
}

interface ContentType {
  type: string;
  params: Record<string, string>;
}

function splitEntity(text: string): { headerBlock: string; body: string } {
  const crlf = text.indexOf('\r\n\r\n');
  const lf = text.indexOf('\n\n');
  let index = -1;
  let separatorLength = 0;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    index = crlf;
    separatorLength = 4;
  } else if (lf !== -1) {
    index = lf;
    separatorLength = 2;
  }
  if (index === -1) return { headerBlock: text, body: '' };
  return {
    headerBlock: text.slice(0, index),
    body: text.slice(index + separatorLength),
  };
}

function parseHeaders(block: string): MimeHeaders {
  const headers: MimeHeaders = {};
  let currentName: string | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && currentName) {
      headers[currentName] = `${headers[currentName]} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    currentName = line.slice(0, colon).trim().toLowerCase();
    headers[currentName] = line.slice(colon + 1).trim();
  }
  return headers;
}

function parseParameterList(rest: string, params: Record<string, string>): void {
  const pattern = /([^=;\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(rest)) !== null) {
    const name = match[1].toLowerCase();
    const value =
      match[2] !== undefined
        ? match[2].replace(/\\(.)/g, '$1')
        : (match[3] ?? '').trim();
    if (value) params[name] = value;
  }
}

function parseContentTypeHeader(value: string): ContentType {
  const semicolon = value.indexOf(';');
  const type = (semicolon === -1 ? value : value.slice(0, semicolon))
    .trim()
    .toLowerCase();
  const params: Record<string, string> = {};
  if (semicolon !== -1) parseParameterList(value.slice(semicolon + 1), params);
  return { type: type || 'text/plain', params };
}

function parseContentDispositionHeader(value: string): {
  disposition: string;
  params: Record<string, string>;
} {
  const semicolon = value.indexOf(';');
  const disposition = (semicolon === -1 ? value : value.slice(0, semicolon))
    .trim()
    .toLowerCase();
  const params: Record<string, string> = {};
  if (semicolon !== -1) parseParameterList(value.slice(semicolon + 1), params);
  return { disposition, params };
}

function splitMultipartParts(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`;
  const closing = `${delimiter}--`;
  const lines = body.split(/\r?\n/);
  const parts: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    const clipped = line.replace(/[ \t]+$/, '');
    if (clipped === delimiter || clipped === closing) {
      if (current) parts.push(current.join('\n'));
      current = clipped === closing ? null : [];
    } else if (current) {
      current.push(line);
    }
  }
  if (current && current.length > 0) parts.push(current.join('\n'));
  return parts;
}

function collectMimeLeaves(binary: string, depth: number, leaves: MimeLeaf[]): void {
  if (depth > 8) return;
  const { headerBlock, body } = splitEntity(binary);
  if (!headerBlock.includes(':')) return;
  const headers = parseHeaders(headerBlock);
  const contentType = parseContentTypeHeader(headers['content-type'] ?? 'text/plain');

  if (contentType.type.startsWith('multipart/') && contentType.params.boundary) {
    for (const part of splitMultipartParts(body, contentType.params.boundary)) {
      collectMimeLeaves(part, depth + 1, leaves);
    }
    return;
  }

  const disposition = parseContentDispositionHeader(headers['content-disposition'] ?? '');
  const filename = disposition.params.filename ?? contentType.params.name ?? null;
  leaves.push({
    filename: filename?.trim() || null,
    contentType: contentType.type,
    encoding: (headers['content-transfer-encoding'] ?? '7bit').trim().toLowerCase(),
    body,
  });
}

function decodeTransferBody(body: string, encoding: string): Uint8Array {
  if (encoding === 'base64') {
    const clean = body.replace(/[^A-Za-z0-9+/=]/g, '');
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  if (encoding === 'quoted-printable') {
    const bytes: number[] = [];
    for (let index = 0; index < body.length; index += 1) {
      const char = body[index];
      if (char === '=') {
        const next = body[index + 1];
        const nextTwo = body.slice(index + 1, index + 3);
        if (nextTwo === '\r\n') {
          index += 2;
          continue;
        }
        if (next === '\n' || next === '\r') {
          index += 1;
          continue;
        }
        if (/^[0-9A-Fa-f]{2}$/.test(nextTwo)) {
          bytes.push(Number.parseInt(nextTwo, 16));
          index += 2;
          continue;
        }
      }
      bytes.push(char.charCodeAt(0) & 0xff);
    }
    return Uint8Array.from(bytes);
  }
  return binaryStringToBytes(body);
}

async function reportsFromLeaf(leaf: MimeLeaf): Promise<ExtractedDmarcReport[]> {
  const bytes = decodeTransferBody(leaf.body, leaf.encoding);
  const filename = leaf.filename;
  const lowerName = filename?.toLowerCase() ?? '';
  const isCandidate =
    lowerName.endsWith('.xml') ||
    lowerName.endsWith('.xml.gz') ||
    lowerName.endsWith('.gz') ||
    lowerName.endsWith('.zip') ||
    leaf.contentType === 'application/xml' ||
    leaf.contentType === 'text/xml' ||
    leaf.contentType === 'application/gzip' ||
    leaf.contentType === 'application/x-gzip' ||
    leaf.contentType === 'application/zip';
  if (!isCandidate) {
    // Some reports put the XML in the message body with a generic text type.
    if (leaf.contentType === 'text/plain' || leaf.contentType === 'text/html') {
      return xmlFromPlainBytes(bytes, filename);
    }
    // Some mailers use application/octet-stream without a useful filename.
    if (leaf.contentType === 'application/octet-stream') {
      return xmlFromAttachmentBytes(bytes, filename);
    }
    return [];
  }
  return xmlFromAttachmentBytes(bytes, filename);
}

/**
 * Extracts all DMARC XML reports from a raw RFC 822 message. Supports plain
 * XML, gzip, and ZIP attachments, plus base64 and quoted-printable parts.
 */
export async function extractDmarcReportsFromEmail(
  raw: Uint8Array
): Promise<ExtractedDmarcReport[]> {
  if (raw.byteLength > MAX_DMARC_MESSAGE_BYTES) {
    throw new DmarcParseError('The email is larger than the 10 MB DMARC limit.');
  }
  const binary = bytesToBinaryString(raw);
  const leaves: MimeLeaf[] = [];
  collectMimeLeaves(binary, 0, leaves);
  const reports: ExtractedDmarcReport[] = [];
  for (const leaf of leaves) {
    try {
      const found = await reportsFromLeaf(leaf);
      for (const report of found) {
        if (looksLikeDmarcXml(report.xml)) reports.push(report);
      }
    } catch {
      // One damaged attachment must not hide the other reports in the message.
    }
  }
  return reports;
}

function looksLikeEmail(binary: string): boolean {
  const first = binary.slice(0, 8192);
  if (first.trimStart().startsWith('<')) return false;
  if (!/\r?\n\r?\n/.test(first)) return false;
  return /^(?:from|to|subject|mime-version|content-type|received|return-path):[ \t]/im.test(first);
}

/** Reads a single uploaded file (.eml, .xml, .xml.gz, or .zip). */
export async function extractDmarcReportsFromFile(
  filename: string,
  bytes: Uint8Array
): Promise<ExtractedDmarcReport[]> {
  if (bytes.byteLength > MAX_DMARC_MESSAGE_BYTES) {
    throw new DmarcParseError('The file is larger than the 10 MB DMARC limit.');
  }
  const binary = bytesToBinaryString(bytes);
  if (filename.toLowerCase().endsWith('.eml') || looksLikeEmail(binary)) {
    return extractDmarcReportsFromEmail(bytes);
  }
  return xmlFromAttachmentBytes(bytes, filename || null);
}
