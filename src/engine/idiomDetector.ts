import type { TokenSpan } from '../types/models';
import { expandTokenLemmas, type InflectionMap } from './lemmatizer';
import {
  analyzeSentence,
  getAlignedToken,
  isPassiveParticipleSpan,
  isSpanInSameClause,
  isValidNpSlotInsertion,
  NLP_MODEL_INFO,
  type SentenceAnalysis,
} from './nlpAnalyzer';

import {
  buildExternalIdiomIndex,
  type IdiomPatternV1,
  type IdiomPatternV2,
  type IdiomsJson,
} from './idiomIndex';

export {
  buildExternalIdiomIndex,
  type IdiomPatternV1,
  type IdiomPatternV2,
  type IdiomsJson,
};

export interface MatchedIdiom {
  patternId: number;
  normalizedHeadword: string;
  matchedIndices: number[]; // indices in sentence tokens array
  startOffset: number;
  endOffset: number;
  score: number;
  patternType: string;
  isPassive?: boolean;
}

const ARTICLES = new Set(['a', 'an', 'the']);
const DETERMINERS_AND_POSS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those',
  'my', 'your', 'his', 'her', 'its', 'our', 'their',
  'some', 'any', 'no', 'every', 'each', 'one', 'ones', "one's",
]);
const PRONOUNS = new Set([
  'me', 'you', 'him', 'her', 'it', 'us', 'them',
  'myself', 'yourself', 'himself', 'herself', 'itself', 'ourselves', 'themselves',
  'this', 'that', 'these', 'those', 'someone', 'somebody', 'something',
  'anyone', 'anybody', 'anything', 'everyone', 'everybody', 'everything',
]);
const AUX_BE = new Set(['am', 'is', 'are', 'was', 'were', 'be', 'been', 'being']);
const STOP_ANCHORS = new Set([
  'a', 'an', 'the', 'of', 'in', 'to', 'for', 'on', 'with', 'at', 'by', 'from',
  'and', 'or', 'be', 'is', 'are', 'was', 'were', 'it', 'this', 'that', 'into', 'out', 'up', 'off', 'down',
]);
const PLACEHOLDER_TOKENS = new Set([
  'one', "one's", 'sb', 'sth', 'somebody', 'someone', 'something', 'oneself',
]);
const CLAUSE_BOUNDARY_WORDS = new Set([
  'which', 'who', 'whom', 'whose', 'where', 'when', 'while', 'because',
  'although', 'though', 'unless', 'until', 'since', 'if', 'whether',
  'before', 'after', 'but', 'yet', 'nor', 'so',
]);
const COMMON_FINITE_VERBS = new Set([
  'am', 'is', 'are', 'was', 'were', 'be', 'been',
  'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'said', 'went', 'came', 'saw', 'got', 'made', 'took', 'gave', 'found', 'knew',
  'thought', 'told', 'became', 'left', 'felt', 'put', 'brought', 'began', 'kept',
]);

// Cache per (dictScope + idiomsIndexId + inflectionsId + sentenceText + baseOffset)
// Using WeakMap IDs guarantees complete isolation even when two different IdiomsJson or
// InflectionMap objects share the same schemaVersion and sentence text.
const idiomsObjectIds = new WeakMap<IdiomsJson, number>();
const inflectionsObjectIds = new WeakMap<InflectionMap, number>();
let nextObjectId = 1;

function getIdiomsObjectId(obj: IdiomsJson): number {
  let id = idiomsObjectIds.get(obj);
  if (id === undefined) {
    id = nextObjectId++;
    idiomsObjectIds.set(obj, id);
  }
  return id;
}

function getInflectionsObjectId(obj: InflectionMap): number {
  let id = inflectionsObjectIds.get(obj);
  if (id === undefined) {
    id = nextObjectId++;
    inflectionsObjectIds.set(obj, id);
  }
  return id;
}

const sentenceCache = new Map<string, Map<number, MatchedIdiom[]>>();
const MAX_CACHE_SIZE = 64;

