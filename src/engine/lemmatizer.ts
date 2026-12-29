import { normalizeTokenText } from './tokenizer';

export type InflectionMap = Record<string, string[]>;

const AUX_BE = new Set(['am', 'is', 'are', 'was', 'were', 'be', 'been', 'being']);
const MODAL_OR_TO = new Set([
  'to', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'do', 'does', 'did', "don't", "doesn't", "didn't", "won't", "can't", "couldn't",
  "shouldn't", "wouldn't",
]);
const DETERMINERS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those',
  'my', 'your', 'his', 'her', 'its', 'our', 'their',
  'some', 'any', 'no', 'many', 'much', 'several', 'each', 'every',
]);

// Minimal high-frequency opaque exceptions whose endings mimic inflectional suffixes
// (-ing, -ed, -er, -est, -s) where no local morphological suffix rule suffices.
// Dictionary inflection/variant tables always take precedence over this fallback guard.
const RULE_STEM_BLOCKLIST = new Set([
  'series', 'species', 'morning', 'evening', 'ceiling', 'during', 'bed', 'red',
  'better', 'best', 'news', 'lens', 'yes', 'his', 'this', 'thus', 'plus', 'gas', 'bus',
  'always', 'perhaps', 'across', 'sometimes', 'besides', 'towards', 'upwards', 'downwards',
  'need', 'feed', 'seed', 'weed', 'speed', 'indeed', 'shed', 'sled', 'bled', 'fled', 'bred',
  'rest', 'test', 'west', 'nest', 'pest', 'vest', 'chest', 'guest', 'quest',
  'forest', 'honest', 'modest', 'interest', 'request', 'suggest', 'harvest', 'contest', 'protest', 'invest',
  'nothing', 'something', 'anything', 'everything', 'does', 'goes',
  'is', 'was', 'has', 'as', 'paris', 'tennis', 'chaos', 'cosmos', 'ethos', 'pathos',
]);

const CONTRACTION_MAP: Record<string, string[]> = {
  "don't": ['do', 'not'],
  "doesn't": ['do', 'does', 'not'],
  "didn't": ['do', 'did', 'not'],
  "won't": ['will', 'not'],
  "can't": ['can', 'not'],
  "cannot": ['can', 'not'],
  "couldn't": ['could', 'not'],
  "shouldn't": ['should', 'not'],
  "wouldn't": ['would', 'not'],
  "mustn't": ['must', 'not'],
  "mightn't": ['might', 'not'],
  "shan't": ['shall', 'not'],
  "isn't": ['be', 'is', 'not'],
  "aren't": ['be', 'are', 'not'],
  "wasn't": ['be', 'was', 'not'],
  "weren't": ['be', 'were', 'not'],
  "haven't": ['have', 'not'],
  "hasn't": ['have', 'has', 'not'],
  "hadn't": ['have', 'had', 'not'],
  "i'm": ['i', 'be'],
  "you're": ['you', 'be'],
  "we're": ['we', 'be'],
  "they're": ['they', 'be'],
  "it's": ['it', 'be'],
  "he's": ['he', 'be'],
  "she's": ['she', 'be'],
  "that's": ['that', 'be'],
  "there's": ['there', 'be'],
  "what's": ['what', 'be'],
  "who's": ['who', 'be'],
  "let's": ['let', 'us'],
  "i've": ['i', 'have'],
  "you've": ['you', 'have'],
  "we've": ['we', 'have'],
  "they've": ['they', 'have'],
  "i'll": ['i', 'will'],
  "you'll": ['you', 'will'],
  "he'll": ['he', 'will'],
  "she'll": ['she', 'will'],
  "it'll": ['it', 'will'],
  "we'll": ['we', 'will'],
  "they'll": ['they', 'will'],
  "i'd": ['i', 'would'],
  "you'd": ['you', 'would'],
  "he'd": ['he', 'would'],
  "she'd": ['she', 'would'],
  "we'd": ['we', 'would'],
  "they'd": ['they', 'would'],
};

export type LemmaRelationKind =
  | 'exact'
  | 'inflection'
  | 'variant'
  | 'contraction'
  | 'possessive'
  | 'compound'
  | 'rule';

export interface LemmaCandidate {
  lemma: string;
  reason: 'exact' | 'inflection' | 'rule';
  kind?: LemmaRelationKind;
  priority: number;
}

/**
 * Generates conservative rule-based morphological base-form candidates.
 * Uses morphological plausibility (vowel checks, sibilant rules, silent-e/doubling checks)
 * plus a small high-frequency exception set so bogus stems like corner->corn, series->sery,
 * bed->b, morning->morn, tiger->tig, winter->wint are rejected even when not explicitly listed.
 */
