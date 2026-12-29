/**
 * Interlinear Japanese translation line-alignment & chunking helpers.
 * Translations are stored independently from English `content` and aligned strictly
 * by hard `\n` line breaks (never soft wraps), so English UTF-16 offsets, dictionary
 * lookups, and Anki TXT exports remain completely untouched.
 */

export interface TranslationLinePair {
  /** 1-based line number for human-readable UI display */
  lineNumber: number;
  /** English line text at this hard-line index */
  enLine: string;
  /** Japanese translation line text at this hard-line index */
  jaLine: string;
}

export interface TranslationAlignmentReport {
  enLineCount: number;
  jaLineCount: number;
  hasMismatch: boolean;
  /** jaLineCount - enLineCount */
  delta: number;
  pairs: TranslationLinePair[];
}

export function normalizeTranslationLineEndings(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function splitTranslationLines(raw: string | undefined): string[] {
  if (raw === undefined || raw === null) return [];
  return normalizeTranslationLineEndings(raw).split('\n');
}

function stripSingleTrailingEmptyLine(lines: string[]): string[] {
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    return lines.slice(0, -1);
  }
  return lines;
}

export function hasNonEmptyTranslation(raw: string | undefined): boolean {
  return typeof raw === 'string' && raw.trim().length > 0;
}

export function analyzeTranslationAlignment(
  enContent: string,
  jaText: string | undefined
): TranslationAlignmentReport {
  const rawEnLines = enContent.split('\n');
  const rawJaLines = jaText ? splitTranslationLines(jaText) : [];

  const enLines = stripSingleTrailingEmptyLine(rawEnLines);
  const jaLines = stripSingleTrailingEmptyLine(rawJaLines);

  const enLineCount = enLines.length;
  const jaLineCount = jaText && jaText.trim().length > 0 ? jaLines.length : 0;
  const hasMismatch = jaLineCount > 0 && enLineCount !== jaLineCount;

  const maxLen = Math.max(enLineCount, jaLineCount);
  const pairs: TranslationLinePair[] = [];
  for (let i = 0; i < maxLen; i++) {
    pairs.push({
      lineNumber: i + 1,
      enLine: enLines[i] ?? '',
      jaLine: jaLines[i] ?? '',
    });
  }

  return {
    enLineCount,
    jaLineCount,
    hasMismatch,
    delta: jaLineCount - enLineCount,
    pairs,
  };
}

/**
 * Splits English content into logical hard-line entries matching `analyzeTranslationAlignment`.
 * Preserves blank lines exactly so line indices stay 1:1 with the rendered reader paragraphs.
 */
export function splitEnglishLinesForTranslation(enContent: string): string[] {
  const normalized = normalizeTranslationLineEndings(enContent);
  return stripSingleTrailingEmptyLine(normalized.split('\n'));
}

const COMMON_ABBREV_RE =
  /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|No|Vol|pp|Inc|Ltd|Co|U\.S|U\.K)\.?$/i;

/**
 * Splits a long logical English line at sentence boundaries (or clause boundaries as a last resort)
 * so MarianMT / NLLB models never silently truncate long university-exam-level paragraphs.
 */
export function splitLineIntoTranslationChunks(line: string, maxChars = 280): string[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  // 1. Split into sentences while avoiding common abbreviations
  const sentences: string[] = [];
  let cursor = 0;
  const boundaryRe = /([.!?]["'”’)\]]*)\s+(?=[A-Z0-9"'“‘(\[])/g;
  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(trimmed)) !== null) {
    const endIdx = match.index + match[1].length;
    const candidate = trimmed.slice(cursor, endIdx).trim();
    if (COMMON_ABBREV_RE.test(candidate)) {
      continue;
    }
    if (candidate) sentences.push(candidate);
    cursor = match.index + match[0].length;
  }
  const tail = trimmed.slice(cursor).trim();
  if (tail) sentences.push(tail);

  // 2. Pack sentences into chunks under maxChars, breaking oversized single sentences cleanly
  const chunks: string[] = [];
  let current = '';
  const pushOrSplit = (piece: string) => {
    if (piece.length <= maxChars) {
      if (!current) {
        current = piece;
      } else if (current.length + 1 + piece.length <= maxChars) {
        current = `${current} ${piece}`;
      } else {
        chunks.push(current);
        current = piece;
      }
      return;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    // Split oversized sentence on semicolon / comma / whitespace
    let rest = piece;
    while (rest.length > maxChars) {
      const slice = rest.slice(0, maxChars);
      let splitAt = Math.max(slice.lastIndexOf('; '), slice.lastIndexOf(': '));
      if (splitAt < maxChars * 0.4) splitAt = slice.lastIndexOf(', ');
      if (splitAt < maxChars * 0.4) splitAt = slice.lastIndexOf(' ');
      if (splitAt <= 0) splitAt = maxChars;
      const part = rest.slice(0, splitAt + (rest[splitAt] === ',' || rest[splitAt] === ';' || rest[splitAt] === ':' ? 1 : 0)).trim();
      if (part) chunks.push(part);
      rest = rest.slice(part.length).trim();
    }
    if (rest) current = rest;
  };

  for (const s of sentences) {
    pushOrSplit(s);
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [trimmed];
}

/**
 * Strips embedded newlines from a translated line output so 1 logical English line
 * always corresponds to exactly 1 Japanese line.
 */
export function sanitizeSingleLineTranslation(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Normalizes a dragged multi-word English selection (including cross-line wraps)
 * into a clean single-line phrase for Stage-2 auto-translation.
 */
export function normalizeRangeQueryForTranslation(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Determines whether automatic generation can be skipped because an up-to-date
 * translation already exists for this exact English content hash.
 */
export function shouldSkipAutoTranslation(
  doc: {
    contentHash: string;
    translationText?: string;
    translationSource?: 'auto' | 'manual';
    translationContentHash?: string;
    translationModelId?: string;
  },
  targetModelId: string,
  force = false
): boolean {
  if (force) return false;
  if (!hasNonEmptyTranslation(doc.translationText)) return false;
  if (doc.translationSource === 'manual') return true;
  return (
    doc.translationContentHash === doc.contentHash &&
    doc.translationModelId === targetModelId
  );
}
