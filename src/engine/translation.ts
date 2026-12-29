/**
 * Interlinear Japanese translation line-alignment helpers.
 * Legacy/manual line-by-line translations remain supported alongside sentence-level
 * AI translation JSON imports (`doc.aiTranslation`). Neither ever modifies English
 * `content`, UTF-16 offsets, dictionary lookups, or Anki TXT exports.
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

export function hasAnyTranslation(doc: {
  translationText?: string;
  aiTranslation?: { sentences?: Record<string, { ja?: string }> };
}): boolean {
  if (hasNonEmptyTranslation(doc.translationText)) return true;
  if (doc.aiTranslation?.sentences) {
    return Object.values(doc.aiTranslation.sentences).some(
      (s) => typeof s.ja === 'string' && s.ja.trim().length > 0
    );
  }
  return false;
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
