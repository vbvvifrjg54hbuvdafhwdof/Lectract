import { inflate, ungzip } from 'pako';
import {
  deleteExternalDictCascade,
  deleteExternalDictResources,
  generateId,
  putExternalDict,
  putExternalDictEntriesBatch,
  saveExternalDictResource,
  setCachedDictData,
  type ExternalDictEntryRecord,
} from '../db/indexedDb';
import type { ExternalDictionaryMeta, MediaRef } from '../types/models';
import { decodeTextBytes, detectCharset } from './charsetDetector';
import { buildExternalIdiomIndex } from './idiomIndex';
import { normalizeHeadwordKey } from './tokenizer';

export interface ImportProgress {
  phase: string;
  current: number;
  total: number;
}

export interface ImportDictResult {
  meta: ExternalDictionaryMeta;
  warnings: string[];
}

export const JSON_DICT_SCHEMA_EXAMPLE = `[
  {
    "headword": "take into account",
    "ipa": "",
    "primaryPos": "熟語",
    "isIdiom": true,
    "senses": [
      {
        "pos": "熟語",
        "senseText": "〜を考慮に入れる",
        "usageNote": "",
        "grammarPattern": "take A into account",
        "exampleEn": "We took the cost into account.",
        "exampleJa": "私たちは費用を考慮に入れた。"
      }
    ]
  }
]`;

/**
 * Safely strips script/style blocks and HTML tags WITHOUT ever executing markup
 * or triggering network requests (never uses innerHTML on live DOM).
 */
export function sanitizeDictHtmlToText(raw: string): string {
  if (!raw) return '';
  let text = raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  text = text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#(\d+);/g, (_, num) => {
      const code = parseInt(num, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });

  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * RFC-4180 compliant delimited record parser supporting multiline quoted fields
 * and escaped double-quotes (""). Never breaks on newlines inside quotes!
 */
export function parseDelimitedRecords(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      continue;
    }

    if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      continue;
    }

    if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      continue;
    }

    field += ch;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }

  return rows;
}

function detectDelimiter(sampleText: string): string {
  const sampleLines = sampleText.split(/\r?\n/).slice(0, 25);
  const counts: Record<string, number> = { '\t': 0, ',': 0, ';': 0, ':': 0 };
  for (const line of sampleLines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    counts['\t'] += (line.match(/\t/g) ?? []).length;
    counts[','] += (line.match(/,/g) ?? []).length;
    counts[';'] += (line.match(/;/g) ?? []).length;
    counts[':'] += (line.match(/:/g) ?? []).length;
  }
  if (counts['\t'] > 0) return '\t';
  if (counts[','] > 0) return ',';
  if (counts[';'] > 0) return ';';
  return '\t';
}

function buildRecord(
  dictId: string,
  headword: string,
  senses: ExternalDictEntryRecord['senses'],
  ipa = '',
  primaryPos = '',
  isIdiom?: boolean,
  mediaRefs?: MediaRef[]
): ExternalDictEntryRecord | null {
  const cleanHead = sanitizeDictHtmlToText(headword).replace(/\s+/g, ' ').trim();
  const norm = normalizeHeadwordKey(cleanHead);
  if (!norm || senses.length === 0) return null;
  const resolvedIdiom = isIdiom ?? norm.includes(' ');
  const cleanSenses = senses
    .map((s) => ({
      pos: sanitizeDictHtmlToText(s.pos || ''),
      senseText: sanitizeDictHtmlToText(s.senseText || ''),
      usageNote: s.usageNote ? sanitizeDictHtmlToText(s.usageNote) : undefined,
      grammarPattern: s.grammarPattern ? sanitizeDictHtmlToText(s.grammarPattern) : undefined,
      exampleEn: s.exampleEn ? sanitizeDictHtmlToText(s.exampleEn) : undefined,
      exampleJa: s.exampleJa ? sanitizeDictHtmlToText(s.exampleJa) : undefined,
    }))
    .filter((s) => s.senseText.length > 0);
  if (cleanSenses.length === 0) return null;

  return {
    key: `${dictId}\t${norm}`,
    dictId,
    normalizedHeadword: norm,
    headword: cleanHead,
    ipa: sanitizeDictHtmlToText(ipa),
    primaryPos: sanitizeDictHtmlToText(primaryPos) || cleanSenses[0].pos,
    isIdiom: resolvedIdiom,
    senses: cleanSenses,
    ...(mediaRefs && mediaRefs.length > 0 ? { mediaRefs } : {}),
  };
}