function setSentenceCache(key: string, value: Map<number, MatchedIdiom[]>): void {
  if (sentenceCache.size >= MAX_CACHE_SIZE) {
    const firstKey = sentenceCache.keys().next().value;
    if (firstKey !== undefined) sentenceCache.delete(firstKey);
  }
  sentenceCache.set(key, value);
}

export function clearIdiomSentenceCache(dictScopePrefix?: string): void {
  if (!dictScopePrefix) {
    sentenceCache.clear();
    return;
  }
  for (const key of Array.from(sentenceCache.keys())) {
    if (key.startsWith(`${dictScopePrefix}:`)) {
      sentenceCache.delete(key);
    }
  }
}

interface NormalizedPattern {
  normHeadword: string;
  tokens: string[];
  roles: string;
  maxSpan: number;
  slotAfterIndex: number;
  isSeparable: boolean;
  allowsPassive: boolean;
  articleOptional: boolean;
  patternType: string;
}

function unpackPattern(raw: IdiomPatternV2 | IdiomPatternV1): NormalizedPattern {
  if (raw.length === 8) {
    const [normHeadword, tokens, roles, maxSpan, slotAfterIndex, flags, articleMode, patternType] = raw;
    return {
      normHeadword,
      tokens,
      roles: roles || '',
      maxSpan,
      slotAfterIndex,
      isSeparable: (flags & 1) !== 0,
      allowsPassive: (flags & 2) !== 0,
      articleOptional: articleMode === 'o',
      patternType,
    };
  }
  // Legacy v1 fallback
  const [normHeadword, tokens, maxSpan, flags, patternType] = raw;
  const isSeparable = (flags & 1) !== 0;
  return {
    normHeadword,
    tokens,
    roles: '',
    maxSpan,
    slotAfterIndex: isSeparable ? 0 : -1,
    isSeparable,
    allowsPassive: (flags & 2) !== 0,
    articleOptional: false,
    patternType,
  };
}

/**
 * Checks whether raw text between two tokens crosses a hard punctuation boundary.
 */
function crossesPunctuationBoundary(
  sentenceText: string | undefined,
  sentenceBaseOffset: number,
  leftToken: TokenSpan,
  rightToken: TokenSpan
): boolean {
  if (!sentenceText) return false;
  const from = Math.max(0, leftToken.end - sentenceBaseOffset);
  const to = Math.min(sentenceText.length, rightToken.start - sentenceBaseOffset);
  if (to <= from) return false;
  const between = sentenceText.slice(from, to);
  return /[.?!;:,]/.test(between);
}

/**
 * Checks whether a sentence token satisfies a pattern token under its Schema v2 role.
 */
function tokenMatchesPattern(
  sentenceForms: Set<string>,
  sentenceLower: string,
  patternToken: string,
  role: string,
  inflections: InflectionMap
): boolean {
  const pt = patternToken.toLowerCase();

  // Strictly fixed tokens (prepositions/particles/fixed words) must match exact surface form ONLY —
  // checked BEFORE lemma expansion so fixed words never match inflected/unrelated lemmas!
  if (role === 'f') {
    return sentenceLower === pt;
  }

  if (role === 'o' || (role === '' && ARTICLES.has(pt))) {
    if (ARTICLES.has(sentenceLower) || DETERMINERS_AND_POSS.has(sentenceLower)) return true;
    return false;
  }

  if (sentenceLower === pt || sentenceForms.has(pt)) return true;

  const pLemmas = expandTokenLemmas(pt, inflections);
  for (const f of sentenceForms) {
    if (pLemmas.has(f)) return true;
  }
  return false;
}

/**
 * Validates inserted tokens inside a separable idiom slot (e.g. "put [the meeting] off",
 * "take [the situation] into account"). Rejects clause boundaries, unrelated finite verbs,
 * and verb-clause conjunctions.
 */
