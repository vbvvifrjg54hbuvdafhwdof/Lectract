import type { CharsetName } from '../types/models';

export const SUPPORTED_CHARSETS: CharsetName[] = [
  'UTF-8',
  'UTF-16LE',
  'UTF-16BE',
  'Shift_JIS',
  'EUC-JP',
];

function countReplacementOrGarbled(text: string): number {
  let bad = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) bad += 10;
    else if (code < 0x09 || (code > 0x0d && code < 0x20)) bad += 5;
  }
  return bad;
}

function scoreEnglishJapaneseReadability(text: string): number {
  let good = 0;
  const sampleLen = Math.min(text.length, 4000);
  for (let i = 0; i < sampleLen; i++) {
    const c = text.charCodeAt(i);
    if (
      (c >= 0x20 && c <= 0x7e) ||
      c === 0x0a ||
      c === 0x0d ||
      c === 0x09 ||
      c === 0x2018 ||
      c === 0x2019 ||
      c === 0x201c ||
      c === 0x201d ||
      c === 0x2013 ||
      c === 0x2014 ||
      c === 0x2026
    ) {
      good += 2;
    } else if (
      (c >= 0x3040 && c <= 0x30ff) ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      good += 1.5;
    }
  }
  return good - countReplacementOrGarbled(text.slice(0, sampleLen)) * 10;
}

export function detectCharset(buffer: ArrayBuffer): CharsetName {
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return 'UTF-8';

  // BOM checks
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'UTF-8';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'UTF-16LE';
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'UTF-16BE';
  }

  // Heuristic for BOM-less UTF-16 by checking NUL byte distribution
  const checkLen = Math.min(bytes.length, 512);
  let zeroEven = 0;
  let zeroOdd = 0;
  for (let i = 0; i < checkLen; i++) {
    if (bytes[i] === 0) {
      if (i % 2 === 0) zeroEven++;
      else zeroOdd++;
    }
  }
  if (checkLen >= 8) {
    if (zeroOdd > checkLen * 0.2 && zeroEven < checkLen * 0.05) return 'UTF-16LE';
    if (zeroEven > checkLen * 0.2 && zeroOdd < checkLen * 0.05) return 'UTF-16BE';
  }

  // Strict UTF-8 check
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    decoder.decode(bytes);
    return 'UTF-8';
  } catch {
    // Fall through to legacy Japanese encodings
  }

  // Compare Shift_JIS vs EUC-JP using fatal decoders first
  const candidates: Array<{ name: CharsetName; score: number }> = [];
  const legacyLabels: Array<{ charset: CharsetName; label: string }> = [
    { charset: 'Shift_JIS', label: 'shift_jis' },
    { charset: 'EUC-JP', label: 'euc-jp' },
  ];

  for (const { charset, label } of legacyLabels) {
    try {
      const dec = new TextDecoder(label, { fatal: true });
      const text = dec.decode(bytes);
      candidates.push({ name: charset, score: scoreEnglishJapaneseReadability(text) + 100 });
    } catch {
      try {
        const dec = new TextDecoder(label, { fatal: false });
        const text = dec.decode(bytes);
        candidates.push({ name: charset, score: scoreEnglishJapaneseReadability(text) });
      } catch {
        // Decoder unsupported in browser
      }
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].name;
  }

  return 'UTF-8';
}

export function decodeTextBytes(buffer: ArrayBuffer, charset: CharsetName): string {
  const bytes = new Uint8Array(buffer);
  const labelMap: Record<CharsetName, string> = {
    'UTF-8': 'utf-8',
    'UTF-16LE': 'utf-16le',
    'UTF-16BE': 'utf-16be',
    Shift_JIS: 'shift_jis',
    'EUC-JP': 'euc-jp',
  };
  let decoded: string;
  try {
    const dec = new TextDecoder(labelMap[charset], { fatal: false });
    decoded = dec.decode(bytes);
  } catch {
    decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  // Strip leading BOM character if present
  if (decoded.charCodeAt(0) === 0xfeff) {
    decoded = decoded.slice(1);
  }

  // Normalize CRLF/CR to LF while preserving every line break and blank line
  return decoded.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function countWords(text: string): number {
  const matches = text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return matches ? matches.length : 0;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  let bytes: Uint8Array;
  if (typeof data === 'string') {
    bytes = new TextEncoder().encode(data);
  } else if (data instanceof Uint8Array) {
    bytes = data;
  } else {
    bytes = new Uint8Array(data);
  }
  const digestInput = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const hashBuffer = await crypto.subtle.digest('SHA-256', digestInput);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}
