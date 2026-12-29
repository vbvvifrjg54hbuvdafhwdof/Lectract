import type { TokenSpan } from '../types/models';
import { normalizeHeadwordKey } from './tokenizer';

export interface VariantsJson {
  schemaVersion?: number;
  r: Record<string, string>; // relationName -> shortCode
  v: Record<string, Array<[string, string, number]>>; // normForm -> [[target, relCode, sourceIdx], ...]
}

export interface ResolvedVariantTarget {
  target: string;
  relation: string;
  relationLabel: string;
  sourceIdx: number;
  hop: number;
  isReferenceOnly: boolean;
}

export interface ResolveVariantOptions {
  maxDepth?: number;
  /**
   * When false (default; used for context long-press & auto-registration), ONLY
   * lexical-equivalent relations are followed. Non-equivalent reference relations
   * (`abbreviation`, `cross_ref`) are excluded so e.g. possessive "John's" never
   * pulls in/auto-registers "cambridge" or "oxford".
   *
   * When true (used for explicit manual search), direct (hop 1) `abbreviation`
   * and `cross_ref` targets are included and clearly flagged as reference-only,
   * without chaining them across incompatible relation types.
   */
  includeReferenceRelations?: boolean;
}

export const EMPTY_VARIANTS: VariantsJson = { schemaVersion: 1, r: {}, v: {} };

/**
 * Relations that represent the same lexical item (inflected form, spelling variant,
 * US/UK variant, alternate form, contraction, multi-word spelling variant).
 */
export const LEXICAL_EQUIVALENT_RELATIONS = new Set<string>([
  'inflection',
  'spelling_variant',
  'us_uk_variant',
  'alt_form',
  'contraction',
  'multi_word_variant',
]);

/**
 * Relations that point to a different or context-specific lexical entry
 * (abbreviations, acronyms, college nicknames, general cross references).
 */
export const REFERENCE_ONLY_RELATIONS = new Set<string>([
  'abbreviation',
  'cross_ref',
]);

export const VARIANT_RELATION_LABELS: Record<string, string> = {
  inflection: '活用形',
  spelling_variant: '異綴',
  us_uk_variant: '米英異綴',
  alt_form: '異形',
  contraction: '縮約形',
  abbreviation: '略語',
  multi_word_variant: '複合語異綴',
  cross_ref: '参照',
};

const STOP_ANCHORS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'for', 'by', 'as', 'is', 'be',
  'it', 'or', 'and', 'but', 'not', 'no', 'so', 'up', 'out', 'off', 'with', 'from',
  'into', 'over', 'one', 'his', 'her', 'its', 'our', 'your', 'their', 'my',
  "one's", 'someone', 'something', 'somebody', 'sb', 'sth',
]);

function buildCodeToRelMap(variants: VariantsJson): Map<string, string> {
  const codeToRel = new Map<string, string>();
  for (const [relName, code] of Object.entries(variants.r || {})) {
    codeToRel.set(code, relName);
  }
  return codeToRel;
}

/**
 * Cycle-safe, relation-aware BFS resolver for `variants.json`.
 * - Multi-hop chaining strictly follows ONLY `LEXICAL_EQUIVALENT_RELATIONS`.
 * - `REFERENCE_ONLY_RELATIONS` (`abbreviation`, `cross_ref`) are NEVER chained
 *   across hops and are ONLY emitted at hop 1 when `includeReferenceRelations` is true.
 * - Preserves ALL valid alternate targets and provenance/relation labels.
 */
export function resolveVariantTargets(
  rawForm: string,
  variants: VariantsJson,
  options: ResolveVariantOptions | number = {}
): ResolvedVariantTarget[] {
  const opts: ResolveVariantOptions =
    typeof options === 'number' ? { maxDepth: options } : options;
  const maxDepth = opts.maxDepth ?? 4;
  const includeReferenceRelations = opts.includeReferenceRelations ?? false;

  const start = normalizeHeadwordKey(rawForm);
  if (!start || !variants?.v) return [];

  const codeToRel = buildCodeToRelMap(variants);
  const visitedLexical = new Set<string>([start]);
  const outByTarget = new Map<string, ResolvedVariantTarget>();
  const refCandidates: ResolvedVariantTarget[] = [];
  const queue: Array<{ form: string; hop: number; firstRel: string; firstSource: number }> = [
    { form: start, hop: 0, firstRel: 'spelling_variant', firstSource: -1 },
  ];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.hop >= maxDepth) continue;
    const links = variants.v[cur.form];
    if (!links || links.length === 0) continue;

    for (const [targetRaw, relCode, sourceIdx] of links) {
      const target = normalizeHeadwordKey(targetRaw);
      if (!target || target === start) continue;

      const relation = codeToRel.get(relCode) ?? 'cross_ref';
      const isLexical = LEXICAL_EQUIVALENT_RELATIONS.has(relation);
      const isRefOnly = REFERENCE_ONLY_RELATIONS.has(relation) || !isLexical;

      if (isRefOnly) {
        // Strictly hop-1 reference-only; never chained across multi-hop and never
        // returned unless caller explicitly opted in (e.g. manual search bar).
        if (includeReferenceRelations && cur.hop === 0) {
          refCandidates.push({
            target,
            relation,
            relationLabel: VARIANT_RELATION_LABELS[relation] ?? '参照',
            sourceIdx,
            hop: 1,
            isReferenceOnly: true,
          });
        }
        continue;
      }

      if (visitedLexical.has(target)) continue;
      visitedLexical.add(target);

      const effectiveRel = cur.hop === 0 ? relation : cur.firstRel;
      const effectiveSource = cur.hop === 0 ? sourceIdx : cur.firstSource;
      const relationLabel = VARIANT_RELATION_LABELS[effectiveRel] ?? '異綴';

      if (!outByTarget.has(target)) {
        outByTarget.set(target, {
          target,
          relation: effectiveRel,
          relationLabel,
          sourceIdx: effectiveSource,
          hop: cur.hop + 1,
          isReferenceOnly: false,
        });
      }
      queue.push({
        form: target,
        hop: cur.hop + 1,
        firstRel: effectiveRel,
        firstSource: effectiveSource,
      });
    }
  }

  // Append direct reference-only targets AFTER lexical targets without overwriting
  if (includeReferenceRelations) {
    for (const rc of refCandidates) {
      if (!outByTarget.has(rc.target)) {
        outByTarget.set(rc.target, rc);
      }
    }
  }

  return Array.from(outByTarget.values());
}