function isValidSlotInsertion(
  tokens: TokenSpan[],
  fromIdx: number,
  toIdx: number,
  sentenceText: string | undefined,
  sentenceBaseOffset: number,
  analysis?: SentenceAnalysis
): boolean {
  const len = toIdx - fromIdx;
  if (len <= 0) return true;

  // Reject punctuation inside the gap
  for (let i = fromIdx; i <= toIdx; i++) {
    if (i > 0 && crossesPunctuationBoundary(sentenceText, sentenceBaseOffset, tokens[i - 1], tokens[i])) {
      return false;
    }
  }

  // Prefer real wink-nlp POS + shallow NP/clause validation (handles long NPs like
  // "put [the very important quarterly board meeting] off" without a brittle 5-token cap)
  if (analysis && fromIdx > 0 && toIdx < tokens.length) {
    return isValidNpSlotInsertion(
      analysis,
      tokens[fromIdx - 1],
      tokens.slice(fromIdx, toIdx),
      tokens[toIdx]
    );
  }

  // Heuristic fallback when NLP analysis is unavailable (no brittle small token cap)
  if (len > 48) return false;
  for (let i = fromIdx; i < toIdx; i++) {
    const w = tokens[i].lower;
    if (CLAUSE_BOUNDARY_WORDS.has(w)) return false;
    if (COMMON_FINITE_VERBS.has(w)) return false;
    if (w === 'and' || w === 'or') {
      if (len < 3 || i === fromIdx || i === toIdx - 1) return false;
    }
  }

  if (len === 1) return true;
  const first = tokens[fromIdx].lower;
  if (DETERMINERS_AND_POSS.has(first) || PRONOUNS.has(first)) {
    return true;
  }
  return len <= 8;
}

function tryMatchSequential(
  pat: NormalizedPattern,
  sentenceTokens: TokenSpan[],
  tokenForms: Set<string>[],
  sentenceText: string | undefined,
  sentenceBaseOffset: number,
  inflections: InflectionMap,
  targetIdx: number,
  analysis?: SentenceAnalysis
): MatchedIdiom | null {
  const pLen = pat.tokens.length;
  if (pLen < 2 || sentenceTokens.length < 2) return null;

  // Build core token sequence mapping each token to its original index & role
  const core: Array<{
    tok: string;
    role: string;
    origIdx: number;
    optionalArticle: boolean;
    allowGapBefore: boolean;
  }> = [];

  let sawPlaceholder = false;
  for (let i = 0; i < pLen; i++) {
    const raw = pat.tokens[i].toLowerCase();
    const role = pat.roles[i] ?? '';
    if (PLACEHOLDER_TOKENS.has(raw)) {
      sawPlaceholder = true;
      continue;
    }
    const isSlotAfterPrev = pat.isSeparable && pat.slotAfterIndex >= 0 && i === pat.slotAfterIndex + 1;
    const isOptionalArt = role === 'o' || (pat.articleOptional && ARTICLES.has(raw));
    core.push({
      tok: raw,
      role,
      origIdx: i,
      optionalArticle: isOptionalArt,
      allowGapBefore: sawPlaceholder || isSlotAfterPrev,
    });
    sawPlaceholder = false;
  }

  if (core.length < 2) return null;

  // Strict contiguous matching for non-separable idioms, compounds, proper nouns, fixed expressions, technical terms.
  // For separable phrasal verbs/idioms, scope gaps dynamically by enclosing clause + NP validation (high OOM guard only).
  const strictContiguous = !pat.isSeparable;
  const MAX_CLAUSE_GAP_GUARD = 64;
  const maxAllowedSpan = pat.isSeparable
    ? Math.max(pat.maxSpan, sentenceTokens.length)
    : core.length + (pat.articleOptional ? 1 : 0);

  const firstCore = core[0];
  const cLen = core.length;

  for (let startIdx = 0; startIdx < sentenceTokens.length; startIdx++) {
    if (startIdx > targetIdx) break;
    if (targetIdx - startIdx > maxAllowedSpan) continue;
    if (
      !tokenMatchesPattern(
        tokenForms[startIdx],
        sentenceTokens[startIdx].lower,
        firstCore.tok,
        firstCore.role,
        inflections
      )
    ) {
      continue;
    }

    const matched: number[] = [startIdx];

    const dfs = (cIdx: number, sIdx: number): boolean => {
      if (cIdx === cLen) return matched.includes(targetIdx);
      const item = core[cIdx];

      // Determine max jump allowed before this token
      let maxJump = 0; // contiguous (next token = sIdx + 1)
      if (item.allowGapBefore) {
        maxJump = Math.min(MAX_CLAUSE_GAP_GUARD, sentenceTokens.length - 1 - sIdx);
      } else if (!strictContiguous && item.optionalArticle) {
        maxJump = 1;
      } else if (pat.articleOptional && cIdx > 0 && cIdx < cLen - 1 && item.optionalArticle) {
        maxJump = 1;
      }

      // First try contiguous/gap matches
      const searchEnd = Math.min(sentenceTokens.length - 1, sIdx + 1 + maxJump);
      for (let j = sIdx + 1; j <= searchEnd; j++) {
        if (j - startIdx >= maxAllowedSpan) break;
        if (
          !tokenMatchesPattern(
            tokenForms[j],
            sentenceTokens[j].lower,
            item.tok,
            item.role,
            inflections
          )
        ) {
          continue;
        }
        // Reject crossing punctuation between contiguous tokens
        if (j === sIdx + 1) {
          if (crossesPunctuationBoundary(sentenceText, sentenceBaseOffset, sentenceTokens[sIdx], sentenceTokens[j])) {
            continue;
          }
        } else {
          // Non-contiguous gap: validate slot insertion with NLP NP/clause analysis
          if (!isValidSlotInsertion(sentenceTokens, sIdx + 1, j, sentenceText, sentenceBaseOffset, analysis)) {
            continue;
          }
        }

        matched.push(j);
        if (dfs(cIdx + 1, j)) return true;
        matched.pop();
      }

      // Allow omitting an optional article inside idioms like "make an effort" <-> "made efforts"
      if (item.optionalArticle && cIdx > 0 && cIdx < cLen - 1) {
        if (dfs(cIdx + 1, sIdx)) return true;
      }

      return false;
    };

    if (dfs(1, startIdx)) {
      const spanLen = matched[matched.length - 1] - matched[0] + 1;
      const gaps = spanLen - matched.length;
      const score = core.length * 100 - gaps * 12;
      return {
        patternId: -1,
        normalizedHeadword: pat.normHeadword,
        matchedIndices: matched,
        startOffset: sentenceTokens[matched[0]].start,
        endOffset: sentenceTokens[matched[matched.length - 1]].end,
        score,
        patternType: pat.patternType,
      };
    }
  }

  return null;
}

