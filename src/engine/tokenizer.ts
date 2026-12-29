import type { TokenSpan } from '../types/models';

// Full Unicode letter + combining-mark aware tokenizer supporting accented words, NFD marks, apostrophes, and Unicode dashes/hyphens.
const WORD_REGEX = /(?:\p{L}\p{M}*)+(?:['’\u02BC\-\u2010\u2011](?:\p{L}\p{M}*)+)*/gu;
const UNICODE_DASH_RE = /[\u2010-\u2015\u2212]/g;

/**
 * Normalizes curly apostrophes/Unicode dashes and trims outer punctuation for dictionary lookup.
 * Note: Displayed document text and UTF-16 offsets are NEVER modified by this helper.
 */
export function normalizeTokenText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(UNICODE_DASH_RE, '-')
    .replace(/^['"-]+|['"-]+$/g, '')
    .toLowerCase()
    .trim();
}

export function normalizeHeadwordKey(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(UNICODE_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Tokenizes a text slice preserving exact UTF-16 character offsets relative to `baseOffset`.
 */
export function tokenizeWithOffsets(text: string, baseOffset = 0): TokenSpan[] {
  const tokens: TokenSpan[] = [];
  WORD_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = WORD_REGEX.exec(text)) !== null) {
    let raw = match[0];
    let start = baseOffset + match.index;
    // Include trailing possessive apostrophe like "teachers'" only if immediately following the matched token
    const afterIdx = match.index + raw.length;
    if (
      (text[afterIdx] === "'" || text[afterIdx] === '\u2019' || text[afterIdx] === '\u02BC') &&
      raw.toLowerCase().endsWith('s') &&
      (afterIdx + 1 >= text.length || !/[\p{L}\p{M}]/u.test(text[afterIdx + 1]))
    ) {
      raw += text[afterIdx];
    }
    const end = start + raw.length;
    const lower = normalizeTokenText(raw);
    if (!lower) continue;
    tokens.push({
      index: idx++,
      text: raw,
      lower,
      start,
      end,
    });
  }
  return tokens;
}

function isSentenceAbbreviation(sliceBeforeDot: string): boolean {
  return /(?:^|[\s([{"'“‘])(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|Mt|vs|etc|e\.g|i\.e|cf|al|No|Vol|Fig|Inc|Ltd|Co|U\.S|U\.K|Ph\.D|pp|p|ch|sec|approx|dept|univ|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.$/i.test(
    sliceBeforeDot
  );
}

function isBlankLineBoundaryLeft(text: string, index: number): boolean {
  // Break only on empty/blank line (\n[ \t]*\n) so soft single-line wraps stay inside the sentence
  if (text[index] !== '\n') return false;
  let k = index - 1;
  while (k >= 0 && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r')) {
    k--;
  }
  return k >= 0 && text[k] === '\n';
}

function isBlankLineBoundaryRight(text: string, index: number): boolean {
  if (text[index] !== '\n') return false;
  let k = index + 1;
  while (k < text.length && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r')) {
    k++;
  }
  return k < text.length && text[k] === '\n';
}

/**
 * Finds the clause/sentence range containing `charOffset`.
 * - Breaks on blank lines (paragraph boundaries), `.`, `!`, `?`, `;`, `:`
 * - Does NOT break on single soft line-wrap newlines so wrapped idioms remain detectable
 * - Uses a generous pathological-input ceiling (16000 chars) rather than clipping long sentences
 * - Preserves exact offsets into `fullText`
 */
export function getSentenceWindow(
  fullText: string,
  charOffset: number,
  maxRadius = 16000
): { start: number; end: number; text: string } {
  const len = fullText.length;
  const clamped = Math.max(0, Math.min(len, charOffset));

  let start = clamped;
  const lowerBound = Math.max(0, clamped - maxRadius);
  while (start > lowerBound) {
    const ch = fullText[start - 1];
    if (ch === '!' || ch === '?' || ch === ';' || ch === ':') {
      break;
    }
    if (ch === '\n' && isBlankLineBoundaryLeft(fullText, start - 1)) {
      break;
    }
    if (ch === '.') {
      const next = fullText[start];
      const prev = fullText.slice(Math.max(0, start - 12), start);
      if (!isSentenceAbbreviation(prev) && (!next || /\s|["')\]”’]/.test(next))) {
        break;
      }
    }
    start--;
  }

  let end = clamped;
  const upperBound = Math.min(len, clamped + maxRadius);
  while (end < upperBound) {
    const ch = fullText[end];
    if (ch === '\n' && isBlankLineBoundaryRight(fullText, end)) {
      break;
    }
    if (ch === '!' || ch === '?' || ch === ';' || ch === ':') {
      end++;
      break;
    }
    if (ch === '.') {
      const next = fullText[end + 1];
      const prev = fullText.slice(Math.max(0, end - 11), end + 1);
      if (!isSentenceAbbreviation(prev) && (!next || /\s|["')\]”’]/.test(next))) {
        end++;
        break;
      }
    }
    end++;
  }

  return {
    start,
    end,
    text: fullText.slice(start, end),
  };
}

/**
 * Finds the exact word token under a logical character offset within `fullText`.
 */
export function findTokenAtOffset(fullText: string, charOffset: number): {
  sentence: { start: number; end: number; text: string };
  tokens: TokenSpan[];
  token: TokenSpan | null;
} {
  const sentence = getSentenceWindow(fullText, charOffset);
  const tokens = tokenizeWithOffsets(sentence.text, sentence.start);
  let found: TokenSpan | null = null;
  for (const t of tokens) {
    if (charOffset >= t.start && charOffset < t.end) {
      found = t;
      break;
    }
  }
  return { sentence, tokens, token: found };
}

/**
 * Splits fullText into paragraph blocks keeping exact start/end char offsets
 * including empty lines so blank lines and paragraph spacing are preserved verbatim.
 */
export interface ParagraphBlock {
  index: number;
  start: number;
  end: number;
  text: string;
  isBlank: boolean;
}

export function splitIntoParagraphBlocks(fullText: string): ParagraphBlock[] {
  const lines = fullText.split('\n');
  const blocks: ParagraphBlock[] = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const start = cursor;
    const end = start + line.length;
    blocks.push({
      index: i,
      start,
      end,
      text: line,
      isBlank: line.trim().length === 0,
    });
    cursor = end + 1; // for '\n'
  }
  return blocks;
}