export interface MultiWordVariantEntry {
  phrase: string;
  tokens: string[];
  anchorIdx: number;
}

export interface MultiWordVariantIndex {
  byAnchor: Map<string, MultiWordVariantEntry[]>;
  totalMultiWordKeys: number;
  maxPhraseTokens: number;
}

const variantIndexCache = new WeakMap<VariantsJson, MultiWordVariantIndex>();

function selectAnchorIndex(tokens: string[]): number {
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const isStop = STOP_ANCHORS.has(t);
    const score = (isStop ? 0 : 1000) + t.length * 10 + (tokens.length - i) * 0.01;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Builds an inverted anchor-token index over ALL multi-word keys in `variants.json`
 * that possess at least one lexical-equivalent link.
 * Removes any fixed 6-word cap while keeping per-lookup work bounded to sentence anchors.
 */
export function buildMultiWordVariantIndex(variants: VariantsJson): MultiWordVariantIndex {
  const cached = variantIndexCache.get(variants);
  if (cached) return cached;

  const byAnchor = new Map<string, MultiWordVariantEntry[]>();
  let totalMultiWordKeys = 0;
  let maxPhraseTokens = 0;
  const codeToRel = buildCodeToRelMap(variants);

  for (const [phrase, links] of Object.entries(variants.v || {})) {
    if (!phrase.includes(' ')) continue;
    // Skip multi-word keys that only hold abbreviation/cross_ref links (never auto-hit in reader)
    const hasLexical = links.some(([, relCode]) => {
      const rel = codeToRel.get(relCode) ?? 'cross_ref';
      return LEXICAL_EQUIVALENT_RELATIONS.has(rel);
    });
    if (!hasLexical) continue;

    const tokens = phrase.split(' ').filter(Boolean);
    if (tokens.length < 2) continue;

    totalMultiWordKeys++;
    if (tokens.length > maxPhraseTokens) maxPhraseTokens = tokens.length;

    const anchorIdx = selectAnchorIndex(tokens);
    const anchor = tokens[anchorIdx];
    const list = byAnchor.get(anchor);
    const item: MultiWordVariantEntry = { phrase, tokens, anchorIdx };
    if (list) list.push(item);
    else byAnchor.set(anchor, [item]);
  }

  const index: MultiWordVariantIndex = {
    byAnchor,
    totalMultiWordKeys,
    maxPhraseTokens,
  };
  variantIndexCache.set(variants, index);
  return index;
}

/**
 * Finds ALL multi-word lexical variant phrases in `sentenceTokens` whose span covers
 * `pressedIndex`, regardless of phrase length (handles 2-word through 20+ word expressions).
 * Returns longest matches first, deduplicated by phrase key.
 */
export function findMultiWordVariantMatches(
  sentenceTokens: TokenSpan[],
  pressedIndex: number,
  index: MultiWordVariantIndex
): string[] {
  if (index.totalMultiWordKeys === 0 || sentenceTokens.length < 2) return [];
  if (pressedIndex < 0 || pressedIndex >= sentenceTokens.length) return [];

  const matched = new Map<string, number>();
  // Bound anchor scan window by actual max phrase length in index (safe against runaway huge paragraphs)
  const scanRadius = Math.min(index.maxPhraseTokens + 1, 48);
  const startScan = Math.max(0, pressedIndex - scanRadius);
  const endScan = Math.min(sentenceTokens.length - 1, pressedIndex + scanRadius);

  for (let tokIdx = startScan; tokIdx <= endScan; tokIdx++) {
    const bucket = index.byAnchor.get(sentenceTokens[tokIdx].lower);
    if (!bucket) continue;

    for (let b = 0; b < bucket.length; b++) {
      const entry = bucket[b];
      const phraseStart = tokIdx - entry.anchorIdx;
      const phraseEnd = phraseStart + entry.tokens.length - 1;
      if (phraseStart < 0 || phraseEnd >= sentenceTokens.length) continue;
      // Must actually cover the long-pressed token
      if (pressedIndex < phraseStart || pressedIndex > phraseEnd) continue;
      if (matched.has(entry.phrase)) continue;

      let ok = true;
      for (let i = 0; i < entry.tokens.length; i++) {
        if (sentenceTokens[phraseStart + i].lower !== entry.tokens[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matched.set(entry.phrase, entry.tokens.length);
      }
    }
  }

  return Array.from(matched.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([phrase]) => phrase);
}
