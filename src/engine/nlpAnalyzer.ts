/**
 * Offline English NLP analyzer powered by wink-nlp (MIT) + wink-eng-lite-web-model (MIT).
 *
 * IMPORTANT HONESTY NOTE:
 * wink-nlp + wink-eng-lite-web-model provides real statistical tokenization, sentence boundary
 * detection, Universal POS (UPOS) tagging, lemmatization, and named entity recognition (NER).
 * On top of those UPOS tags, this module adds rule-guided shallow syntactic analysis
 * (clause segmentation, noun-phrase chunking, passive voice detection, verb-particle checks).
 * It is NOT a full neural/statistical Universal Dependencies dependency tree parser.
 * (Pre-trained UDPipe 2.5 English models carry CC BY-NC-SA 4.0 and are intentionally not bundled.)
 *
 * STRICT RULE:
 * NLP output is used ONLY for headword/idiom candidate detection and headword ordering.
 * It NEVER filters, reorders, emphasizes, hides, or rewrites dictionary senses.
 */

import winkNLP from 'wink-nlp';
import model from 'wink-eng-lite-web-model';
import type { TokenSpan } from '../types/models';

export const NLP_MODEL_INFO = {
  engine: 'wink-nlp',
  engineVersion: '2.4.0',
  model: 'wink-eng-lite-web-model',
  modelVersion: '1.8.1',
  license: 'MIT',
  capabilities: [
    'tokenization',
    'sentence_boundary_detection',
    'upos_tagging',
    'lemmatization',
    'named_entity_recognition',
    'shallow_clause_and_np_analysis',
  ] as const,
  limitations: [
    'Not a full statistical/neural Universal Dependencies dependency tree parser (no labeled head/deprel arcs).',
  ] as const,
} as const;

export interface AnalyzedToken {
  index: number;
  text: string;
  lower: string;
  start: number;
  end: number;
  upos: string;
  lemma: string;
  clauseId: number;
  isFiniteVerb: boolean;
  isPastParticiple: boolean;
  isAuxBe: boolean;
  isClauseBoundary: boolean;
  isNounLike: boolean;
  isPronounLike: boolean;
  isModifierLike: boolean;
  isDeterminerLike: boolean;
}

export interface SentenceAnalysis {
  modelVersion: string;
  tokens: AnalyzedToken[];
  /** Maps external TokenSpan index -> AnalyzedToken index (if aligned) */
  alignedByOffset: Map<number, AnalyzedToken>;
  /** Passive participle token indices (e.g. "taken" in "was taken") */
  passiveParticiples: Set<number>;
}

