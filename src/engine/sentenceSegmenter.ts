import { tokenizeWithOffsets } from './tokenizer';

/**
 * Exact, offset-preserving English sentence segmentation and token ID assignment.
 *
 * Rules:
 * - Never alters source `content` or UTF-16 character offsets.
 * - Splits by sentence-ending punctuation (`.`, `?`, `!`), NOT by hard `\n` breaks.
 * - Sentences spanning across soft/hard `\n` line wraps remain ONE sentence.
 * - Blank lines (`\n\n`) delimit paragraph boundaries.
 * - Does NOT split on titles (`Mr.`, `Dr.`, `Prof.`), abbreviations (`e.g.`, `i.e.`,
 *   `etc.`, `vs.`, `U.S.`, `a.m.`), decimals (`3.14`), or personal initials (`J. K. Rowling`).
 * - Assigns stable unique sentence IDs (`S001`, `S002`, ...) and word-level token IDs
 *   (`t1`, `t2`, ...) with exact UTF-16 `[start, end]` offsets in the original text.
 */

export interface SentenceTokenRef {
  /** Sentence-local token ID, e.g. 't1', 't2', ... */
  id: string;
  /** Exact surface text in source document */
  text: string;
  /** UTF-16 start offset in full document.content */
  start: number;
  /** UTF-16 end offset (exclusive) in full document.content */
  end: number;
}

export interface SegmentedSentence {
  /** Stable unique sentence ID, e.g. 'S001' */
  id: string;
  /** 0-based order index */
  index: number;
  /** Exact UTF-16 start offset in full document.content */
  startOffset: number;
  /** Exact UTF-16 end offset (exclusive) in full document.content */
  endOffset: number;
  /** Exact original slice document.content.slice(startOffset, endOffset) */
  rawText: string;
  /** Clean single-line text for AI prompt display (newlines/runs of spaces collapsed) */
  normalizedText: string;
  /** Paragraph index (separated by blank lines) */
  paragraphIndex: number;
  /** Word-level tokens with exact UTF-16 offsets inside full document.content */
  tokens: SentenceTokenRef[];
}

const SINGLE_WORD_ABBREVS = new Set([
  'mr',
  'mrs',
  'ms',
  'mx',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'rev',
  'hon',
  'gen',
  'col',
  'lt',
  'sgt',
  'capt',
  'cmdr',
  'gov',
  'sen',
  'rep',
  'pres',
  'supt',
  'vs',
  'etc',
  'cf',
  'al',
  'fig',
  'no',
  'nos',
  'vol',
  'vols',
  'pp',
  'p',
  'ch',
  'sec',
  'art',
  'inc',
  'ltd',
  'co',
  'corp',
  'dept',
  'univ',
  'est',
  'approx',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
  'mon',
  'tue',
  'tues',
  'wed',
  'thu',
  'thur',
  'thurs',
  'fri',
  'sat',
  'sun',
  'mt',
  'ft',
  'ave',
  'blvd',
  'rd',
  'ln',
]);