function hasVowel(s: string): boolean {
  return /[aeiouy]/i.test(s);
}

function generateRuleCandidates(word: string, rawWordWithTrail = word): string[] {
  if (!word || RULE_STEM_BLOCKLIST.has(word)) return [];

  const out: string[] = [];
  const add = (w: string) => {
    if (w.length >= 2 && w !== word && hasVowel(w) && !out.includes(w)) out.push(w);
  };

  // Possessive forms (rawWordWithTrail preserves trailing plural possessive like "teachers'")
  if (word.endsWith("'s") && word.length > 3) {
    add(word.slice(0, -2));
    return out;
  }
  if ((rawWordWithTrail.endsWith("s'") || rawWordWithTrail.endsWith("s’")) && word.length > 2) {
    // Emit both plural noun form (if normalized stripped ') and singular base
    if (word.endsWith('ies') && word.length > 4) {
      add(word.slice(0, -3) + 'y');
    } else if (word.endsWith('s')) {
      add(word.slice(0, -1));
    }
    return out;
  }

  // -ies -> -y (studies -> study, tries -> try); require consonant before -ies
  if (word.endsWith('ies') && word.length > 4 && !/[aeiou]/.test(word[word.length - 4])) {
    add(word.slice(0, -3) + 'y');
    return out;
  }
  // -ves -> -f / -fe (wolves -> wolf, knives -> knife)
  if (word.endsWith('ves') && word.length > 4) {
    add(word.slice(0, -3) + 'f');
    add(word.slice(0, -3) + 'fe');
  }
  // -es: only strip -es after sibilants/o (boxes->box, watches->watch, goes->go),
  // otherwise strip -s (makes->make, takes->take, trees->tree).
  if (word.endsWith('es') && word.length > 3) {
    const stem2 = word.slice(0, -2);
    if (/(?:s|sh|ch|x|z|o)$/.test(stem2)) {
      add(stem2);
      if (/[sz]$/.test(stem2)) add(word.slice(0, -1));
    } else if (!word.endsWith('ies')) {
      add(word.slice(0, -1));
    }
  } else if (
    word.endsWith('s') &&
    !word.endsWith('ss') &&
    !word.endsWith('us') &&
    !word.endsWith('is') &&
    !word.endsWith('os') &&
    !word.endsWith('as') &&
    word.length > 3
  ) {
    add(word.slice(0, -1));
  }

  // -ied -> -y (studied -> study); require consonant before -ied
  if (word.endsWith('ied') && word.length > 4 && !/[aeiou]/.test(word[word.length - 4])) {
    add(word.slice(0, -3) + 'y');
    return out;
  }
  // -ed
  if (word.endsWith('ed') && word.length > 3 && !word.endsWith('eed')) {
    const stem = word.slice(0, -2);
    if (stem.length >= 2 && hasVowel(stem)) {
      const doubled =
        stem.length >= 3 &&
        stem[stem.length - 1] === stem[stem.length - 2] &&
        !/[aeiou]/.test(stem[stem.length - 1]);
      if (doubled) {
        add(stem.slice(0, -1)); // stopped -> stop
        if (/[lsfz]$/.test(stem)) add(stem); // called -> call, missed -> miss
      } else {
        add(stem);
        add(word.slice(0, -1)); // silent e (loved -> love)
      }
    }
  }

  // -ing (require vowel in stem and non-final-thing noun so "ring", "king", "spring", "thing" never strip)
  if (word.endsWith('ing') && word.length > 4 && !word.endsWith('thing')) {
    const stem = word.slice(0, -3);
    if (stem.length >= 2 && hasVowel(stem)) {
      add(stem);
      add(stem + 'e'); // making -> make
      if (
        stem.length >= 3 &&
        stem[stem.length - 1] === stem[stem.length - 2] &&
        !/[aeiou]/.test(stem[stem.length - 1])
      ) {
        add(stem.slice(0, -1)); // running -> run
      }
      if (stem.endsWith('y') && stem.length >= 2) {
        add(stem.slice(0, -1) + 'ie'); // lying -> lie
      }
    }
  }

  // -ier / -er (strict morphological filter: avoids lexical nouns like corner, tiger, winter,
  // hammer, silver, water, letter, paper, river, father, mother, danger, member, chapter, etc.,
  // while permitting genuine comparatives like bigger->big, larger->large, faster->fast, happier->happy).
  if (word.endsWith('ier') && word.length > 4 && !/[aeiou]/.test(word[word.length - 4])) {
    add(word.slice(0, -3) + 'y');
  } else if (word.endsWith('er') && word.length > 4 && !word.endsWith('eer')) {
    const stem = word.slice(0, -2);
    const hasDouble =
      stem.length >= 3 &&
      stem[stem.length - 1] === stem[stem.length - 2] &&
      !/[aeiou]/.test(stem[stem.length - 1]);
    if (hasDouble && !/(?:ll|mm|nn|pp|rr|ss|tt|zz)$/.test(stem)) {
      // bigger -> big, hotter -> hot, sadder -> sad (rejects dinner/butter/letter/hammer/summer/copper/pepper/better)
      add(stem.slice(0, -1));
    } else if (stem.length >= 3 && hasVowel(stem)) {
      const lexicalNonComparativeStem =
        /(?:mb|nd|ng|nt|pt|rt|st|ct|rd|rn|rs|ll|mm|nn|pp|rr|ss|tt|zz|th|sh|ch|ck|ph|ow|aw|ew|ey|ay|oy|ar|or|ir|ur|er|lv|ig|id|iv|ev|ov|av|at|et|it|ot|ut|op|ap|up|ip|ep|um|am|om|im|em|an|en|in|on|un)$/.test(
          stem
        );
      if (!lexicalNonComparativeStem) {
        add(stem);
        add(word.slice(0, -1)); // larger -> large, nicer -> nice, wider -> wide, safer -> safe
      } else if (stem.endsWith('rg') || stem.endsWith('ng') || stem.endsWith('st')) {
        // Allow genuine high-frequency comparative stems: larger->large, stronger->strong, faster->fast
        if (stem.endsWith('rg')) add(word.slice(0, -1));
        if ((stem.endsWith('st') || stem.endsWith('ng')) && !/(?:ist|rst|ast|est|ost|ust|ang|ing|ung)$/.test(stem)) {
          add(stem);
        }
      }
    }
  }

  // -iest / -est
  if (word.endsWith('iest') && word.length > 5 && !/[aeiou]/.test(word[word.length - 5])) {
    add(word.slice(0, -4) + 'y');
  } else if (word.endsWith('est') && word.length > 5) {
    const stem = word.slice(0, -3);
    if (stem.length >= 3 && hasVowel(stem)) {
      add(stem);
      add(word.slice(0, -2)); // largest -> large
      if (stem[stem.length - 1] === stem[stem.length - 2] && !/[aeiou]/.test(stem[stem.length - 1])) {
        add(stem.slice(0, -1)); // biggest -> big
      }
    }
  }

  // NOTE: Unconditional -ily / -ly stripping is intentionally REMOVED.
  // -ly is derivational (quickly/hardly/recently/likely/friendly/barely/merely are distinct headwords
  // or lexical adverbs, NOT inflected forms of their adjective roots). Authoritative dictionary
  // inflection/variant tables are still consulted prior to rule fallback.

  return out;
}