const AUX_BE_LEMMAS = new Set(['be', 'am', 'is', 'are', 'was', 'were', 'been', 'being']);
const MODAL_WORDS = new Set(['will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must']);
const RELATIVE_OR_SUBORD_WORDS = new Set([
  'which', 'who', 'whom', 'whose', 'where', 'when', 'while', 'because',
  'although', 'though', 'unless', 'until', 'since', 'if', 'whether',
  'whereas', 'whenever', 'wherever',
]);
const CLAUSE_COORD_WORDS = new Set(['but', 'yet', 'nor', 'so']);
const DETERMINER_WORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those',
  'my', 'your', 'his', 'her', 'its', 'our', 'their',
  'some', 'any', 'no', 'every', 'each', 'both', 'all', 'such', 'many', 'much', 'several', 'few',
]);
const NON_FINITE_ENDINGS_RE = /(?:ing|ed|en)$/;
const COMMON_IRREG_PAST_PART = new Set([
  'taken', 'given', 'made', 'done', 'seen', 'known', 'shown', 'drawn', 'written',
  'broken', 'chosen', 'spoken', 'driven', 'eaten', 'fallen', 'forgotten', 'frozen',
  'hidden', 'proven', 'ridden', 'risen', 'stolen', 'sworn', 'thrown', 'worn', 'woven',
  'put', 'set', 'cut', 'hit', 'let', 'read', 'shut', 'split', 'spread', 'brought',
  'bought', 'caught', 'fought', 'sought', 'taught', 'thought', 'built', 'felt', 'found',
  'held', 'kept', 'left', 'lost', 'met', 'paid', 'said', 'sent', 'sold', 'spent', 'told', 'won',
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nlpInstance: any | null = null;
// Bounded sentence analysis cache keyed by `${modelVersion}:${text}`
const analysisCache = new Map<string, SentenceAnalysis>();
const MAX_ANALYSIS_CACHE = 96;

function getNlp() {
  if (!nlpInstance) {
    nlpInstance = winkNLP(model);
  }
  return nlpInstance;
}

function getFromCache(key: string): SentenceAnalysis | undefined {
  const hit = analysisCache.get(key);
  if (hit) {
    analysisCache.delete(key);
    analysisCache.set(key, hit);
  }
  return hit;
}

function setInCache(key: string, val: SentenceAnalysis): void {
  if (analysisCache.size >= MAX_ANALYSIS_CACHE) {
    const oldest = analysisCache.keys().next().value;
    if (oldest !== undefined) analysisCache.delete(oldest);
  }
  analysisCache.set(key, val);
}

export function clearNlpAnalysisCache(): void {
  analysisCache.clear();
}

function guessIsPastParticiple(upos: string, lower: string, lemma: string): boolean {
  if (upos !== 'VERB' && upos !== 'ADJ') return false;
  if (COMMON_IRREG_PAST_PART.has(lower)) return true;
  if (/(?:ed|en)$/.test(lower) && lower !== lemma && lower.length > 3) return true;
  return false;
}

function guessIsFiniteVerb(upos: string, lower: string, prevUpos: string, prevLower: string): boolean {
  if (upos === 'AUX') return !['be', 'been', 'being', 'have', 'do'].includes(lower) || prevUpos !== 'AUX';
  if (MODAL_WORDS.has(lower)) return true;
  if (upos !== 'VERB') return false;
  // Non-finite after "to" or auxiliary/be/have/modal
  if (prevLower === 'to' || prevUpos === 'AUX' || MODAL_WORDS.has(prevLower)) return false;
  if (lower.endsWith('ing')) return false;
  // Bare/past/3sg verbs are treated as finite conservatively
  return true;
}

/**
 * Runs wink-nlp POS + lemmatization + shallow clause/NP/passive analysis on `sentenceText`.
 */
export function analyzeSentence(sentenceText: string, sentenceBaseOffset = 0): SentenceAnalysis {
  const cacheKey = `${NLP_MODEL_INFO.modelVersion}:${sentenceBaseOffset}:${sentenceText}`;
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const nlp = getNlp();
  const its = nlp.its;
  const doc = nlp.readDoc(sentenceText);
  const winkTokens = doc.tokens();

  const texts: string[] = winkTokens.out(its.value);
  const uposList: string[] = winkTokens.out(its.pos);
  const lemmas: string[] = winkTokens.out(its.lemma);

  const tokens: AnalyzedToken[] = [];
  const alignedByOffset = new Map<number, AnalyzedToken>();
  const passiveParticiples = new Set<number>();

  let searchCursor = 0;
  let clauseId = 0;

  for (let i = 0; i < texts.length; i++) {
    const raw = texts[i];
    const upos = uposList[i] || 'X';
    const lower = raw.toLowerCase().replace(/[\u2018\u2019\u02BC]/g, "'");
    const lemma = (lemmas[i] || lower).toLowerCase();

    const relStart = sentenceText.indexOf(raw, searchCursor);
    const startOffset = relStart >= 0 ? sentenceBaseOffset + relStart : sentenceBaseOffset + searchCursor;
    const endOffset = startOffset + raw.length;
    if (relStart >= 0) {
      searchCursor = relStart + raw.length;
    }

    const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : null;
    const isHardPunct = upos === 'PUNCT' && /[.?!;:]/.test(raw);
    const isComma = upos === 'PUNCT' && raw === ',';
    const isSubord = upos === 'SCONJ' || RELATIVE_OR_SUBORD_WORDS.has(lower);
    const isCoordBoundary = (upos === 'CCONJ' && CLAUSE_COORD_WORDS.has(lower)) || isHardPunct;

    if (isHardPunct || isSubord || (isCoordBoundary && i > 0)) {
      clauseId++;
    } else if (isComma && prevTok && prevTok.isFiniteVerb) {
      clauseId++;
    }

    const isAuxBe = (upos === 'AUX' || upos === 'VERB') && AUX_BE_LEMMAS.has(lemma);
    const isPastParticiple = guessIsPastParticiple(upos, lower, lemma);
    const isFiniteVerb = guessIsFiniteVerb(upos, lower, prevTok?.upos ?? '', prevTok?.lower ?? '');

    const tok: AnalyzedToken = {
      index: i,
      text: raw,
      lower,
      start: startOffset,
      end: endOffset,
      upos,
      lemma,
      clauseId,
      isFiniteVerb,
      isPastParticiple,
      isAuxBe,
      isClauseBoundary: isHardPunct || isSubord || isCoordBoundary,
      isNounLike: upos === 'NOUN' || upos === 'PROPN',
      isPronounLike: upos === 'PRON',
      isModifierLike: upos === 'ADJ' || upos === 'ADV' || upos === 'NUM' || upos === 'PART',
      isDeterminerLike: upos === 'DET' || DETERMINER_WORDS.has(lower) || lower === "'s" || lower === "s'",
    };
    tokens.push(tok);
    if (upos !== 'PUNCT' && upos !== 'SPACE') {
      alignedByOffset.set(startOffset, tok);
    }
  }

  // Mark passive participles: AUX(be) + optional ADV/PART/negation (up to 3) + past participle
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].isAuxBe) continue;
    for (let j = i + 1; j <= Math.min(tokens.length - 1, i + 4); j++) {
      const tj = tokens[j];
      if (tj.upos === 'ADV' || tj.upos === 'PART' || tj.lower === 'not' || tj.lower === "n't") {
        continue;
      }
      if (tj.isPastParticiple && tj.clauseId === tokens[i].clauseId) {
        passiveParticiples.add(j);
      }
      break;
    }
  }

  const analysis: SentenceAnalysis = {
    modelVersion: NLP_MODEL_INFO.modelVersion,
    tokens,
    alignedByOffset,
    passiveParticiples,
  };
  setInCache(cacheKey, analysis);
  return analysis;
}