async function saveRecordsWithIndexAndRollback(
  dictId: string,
  records: ExternalDictEntryRecord[],
  meta: ExternalDictionaryMeta,
  onProgress?: (p: ImportProgress) => void,
  signal?: AbortSignal
): Promise<void> {
  const chunkSize = 1500;
  try {
    for (let i = 0; i < records.length; i += chunkSize) {
      if (signal?.aborted) {
        throw new Error('インポートがキャンセルされました。');
      }
      const chunk = records.slice(i, i + chunkSize);
      await putExternalDictEntriesBatch(chunk);
      onProgress?.({
        phase: '辞書データを端末へ保存中...',
        current: Math.min(i + chunk.length, records.length),
        total: records.length,
      });
      await new Promise((r) => setTimeout(r, 0));
    }

    if (signal?.aborted) {
      throw new Error('インポートがキャンセルされました。');
    }

    // Build and persist inverted idiom index for ALL multi-word entries in this external dictionary
    const idiomHeadwords = records
      .filter((r) => r.normalizedHeadword.includes(' '))
      .map((r) => r.normalizedHeadword);
    if (idiomHeadwords.length > 0) {
      onProgress?.({
        phase: '外部辞書の熟語インデックスを構築中...',
        current: records.length,
        total: records.length,
      });
      const idiomIndex = buildExternalIdiomIndex(idiomHeadwords);
      await setCachedDictData(`ext-idioms:${dictId}`, idiomIndex);
    }

    await putExternalDict(meta);
  } catch (err) {
    // Rollback partial entries so failed/cancelled imports leave zero orphan records
    try {
      await deleteExternalDictCascade(dictId);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Reads a file incrementally via Blob.slice() chunks if UTF-8 compatible, avoiding
 * unnecessarily keeping multiple full decoded copies in memory.
 */
async function readTextWithCharset(file: File): Promise<{ text: string; charset: string }> {
  const sampleBuf = await file.slice(0, Math.min(file.size, 65536)).arrayBuffer();
  const charset = detectCharset(sampleBuf);
  if (charset === 'UTF-8' && file.size > 4 * 1024 * 1024 && typeof file.stream === 'function') {
    const reader = file.stream().getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const parts: string[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return { text: parts.join(''), charset };
  }
  const buf = await file.arrayBuffer();
  return { text: decodeTextBytes(buf, charset), charset };
}

export async function importTextDelimitedDict(params: {
  file: File;
  name: string;
  format: 'txt' | 'tsv' | 'csv';
  delimiterOverride?: string;
  onProgress?: (p: ImportProgress) => void;
  signal?: AbortSignal;
}): Promise<ImportDictResult> {
  const { file, name, format, delimiterOverride, onProgress, signal } = params;
  onProgress?.({ phase: 'ファイルを読み込み中...', current: 0, total: 1 });
  const { text, charset } = await readTextWithCharset(file);
  const delimiter =
    delimiterOverride ||
    (format === 'tsv' ? '\t' : format === 'csv' ? ',' : detectDelimiter(text));

  const dictId = generateId();
  const grouped = new Map<string, ExternalDictEntryRecord>();
  const warnings: string[] = [];

  onProgress?.({ phase: 'RFC-4180 形式でレコードを解析中...', current: 0, total: 1 });
  const rows = parseDelimitedRecords(text, delimiter);

  for (let i = 0; i < rows.length; i++) {
    if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
    const cols = rows[i];
    if (cols[0]?.trim().startsWith('#')) continue;
    if (cols.length < 2) {
      if (warnings.length < 10) {
        warnings.push(`${i + 1}件目: 区切り文字が見つからないためスキップしました`);
      }
      continue;
    }
    const hw = cols[0].trim();
    const norm = normalizeHeadwordKey(hw);
    if (!norm) continue;

    // 2 cols: word, def | 3 cols: word, pos, def | 4+ cols: word, pos, def, exampleEn, exampleJa
    const senseText = cols.length >= 3 ? cols[2] : cols[1];
    const pos = cols.length >= 3 ? cols[1] : '';
    const exampleEn = cols.length >= 4 ? cols[3] : undefined;
    const exampleJa = cols.length >= 5 ? cols[4] : undefined;

    const existing = grouped.get(norm);
    const cleanedSense = {
      pos: sanitizeDictHtmlToText(pos),
      senseText: sanitizeDictHtmlToText(senseText),
      exampleEn: exampleEn ? sanitizeDictHtmlToText(exampleEn) : undefined,
      exampleJa: exampleJa ? sanitizeDictHtmlToText(exampleJa) : undefined,
    };
    if (!cleanedSense.senseText) continue;

    if (existing) {
      existing.senses.push(cleanedSense);
    } else {
      const rec = buildRecord(dictId, hw, [cleanedSense], '', cleanedSense.pos);
      if (rec) grouped.set(norm, rec);
    }
    if (i % 2000 === 0) {
      onProgress?.({ phase: '見出し語を解析中...', current: i, total: rows.length });
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  const records = Array.from(grouped.values());
  if (records.length === 0) {
    throw new Error('有効な辞書エントリが1件も見つかりませんでした。区切り文字と形式を確認してください。');
  }

  const meta: ExternalDictionaryMeta = {
    id: dictId,
    name: name.trim() || file.name.replace(/\.[^.]+$/, ''),
    format,
    entryCount: records.length,
    senseCount: records.reduce((sum, r) => sum + r.senses.length, 0),
    idiomCount: records.filter((r) => r.isIdiom).length,
    sourceNote: `${file.name} (${charset}, 区切り: ${delimiter === '\t' ? 'TAB' : delimiter})`,
    importedAt: Date.now(),
    supportsHtmlStripped: true,
  };
  await saveRecordsWithIndexAndRollback(dictId, records, meta, onProgress, signal);
  return { meta, warnings };
}

export async function importJsonDict(params: {
  file: File;
  name: string;
  onProgress?: (p: ImportProgress) => void;
  signal?: AbortSignal;
}): Promise<ImportDictResult> {
  const { file, name, onProgress, signal } = params;
  onProgress?.({ phase: 'JSONを解析中...', current: 0, total: 1 });
  const text = await file.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('JSONの構文が不正です。正しいUTF-8 JSONファイルを指定してください。');
  }

  const dictId = generateId();
  const records: ExternalDictEntryRecord[] = [];
  const warnings: string[] = [];

  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i] as Record<string, unknown>;
      if (!item || typeof item !== 'object') continue;
      const hw = typeof item.headword === 'string' ? item.headword : '';
      const rawSenses = Array.isArray(item.senses) ? item.senses : [];
      const senses: ExternalDictEntryRecord['senses'] = [];
      for (const rs of rawSenses) {
        if (typeof rs === 'string') {
          senses.push({ pos: '', senseText: rs });
        } else if (rs && typeof rs === 'object') {
          const obj = rs as Record<string, unknown>;
          const st =
            typeof obj.senseText === 'string'
              ? obj.senseText
              : typeof obj.meaning === 'string'
                ? obj.meaning
                : typeof obj.text === 'string'
                  ? obj.text
                  : '';
          if (st) {
            senses.push({
              pos: typeof obj.pos === 'string' ? obj.pos : '',
              senseText: st,
              usageNote: typeof obj.usageNote === 'string' ? obj.usageNote : undefined,
              grammarPattern: typeof obj.grammarPattern === 'string' ? obj.grammarPattern : undefined,
              exampleEn: typeof obj.exampleEn === 'string' ? obj.exampleEn : undefined,
              exampleJa: typeof obj.exampleJa === 'string' ? obj.exampleJa : undefined,
            });
          }
        }
      }
      const rec = buildRecord(
        dictId,
        hw,
        senses,
        typeof item.ipa === 'string' ? item.ipa : '',
        typeof item.primaryPos === 'string' ? item.primaryPos : '',
        typeof item.isIdiom === 'boolean' ? item.isIdiom : undefined
      );
      if (rec) records.push(rec);
      else if (warnings.length < 10) warnings.push(`配列[${i}]: headwordまたはsensesが不足しています`);
    }
  } else if (parsed && typeof parsed === 'object') {
    const entries = Object.entries(parsed as Record<string, unknown>);
    for (const [hw, val] of entries) {
      let senses: ExternalDictEntryRecord['senses'] = [];
      if (typeof val === 'string') {
        senses = [{ pos: '', senseText: val }];
      } else if (Array.isArray(val)) {
        senses = val
          .map((v) =>
            typeof v === 'string'
              ? { pos: '', senseText: v }
              : v && typeof v === 'object' && typeof (v as Record<string, unknown>).senseText === 'string'
                ? {
                    pos: String((v as Record<string, unknown>).pos ?? ''),
                    senseText: String((v as Record<string, unknown>).senseText),
                  }
                : null
          )
          .filter((x): x is { pos: string; senseText: string } => x !== null);
      }
      const rec = buildRecord(dictId, hw, senses);
      if (rec) records.push(rec);
    }
  } else {
    throw new Error('JSONのトップレベルは配列またはオブジェクトである必要があります。');
  }

  if (records.length === 0) {
    throw new Error('有効なJSON辞書エントリが見つかりませんでした。スキーマ例を確認してください。');
  }

  const meta: ExternalDictionaryMeta = {
    id: dictId,
    name: name.trim() || file.name.replace(/\.[^.]+$/, ''),
    format: 'json',
    entryCount: records.length,
    senseCount: records.reduce((s, r) => s + r.senses.length, 0),
    idiomCount: records.filter((r) => r.isIdiom).length,
    sourceNote: `${file.name} (JSON)`,
    importedAt: Date.now(),
    supportsHtmlStripped: true,
  };
  await saveRecordsWithIndexAndRollback(dictId, records, meta, onProgress, signal);
  return { meta, warnings };
}

/**
 * Parses a StarDict raw entry slice respecting `sametypesequence`!
 * Extracts IPA from `'t'` fields and text meanings from `'m'`, `'g'`, `'x'`, `'h'`, `'k'`, `'w'`.
 */
export function parseStarDictEntryData(
  slice: Uint8Array,
  sameTypeSeq: string,
  decoder: TextDecoder
): { ipa: string; senses: Array<{ pos: string; senseText: string }> } {
  const UPPER_BINARY = new Set(['W', 'P', 'X', 'r']);
  let ipa = '';
  const senses: Array<{ pos: string; senseText: string }> = [];

  const appendText = (typeChar: string, rawText: string) => {
    const cleaned = sanitizeDictHtmlToText(rawText);
    if (!cleaned) return;
    if (typeChar === 't') {
      if (!ipa) ipa = cleaned.replace(/^\/|\/$/g, '').trim();
      return;
    }
    if (typeChar === 'y') return; // phonetic alternative ignored unless needed
    for (const line of cleaned.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) senses.push({ pos: '', senseText: trimmed });
    }
  };

  if (sameTypeSeq) {
    let cursor = 0;
    for (let ti = 0; ti < sameTypeSeq.length && cursor < slice.length; ti++) {
      const typeChar = sameTypeSeq[ti];
      const isLast = ti === sameTypeSeq.length - 1;
      if (UPPER_BINARY.has(typeChar)) {
        if (isLast) {
          cursor = slice.length;
        } else if (cursor + 4 <= slice.length) {
          const dv = new DataView(slice.buffer, slice.byteOffset + cursor, 4);
          const sz = dv.getUint32(0, false);
          cursor += 4 + sz;
        } else {
          break;
        }
        continue;
      }
      if (isLast) {
        appendText(typeChar, decoder.decode(slice.subarray(cursor)));
        cursor = slice.length;
      } else {
        let nul = cursor;
        while (nul < slice.length && slice[nul] !== 0) nul++;
        appendText(typeChar, decoder.decode(slice.subarray(cursor, nul)));
        cursor = nul + 1;
      }
    }
    return { ipa, senses };
  }

  // No sametypesequence: each field starts with 1-byte type tag
  let cursor = 0;
  while (cursor < slice.length) {
    const typeChar = String.fromCharCode(slice[cursor++]);
    if (UPPER_BINARY.has(typeChar)) {
      if (cursor + 4 > slice.length) break;
      const dv = new DataView(slice.buffer, slice.byteOffset + cursor, 4);
      const sz = dv.getUint32(0, false);
      cursor += 4 + sz;
    } else {
      let nul = cursor;
      while (nul < slice.length && slice[nul] !== 0) nul++;
      appendText(typeChar, decoder.decode(slice.subarray(cursor, nul)));
      cursor = nul + 1;
    }
  }
  return { ipa, senses };
}

/**
 * Checks whether a gzip buffer carries a dictzip RA extra field header.
 */
function hasDictzipHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return false;
  const flg = bytes[3];
  if ((flg & 0x04) === 0) return false; // FEXTRA not set
  const xlen = bytes[10] | (bytes[11] << 8);
  return 12 + xlen <= bytes.length && bytes[12] === 0x52 && bytes[13] === 0x41; // 'R','A'
}