/**
 * Matches passive voice inversion for idioms like "X was carefully taken into account" -> "take into account".
 * Uses wink-nlp passiveParticiples, auxiliary/adverb/negation inspection, and clause boundaries when available.
 */
function tryMatchPassive(
  pat: NormalizedPattern,
  sentenceTokens: TokenSpan[],
  tokenForms: Set<string>[],
  sentenceText: string | undefined,
  sentenceBaseOffset: number,
  inflections: InflectionMap,
  targetIdx: number,
  analysis?: SentenceAnalysis
): MatchedIdiom | null {
  if (pat.tokens.length < 2) return null;
  const verbTok = pat.tokens[0].toLowerCase();
  const verbRole = pat.roles[0] ?? 'v';
  const rest: Array<{ tok: string; role: string; optionalArticle: boolean }> = [];
  for (let i = 1; i < pat.tokens.length; i++) {
    const raw = pat.tokens[i].toLowerCase();
    if (PLACEHOLDER_TOKENS.has(raw)) continue;
    const role = pat.roles[i] ?? '';
    rest.push({
      tok: raw,
      role,
      optionalArticle: role === 'o' || (pat.articleOptional && ARTICLES.has(raw)),
    });
  }
  if (rest.length === 0) return null;

  for (let vIdx = 0; vIdx < sentenceTokens.length; vIdx++) {
    if (
      !tokenMatchesPattern(
        tokenForms[vIdx],
        sentenceTokens[vIdx].lower,
        verbTok,
        verbRole,
        inflections
      )
    ) {
      continue;
    }

    // Confirm passive voice via NLP passiveParticiples (handles intervening adverbs/negation/auxiliaries)
    // and fall back to scanning left within the same clause allowing adverbs/negation between AUX(be) and V.
    let hasPassiveAux = analysis ? isPassiveParticipleSpan(analysis, sentenceTokens[vIdx]) : false;
    if (!hasPassiveAux) {
      for (let back = 1; back <= 5; back++) {
        const bi = vIdx - back;
        if (bi < 0) break;
        if (crossesPunctuationBoundary(sentenceText, sentenceBaseOffset, sentenceTokens[bi], sentenceTokens[bi + 1])) {
          break;
        }
        if (analysis && !isSpanInSameClause(analysis, sentenceTokens[bi], sentenceTokens[vIdx])) {
          break;
        }
        const bw = sentenceTokens[bi].lower;
        if (AUX_BE.has(bw)) {
          hasPassiveAux = true;
          break;
        }
        if (analysis) {
          const at = getAlignedToken(analysis, sentenceTokens[bi]);
          if (at && (at.upos === 'ADV' || at.upos === 'PART' || at.lower === 'not' || at.lower === "n't")) {
            continue;
          }
          break;
        }
        if (bw === 'not' || bw.endsWith('ly') || bw === 'always' || bw === 'never' || bw === 'already' || bw === 'also') {
          continue;
        }
        break;
      }
    }
    if (!hasPassiveAux) continue;

    const matched: number[] = [vIdx];
    let cur = vIdx;
    let ok = true;
    for (let r = 0; r < rest.length; r++) {
      const item = rest[r];
      let found = -1;
      const maxSearchEnd = Math.min(sentenceTokens.length - 1, cur + 4);
      for (let j = cur + 1; j <= maxSearchEnd; j++) {
        if (crossesPunctuationBoundary(sentenceText, sentenceBaseOffset, sentenceTokens[j - 1], sentenceTokens[j])) {
          break;
        }
        if (analysis && !isSpanInSameClause(analysis, sentenceTokens[vIdx], sentenceTokens[j])) {
          break;
        }
        if (
          tokenMatchesPattern(
            tokenForms[j],
            sentenceTokens[j].lower,
            item.tok,
            item.role,
            inflections
          )
        ) {
          if (j > cur + 1) {
            // Allow intervening adverb/prepositional modifier or valid short NP in passive
            const betweenOk = isValidSlotInsertion(
              sentenceTokens,
              cur + 1,
              j,
              sentenceText,
              sentenceBaseOffset,
              analysis
            );
            if (!betweenOk) continue;
          }
          found = j;
          break;
        }
      }
      if (found === -1) {
        if (item.optionalArticle && r < rest.length - 1) continue;
        ok = false;
        break;
      }
      matched.push(found);
      cur = found;
    }

    if (ok && matched.includes(targetIdx)) {
      const spanLen = matched[matched.length - 1] - matched[0] + 1;
      const gaps = spanLen - matched.length;
      return {
        patternId: -1,
        normalizedHeadword: pat.normHeadword,
        matchedIndices: matched,
        startOffset: sentenceTokens[matched[0]].start,
        endOffset: sentenceTokens[matched[matched.length - 1]].end,
        score: pat.tokens.length * 95 - gaps * 12,
        patternType: pat.patternType,
        isPassive: true,
      };
    }
  }

  return null;
}