/**
 * Aligns an app TokenSpan to its nearest wink-nlp AnalyzedToken by UTF-16 offset.
 */
export function getAlignedToken(analysis: SentenceAnalysis, span: TokenSpan): AnalyzedToken | undefined {
  const exact = analysis.alignedByOffset.get(span.start);
  if (exact) return exact;
  // Fallback for tokens with combining marks or hyphen split differences
  for (const t of analysis.tokens) {
    if (t.upos === 'PUNCT' || t.upos === 'SPACE') continue;
    if (span.start >= t.start && span.start < t.end) return t;
    if (t.start >= span.start && t.start < span.end) return t;
  }
  return undefined;
}

/**
 * Uses real UPOS tags + shallow NP/clause segmentation to verify whether
 * `sentenceTokens[fromIdx..toIdx-1]` forms a valid noun-phrase / pronoun object
 * inserted inside a separable phrasal verb (e.g. "put [the very important quarterly board meeting] off").
 *
 * Allows arbitrarily long valid NPs (no brittle 5-token cap) while strictly rejecting:
 * - cross-clause spans
 * - finite verbs / auxiliaries / subordinating conjunctions
 * - punctuation boundaries
 */
export function isValidNpSlotInsertion(
  analysis: SentenceAnalysis,
  leftAnchor: TokenSpan,
  insertedTokens: TokenSpan[],
  rightAnchor: TokenSpan
): boolean {
  if (insertedTokens.length === 0) return true;
  // Generous runaway guard only; real boundary enforcement is clauseId + NP syntax below.
  if (insertedTokens.length > 64) return false;

  const leftAligned = getAlignedToken(analysis, leftAnchor);
  const rightAligned = getAlignedToken(analysis, rightAnchor);
  if (!leftAligned || !rightAligned) return false;

  // Strictly reject any hard punctuation or clause boundary between left and right anchors
  const startIdx = leftAligned.index + 1;
  const endIdx = rightAligned.index;
  if (endIdx <= startIdx) return true;

  const baseClause = leftAligned.clauseId;
  if (rightAligned.clauseId !== baseClause) return false;

  let hasHeadNounOrPron = false;
  let sawSubordOrVerb = false;

  for (let i = startIdx; i < endIdx; i++) {
    const t = analysis.tokens[i];
    if (!t || t.upos === 'SPACE') continue;
    if (t.clauseId !== baseClause || t.isClauseBoundary) return false;
    if (t.upos === 'PUNCT') {
      // Allow apostrophes/hyphens inside NP, reject sentence/clause punctuation
      if (/[.?!;:,()[\]{}—–]/.test(t.text)) return false;
      continue;
    }
    if (t.upos === 'SCONJ') {
      sawSubordOrVerb = true;
      break;
    }
    // Reject finite verbs and auxiliaries inside an object NP slot
    if (t.isFiniteVerb || t.upos === 'AUX') {
      // Allow gerund/participle modifiers inside NPs (e.g. "the remaining tasks", "the board meeting")
      if (!NON_FINITE_ENDINGS_RE.test(t.lower) && t.upos !== 'NOUN') {
        sawSubordOrVerb = true;
        break;
      }
    }
    if (t.isNounLike || t.isPronounLike || t.lower === 'meeting' || t.lower === 'planning') {
      hasHeadNounOrPron = true;
    }
    if (t.upos === 'CCONJ') {
      // Allow coordinated NP only in interior position ("the report and the memo")
      if (i === startIdx || i === endIdx - 1) return false;
    }
  }

  if (sawSubordOrVerb) return false;
  return hasHeadNounOrPron || insertedTokens.length === 1;
}

/**
 * Checks whether a single token in context is likely a verb/noun/etc. for headword prioritization ONLY.
 */
export function getContextualPosHints(
  sentenceText: string,
  targetSpan: TokenSpan,
  sentenceBaseOffset = 0
): { upos?: string; lemma?: string; isPassiveParticiple?: boolean } {
  try {
    const analysis = analyzeSentence(sentenceText, sentenceBaseOffset);
    const tok = getAlignedToken(analysis, targetSpan);
    if (!tok) return {};
    return {
      upos: tok.upos,
      lemma: tok.lemma,
      isPassiveParticiple: analysis.passiveParticiples.has(tok.index),
    };
  } catch {
    return {};
  }
}

export function isSpanInSameClause(
  analysis: SentenceAnalysis,
  spanA: TokenSpan,
  spanB: TokenSpan
): boolean {
  const a = getAlignedToken(analysis, spanA);
  const b = getAlignedToken(analysis, spanB);
  if (!a || !b) return true; // Conservative fallback when unaligned
  return a.clauseId === b.clauseId;
}

export function isPassiveParticipleSpan(
  analysis: SentenceAnalysis,
  span: TokenSpan
): boolean {
  const tok = getAlignedToken(analysis, span);
  if (!tok) return false;
  return analysis.passiveParticiples.has(tok.index);
}