/**
 * Generates ordered lemma candidates for a single token.
 * Context is used ONLY to prioritize headword ordering (never to filter, suppress, or reorder senses).
 * Authoritative dictionary inflections always rank ahead of rule fallback.
 * Hyphenated compounds are NOT unconditionally split into unrelated component lemmas.
 */
export function getLemmaCandidates(
  rawWord: string,
  inflections: InflectionMap,
  prevWord?: string,
  nextWord?: string,
  nlpHint?: { upos?: string; lemma?: string }
): LemmaCandidate[] {
  const norm = normalizeTokenText(rawWord);
  if (!norm) return [];

  const prev = prevWord ? normalizeTokenText(prevWord) : '';
  const next = nextWord ? normalizeTokenText(nextWord) : '';

  const verbLikeContext =
    nlpHint?.upos === 'VERB' ||
    nlpHint?.upos === 'AUX' ||
    MODAL_OR_TO.has(prev) ||
    prev === 'i' || prev === 'you' || prev === 'we' || prev === 'they' ||
    prev === 'he' || prev === 'she' || prev === 'it' ||
    (AUX_BE.has(prev) && (norm.endsWith('ing') || norm.endsWith('ed')));
  const nounLikeContext =
    nlpHint?.upos === 'NOUN' ||
    nlpHint?.upos === 'PROPN' ||
    (DETERMINERS.has(prev) && !MODAL_OR_TO.has(next));

  const seen = new Set<string>();
  const candidates: LemmaCandidate[] = [];

  const push = (
    lemma: string,
    reason: LemmaCandidate['reason'],
    basePriority: number,
    kind?: LemmaRelationKind
  ) => {
    const key = lemma.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push({ lemma: key, reason, kind: kind ?? reason, priority: basePriority });
  };

  // Contraction handling (always retains exact form too)
  const contractionTargets = CONTRACTION_MAP[norm];
  if (contractionTargets) {
    contractionTargets.forEach((t, idx) => push(t, 'rule', 8 + idx, 'contraction'));
  } else if (norm.includes("'")) {
    const basePart = norm.split("'")[0];
    if (norm.endsWith("n't") && basePart) {
      if (basePart === 'wo') push('will', 'rule', 6, 'contraction');
      else if (basePart === 'ca') push('can', 'rule', 6, 'contraction');
      else if (basePart === 'sha') push('shall', 'rule', 6, 'contraction');
      else push(basePart, 'rule', 6, 'contraction');
    } else if (norm.endsWith("'s") && basePart) {
      push(basePart, 'rule', 6, 'possessive');
    } else if (norm.endsWith("'re") && basePart) {
      push(basePart, 'rule', 6, 'contraction');
      push('be', 'rule', 7, 'contraction');
    } else if (norm.endsWith("'ve") && basePart) {
      push(basePart, 'rule', 6, 'contraction');
      push('have', 'rule', 7, 'contraction');
    } else if (norm.endsWith("'ll") && basePart) {
      push(basePart, 'rule', 6, 'contraction');
      push('will', 'rule', 7, 'contraction');
    } else if (norm.endsWith("'d") && basePart) {
      push(basePart, 'rule', 6, 'contraction');
      push('would', 'rule', 7, 'contraction');
    }
  }

  const looksInflected =
    /(?:ed|ing|ies|ied|ves|ier|iest)$/.test(norm) ||
    (norm.endsWith('s') && !norm.endsWith('ss') && !norm.endsWith('us') && !norm.endsWith('is'));

  push(norm, 'exact', verbLikeContext && looksInflected ? 25 : 10, 'exact');

  // Dictionary inflection table (authoritative; always checked even for blocklisted words)
  const mapped = inflections[norm] ?? [];
  for (let i = 0; i < mapped.length; i++) {
    const isNlpMatch = nlpHint?.lemma && mapped[i] === nlpHint.lemma.toLowerCase();
    const prio =
      verbLikeContext && looksInflected
        ? (isNlpMatch ? 12 : 15 + i)
        : nounLikeContext
          ? 28 + i
          : (isNlpMatch ? 16 : 20 + i);
    push(mapped[i], 'inflection', prio, 'inflection');
  }

  // Only invoke conservative rule fallback if dictionary inflection table had no entry
  // OR if the word is possessive/contraction (to avoid noisy double stems while preserving valid multi-lemmas)
  const hasTrailingPossessive = rawWord.endsWith("s'") || rawWord.endsWith("s’");
  if (mapped.length === 0 || hasTrailingPossessive || norm.endsWith("'s")) {
    const rules = generateRuleCandidates(norm, rawWord);
    const kind: LemmaRelationKind = hasTrailingPossessive || norm.endsWith("'s") ? 'possessive' : 'rule';
    for (let i = 0; i < rules.length; i++) {
      push(rules[i], 'rule', 40 + i, kind);
    }
  }

  // For hyphenated compounds, do NOT unconditionally split into unrelated parts.
  // Only expose genuine inflected forms of the whole compound (e.g. passers-by handled via table,
  // or plural suffix on final segment kept whole).
  if (norm.includes('-') && mapped.length === 0) {
    const lastHyphen = norm.lastIndexOf('-');
    const prefix = norm.slice(0, lastHyphen + 1);
    const tail = norm.slice(lastHyphen + 1);
    if (tail.length >= 3 && !RULE_STEM_BLOCKLIST.has(tail)) {
      for (const tailLem of inflections[tail] ?? []) {
        push(prefix + tailLem, 'inflection', 45, 'compound');
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
}

/**
 * Expands a single word into all normalized forms it could match inside an idiom pattern.
 */
export function expandTokenLemmas(token: string, inflections: InflectionMap): Set<string> {
  const norm = normalizeTokenText(token);
  const forms = new Set<string>();
  if (!norm) return forms;
  forms.add(norm);
  const mapped = inflections[norm];
  if (mapped) {
    for (const m of mapped) forms.add(m);
  }
  const contraction = CONTRACTION_MAP[norm];
  if (contraction) {
    for (const c of contraction) forms.add(c);
  }
  const hasTrailingPossessive = token.endsWith("s'") || token.endsWith("s’");
  if (!mapped || mapped.length === 0 || hasTrailingPossessive || norm.endsWith("'s")) {
    for (const r of generateRuleCandidates(norm, token)) {
      forms.add(r);
    }
  }
  return forms;
}