/**
 * Detects whether a gapped match B falsely bridges across a token that belongs
 * to a strictly stronger (longer or contiguous) match A in the same clause.
 * Example: in "She took part in the discussion.", B="take in" matches [took, in]
 * with a gap over "part", while A="take part in" matches [took, part, in] (or "take part" [took, part]).
 * Contiguous valid shorter idioms (gaps === 0) are NEVER suppressed by this rule.
 */
function suppressSpuriousGappedSubmatches(candidates: MatchedIdiom[]): MatchedIdiom[] {
  if (candidates.length <= 1) return candidates;
  const info = candidates.map((m) => {
    const minIdx = m.matchedIndices[0];
    const maxIdx = m.matchedIndices[m.matchedIndices.length - 1];
    const gaps = maxIdx - minIdx + 1 - m.matchedIndices.length;
    return { m, minIdx, maxIdx, gaps, idxSet: new Set(m.matchedIndices) };
  });

  return info
    .filter((item, i) => {
      if (item.gaps === 0) return true; // Always keep contiguous valid idioms
      // Collect the indices that were skipped inside item's gap(s)
      const skipped: number[] = [];
      for (let k = item.minIdx + 1; k < item.maxIdx; k++) {
        if (!item.idxSet.has(k)) skipped.push(k);
      }
      if (skipped.length === 0) return true;

      for (let j = 0; j < info.length; j++) {
        if (i === j) continue;
        const other = info[j];
        // Other must be strictly stronger (contiguous or more matched tokens / higher score)
        const isStronger =
          (other.gaps === 0 && other.m.matchedIndices.length >= item.m.matchedIndices.length) ||
          (other.m.matchedIndices.length > item.m.matchedIndices.length && other.gaps < item.gaps);
        if (!isStronger) continue;
        // Other must share the leading verb/head token (or be strictly contained in item's span)
        const sharesHead = other.minIdx === item.minIdx;
        const overlapsSkipped = skipped.some((sk) => other.idxSet.has(sk));
        if (sharesHead && overlapsSkipped) {
          return false;
        }
      }
      return true;
    })
    .map((x) => x.m);
}

