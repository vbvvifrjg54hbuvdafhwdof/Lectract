export type InflectionMapLike = Record<string, string[]>;

// Schema v2 tuple:
// [normalizedHeadword, tokensArray, rolesCompact, maxSpan, slotAfterIndex, flags(bit0=separable, bit1=passive), articleMode('f'|'o'), patternTypeChar]
export type IdiomPatternV2 = [string, string[], string, number, number, number, string, string];
// Legacy Schema v1 tuple fallback
export type IdiomPatternV1 = [string, string[], number, number, string];

export interface IdiomsJson {
  schemaVersion?: number;
  p: Record<string, IdiomPatternV2 | IdiomPatternV1>;
  i: Record<string, number[]>;
}

const STOP_ANCHORS = new Set([
  'a', 'an', 'the', 'of', 'in', 'to', 'for', 'on', 'with', 'at', 'by', 'from',
  'and', 'or', 'be', 'is', 'are', 'was', 'were', 'it', 'this', 'that', 'into', 'out', 'up', 'off', 'down',
]);

const PLACEHOLDER_TOKENS = new Set([
  'one', "one's", 'sb', 'sth', 'somebody', 'someone', 'something', 'oneself',
]);

/**
 * Pure, DOM-free and NLP-free builder for external dictionary inverted idiom indexes.
 * Kept separate from idiomDetector.ts so backup/import screens never pull wink-nlp onto the main thread.
 */
export function buildExternalIdiomIndex(
  normalizedHeadwords: string[],
  inflections: InflectionMapLike = {}
): IdiomsJson {
  const p: Record<string, IdiomPatternV2> = {};
  const i: Record<string, number[]> = {};
  let nextId = 1;

  for (const hw of normalizedHeadwords) {
    const tokens = hw
      .normalize('NFC')
      .replace(/[\u2018\u2019\u02BC]/g, "'")
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, ''))
      .filter(Boolean);
    if (tokens.length < 2 || tokens.length > 24) continue;

    // Only treat as separable when an explicit object/reflexive placeholder sits inside the headword
    const placeholderIdx = tokens.findIndex(
      (t, idx) => idx > 0 && idx < tokens.length - 1 && PLACEHOLDER_TOKENS.has(t)
    );
    const hasExplicitSlot = placeholderIdx >= 1;

    const roles = tokens
      .map((t) => {
        if (PLACEHOLDER_TOKENS.has(t)) return 'x';
        if (STOP_ANCHORS.has(t)) return 'f';
        return 'n';
      })
      .join('');

    const coreCount = tokens.filter((t) => !PLACEHOLDER_TOKENS.has(t)).length;
    if (coreCount < 2) continue;

    const flags = hasExplicitSlot ? 1 : 0; // Do not guess passive/separable without evidence
    const maxSpan = hasExplicitSlot ? coreCount + 12 : tokens.length;

    const pid = nextId++;
    p[String(pid)] = [
      hw,
      tokens,
      roles,
      maxSpan,
      hasExplicitSlot ? placeholderIdx - 1 : -1,
      flags,
      'f',
      hasExplicitSlot ? 'p' : 'i',
    ];

    const anchorSet = new Set<string>();
    for (const tok of tokens) {
      if (!STOP_ANCHORS.has(tok) && !PLACEHOLDER_TOKENS.has(tok)) {
        anchorSet.add(tok);
        for (const lem of inflections[tok] ?? []) anchorSet.add(lem);
      }
    }
    if (anchorSet.size === 0) anchorSet.add(tokens[0]);
    for (const anchor of anchorSet) {
      if (!i[anchor]) i[anchor] = [];
      i[anchor].push(pid);
    }
  }

  return { schemaVersion: 2, p, i };
}