// Dotted multi-segment abbreviations (matched without trailing dot, lowercase)
const MULTI_DOT_ABBREV_RE = /(?:^|[\s("“‘(\[])(?:e\.g|i\.e|a\.m|p\.m|u\.s|u\.s\.a|u\.k|e\.u|u\.n|ph\.d|b\.a|m\.a|m\.d|d\.c|n\.y|b\.c|a\.d|et al|s\.t|n\.b|p\.s|q\.e\.d)$/i;

const CLOSING_PUNCT = new Set(['"', "'", '”', '’', ')', ']', '}']);

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function isUpperAscii(ch: string | undefined): boolean {
  return ch !== undefined && ch >= 'A' && ch <= 'Z';
}

function isAlphaNum(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function getWordBeforeDot(text: string, dotIdx: number): string {
  let i = dotIdx - 1;
  while (i >= 0 && /[A-Za-z]/.test(text[i])) i--;
  return text.slice(i + 1, dotIdx);
}

function isBlankLineBetween(text: string, fromIdx: number, toIdx: number): boolean {
  const between = text.slice(fromIdx, toIdx);
  return /\n[ \t\r]*\n/.test(between);
}

function isSentenceEndPeriod(text: string, dotIdx: number): boolean {
  const prev = text[dotIdx - 1];
  const next = text[dotIdx + 1];

  // 1. Decimal number: e.g. 3.14
  if (isDigit(prev) && isDigit(next)) return false;

  // 2. Part of an ellipsis: "..."
  if (next === '.' || prev === '.') {
    // Only consider the final dot of an ellipsis as a possible boundary
    if (next === '.') return false;
    // After ellipsis, only split if followed by whitespace + uppercase/quote+uppercase or blank line
    let wsEnd = dotIdx + 1;
    while (wsEnd < text.length && CLOSING_PUNCT.has(text[wsEnd])) wsEnd++;
    if (wsEnd >= text.length) return true;
    const afterWs = text.slice(wsEnd).match(/^\s*/)?.[0] ?? '';
    const lookIdx = wsEnd + afterWs.length;
    if (lookIdx >= text.length) return true;
    if (isBlankLineBetween(text, wsEnd, lookIdx)) return true;
    const nextChar = text[lookIdx];
    return isUpperAscii(nextChar) && afterWs.length > 0;
  }

  // 3. Multi-letter dotted abbreviation BEFORE this dot, e.g. "e.g.", "U.S.", "Ph.D.", "a.m."
  const prefix = text.slice(Math.max(0, dotIdx - 12), dotIdx);
  if (MULTI_DOT_ABBREV_RE.test(prefix)) {
    // If followed by lowercase, comma, semicolon, colon, or another dot-abbrev letter -> definitely not end.
    // On a blank line, EOF, or newline + uppercase after sentence-ending abbrevs (a.m./p.m./etc.), split.
    let after = dotIdx + 1;
    while (after < text.length && CLOSING_PUNCT.has(text[after])) after++;
    const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
    const nextIdx = after + ws.length;
    if (nextIdx >= text.length) return true;
    if (isBlankLineBetween(text, after, nextIdx)) return true;
    if (ws.includes('\n') && isUpperAscii(text[nextIdx])) {
      const abbrevMatch = prefix.match(/([a-z.]+)$/i)?.[1]?.toLowerCase() ?? '';
      if (abbrevMatch === 'a.m' || abbrevMatch === 'p.m' || abbrevMatch === 'u.s' || abbrevMatch === 'u.s.a' || abbrevMatch === 'u.k' || abbrevMatch === 'ph.d' || abbrevMatch === 'b.c' || abbrevMatch === 'a.d' || abbrevMatch === 'q.e.d') {
        return true;
      }
    }
    return false;
  }

  // 4. Inside a multi-dot abbreviation like "U.S." (at first dot) or "e.g." (at first dot)
  if (isAlphaNum(prev) && next !== undefined && /[A-Za-z]\./.test(text.slice(dotIdx + 1, dotIdx + 3))) {
    return false;
  }

  // 5. Known single-word abbreviations (Mr., Dr., Prof., etc., Fig., vs., Jan., ...)
  const word = getWordBeforeDot(text, dotIdx);
  const wordLower = word.toLowerCase();
  const charBeforeWord = text[dotIdx - word.length - 1];
  const isWordStart =
    dotIdx - word.length === 0 || !/[A-Za-z0-9.]/.test(charBeforeWord ?? '');

  if (isWordStart && SINGLE_WORD_ABBREVS.has(wordLower)) {
    // Allow sentence break ONLY if followed by EOF or blank line
    let after = dotIdx + 1;
    while (after < text.length && CLOSING_PUNCT.has(text[after])) after++;
    const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
    if (after + ws.length >= text.length) return true;
    if (isBlankLineBetween(text, after, after + ws.length)) return true;
    return false;
  }

  // 6. Person initials: single uppercase letter like "J. K. Rowling" or "John F. Kennedy"
  if (isWordStart && word.length === 1 && isUpperAscii(word)) {
    let after = dotIdx + 1;
    const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
    const nextIdx = after + ws.length;
    if (nextIdx >= text.length) return true;
    if (isBlankLineBetween(text, after, nextIdx)) return true;
    // If followed by another initial or capitalized surname or lowercase word, do NOT split
    if (ws.length > 0 && isUpperAscii(text[nextIdx])) {
      return false;
    }
    if (ws.length > 0 && /[a-z]/.test(text[nextIdx])) {
      return false;
    }
  }

  // 7. Must be followed by EOF, closing punctuation, or whitespace (not e.g. "example.com")
  let after = dotIdx + 1;
  while (after < text.length && CLOSING_PUNCT.has(text[after])) after++;
  if (after >= text.length) return true;
  if (!/\s/.test(text[after])) return false;

  const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
  const nextIdx = after + ws.length;
  if (nextIdx >= text.length) return true;
  if (isBlankLineBetween(text, after, nextIdx)) return true;

  // If next non-whitespace char is lowercase (e.g. accidental abbr), do not split
  const nextChar = text[nextIdx];
  if (nextChar >= 'a' && nextChar <= 'z') return false;

  return true;
}

function isSentenceEndOther(text: string, idx: number): boolean {
  let after = idx + 1;
  while (after < text.length && CLOSING_PUNCT.has(text[after])) after++;
  if (after >= text.length) return true;
  if (!/\s/.test(text[after])) return false;
  const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
  const nextIdx = after + ws.length;
  if (nextIdx >= text.length) return true;
  if (isBlankLineBetween(text, after, nextIdx)) return true;
  // Lowercase right after `?` / `!` inside quotes like `"Wait!" she said.` -> keep together
  const nextChar = text[nextIdx];
  if (nextChar >= 'a' && nextChar <= 'z') return false;
  return true;
}

function formatSentenceId(num: number): string {
  return `S${String(num).padStart(3, '0')}`;
}

export function normalizeSentenceText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Formats a sentence with inline word-level token IDs for compact, unambiguous AI prompts.
 * Example: `[t1]The [t2]rapid [t3]development [t4]of [t5]technology.`
 */
export function formatSentenceWithTokenIds(sentence: SegmentedSentence): string {
  if (sentence.tokens.length === 0) return sentence.normalizedText;
  let out = '';
  let cursor = sentence.startOffset;
  const full = sentence.rawText;
  for (const tok of sentence.tokens) {
    const relStart = tok.start - sentence.startOffset;
    const relEnd = tok.end - sentence.startOffset;
    if (relStart > cursor - sentence.startOffset) {
      out += full.slice(cursor - sentence.startOffset, relStart);
    }
    out += `[${tok.id}]${tok.text}`;
    cursor = sentence.startOffset + relEnd;
  }
  if (cursor < sentence.endOffset) {
    out += full.slice(cursor - sentence.startOffset);
  }
  return normalizeSentenceText(out);
}

/**
 * Segments English document content into sentences without altering any UTF-16 offset.
 * Paragraph boundaries are defined by blank lines (`\n\n`).
 */
export function segmentEnglishDocument(content: string): SegmentedSentence[] {
  const sentences: SegmentedSentence[] = [];
  if (!content) return sentences;

  // Split content into non-blank paragraph blocks while keeping exact UTF-16 offsets
  const paragraphRanges: Array<{ start: number; end: number; index: number }> = [];
  let pos = 0;
  let pIdx = 0;
  const blankSplitRe = /\r?\n[ \t\r]*\r?\n(?:[ \t\r]*\r?\n)*/g;
  let m: RegExpExecArray | null;
  while ((m = blankSplitRe.exec(content)) !== null) {
    if (m.index > pos) {
      paragraphRanges.push({ start: pos, end: m.index, index: pIdx++ });
    }
    pos = m.index + m[0].length;
  }
  if (pos < content.length) {
    paragraphRanges.push({ start: pos, end: content.length, index: pIdx++ });
  }

  let sentenceNum = 1;

  for (const pr of paragraphRanges) {
    const slice = content.slice(pr.start, pr.end);
    if (!slice.trim()) continue;

    let segStartRel = 0;
    const flushSentence = (segEndRel: number) => {
      let s = segStartRel;
      let e = segEndRel;
      while (s < e && /\s/.test(slice[s])) s++;
      while (e > s && /\s/.test(slice[e - 1])) e--;
      if (e <= s) return;

      const absStart = pr.start + s;
      const absEnd = pr.start + e;
      const rawText = content.slice(absStart, absEnd);
      const normalizedText = normalizeSentenceText(rawText);
      if (!normalizedText) return;

      const rawTokens = tokenizeWithOffsets(rawText, absStart);
      const tokens: SentenceTokenRef[] = rawTokens.map((t, idx) => ({
        id: `t${idx + 1}`,
        text: t.text,
        start: t.start,
        end: t.end,
      }));

      sentences.push({
        id: formatSentenceId(sentenceNum++),
        index: sentences.length,
        startOffset: absStart,
        endOffset: absEnd,
        rawText,
        normalizedText,
        paragraphIndex: pr.index,
        tokens,
      });
    };

    for (let i = 0; i < slice.length; i++) {
      const ch = slice[i];
      if (ch === '.') {
        if (isSentenceEndPeriod(slice, i)) {
          let endPos = i + 1;
          while (endPos < slice.length && CLOSING_PUNCT.has(slice[endPos])) endPos++;
          flushSentence(endPos);
          segStartRel = endPos;
          i = endPos - 1;
        }
      } else if (ch === '?' || ch === '!') {
        if (isSentenceEndOther(slice, i)) {
          let endPos = i + 1;
          while (endPos < slice.length && CLOSING_PUNCT.has(slice[endPos])) endPos++;
          flushSentence(endPos);
          segStartRel = endPos;
          i = endPos - 1;
        }
      }
    }

    if (segStartRel < slice.length) {
      flushSentence(slice.length);
    }
  }

  return sentences;
}

/**
 * Finds the sentence containing (or overlapping) a UTF-16 offset range.
 */
export function findSentenceForOffset(
  sentences: SegmentedSentence[],
  startOffset: number,
  endOffset = startOffset
): SegmentedSentence | null {
  for (const s of sentences) {
    if (s.endOffset > startOffset && s.startOffset <= endOffset) {
      return s;
    }
  }
  return null;
}