/**
 * Detects ALL matching idioms/multi-word expressions containing `targetIdx`.
 * NO arbitrary result-count cap is applied!
 */
export function detectIdiomsForToken(
  sentenceText: string,
  sentenceTokens: TokenSpan[],
  targetIdx: number,
  idioms: IdiomsJson,
  inflections: InflectionMap,
  sentenceBaseOffset = 0,
  cacheScope = 'default',
  precomputedAnalysis?: SentenceAnalysis
): MatchedIdiom[] {
  if (targetIdx < 0 || targetIdx >= sentenceTokens.length) return [];

  const cacheKey = `${cacheScope}:nlp${NLP_MODEL_INFO.modelVersion}:sv${idioms.schemaVersion ?? 1}:i${getIdiomsObjectId(idioms)}:f${getInflectionsObjectId(inflections)}:${sentenceBaseOffset}:${sentenceText}`;
  let cached = sentenceCache.get(cacheKey);
  if (cached?.has(targetIdx)) {
    return cached.get(targetIdx)!;
  }

  let analysis = precomputedAnalysis;
  if (!analysis) {
    try {
      analysis = analyzeSentence(sentenceText, sentenceBaseOffset);
    } catch {
      analysis = undefined;
    }
  }

  const tokenForms = sentenceTokens.map((t) => expandTokenLemmas(t.lower, inflections));
  const targetForms = tokenForms[targetIdx];

  // Collect candidate pattern IDs from anchor tokens of the pressed word
  const candidateIds = new Set<number>();
  for (const form of targetForms) {
    const ids = idioms.i[form];
    if (ids) {
      for (const pid of ids) candidateIds.add(pid);
    }
  }

  // If pressed word is a particle/preposition/stop-word (e.g. "off", "in", "up", "into", "to"),
  // scan outward within the enclosing clause boundary (determined by NLP clauseId + punctuation)
  // so arbitrarily long separable NP insertions match without brittle 16-token caps.
  if (STOP_ANCHORS.has(sentenceTokens[targetIdx].lower)) {
    const MAX_ANCHOR_SCAN_GUARD = 64;
    const addAnchorsFrom = (ni: number) => {
      if (STOP_ANCHORS.has(sentenceTokens[ni].lower)) return;
      for (const form of tokenForms[ni]) {
        if (STOP_ANCHORS.has(form)) continue;
        const ids = idioms.i[form];
        if (ids) {
          for (const pid of ids) candidateIds.add(pid);
        }
      }
    };
    // Scan left to enclosing clause boundary / hard punctuation
    for (let d = 1; d <= MAX_ANCHOR_SCAN_GUARD; d++) {
      const ni = targetIdx - d;
      if (ni < 0) break;
      if (crossesPunctuationBoundary(sentenceText, sentenceBaseOffset, sentenceTokens[ni], sentenceTokens[ni + 1])) {
        break;
      }
      if (analysis && !isSpanInSameClause(analysis, sentenceTokens[ni], sentenceTokens[targetIdx])) {
        break;
      }
      addAnchorsFrom(ni);
      if (CLAUSE_BOUNDARY_WORDS.has(sentenceTokens[ni].lower)) break;
    }
    // Scan right to enclosing clause boundary / hard punctuation
    for (let d = 1; d <= MAX_ANCHOR_SCAN_GUARD; d++) {
      const ni = targetIdx + d;
      if (ni >= sentenceTokens.length) break;
      if (crossesPunctuationBoundary(sentenceText, sentenceBaseOffset, sentenceTokens[ni - 1], sentenceTokens[ni])) {
        break;
      }
      if (analysis && !isSpanInSameClause(analysis, sentenceTokens[targetIdx], sentenceTokens[ni])) {
        break;
      }
      addAnchorsFrom(ni);
      if (CLAUSE_BOUNDARY_WORDS.has(sentenceTokens[ni].lower)) break;
    }
  }

  const matchesByHeadword = new Map<string, MatchedIdiom>();

  for (const pid of candidateIds) {
    const raw = idioms.p[String(pid)];
    if (!raw) continue;
    const pat = unpackPattern(raw);

    let match = tryMatchSequential(
      pat,
      sentenceTokens,
      tokenForms,
      sentenceText,
      sentenceBaseOffset,
      inflections,
      targetIdx,
      analysis
    );

    if (!match && pat.allowsPassive) {
      match = tryMatchPassive(
        pat,
        sentenceTokens,
        tokenForms,
        sentenceText,
        sentenceBaseOffset,
        inflections,
        targetIdx,
        analysis
      );
    }

    if (match) {
      match.patternId = pid;
      const prev = matchesByHeadword.get(pat.normHeadword);
      if (!prev || match.score > prev.score) {
        matchesByHeadword.set(pat.normHeadword, match);
      }
    }
  }

  const rawResults = Array.from(matchesByHeadword.values());
  const filteredResults = suppressSpuriousGappedSubmatches(rawResults);
  const results = filteredResults.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.normalizedHeadword.length - a.normalizedHeadword.length;
  });

  if (!cached) {
    cached = new Map();
    setSentenceCache(cacheKey, cached);
  }
  cached.set(targetIdx, results);
  return results;
}

