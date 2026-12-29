/**
 * Offset-preserving English sentence segmentation for simple 1-sentence-to-1-translation mapping.
 *
 * Rules:
 * - Never alters source `content` or UTF-16 character offsets.
 * - Splits ONLY at sentence-ending punctuation (`.`, `?`, `!`), NOT by word, phrase, clause, or hard `\n`.
 * - Blank lines (`\n\n`) delimit paragraph boundaries.
 * - Protects abbreviations (`Mr.`, `Dr.`, `Prof.`, `e.g.`, `i.e.`, `etc.`, `vs.`, `U.S.`, `a.m.`, `p.m.`),
 *   decimals (`3.14`), ellipses (`...`), and personal initials (`J. K. Rowling`).
 * - Assigns one sequential numeric ID per sentence (`1, 2, 3, ...`).
 * - Does NOT decompose into word tokens or assign token IDs (dictionary tokenizer in tokenizer.ts is untouched).
 */

export interface SegmentedSentence {
  /** Sequential 1-based sentence ID: 1, 2, 3, ... */
  id: number;
  /** 0-based order index */
  index: number;
  /** Exact UTF-16 start offset in full document.content */
  startOffset: number;
  /** Exact UTF-16 end offset (exclusive) in full document.content */
  endOffset: number;
  /** Exact original slice document.content.slice(startOffset, endOffset) */
  rawText: string;
  /** Clean single-line English text for prompt output (newlines/runs of spaces collapsed) */
  normalizedText: string;
  /** Approximate word count (whitespace-delimited) for optional word-count prompt splitting */
  wordCount: number;
  /** Paragraph index (separated by blank lines) */
  paragraphIndex: number;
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
const MULTI_DOT_ABBREV_RE =
  /(?:^|[\s("“‘(\[])(?:e\.g|i\.e|a\.m|p\.m|u\.s|u\.s\.a|u\.k|e\.u|u\.n|ph\.d|b\.a|m\.a|m\.d|d\.c|n\.y|b\.c|a\.d|et al|s\.t|n\.b|p\.s|q\.e\.d)$/i;

const SENTENCE_END_MULTI_DOT_ABBREVS = new Set([
  'a.m',
  'p.m',
  'u.s',
  'u.s.a',
  'u.k',
  'ph.d',
  'b.c',
  'a.d',
  'q.e.d',
]);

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

  // 2. Ellipsis: "..."
  if (next === '.' || prev === '.') {
    if (next === '.') return false;
    let wsEnd = dotIdx + 1;
    while (wsEnd < text.length && CLOSING_PUNCT.has(text[wsEnd])) wsEnd++;
    if (wsEnd >= text.length) return true;
    const afterWs = text.slice(wsEnd).match(/^\s*/)?.[0] ?? '';
    const lookIdx = wsEnd + afterWs.length;
    if (lookIdx >= text.length) return true;
    if (isBlankLineBetween(text, wsEnd, lookIdx)) return true;
    return isUpperAscii(text[lookIdx]) && afterWs.length > 0;
  }

  // 3. Multi-letter dotted abbreviation BEFORE this dot, e.g. "e.g.", "U.S.", "Ph.D.", "p.m."
  const prefix = text.slice(Math.max(0, dotIdx - 12), dotIdx);
  if (MULTI_DOT_ABBREV_RE.test(prefix)) {
    let after = dotIdx + 1;
    while (after < text.length && CLOSING_PUNCT.has(text[after])) after++;
    const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
    const nextIdx = after + ws.length;
    if (nextIdx >= text.length) return true;
    if (isBlankLineBetween(text, after, nextIdx)) return true;
    if (ws.includes('\n') && isUpperAscii(text[nextIdx])) {
      const abbrevMatch = prefix.match(/([a-z.]+)$/i)?.[1]?.toLowerCase() ?? '';
      if (SENTENCE_END_MULTI_DOT_ABBREVS.has(abbrevMatch)) {
        return true;
      }
    }
    return false;
  }

  // 4. Inside a multi-dot abbreviation like "U.S." (at first dot) or "e.g." (at first dot)
  if (
    isAlphaNum(prev) &&
    next !== undefined &&
    /[A-Za-z]\./.test(text.slice(dotIdx + 1, dotIdx + 3))
  ) {
    return false;
  }

  // 5. Known single-word abbreviations (Mr., Dr., Prof., etc., Fig., vs., Jan., ...)
  const word = getWordBeforeDot(text, dotIdx);
  const wordLower = word.toLowerCase();
  const charBeforeWord = text[dotIdx - word.length - 1];
  const isWordStart =
    dotIdx - word.length === 0 || !/[A-Za-z0-9.]/.test(charBeforeWord ?? '');

  if (isWordStart && SINGLE_WORD_ABBREVS.has(wordLower)) {
    let after = dotIdx + 1;
    while (after < text.length && CLOSING_PUNCT.has(text[after])) after++;
    const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
    if (after + ws.length >= text.length) return true;
    if (isBlankLineBetween(text, after, after + ws.length)) return true;
    return false;
  }

  // 6. Person initials: single uppercase letter like "J. K. Rowling" or "John F. Kennedy"
  if (isWordStart && word.length === 1 && isUpperAscii(word)) {
    const after = dotIdx + 1;
    const ws = text.slice(after).match(/^\s*/)?.[0] ?? '';
    const nextIdx = after + ws.length;
    if (nextIdx >= text.length) return true;
    if (isBlankLineBetween(text, after, nextIdx)) return true;
    if (ws.length > 0 && (isUpperAscii(text[nextIdx]) || /[a-z]/.test(text[nextIdx]))) {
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

  // Lowercase right after period -> do not split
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

export function normalizeSentenceText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function countSentenceWords(normalized: string): number {
  if (!normalized) return 0;
  return normalized.split(/\s+/).filter(Boolean).length;
}

/**
 * Segments English document content into sentences without altering any UTF-16 offset.
 * Paragraph boundaries are defined by blank lines (`\n\n`).
 */
export function segmentEnglishDocument(content: string): SegmentedSentence[] {
  const sentences: SegmentedSentence[] = [];
  if (!content) return sentences;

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

  let sentenceId = 1;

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

      sentences.push({
        id: sentenceId++,
        index: sentences.length,
        startOffset: absStart,
        endOffset: absEnd,
        rawText,
        normalizedText,
        wordCount: countSentenceWords(normalizedText),
        paragraphIndex: pr.index,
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