/**
 * Parses StarDict (.ifo + .idx/.idx.gz + .dict/.dict.dz) with full `sametypesequence` support.
 */
export async function importStarDict(params: {
  files: File[];
  name: string;
  onProgress?: (p: ImportProgress) => void;
  signal?: AbortSignal;
}): Promise<ImportDictResult> {
  const { files, name, onProgress, signal } = params;
  const ifoFile = files.find((f) => f.name.toLowerCase().endsWith('.ifo'));
  const idxFile = files.find((f) => /\.(idx|idx\.gz)$/i.test(f.name));
  const dictFile = files.find((f) => /\.(dict|dict\.dz)$/i.test(f.name));

  if (!ifoFile || !idxFile || !dictFile) {
    throw new Error(
      'StarDictの読み込みには .ifo / .idx (または .idx.gz) / .dict (または .dict.dz) の3ファイルすべてを選択してください。'
    );
  }

  onProgress?.({ phase: 'StarDictヘッダーを解析中...', current: 0, total: 1 });
  const ifoText = await ifoFile.text();
  const ifoMap: Record<string, string> = {};
  for (const line of ifoText.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) {
      ifoMap[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
    }
  }
  const idxOffsetBits = ifoMap['idxoffsetbits'] === '64' ? 64 : 32;
  const sameTypeSeq = ifoMap['sametypesequence'] || '';
  const bookName = ifoMap['bookname'] || ifoFile.name.replace(/\.ifo$/i, '');

  const rawIdx = new Uint8Array(await idxFile.arrayBuffer());
  const idxBytes = idxFile.name.toLowerCase().endsWith('.gz') ? ungzip(rawIdx) : rawIdx;

  const rawDict = new Uint8Array(await dictFile.arrayBuffer());
  const isDz = dictFile.name.toLowerCase().endsWith('.dz');
  const isDictzip = isDz && hasDictzipHeader(rawDict);
  const dictBytes = isDz ? ungzip(rawDict) : rawDict;

  const view = new DataView(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const dictId = generateId();
  const records: ExternalDictEntryRecord[] = [];
  const warnings: string[] = [];

  let pos = 0;
  while (pos < idxBytes.length) {
    if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
    let nul = pos;
    while (nul < idxBytes.length && idxBytes[nul] !== 0) nul++;
    if (nul >= idxBytes.length) break;

    const headword = decoder.decode(idxBytes.subarray(pos, nul));
    pos = nul + 1;

    let offset = 0;
    let size = 0;
    if (idxOffsetBits === 64) {
      if (pos + 12 > idxBytes.length) break;
      const hi = view.getUint32(pos, false);
      const lo = view.getUint32(pos + 4, false);
      offset = hi * 0x100000000 + lo;
      size = view.getUint32(pos + 8, false);
      pos += 12;
    } else {
      if (pos + 8 > idxBytes.length) break;
      offset = view.getUint32(pos, false);
      size = view.getUint32(pos + 4, false);
      pos += 8;
    }

    if (offset + size > dictBytes.length || size <= 0) {
      if (warnings.length < 10) warnings.push(`${headword}: オフセット範囲外のためスキップ`);
      continue;
    }

    const { ipa, senses } = parseStarDictEntryData(
      dictBytes.subarray(offset, offset + size),
      sameTypeSeq,
      decoder
    );

    const rec = buildRecord(dictId, headword, senses, ipa);
    if (rec) records.push(rec);

    if (records.length % 3000 === 0) {
      onProgress?.({
        phase: 'StarDictインデックスを解析中...',
        current: pos,
        total: idxBytes.length,
      });
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  if (records.length === 0) {
    throw new Error('StarDictファイルから有効なエントリを抽出できませんでした。');
  }

  const meta: ExternalDictionaryMeta = {
    id: dictId,
    name: name.trim() || bookName,
    format: 'stardict',
    entryCount: records.length,
    senseCount: records.reduce((s, r) => s + r.senses.length, 0),
    idiomCount: records.filter((r) => r.isIdiom).length,
    sourceNote: `${ifoFile.name} (StarDict ${idxOffsetBits}bit${sameTypeSeq ? `, seq=${sameTypeSeq}` : ''}${isDictzip ? ', dictzip' : ''})`,
    importedAt: Date.now(),
    supportsHtmlStripped: true,
  };
  await saveRecordsWithIndexAndRollback(dictId, records, meta, onProgress, signal);
  return { meta, warnings };
}

function readUIntBE(bytes: Uint8Array, offset: number, width: 4 | 8): number {
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, width);
  if (width === 4) return dv.getUint32(0, false);
  const hi = dv.getUint32(0, false);
  const lo = dv.getUint32(4, false);
  return hi * 0x100000000 + lo;
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, 2);
  return dv.getUint16(0, false);
}

/**
 * Pure-JS LZO1X-1 decompressor (RFC/Oberhumer algorithm) for unencrypted MDict v1.2/v2.0 blocks.
 * Strictly bounds output length to prevent runaway allocation on corrupt/malicious input.
 */
export function decompressLzo1x(input: Uint8Array, expectedSize?: number): Uint8Array {
  const maxOut = expectedSize && expectedSize > 0 ? Math.min(expectedSize, 64 * 1024 * 1024) : 16 * 1024 * 1024;
  let out = new Uint8Array(expectedSize && expectedSize > 0 ? Math.min(expectedSize, maxOut) : Math.max(256, input.length * 4));
  let op = 0;
  let ip = 0;
  const iLen = input.length;

  const ensureCap = (need: number) => {
    if (op + need <= out.length) return;
    if (op + need > maxOut) {
      throw new Error('LZO展開サイズが安全上限を超えました。');
    }
    const nextCap = Math.min(maxOut, Math.max(out.length * 2, op + need + 1024));
    const next = new Uint8Array(nextCap);
    next.set(out.subarray(0, op));
    out = next;
  };

  const copyMatch = (mPos: number, len: number) => {
    if (mPos < 0 || mPos >= op) {
      throw new Error('LZO圧縮データが破損しています（不正な参照オフセット）。');
    }
    ensureCap(len);
    for (let k = 0; k < len; k++) {
      out[op] = out[mPos + k];
      op++;
    }
  };

  let t = 0;
  let skipFirstLiteralCheck = false;

  if (iLen === 0) return new Uint8Array(0);

  if (input[ip] > 17) {
    t = input[ip++] - 17;
    if (t < 4) {
      // match_next
      skipFirstLiteralCheck = true;
      ensureCap(t);
      for (let k = 0; k < t; k++) out[op++] = input[ip++];
      t = input[ip++];
    } else {
      ensureCap(t);
      for (let k = 0; k < t; k++) out[op++] = input[ip++];
      // goto first_literal_run
      t = input[ip++];
      if (t >= 16) {
        skipFirstLiteralCheck = true;
      } else {
        const mPos = op - (1 + 0x0800) - (t >> 2) - (input[ip++] << 2);
        copyMatch(mPos, 3);
        t = input[ip - 2] & 3;
        if (t > 0) {
          ensureCap(t);
          for (let k = 0; k < t; k++) out[op++] = input[ip++];
        }
        t = input[ip++];
        skipFirstLiteralCheck = true;
      }
    }
  }

  let done = false;
  while (!done && ip <= iLen) {
    if (!skipFirstLiteralCheck) {
      if (ip >= iLen) break;
      t = input[ip++];
      if (t < 16) {
        if (t === 0) {
          while (ip < iLen && input[ip] === 0) {
            t += 255;
            ip++;
          }
          t += 15 + input[ip++];
        }
        const litLen = t + 3;
        ensureCap(litLen);
        for (let k = 0; k < litLen; k++) out[op++] = input[ip++];
        if (ip >= iLen) break;
        t = input[ip++];
        if (t < 16) {
          const mPos = op - (1 + 0x0800) - (t >> 2) - (input[ip++] << 2);
          copyMatch(mPos, 3);
          const trail = input[ip - 2] & 3;
          if (trail > 0) {
            ensureCap(trail);
            for (let k = 0; k < trail; k++) out[op++] = input[ip++];
          }
          continue;
        }
      }
    }
    skipFirstLiteralCheck = false;

    // Match loop
    while (true) {
      let mPos: number;
      let mLen: number;
      if (t >= 64) {
        mPos = op - 1 - ((t >> 2) & 7) - (input[ip++] << 3);
        mLen = (t >> 5) - 1 + 2;
      } else if (t >= 32) {
        t &= 31;
        if (t === 0) {
          while (ip < iLen && input[ip] === 0) {
            t += 255;
            ip++;
          }
          t += 31 + input[ip++];
        }
        mPos = op - 1 - ((input[ip] | (input[ip + 1] << 8)) >> 2);
        ip += 2;
        mLen = t + 2;
      } else if (t >= 16) {
        mPos = op - ((t & 8) << 11);
        t &= 7;
        if (t === 0) {
          while (ip < iLen && input[ip] === 0) {
            t += 255;
            ip++;
          }
          t += 7 + input[ip++];
        }
        mPos -= (input[ip] | (input[ip + 1] << 8)) >> 2;
        ip += 2;
        if (mPos === op) {
          done = true;
          break;
        }
        mPos -= 0x4000;
        mLen = t + 2;
      } else {
        mPos = op - 1 - (t >> 2) - (input[ip++] << 2);
        mLen = 2;
      }

      copyMatch(mPos, mLen);
      const trail = input[ip - 2] & 3;
      if (trail === 0) break;
      ensureCap(trail);
      for (let k = 0; k < trail; k++) out[op++] = input[ip++];
      if (ip >= iLen) {
        done = true;
        break;
      }
      t = input[ip++];
    }
  }

  return out.subarray(0, op);
}

function decompressMdictBlock(rawBlock: Uint8Array, expectedDecompSize?: number): Uint8Array {
  if (rawBlock.length < 8) {
    throw new Error('MDictブロックが破損しています。');
  }
  const compType = rawBlock[0];
  if (compType === 0) {
    // Uncompressed
    return rawBlock.subarray(8);
  }
  if (compType === 1) {
    // LZO1X (header stores 4-byte compType + 4-byte Adler32 checksum)
    return decompressLzo1x(rawBlock.subarray(8), expectedDecompSize);
  }
  if (compType === 2) {
    // zlib (DEFLATE)
    return inflate(rawBlock.subarray(8));
  }
  throw new Error(`未知のMDict圧縮タイプです (${compType})。`);
}

interface ParsedMdictContainer {
  versionStr: string;
  encodingRaw: string;
  titleAttr: string;
  isUtf16: boolean;
  keyEntries: Array<{ offset: number; headword: string }>;
  recordPool: Uint8Array;
  poolLength: number;
}

export const DEFAULT_MDD_SINGLE_LIMIT_BYTES = 8 * 1024 * 1024; // 8MB fallback
export const DEFAULT_MDD_TOTAL_LIMIT_BYTES = 64 * 1024 * 1024; // 64MB fallback
const OOM_CEILING_MDD_SINGLE_BYTES = 32 * 1024 * 1024; // 32MB absolute ceiling
const OOM_CEILING_MDD_TOTAL_BYTES = 256 * 1024 * 1024; // 256MB absolute ceiling

export interface MddStorageBudget {
  singleMaxBytes: number;
  totalMaxBytes: number;
  source: 'estimate' | 'fallback';
}

/**
 * Computes a quota-aware dynamic MDD storage budget using navigator.storage.estimate()
 * when available, bounded by safe OOM ceilings so imports never crash the tab.
 */
export async function estimateMddStorageBudget(
  estimateFn?: () => Promise<{ usage?: number; quota?: number }>
): Promise<MddStorageBudget> {
  const fn =
    estimateFn ??
    (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function'
      ? () => navigator.storage.estimate()
      : undefined);

  if (fn) {
    try {
      const est = await fn();
      if (
        typeof est?.quota === 'number' &&
        Number.isFinite(est.quota) &&
        est.quota > 0
      ) {
        const usage = typeof est.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
        const available = Math.max(0, est.quota - usage);
        // Reserve at most 25% of remaining quota (floor 4MB for tiny environments, ceiling 256MB OOM guard)
        const totalMaxBytes = Math.min(
          OOM_CEILING_MDD_TOTAL_BYTES,
          Math.max(4 * 1024 * 1024, Math.floor(available * 0.25))
        );
        const singleMaxBytes = Math.min(
          OOM_CEILING_MDD_SINGLE_BYTES,
          Math.max(2 * 1024 * 1024, Math.min(totalMaxBytes, Math.floor(totalMaxBytes * 0.25)))
        );
        return { singleMaxBytes, totalMaxBytes, source: 'estimate' };
      }
    } catch {
      // Fall through to safe default
    }
  }

  return {
    singleMaxBytes: DEFAULT_MDD_SINGLE_LIMIT_BYTES,
    totalMaxBytes: DEFAULT_MDD_TOTAL_LIMIT_BYTES,
    source: 'fallback',
  };
}

const SAFE_MEDIA_EXT_RE = /\.(png|jpe?g|gif|webp|mp3|wav|ogg|m4a|mp4)$/;

/**
 * Normalizes an MDict media reference path strictly for offline IndexedDB lookup.
 * Rejects path traversal (`..`), absolute schemes (`http:`, `https:`, `data:`, `javascript:`, `file:`),
 * control characters, and non-allowlisted extensions (SVG/HTML/JS/CSS).
 */
export function normalizeMdictMediaPath(raw: string): string | null {
  if (!raw) return null;
  let s = raw.trim();
  // Strip optional leading MDict sound:// protocol prefix ONLY (reject all other URI schemes)
  if (/^sound:\/\//i.test(s)) {
    s = s.slice('sound://'.length);
  }
  // Reject any remaining URI scheme (http:, https:, data:, javascript:, vbscript:, file:, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
  // Strip query string / fragment safely
  const qIdx = s.search(/[?#]/);
  if (qIdx >= 0) s = s.slice(0, qIdx);
  if (!s || /[\x00-\x1f\x7f]/.test(s)) return null;
  s = s.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = s.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  const norm = parts.join('/').toLowerCase();
  if (!SAFE_MEDIA_EXT_RE.test(norm)) return null;
  return norm;
}

/**
 * Extracts safe offline image/audio media references from raw MDX HTML/markup BEFORE tag stripping.
 * Purely regex/text-based (never parses markup via DOM innerHTML, never triggers network fetches).
 */
export function extractSafeMdictMediaRefs(rawHtml: string): MediaRef[] {
  if (!rawHtml) return [];
  const refs: MediaRef[] = [];
  const seen = new Set<string>();
  const addRef = (kind: MediaRef['kind'], rawPath: string, alt?: string) => {
    const norm = normalizeMdictMediaPath(rawPath);
    if (!norm) return;
    const isImageExt = /\.(png|jpe?g|gif|webp)$/.test(norm);
    const isAudioExt = /\.(mp3|wav|ogg|m4a|mp4)$/.test(norm);
    if (kind === 'image' && !isImageExt) return;
    if (kind === 'audio' && !isAudioExt) return;
    const key = `${kind}:${norm}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(alt ? { kind, path: norm, alt: alt.slice(0, 120) } : { kind, path: norm });
  };

  // Strip script/style blocks first so embedded strings inside scripts are never harvested
  const safeScan = rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');

  // 1. <img src="..." alt="...">
  const imgTagRe = /<img\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = imgTagRe.exec(safeScan)) !== null) {
    const attrs = m[1];
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    if (!srcMatch) continue;
    const srcVal = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '';
    const altMatch = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const altVal = altMatch ? (altMatch[1] ?? altMatch[2] ?? '').trim() : undefined;
    addRef('image', srcVal, altVal || undefined);
  }

  // 2. href="sound://..." or src="sound://..." (MDict audio links)
  const soundAttrRe = /\b(?:href|src)\s*=\s*(?:"(sound:\/\/[^"]*)"|'(sound:\/\/[^']*)')/gi;
  while ((m = soundAttrRe.exec(safeScan)) !== null) {
    const val = m[1] ?? m[2] ?? '';
    addRef('audio', val);
  }

  // 3. Anki/MDict [sound:filename.mp3] tokens
  const soundBracketRe = /\[sound:([^\]]+)\]/gi;
  while ((m = soundBracketRe.exec(safeScan)) !== null) {
    addRef('audio', m[1]);
  }

  return refs;
}

/**
 * Strict allowlist MIME detector for MDict .mdd binary resources.
 * Validates BOTH file extension AND binary magic bytes.
 * Intentionally rejects SVG, HTML, JS, CSS, and unknown executables to prevent XSS/script execution.
 */
export function detectSafeMdictResourceMime(resourcePath: string, bytes: Uint8Array): string | null {
  const lower = resourcePath.replace(/\\/g, '/').toLowerCase();
  if (bytes.length < 4) return null;

  if (/\.png$/.test(lower)) {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      ? 'image/png'
      : null;
  }
  if (/\.jpe?g$/.test(lower)) {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg' : null;
  }
  if (/\.gif$/.test(lower)) {
    return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
      ? 'image/gif'
      : null;
  }
  if (/\.webp$/.test(lower)) {
    return bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
      ? 'image/webp'
      : null;
  }
  if (/\.mp3$/.test(lower)) {
    const isId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
    const isFrame = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
    return isId3 || isFrame ? 'audio/mpeg' : null;
  }
  if (/\.wav$/.test(lower)) {
    return bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
      ? 'audio/wav'
      : null;
  }
  if (/\.ogg$/.test(lower)) {
    return bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53
      ? 'audio/ogg'
      : null;
  }
  if (/\.(m4a|mp4)$/.test(lower)) {
    return bytes.length >= 8 &&
      bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
      ? 'audio/mp4'
      : null;
  }
  return null;
}

/**
 * Shared parser for unencrypted MDict v1.2 / v2.0 containers (.mdx and .mdd).
 * Supports uncompressed (0), LZO1X (1), and zlib (2) block compression.
 */
function parseMdictContainer(
  fullBuf: Uint8Array,
  label: string,
  defaultEncoding: 'UTF-8' | 'UTF-16',
  signal?: AbortSignal
): ParsedMdictContainer {
  if (fullBuf.length < 16) {
    throw new Error(`${label}ファイルが小さすぎるか破損しています。`);
  }

  const headerLen = readUIntBE(fullBuf, 0, 4);
  if (headerLen <= 0 || headerLen > 200000 || 4 + headerLen + 4 > fullBuf.length) {
    throw new Error(`${label} のヘッダー形式を認識できませんでした。`);
  }

  const headerXml = new TextDecoder('utf-16le', { fatal: false }).decode(
    fullBuf.subarray(4, 4 + headerLen)
  );
  const attr = (key: string) => {
    const m = headerXml.match(new RegExp(`${key}="([^"]*)"`, 'i'));
    return m ? m[1] : '';
  };

  const versionStr = attr('GeneratedByEngineVersion') || '2.0';
  const versionNum = parseFloat(versionStr);
  const encryptedRaw = attr('Encrypted') || '0';
  const encryptedNum = Number.isFinite(Number(encryptedRaw)) ? Number(encryptedRaw) : encryptedRaw !== 'No' ? 1 : 0;
  const encodingRaw = (attr('Encoding') || defaultEncoding).toUpperCase();
  const titleAttr = attr('Title');

  if (encryptedNum !== 0) {
    throw new Error(
      `この${label}ファイルは暗号化されています (Version: ${versionStr}, Encrypted: ${encryptedRaw})。非暗号化形式またはStarDict / TSV / JSON形式へ変換してください。`
    );
  }
  if (Number.isFinite(versionNum) && versionNum >= 3) {
    throw new Error(
      `MDict v3 (${versionStr}) には未対応です。非暗号化MDX/MDD v1.2/2.0 または StarDict / TSV / JSON 形式を使用してください。`
    );
  }

  const isV2 = Number.isFinite(versionNum) && versionNum >= 2.0;
  const numWidth: 4 | 8 = isV2 ? 8 : 4;
  const isUtf16 = defaultEncoding === 'UTF-16' || encodingRaw.includes('UTF-16') || encodingRaw === 'UTF16';
  const textDecoder = new TextDecoder(isUtf16 ? 'utf-16le' : 'utf-8', { fatal: false });

  // Offset after header + 4-byte Adler32 checksum
  let pos = 4 + headerLen + 4;
  const keyHeaderSize = isV2 ? 40 : 16;
  if (pos + keyHeaderSize > fullBuf.length) {
    throw new Error(`${label}キーヘッダーが切り詰められています。`);
  }

  const numKeyBlocks = readUIntBE(fullBuf, pos, numWidth);
  pos += numWidth;
  pos += numWidth; // numEntries
  if (isV2) {
    pos += numWidth; // keyInfoDecompSize
  }
  const keyInfoSize = readUIntBE(fullBuf, pos, numWidth);
  pos += numWidth;
  const keyBlocksSize = readUIntBE(fullBuf, pos, numWidth);
  pos += numWidth;
  if (isV2) {
    pos += 4; // 4-byte Adler32 checksum
  }

  if (pos + keyInfoSize + keyBlocksSize > fullBuf.length) {
    throw new Error(`${label}キーブロック領域が破損しています。`);
  }

  const keyInfoRaw = fullBuf.subarray(pos, pos + keyInfoSize);
  pos += keyInfoSize;
  const keyInfoBytes = isV2 ? decompressMdictBlock(keyInfoRaw) : keyInfoRaw;

  const keyBlockSizes: Array<{ comp: number; decomp: number }> = [];
  let kPos = 0;
  for (let i = 0; i < numKeyBlocks; i++) {
    kPos += numWidth; // numEntries in block
    const firstLen = isV2 ? readUInt16BE(keyInfoBytes, kPos) : keyInfoBytes[kPos];
    kPos += (isV2 ? 2 : 1) + (firstLen + (isV2 ? 1 : 0)) * (isUtf16 ? 2 : 1);
    const lastLen = isV2 ? readUInt16BE(keyInfoBytes, kPos) : keyInfoBytes[kPos];
    kPos += (isV2 ? 2 : 1) + (lastLen + (isV2 ? 1 : 0)) * (isUtf16 ? 2 : 1);
    const compSize = readUIntBE(keyInfoBytes, kPos, numWidth);
    kPos += numWidth;
    const decompSize = readUIntBE(keyInfoBytes, kPos, numWidth);
    kPos += numWidth;
    keyBlockSizes.push({ comp: compSize, decomp: decompSize });
  }

  const keyEntries: Array<{ offset: number; headword: string }> = [];
  let kbCursor = pos;
  for (let bi = 0; bi < keyBlockSizes.length; bi++) {
    if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
    const { comp, decomp: expectedDecomp } = keyBlockSizes[bi];
    const decomp = decompressMdictBlock(fullBuf.subarray(kbCursor, kbCursor + comp), expectedDecomp);
    kbCursor += comp;
    let p = 0;
    while (p + numWidth < decomp.length) {
      const recOff = readUIntBE(decomp, p, numWidth);
      p += numWidth;
      let end = p;
      if (isUtf16) {
        while (end + 1 < decomp.length && !(decomp[end] === 0 && decomp[end + 1] === 0)) {
          end += 2;
        }
        const hw = textDecoder.decode(decomp.subarray(p, end));
        p = end + 2;
        if (hw) keyEntries.push({ offset: recOff, headword: hw });
      } else {
        while (end < decomp.length && decomp[end] !== 0) end++;
        const hw = textDecoder.decode(decomp.subarray(p, end));
        p = end + 1;
        if (hw) keyEntries.push({ offset: recOff, headword: hw });
      }
    }
  }

  pos += keyBlocksSize;

  if (pos + numWidth * 4 > fullBuf.length) {
    throw new Error(`${label}レコードヘッダーが切り詰められています。`);
  }
  const numRecordBlocks = readUIntBE(fullBuf, pos, numWidth);
  pos += numWidth;
  pos += numWidth; // numEntries
  const recInfoSize = readUIntBE(fullBuf, pos, numWidth);
  pos += numWidth;
  pos += numWidth; // recBlocksSize

  const recBlockSizes: Array<{ comp: number; decomp: number }> = [];
  let rPos = pos;
  for (let i = 0; i < numRecordBlocks; i++) {
    const comp = readUIntBE(fullBuf, rPos, numWidth);
    rPos += numWidth;
    const decomp = readUIntBE(fullBuf, rPos, numWidth);
    rPos += numWidth;
    recBlockSizes.push({ comp, decomp });
  }
  pos += recInfoSize;

  const totalRecDecomp = recBlockSizes.reduce((s, b) => s + b.decomp, 0);
  if (totalRecDecomp > 128 * 1024 * 1024) {
    throw new Error(
      `この${label}ファイルは展開後サイズが大きすぎます (${Math.round(totalRecDecomp / 1024 / 1024)}MB)。上限は128MBです。`
    );
  }
  const recordPool = new Uint8Array(totalRecDecomp);
  let poolCursor = 0;
  let rbCursor = pos;
  for (let i = 0; i < recBlockSizes.length; i++) {
    if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
    const { comp, decomp: expectedDecomp } = recBlockSizes[i];
    const decomp = decompressMdictBlock(fullBuf.subarray(rbCursor, rbCursor + comp), expectedDecomp);
    rbCursor += comp;
    recordPool.set(decomp, poolCursor);
    poolCursor += decomp.length;
  }

  return {
    versionStr,
    encodingRaw,
    titleAttr,
    isUtf16,
    keyEntries,
    recordPool,
    poolLength: poolCursor,
  };
}

/**
 * Extracts binary media resources from an unencrypted MDict .mdd file into a safe MIME-validated map.
 * Respects dynamic quota-aware storage budget (`budget`).
 */
export function parseMdictResourceMap(
  fullBuf: Uint8Array,
  signal?: AbortSignal,
  budget?: MddStorageBudget
): {
  resources: Array<{ path: string; mimeType: string; bytes: ArrayBuffer }>;
  skippedUnsafe: number;
  skippedOversized: number;
} {
  const singleLimit = budget?.singleMaxBytes ?? DEFAULT_MDD_SINGLE_LIMIT_BYTES;
  const totalLimit = budget?.totalMaxBytes ?? DEFAULT_MDD_TOTAL_LIMIT_BYTES;
  const container = parseMdictContainer(fullBuf, 'MDict (.mdd)', 'UTF-16', signal);
  const resources: Array<{ path: string; mimeType: string; bytes: ArrayBuffer }> = [];
  let skippedUnsafe = 0;
  let skippedOversized = 0;
  let totalStored = 0;

  for (let i = 0; i < container.keyEntries.length; i++) {
    if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
    const entry = container.keyEntries[i];
    const normPath = normalizeMdictMediaPath(entry.headword);
    if (!normPath) {
      skippedUnsafe++;
      continue;
    }
    const start = entry.offset;
    const end = i + 1 < container.keyEntries.length ? container.keyEntries[i + 1].offset : container.poolLength;
    if (start < 0 || end <= start || end > container.poolLength) continue;
    const size = end - start;
    if (size > singleLimit || totalStored + size > totalLimit) {
      skippedOversized++;
      continue;
    }
    const slice = container.recordPool.subarray(start, end);
    const mimeType = detectSafeMdictResourceMime(normPath, slice);
    if (!mimeType) {
      skippedUnsafe++;
      continue;
    }
    const copy = new Uint8Array(size);
    copy.set(slice);
    resources.push({
      path: normPath,
      mimeType,
      bytes: copy.buffer,
    });
    totalStored += size;
  }

  return { resources, skippedUnsafe, skippedOversized };
}

/**
 * Parses unencrypted uncompressed / LZO1X / zlib MDict (.mdx) v1.2 / v2.0 dictionaries in browser.
 * Optionally parses a paired .mdd resource file and stores safe MIME/magic-validated media in IndexedDB.
 * Explicitly rejects encrypted files and v3 format with exact reasons.
 */
export async function importMDict(params: {
  file: File;
  mddFile?: File;
  name: string;
  onProgress?: (p: ImportProgress) => void;
  signal?: AbortSignal;
}): Promise<ImportDictResult> {
  const { file, mddFile, name, onProgress, signal } = params;
  onProgress?.({ phase: 'MDict (.mdx) を読み込み中...', current: 0, total: 1 });

  const fullBuf = new Uint8Array(await file.arrayBuffer());
  const container = parseMdictContainer(fullBuf, 'MDict (.mdx)', 'UTF-8', signal);
  const textDecoder = new TextDecoder(container.isUtf16 ? 'utf-16le' : 'utf-8', { fatal: false });

  const dictId = generateId();
  const records: ExternalDictEntryRecord[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < container.keyEntries.length; i++) {
    if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
    const start = container.keyEntries[i].offset;
    const end =
      i + 1 < container.keyEntries.length ? container.keyEntries[i + 1].offset : container.poolLength;
    if (start < 0 || end <= start || end > container.poolLength) continue;
    const rawDef = textDecoder.decode(container.recordPool.subarray(start, end)).replace(/\0+$/, '');
    const mediaRefs = extractSafeMdictMediaRefs(rawDef);
    const cleaned = sanitizeDictHtmlToText(rawDef);
    const senses = cleaned
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((senseText) => ({ pos: '', senseText }));
    const rec = buildRecord(
      dictId,
      container.keyEntries[i].headword,
      senses,
      '',
      '',
      undefined,
      mediaRefs
    );
    if (rec) records.push(rec);
  }

  if (records.length === 0) {
    throw new Error('MDict (.mdx) から有効な見出し語・語義を抽出できませんでした。');
  }

  let savedMddCount = 0;
  if (mddFile) {
    onProgress?.({ phase: 'MDict (.mdd) リソースを検証・保存中...', current: 0, total: 1 });
    try {
      const budget = await estimateMddStorageBudget();
      const mddBuf = new Uint8Array(await mddFile.arrayBuffer());
      const parsedMdd = parseMdictResourceMap(mddBuf, signal, budget);
      for (let i = 0; i < parsedMdd.resources.length; i++) {
        if (signal?.aborted) throw new Error('インポートがキャンセルされました。');
        const res = parsedMdd.resources[i];
        await saveExternalDictResource(dictId, res.path, res.mimeType, res.bytes);
        savedMddCount++;
      }
      if (parsedMdd.skippedUnsafe > 0 && warnings.length < 10) {
        warnings.push(
          `MDD: 非対応または安全確認できない形式（SVG/HTML/不正パス等含む）のリソース ${parsedMdd.skippedUnsafe}件をスキップしました`
        );
      }
      if (parsedMdd.skippedOversized > 0 && warnings.length < 10) {
        const sMb = Math.round(budget.singleMaxBytes / (1024 * 1024));
        const tMb = Math.round(budget.totalMaxBytes / (1024 * 1024));
        warnings.push(
          `MDD: 端末容量に基づく保存上限（単体${sMb}MB / 合計${tMb}MB）を超えたリソース ${parsedMdd.skippedOversized}件をスキップしました`
        );
      }
    } catch (err) {
      await deleteExternalDictResources(dictId).catch(() => undefined);
      if (signal?.aborted) throw err;
      if (warnings.length < 10) {
        warnings.push(
          `MDDの読み込みをスキップしました: ${err instanceof Error ? err.message : '不明なエラー'}`
        );
      }
    }
  }

  const meta: ExternalDictionaryMeta = {
    id: dictId,
    name: name.trim() || container.titleAttr || file.name.replace(/\.mdx$/i, ''),
    format: 'mdict',
    entryCount: records.length,
    senseCount: records.reduce((s, r) => s + r.senses.length, 0),
    idiomCount: records.filter((r) => r.isIdiom).length,
    sourceNote: `${file.name} (MDict v${container.versionStr}, ${container.encodingRaw}, 非暗号化${savedMddCount > 0 ? `, MDD ${savedMddCount}件保存` : ''})`,
    importedAt: Date.now(),
    supportsHtmlStripped: true,
  };
  await saveRecordsWithIndexAndRollback(dictId, records, meta, onProgress, signal);
  return { meta, warnings };
}

/**
 * Inspects EPWING (CATALOG / CATALOGS) folder files and reports exact status honestly.
 * Full HONMON binary decompression & gaiji rendering are NOT implemented in browser.
 */
export async function importEpwing(params: {
  files: File[];
}): Promise<ImportDictResult> {
  const { files } = params;
  const catalogFile = files.find((f) =>
    /^(catalog|catalogs)$/i.test(f.name.split('/').pop() ?? f.name)
  );
  if (!catalogFile) {
    throw new Error(
      'EPWING形式の読み込みには、CATALOG または CATALOGS ファイルを含む辞書データを選択してください。'
    );
  }
  const buf = await catalogFile.slice(0, Math.min(catalogFile.size, 4096)).arrayBuffer();
  const view = new DataView(buf);
  const bookCount = buf.byteLength >= 2 ? view.getUint16(0, false) : 0;
  throw new Error(
    `EPWING ${catalogFile.name} を検出しました (収録書籍数ヘッダ値: ${bookCount})。EPWING固有のHONMON本文圧縮・外字テーブルのブラウザ上での完全展開は未実装のため、StarDict / TSV / JSON 形式へ変換してからインポートしてください。`
  );
}