function isLeadingPassiveAuxSpan(
  rangeTokens: TokenSpan[],
  firstMatchedIdx: number,
  analysis?: SentenceAnalysis
): boolean {
  if (firstMatchedIdx <= 0) return true;
  if (firstMatchedIdx > 5) return false;
  let sawAuxBe = false;
  for (let i = 0; i < firstMatchedIdx; i++) {
    const w = rangeTokens[i].lower;
    if (AUX_BE.has(w)) {
      sawAuxBe = true;
      continue;
    }
    if (
      w === 'not' ||
      w === "n't" ||
      w === 'never' ||
      w === 'always' ||
      w === 'already' ||
      w === 'also' ||
      w === 'still' ||
      w === 'often' ||
      w === 'just' ||
      w === 'even' ||
      w === 'only' ||
      w === 'well' ||
      w === 'fully' ||
      w === 'easily' ||
      w.endsWith('ly')
    ) {
      continue;
    }
    if (analysis) {
      const at = getAlignedToken(analysis, rangeTokens[i]);
      if (at && (at.upos === 'ADV' || at.upos === 'PART' || at.upos === 'AUX')) {
        if (at.upos === 'AUX' && AUX_BE.has(at.lower)) sawAuxBe = true;
        continue;
      }
    }
    return false;
  }
  return sawAuxBe;
}

/**
 * Detects ALL idioms/multi-word expressions that accurately cover the selected
 * token range `[rangeStartIdx, rangeEndIdx]` inside `sentenceTokens`.
 * - Exact endpoint matches (`first === 0 && last === rangeLen - 1`) are accepted
 *   (including separable insertions like "put the meeting off" -> "put off").
 * - Passive matches with leading auxiliary/adverb tokens inside the selection
 *   (like "was taken into account" -> "take into account") are also accepted.
 * - Spurious partial matches that fail to cover the selected span are excluded.
 */
export function detectIdiomsInRange(
  sentenceText: string,
  sentenceTokens: TokenSpan[],
  rangeStartIdx: number,
  rangeEndIdx: number,
  idioms: IdiomsJson,
  inflections: InflectionMap,
  sentenceBaseOffset = 0,
  precomputedAnalysis?: SentenceAnalysis
): MatchedIdiom[] {
  if (
    rangeStartIdx < 0 ||
    rangeEndIdx < rangeStartIdx ||
    rangeEndIdx >= sentenceTokens.length
  ) {
    return [];
  }

  const rangeTokens = sentenceTokens.slice(rangeStartIdx, rangeEndIdx + 1);
  if (rangeTokens.length < 2) return [];

  const lastIdx = rangeTokens.length - 1;
  const tokenForms = rangeTokens.map((t) => expandTokenLemmas(t.lower, inflections));

  let analysis = precomputedAnalysis;
  if (!analysis) {
    try {
      analysis = analyzeSentence(sentenceText, sentenceBaseOffset);
    } catch {
      analysis = undefined;
    }
  }

  // Collect candidate pattern IDs from all non-stop tokens in the selected range
  // (fall back to all tokens if the entire range consists of stop anchors).
  const candidateIds = new Set<number>();
  const addIdsFor = (idx: number) => {
    for (const form of tokenForms[idx]) {
      const ids = idioms.i[form];
      if (ids) {
        for (const pid of ids) candidateIds.add(pid);
      }
    }
  };
  for (let i = 0; i < rangeTokens.length; i++) {
    if (!STOP_ANCHORS.has(rangeTokens[i].lower)) {
      addIdsFor(i);
    }
  }
  if (candidateIds.size === 0) {
    for (let i = 0; i < rangeTokens.length; i++) {
      addIdsFor(i);
    }
  }

  const matchesByHeadword = new Map<string, MatchedIdiom>();

  const consider = (pid: number, pat: NormalizedPattern, match: MatchedIdiom | null) => {
    if (!match) return;
    const first = match.matchedIndices[0];
    const last = match.matchedIndices[match.matchedIndices.length - 1];
    const isExactSpan = first === 0 && last === lastIdx;
    const isPassiveWithLeadingAux =
      Boolean(match.isPassive) &&
      last === lastIdx &&
      isLeadingPassiveAuxSpan(rangeTokens, first, analysis);

    if (!isExactSpan && !isPassiveWithLeadingAux) return;

    const normalized: MatchedIdiom = {
      ...match,
      patternId: pid,
      matchedIndices: match.matchedIndices.map((idx) => idx + rangeStartIdx),
      // Reward exact endpoint matches cleanly over partial-lead passive matches
      score: match.score + (isExactSpan ? 20 : 10),
    };
    const prev = matchesByHeadword.get(pat.normHeadword);
    if (!prev || normalized.score > prev.score) {
      matchesByHeadword.set(pat.normHeadword, normalized);
    }
  };

  for (const pid of candidateIds) {
    const raw = idioms.p[String(pid)];
    if (!raw) continue;
    const pat = unpackPattern(raw);

    const seqMatch = tryMatchSequential(
      pat,
      rangeTokens,
      tokenForms,
      sentenceText,
      sentenceBaseOffset,
      inflections,
      0,
      analysis
    );
    consider(pid, pat, seqMatch);

    if (!seqMatch && pat.allowsPassive) {
      const passiveMatch = tryMatchPassive(
        pat,
        rangeTokens,
        tokenForms,
        sentenceText,
        sentenceBaseOffset,
        inflections,
        lastIdx,
        analysis
      );
      consider(pid, pat, passiveMatch);
    }
  }

  const results = Array.from(matchesByHeadword.values());
  return results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.normalizedHeadword.length - a.normalizedHeadword.length;
  });
}
