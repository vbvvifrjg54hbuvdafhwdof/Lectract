import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  buildMultiWordVariantIndex,
  findMultiWordVariantMatches,
  resolveVariantTargets,
  type VariantsJson,
} from '../src/engine/variants';
import {
  buildExternalIdiomIndex,
  detectIdiomsForToken,
  type IdiomsJson,
} from '../src/engine/idiomDetector';
import {
  expandTokenLemmas,
  getLemmaCandidates,
  type InflectionMap,
} from '../src/engine/lemmatizer';
import {
  analyzeSentence,
  getAlignedToken,
  isValidNpSlotInsertion,
  NLP_MODEL_INFO,
} from '../src/engine/nlpAnalyzer';
import {
  findTokenAtOffset,
  normalizeHeadwordKey,
  tokenizeWithOffsets,
} from '../src/engine/tokenizer';
import type { DictionaryMetaJson } from '../src/types/models';

const DICT_DIR = resolve(process.cwd(), 'public/dict');
const meta: DictionaryMetaJson = JSON.parse(readFileSync(resolve(DICT_DIR, 'meta.json'), 'utf8'));
const inflections: InflectionMap = JSON.parse(
  readFileSync(resolve(DICT_DIR, 'inflections.json'), 'utf8')
);
const idioms: IdiomsJson = JSON.parse(readFileSync(resolve(DICT_DIR, 'idioms.json'), 'utf8'));
const variants: VariantsJson = JSON.parse(readFileSync(resolve(DICT_DIR, 'variants.json'), 'utf8'));

function loadShardSync(key: string): Record<string, unknown[]> {
  return JSON.parse(readFileSync(resolve(DICT_DIR, `${key}.json`), 'utf8'));
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

describe('Schema v2 Web dictionary integrity & coverage', () => {
  it('matches meta.json SHA-256 and byte sizes for all shards and aux files', () => {
    assert.equal(meta.schemaVersion, 2);
    assert.equal(idioms.schemaVersion, 2);

    const infBuf = readFileSync(resolve(DICT_DIR, 'inflections.json'));
    assert.equal(infBuf.length, meta.aux.inflections.raw);
    assert.equal(sha256(infBuf), meta.aux.inflections.sha256);

    const idmBuf = readFileSync(resolve(DICT_DIR, 'idioms.json'));
    assert.equal(idmBuf.length, meta.aux.idioms.raw);
    assert.equal(sha256(idmBuf), meta.aux.idioms.sha256);

    assert.ok(meta.aux.variants, 'Content v5 must include aux.variants metadata');
    const varBuf = readFileSync(resolve(DICT_DIR, 'variants.json'));
    assert.equal(varBuf.length, meta.aux.variants.raw);
    assert.equal(sha256(varBuf), meta.aux.variants.sha256);
    assert.equal(variants.schemaVersion, 1);

    let entrySum = 0;
    for (const [k, info] of Object.entries(meta.shards)) {
      const shardPath = resolve(DICT_DIR, `${k}.json`);
      assert.ok(existsSync(shardPath), `missing shard ${k}.json`);
      const buf = readFileSync(shardPath);
      assert.equal(buf.length, info.raw, `size mismatch for ${k}.json`);
      assert.equal(sha256(buf), info.sha256, `sha256 mismatch for ${k}.json`);
      const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      entrySum += Object.keys(parsed).length;
    }
    assert.equal(entrySum, meta.totals.entries);
    assert.ok(meta.licenseFiles && meta.licenseFiles.length >= 9);
    for (const lf of [...meta.licenseFiles, 'WINK_NLP_MIT_LICENSE.txt']) {
      assert.ok(existsSync(resolve(process.cwd(), 'public/licenses', lf)), `missing license ${lf}`);
    }
  });

  it('documents real headword presence, v5 variant redirect searchability, and honest absence in Content v5', () => {
    assert.ok(meta.version.startsWith('5.0.'), `expected Content v5 version, got ${meta.version}`);
    assert.ok(meta.sourceOrder.includes('jawiktionary'));
    assert.ok(meta.sourceOrder.includes('enwiktionary'));

    const shards = new Map<string, Record<string, unknown[]>>();
    const getShard = (hw: string) => {
      const k = /^[a-z]/.test(hw) ? hw[0] : '_';
      if (!shards.has(k)) shards.set(k, loadShardSync(k));
      return shards.get(k)!;
    };

    const present = [
      'take into account',
      'take part',
      'take part in',
      'take advantage of', // extracted from jawiktionary explicit 同義句: paired definition in v5
      'come up',
      'come up with',
      'in terms of',
      'put off',
      'put up with',
      'look forward to',
      'make an effort',
      'in spite of',
      'by means of',
      'as well as',
      'rain cats and dogs',
    ];
    for (const hw of present) {
      assert.ok(hw in getShard(hw), `expected present headword in Content v5: ${hw}`);
    }

    // All 6 canonical JAWiktionary redirect entries must be searchable via variants.json -> existing headword
    const redirectExpectations: Array<[string, string]> = [
      ['aargh', 'argh'],
      ['about face', 'about-face'],
      ['abidden', 'abide'],
      ['absolete', 'obsolete'],
      ["according to one's lights", "by one's lights"],
      ['turn arounds', 'turn around'],
    ];
    for (const [form, target] of redirectExpectations) {
      const resolved = resolveVariantTargets(form, variants);
      assert.ok(
        resolved.some((r) => r.target === target),
        `expected variant "${form}" to resolve to "${target}", got [${resolved.map((r) => r.target).join(', ')}]`
      );
      assert.ok(target in getShard(target), `variant target "${target}" missing from dict shards`);
    }

    // Honestly still absent across the 5 official open EN->JA sources
    const absent = [
      'deal with',
      'make an effort to',
      'on speaking terms',
      'with regard to',
      'pay attention to',
      'run out of',
      'in addition to',
    ];
    for (const hw of absent) {
      assert.ok(!(hw in getShard(hw)), `unexpectedly present headword: ${hw}`);
    }
  });

  it('resolves multi-hop variant chains safely and terminates on cycles', () => {
    const synthetic: VariantsJson = {
      schemaVersion: 1,
      r: { spelling_variant: 's', alt_form: 'a' },
      v: {
        alpha: [['beta', 's', 0], ['gamma', 'a', 1]],
        beta: [['alpha', 's', 0], ['delta', 's', 0]],
        gamma: [['epsilon', 'a', 1]],
      },
    };
    const res = resolveVariantTargets('alpha', synthetic);
    const targets = new Set(res.map((r) => r.target));
    assert.ok(targets.has('beta'));
    assert.ok(targets.has('gamma'));
    assert.ok(targets.has('delta'), 'must follow multi-hop beta->delta');
    assert.ok(targets.has('epsilon'), 'must preserve secondary multi-target gamma->epsilon');
    assert.ok(!targets.has('alpha'), 'must never loop back to starting node');
    assert.equal(res.find((r) => r.target === 'delta')?.hop, 2);
  });

  it('excludes abbreviation/cross_ref from context lookup and blocks incompatible multi-hop chains', () => {
    // Real Content v5 regression: possessive "john's" must NOT auto-resolve to Cambridge/Oxford in context mode
    const contextJohns = resolveVariantTargets("john's", variants, { includeReferenceRelations: false });
    assert.equal(contextJohns.length, 0, `context mode must exclude abbreviations for john's, got ${JSON.stringify(contextJohns)}`);

    // In manual mode, direct hop-1 abbreviations are surfaced clearly flagged as reference-only
    const manualJohns = resolveVariantTargets("john's", variants, { includeReferenceRelations: true });
    assert.ok(manualJohns.some((r) => r.target === 'cambridge' && r.isReferenceOnly && r.relation === 'abbreviation'));
    assert.ok(manualJohns.some((r) => r.target === 'oxford' && r.isReferenceOnly && r.relation === 'abbreviation'));

    // Multi-hop must NEVER chain inflection -> abbreviation or abbreviation -> spelling_variant
    const synthetic: VariantsJson = {
      schemaVersion: 1,
      r: { inflection: 'i', abbreviation: 'b', spelling_variant: 's' },
      v: {
        foos: [['foo', 'i', 0]],
        foo: [['bar', 'b', 0]],
        bar: [['baz', 's', 0]],
      },
    };
    const lexOnly = resolveVariantTargets('foos', synthetic, { includeReferenceRelations: false });
    assert.deepEqual(lexOnly.map((r) => r.target), ['foo']);

    const manual = resolveVariantTargets('foos', synthetic, { includeReferenceRelations: true });
    assert.deepEqual(manual.map((r) => r.target), ['foo'], 'must never chain inflection -> abbreviation at hop 2');

    const manualAbbr = resolveVariantTargets('foo', synthetic, { includeReferenceRelations: true });
    assert.deepEqual(manualAbbr.map((r) => r.target), ['bar'], 'must never chain abbreviation -> spelling_variant at hop 2');
    assert.equal(manualAbbr[0].isReferenceOnly, true);
  });

  it('indexes and matches 7+ word multi-word variant phrases without a 6-word cap', () => {
    const mwIndex = buildMultiWordVariantIndex(variants);
    assert.ok(mwIndex.maxPhraseTokens >= 7, `expected maxPhraseTokens >= 7, got ${mwIndex.maxPhraseTokens}`);
    const sent = 'Even a broken clock is right twice a day in real life.';
    const parsedClock = findTokenAtOffset(sent, sent.indexOf('clock'));
    const hitsClock = findMultiWordVariantMatches(parsedClock.tokens, parsedClock.token!.index, mwIndex);
    assert.ok(
      hitsClock.includes('a broken clock is right twice a day'),
      `expected 8-word variant phrase matched, got [${hitsClock.join(', ')}]`
    );
    const parsedDay = findTokenAtOffset(sent, sent.indexOf('day'));
    const hitsDay = findMultiWordVariantMatches(parsedDay.tokens, parsedDay.token!.index, mwIndex);
    assert.ok(hitsDay.includes('a broken clock is right twice a day'));
    console.log(`[MultiWordVariantIndex] keys=${mwIndex.totalMultiWordKeys} maxTokens=${mwIndex.maxPhraseTokens}`);
  });

  it('measures honest dictionary coverage across word tiers and multi-word categories', () => {
    const shardCache = new Map<string, Record<string, unknown[]>>();
    const hasEntry = (hw: string): boolean => {
      const norm = normalizeHeadwordKey(hw);
      const k = /^[a-z]/.test(norm) ? norm[0] : '_';
      if (!shardCache.has(k)) shardCache.set(k, loadShardSync(k));
      return norm in shardCache.get(k)!;
    };

    const suites: Record<string, string[]> = {
      basic_words: [
        'make', 'take', 'give', 'keep', 'turn', 'move', 'bring', 'hold', 'stand', 'leave',
        'water', 'house', 'world', 'money', 'story', 'happy', 'quick', 'small', 'large', 'early',
        'often', 'never', 'under', 'after', 'every',
      ],
      intermediate_words: [
        'achieve', 'analyze', 'approach', 'benefit', 'combine', 'consider', 'consume', 'decade',
        'decline', 'economy', 'effort', 'feature', 'impact', 'income', 'maintain', 'occur',
        'predict', 'process', 'reduce', 'require', 'resolve', 'similar', 'sustain', 'theory', 'unique',
      ],
      advanced_words: [
        'ubiquitous', 'ephemeral', 'pragmatic', 'ambiguous', 'mitigate', 'exacerbate', 'paradigm',
        'juxtapose', 'ameliorate', 'obfuscate', 'recalcitrant', 'serendipity', 'verisimilitude',
        'anachronism', 'cacophony', 'equivocal', 'fastidious', 'iconoclast', 'laconic', 'magnanimous',
        'ostentatious', 'pernicious', 'quixotic', 'salient', 'tenacious',
      ],
      phrasal_verbs: [
        'give up', 'put off', 'look up', 'turn down', 'bring up', 'carry out', 'find out', 'get over',
        'hold on', 'keep up', 'look after', 'make up', 'pick up', 'set up', 'take off', 'take over',
        'come up with', 'put up with', 'look forward to', 'run out of',
      ],
      idioms: [
        'break the ice', 'piece of cake', 'once in a blue moon', 'hit the nail on the head',
        'under the weather', 'bite the bullet', 'spill the beans', 'cost an arm and a leg',
        'burn the midnight oil', 'blessing in disguise', 'call it a day', 'get out of hand',
        'take into account', 'take part in', 'on the other hand', 'as a matter of fact',
        'at the same time', 'by and large', 'for the time being', 'on speaking terms',
      ],
      fixed_expressions: [
        'in terms of', 'in spite of', 'by means of', 'as well as', 'in order to', 'due to',
        'such as', 'according to', 'as long as', 'even though', 'in addition to', 'with regard to',
        'pay attention to', 'take advantage of', 'make an effort to',
      ],
    };

    const summary: string[] = [];
    for (const [label, items] of Object.entries(suites)) {
      const missing: string[] = [];
      let hit = 0;
      for (const item of items) {
        if (hasEntry(item)) hit++;
        else missing.push(item);
      }
      const pct = ((hit / items.length) * 100).toFixed(1);
      summary.push(`${label}=${hit}/${items.length} (${pct}%)${missing.length ? ` missing=[${missing.join(', ')}]` : ''}`);
    }
    console.log(`[Dict Coverage]\n  ${summary.join('\n  ')}`);
    assert.ok(suites.basic_words.every((w) => hasEntry(w)), 'basic single words must be 100% covered');
    assert.ok(suites.intermediate_words.every((w) => hasEntry(w)), 'intermediate single words must be 100% covered');
  });

  it('reports 5-way coverage on versioned NGSL, NAWL, and BSL datasets (tests/eval/)', () => {
    const evalDir = resolve(process.cwd(), 'tests/eval');
    const datasets: Array<[string, string]> = [
      ['NGSL_v1.2', 'NGSL_12_stats.csv'],
      ['NAWL_v1.2', 'NAWL_12_stats.csv'],
      ['BSL_v1.20', 'BSL_120_stats.csv'],
    ];

    const shardCache = new Map<string, Record<string, unknown[]>>();
    const hasEntry = (hw: string): boolean => {
      const norm = normalizeHeadwordKey(hw);
      const k = /^[a-z]/.test(norm) ? norm[0] : '_';
      if (!shardCache.has(k)) shardCache.set(k, loadShardSync(k));
      return norm in shardCache.get(k)!;
    };

    for (const [label, file] of datasets) {
      const fullPath = resolve(evalDir, file);
      assert.ok(existsSync(fullPath), `required eval dataset missing: ${file}`);
      const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/).slice(1).filter(Boolean);
      const words = lines
        .map((l) => l.split(',')[0]?.replace(/^"|"$/g, '').trim().toLowerCase())
        .filter(Boolean);
      let direct = 0;
      let viaInflection = 0;
      let viaVariant = 0;
      let absent = 0;
      for (const w of words) {
        if (hasEntry(w)) {
          direct++;
        } else if ((inflections[w] ?? []).some((t) => hasEntry(t))) {
          viaInflection++;
        } else if (resolveVariantTargets(w, variants, { includeReferenceRelations: false }).some((r) => hasEntry(r.target))) {
          viaVariant++;
        } else {
          absent++;
        }
      }
      const total = words.length;
      const covered = direct + viaInflection + viaVariant;
      console.log(
        `[Eval Coverage:${label}] N=${total} direct=${direct} (${((direct / total) * 100).toFixed(1)}%) inf=${viaInflection} var=${viaVariant} absent=${absent} (${((absent / total) * 100).toFixed(1)}%) totalCovered=${((covered / total) * 100).toFixed(1)}%`
      );
      assert.ok(covered / total >= 0.95, `${label} coverage unexpectedly low: ${((covered / total) * 100).toFixed(1)}%`);
    }
  });

  it('verifies pinned eval dataset manifest SHA-256 hashes (fail loudly on missing or tampered data)', () => {
    const manifestPath = resolve(process.cwd(), 'tests/eval/manifest.json');
    assert.ok(existsSync(manifestPath), 'tests/eval/manifest.json missing');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ file: string; sha256: string; bytes: number }>;
    };
    for (const item of manifest.files) {
      const p = resolve(process.cwd(), 'tests/eval', item.file);
      assert.ok(existsSync(p), `missing eval file: ${item.file}`);
      const buf = readFileSync(p);
      assert.equal(buf.length, item.bytes, `byte size mismatch for ${item.file}`);
      assert.equal(sha256(buf), item.sha256, `SHA-256 mismatch for ${item.file}`);
    }
  });
});

describe('Tokenizer (Unicode, dashes, possessives, abbreviations, soft wraps, exact offsets)', () => {
  it('handles Unicode letters, combining marks, apostrophes, hyphens, and exact UTF-16 offsets', () => {
    const text = "The café's well-known naïve re\u0301sume\u0301 and teachers' notes.";
    const tokens = tokenizeWithOffsets(text, 0);
    assert.deepEqual(
      tokens.map((t) => t.text),
      ['The', "café's", 'well-known', 'naïve', 're\u0301sume\u0301', 'and', "teachers'", 'notes']
    );
    for (const t of tokens) {
      assert.equal(text.slice(t.start, t.end), t.text);
    }
  });

  it('normalizes Unicode dashes without shifting UTF-16 display offsets', () => {
    const text = 'She bought a state\u2011of\u2011the\u2011art device—quietly.';
    const tokens = tokenizeWithOffsets(text, 0);
    assert.equal(tokens[3].text, 'state\u2011of\u2011the\u2011art');
    assert.equal(tokens[3].lower, 'state-of-the-art');
    assert.equal(text.slice(tokens[3].start, tokens[3].end), tokens[3].text);
    assert.equal(tokens[4].text, 'device');
    assert.equal(tokens[5].text, 'quietly');
  });

  it('keeps abbreviations and single-newline soft wraps in the same sentence but breaks on blank lines', () => {
    const text = 'Dr. Smith earned her Ph.D. in 2019 (cf. pp. 12-14). She took the\nsituation into account yesterday.\n\nNext paragraph starts here.';
    const abbrevFound = findTokenAtOffset(text, text.indexOf('Smith'));
    assert.ok(abbrevFound.sentence.text.includes('Dr. Smith'));
    assert.ok(abbrevFound.sentence.text.includes('pp. 12-14'));
    assert.ok(!abbrevFound.sentence.text.includes('yesterday'));

    const offset = text.indexOf('account');
    const found = findTokenAtOffset(text, offset);
    assert.equal(found.token?.lower, 'account');
    assert.ok(found.sentence.text.includes('took'));
    assert.ok(found.sentence.text.includes('account'));
    assert.ok(!found.sentence.text.includes('paragraph'));
    assert.equal(text.slice(found.token!.start, found.token!.end), 'account');
  });

  it('normalizes curly apostrophes and spaces', () => {
    assert.equal(normalizeHeadwordKey('  Don’t   STOP  '), "don't stop");
    assert.equal(normalizeHeadwordKey('well\u2011known'), 'well-known');
  });

  it('returns null instead of snapping to previous word on whitespace/punctuation/trailing end', () => {
    const text = 'Alpha beta, gamma.  ';
    const alphaEnd = text.indexOf('Alpha') + 'Alpha'.length;
    assert.equal(findTokenAtOffset(text, alphaEnd).token, null, 'space right after Alpha must return null');
    assert.equal(findTokenAtOffset(text, text.indexOf(',')).token, null, 'comma must return null');
    assert.equal(findTokenAtOffset(text, text.indexOf('.')).token, null, 'period must return null');
    assert.equal(findTokenAtOffset(text, text.length - 1).token, null, 'trailing whitespace must return null');
    assert.equal(findTokenAtOffset(text, text.indexOf('beta')).token?.lower, 'beta');
  });
});

describe('Offline English NLP analyzer (wink-nlp MIT)', () => {
  it('tags UPOS, lemma, and passive participles without fabricating dependency trees', () => {
    assert.equal(NLP_MODEL_INFO.license, 'MIT');
    const sent = 'The issue was carefully taken into account.';
    const analysis = analyzeSentence(sent, 0);
    const { tokens } = findTokenAtOffset(sent, sent.indexOf('taken'));
    const takenSpan = tokens.find((t) => t.lower === 'taken')!;
    const aligned = getAlignedToken(analysis, takenSpan);
    assert.ok(aligned);
    assert.equal(aligned.lemma, 'take');
    assert.ok(analysis.passiveParticiples.has(aligned.index), 'expected passive participle detected');
  });

  it('validates long NP slot insertions while rejecting cross-clause/finite-verb spans', () => {
    const longOk = 'We put the very important quarterly board meeting off until Friday.';
    const okParsed = findTokenAtOffset(longOk, longOk.indexOf('off'));
    const okAnalysis = analyzeSentence(okParsed.sentence.text, okParsed.sentence.start);
    const putTok = okParsed.tokens.find((t) => t.lower === 'put')!;
    const offTok = okParsed.tokens.find((t) => t.lower === 'off')!;
    assert.equal(
      isValidNpSlotInsertion(
        okAnalysis,
        putTok,
        okParsed.tokens.slice(putTok.index + 1, offTok.index),
        offTok
      ),
      true
    );

    const badClause = 'He put the book because it was heavy off the table.';
    const badParsed = findTokenAtOffset(badClause, badClause.indexOf('put'));
    const badAnalysis = analyzeSentence(badParsed.sentence.text, badParsed.sentence.start);
    const bPut = badParsed.tokens.find((t) => t.lower === 'put')!;
    const bOff = badParsed.tokens.find((t) => t.lower === 'off')!;
    assert.equal(
      isValidNpSlotInsertion(
        badAnalysis,
        bPut,
        badParsed.tokens.slice(bPut.index + 1, bOff.index),
        bOff
      ),
      false
    );
  });
});

describe('Lemmatizer (blocklist, lexical -er, contractions, possessives, compounds, multi-lemma P/R/F1)', () => {
  it('protects blocklisted words and lexical -er nouns from destructive suffix stripping', () => {
    for (const word of ['series', 'corner', 'letter', 'better', 'morning', 'during', 'bed', 'red', 'tiger', 'winter', 'hammer', 'water', 'silver']) {
      const cands = getLemmaCandidates(word, inflections).map((c) => c.lemma);
      assert.ok(cands.includes(word), `expected exact ${word}`);
      assert.ok(!cands.includes('be'), `${word} must not stem to 'be'`);
      assert.ok(!cands.includes('r'), `${word} must not stem to 'r'`);
      if (['tiger', 'winter', 'hammer', 'water', 'silver'].includes(word)) {
        assert.ok(!cands.includes(word.slice(0, -2)), `${word} must not strip lexical -er`);
      }
    }
  });

  it('does not perform unconditional derivational -ly/-ily rule stripping', () => {
    for (const [adv, adj] of [
      ['quickly', 'quick'],
      ['hardly', 'hard'],
      ['recently', 'recent'],
      ['likely', 'like'],
      ['friendly', 'friend'],
      ['barely', 'bare'],
    ]) {
      const cands = getLemmaCandidates(adv, {}).map((c) => c.lemma);
      assert.ok(cands.includes(adv), `expected exact adverb ${adv}`);
      assert.ok(!cands.includes(adj), `rule fallback must NOT strip derivational -ly: ${adv} -> ${adj}`);
    }
  });

  it('does not unconditionally split hyphenated compounds into standalone parts', () => {
    for (const comp of ['well-known', 'mother-in-law', 'up-to-date']) {
      const lemmas = expandTokenLemmas(comp, inflections);
      assert.ok(lemmas.has(comp), `expected ${comp} preserved`);
      assert.ok(!lemmas.has('well'), `${comp} must not emit standalone "well"`);
      assert.ok(!lemmas.has('mother'), `${comp} must not emit standalone "mother"`);
      assert.ok(!lemmas.has('date'), `${comp} must not emit standalone "date"`);
    }
  });

  it('handles contractions, singular/plural possessives, fixed -es stripping, and multi-lemmas', () => {
    assert.ok(expandTokenLemmas("don't", inflections).has('do'));
    assert.ok(expandTokenLemmas("we'll", inflections).has('will'));
    assert.ok(expandTokenLemmas("John's", inflections).has('john'));
    assert.ok(expandTokenLemmas("teachers'", inflections).has('teacher'));
    assert.ok(expandTokenLemmas('watches', inflections).has('watch'));
    assert.ok(expandTokenLemmas('boxes', inflections).has('box'));

    const sawCands = getLemmaCandidates('saw', inflections).map((c) => c.lemma);
    assert.ok(sawCands.includes('saw') && sawCands.includes('see'));
    const sawAsVerb = getLemmaCandidates('saw', inflections, 'she', 'him', { upos: 'VERB', lemma: 'see' }).map((c) => c.lemma);
    assert.ok(sawAsVerb.includes('saw') && sawAsVerb.includes('see'), 'nlpHint must never drop alternative lemmas');
    const foundCands = getLemmaCandidates('found', inflections).map((c) => c.lemma);
    assert.ok(foundCands.includes('found') && foundCands.includes('find'));
    const leftCands = getLemmaCandidates('left', inflections).map((c) => c.lemma);
    assert.ok(leftCands.includes('left') && leftCands.includes('leave'));
  });

  it('measures strict full-set Precision, Recall, and F1 on curated lemmatization cases', () => {
    const cases: Array<[string, string[]]> = [
      ['took', ['took', 'take']],
      ['ran', ['ran', 'run']],
      ['children', ['children', 'child']],
      ['studies', ['studies', 'study']],
      ['stopped', ['stopped', 'stop']],
      ['happier', ['happier', 'happy']],
      ['happiest', ['happiest', 'happy']],
      ['better', ['better', 'good', 'well']],
      ['boxes', ['boxes', 'box']],
      ['watches', ['watches', 'watch']],
      ['series', ['series']],
      ['morning', ['morning']],
      ['tiger', ['tiger']],
      ['winter', ['winter']],
      ['well-known', ['well-known']],
      ["teachers'", ['teachers', 'teacher']],
      ["John's", ['john']],
      ['went', ['went', 'go']],
    ];

    let tp = 0;
    let fp = 0;
    let fn = 0;
    let exact = 0;
    const mismatches: string[] = [];

    for (const [token, expectedList] of cases) {
      const got = expandTokenLemmas(token, inflections);
      const expected = new Set(expectedList);
      let caseFp = 0;
      let caseFn = 0;
      for (const e of expected) {
        if (got.has(e)) tp++;
        else {
          fn++;
          caseFn++;
        }
      }
      for (const g of got) {
        if (!expected.has(g)) {
          fp++;
          caseFp++;
        }
      }
      if (caseFp === 0 && caseFn === 0) exact++;
      else mismatches.push(`${token}: got=[${[...got].join(',')}] exp=[${expectedList.join(',')}]`);
    }

    const p = tp + fp === 0 ? 1 : tp / (tp + fp);
    const r = tp + fn === 0 ? 1 : tp / (tp + fn);
    const f1 = p + r === 0 ? 0 : (2 * p * r) / (p + r);
    console.log(
      `[Lemmatizer Full-Set] Cases=${cases.length} TP=${tp} FP=${fp} FN=${fn} P=${p.toFixed(3)} R=${r.toFixed(3)} F1=${f1.toFixed(3)} Exact=${exact}/${cases.length}${mismatches.length ? `\n  Mismatches: ${mismatches.join(' | ')}` : ''}`
    );
    assert.ok(r >= 0.9, `expected lemmatizer recall >= 0.9, got ${r.toFixed(3)}`);
    assert.ok(p >= 0.8, `expected lemmatizer precision >= 0.8, got ${p.toFixed(3)}`);

    // 5-stage breakdown distinguishing internal candidates vs dict-matched vs auto-registered entries
    const shardCache = new Map<string, Record<string, unknown[]>>();
    const hasEntry = (hw: string): boolean => {
      const norm = normalizeHeadwordKey(hw);
      const k = /^[a-z]/.test(norm) ? norm[0] : '_';
      if (!shardCache.has(k)) shardCache.set(k, loadShardSync(k));
      return norm in shardCache.get(k)!;
    };
    const stageLines: string[] = [];
    for (const token of ['ran', 'went', "John's"]) {
      const rawCands = [...expandTokenLemmas(token, inflections)];
      const dictDirect = rawCands.filter((c) => hasEntry(c));
      const varLex = resolveVariantTargets(token.toLowerCase(), variants, { includeReferenceRelations: false })
        .map((v) => v.target)
        .filter((t) => hasEntry(t));
      const contextAutoReg = Array.from(new Set([...dictDirect, ...varLex]));
      const manualRefOnly = resolveVariantTargets(token.toLowerCase(), variants, { includeReferenceRelations: true })
        .filter((v) => v.isReferenceOnly && hasEntry(v.target))
        .map((v) => `${v.target}(${v.relation})`);
      stageLines.push(
        `${token}: raw=[${rawCands.join(',')}] dictDirect=[${dictDirect.join(',')}] lexVar=[${varLex.join(',')}] autoReg=[${contextAutoReg.join(',')}] manualRefOnly=[${manualRefOnly.join(',')}]`
      );
      if (token === "John's") {
        assert.ok(!contextAutoReg.includes('cambridge'), "John's must never auto-register cambridge");
        assert.ok(!contextAutoReg.includes('oxford'), "John's must never auto-register oxford");
      }
      if (token === 'ran') {
        assert.ok(!contextAutoReg.includes('rin'), 'absent form rin must never appear in actual lookup/auto-reg');
      }
    }
    console.log(`[Lemmatizer 5-Stage]\n  ${stageLines.join('\n  ')}`);
  });
});

interface IdiomBenchCase {
  sentence: string;
  pressWord: string;
  expectedSet: string[];
  mustNotEmit?: string[];
  absentInDict?: string[];
}

function runIdiomBench(label: string, cases: IdiomBenchCase[]) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let exactSetMatches = 0;
  let absentTargets = 0;
  let totalTargets = 0;
  const details: string[] = [];

  for (const bc of cases) {
    const offset = bc.sentence.indexOf(bc.pressWord);
    assert.ok(offset >= 0, `word "${bc.pressWord}" not in "${bc.sentence}"`);
    const { sentence, tokens, token } = findTokenAtOffset(bc.sentence, offset);
    assert.ok(token);

    const analysis = analyzeSentence(sentence.text, sentence.start);
    const matches = detectIdiomsForToken(
      sentence.text,
      tokens,
      token.index,
      idioms,
      inflections,
      sentence.start,
      `bench:${label}`,
      analysis
    );
    const foundSet = new Set(matches.map((m) => m.normalizedHeadword));
    const expectedSet = new Set(bc.expectedSet);

    totalTargets += expectedSet.size + (bc.absentInDict?.length ?? 0);
    absentTargets += bc.absentInDict?.length ?? 0;

    const caseFps: string[] = [];
    const caseFns: string[] = [];

    for (const exp of expectedSet) {
      if (foundSet.has(exp)) tp++;
      else {
        fn++;
        caseFns.push(exp);
      }
    }
    for (const f of foundSet) {
      if (!expectedSet.has(f)) {
        fp++;
        caseFps.push(f);
      }
    }
    for (const forbidden of bc.mustNotEmit ?? []) {
      assert.ok(!foundSet.has(forbidden), `[${label}] forbidden false positive "${forbidden}" in "${bc.sentence}"`);
    }

    if (caseFps.length === 0 && caseFns.length === 0) {
      exactSetMatches++;
    } else {
      details.push(
        `  "${bc.sentence}" [${bc.pressWord}]: found=[${[...foundSet].join(', ')}] exp=[${[...expectedSet].join(', ')}] FP=[${caseFps.join(', ')}] FN=[${caseFns.join(', ')}]`
      );
    }
  }

  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const exactRate = exactSetMatches / cases.length;
  const absentRate = totalTargets === 0 ? 0 : absentTargets / totalTargets;

  console.log(
    `[Idiom Bench:${label}] N=${cases.length} TP=${tp} FP=${fp} FN=${fn} P=${precision.toFixed(3)} R=${recall.toFixed(3)} F1=${f1.toFixed(3)} ExactSet(F===E)=${exactSetMatches}/${cases.length} (${(exactRate * 100).toFixed(1)}%) AbsentInDict=${absentTargets}/${totalTargets} (${(absentRate * 100).toFixed(1)}%)`
  );
  if (details.length > 0) {
    console.log(details.join('\n'));
  }
  return { tp, fp, fn, precision, recall, f1, exactSetMatches, total: cases.length };
}

describe('Real TS-engine idiom detection benchmark (strict TP=|F∩E|, FP=|F−E|, FN=|E−F|, F===E)', () => {
  const devCases: IdiomBenchCase[] = [
    {
      sentence: 'He took the situation into account before deciding.',
      pressWord: 'took',
      expectedSet: ['take into account'],
    },
    {
      sentence: 'She put it off until Monday.',
      pressWord: 'put',
      expectedSet: ['put off'],
    },
    {
      sentence: 'They put the meeting off again.',
      pressWord: 'off',
      expectedSet: ['put off'],
    },
    {
      sentence: 'The issue was taken into account carefully.',
      pressWord: 'taken',
      expectedSet: ['take into account'],
    },
    {
      sentence: 'We looked forward to the conference.',
      pressWord: 'looked',
      expectedSet: ['look forward', 'look forward to'],
    },
    {
      sentence: 'She made efforts to finish early.',
      pressWord: 'efforts',
      expectedSet: ['make an effort'],
    },
    {
      sentence: 'She took part in the discussion.',
      pressWord: 'took',
      expectedSet: ['take part', 'take part in'],
      mustNotEmit: ['take in'],
    },
    {
      sentence: 'He came up with a clever plan.',
      pressWord: 'came',
      expectedSet: ['come up', 'come up with'],
    },
    {
      sentence: 'In terms of cost, it is better.',
      pressWord: 'terms',
      expectedSet: ['in terms of'],
    },
    // Negative controls
    {
      sentence: 'She took a break; into account went nothing.',
      pressWord: 'took',
      expectedSet: [],
      mustNotEmit: ['take into account'],
    },
    {
      sentence: 'He put the book because it was heavy off the table.',
      pressWord: 'put',
      expectedSet: [],
      mustNotEmit: ['put off'],
    },
    {
      sentence: 'They looked at the painting and went forward to the hall.',
      pressWord: 'looked',
      expectedSet: ['look at'],
      mustNotEmit: ['look forward to'],
    },
    {
      sentence: 'We saw her take a photo, then later account for the delay.',
      pressWord: 'take',
      expectedSet: [],
      mustNotEmit: ['take into account'],
    },
  ];

  // Independent held-out evaluation set (distinct sentences covering long insertion,
  // passive, preposition press, co-occurring idioms, Unicode dash/NFD, tricky negatives)
  const heldOutCases: IdiomBenchCase[] = [
    {
      sentence: 'We put the very important quarterly board meeting off until Friday.',
      pressWord: 'off',
      expectedSet: ['put off'],
    },
    {
      sentence: 'He gave up smoking last year.',
      pressWord: 'gave',
      expectedSet: ['give up'],
    },
    {
      sentence: 'She turned the job offer down politely.',
      pressWord: 'down',
      expectedSet: ['turn down'],
    },
    {
      sentence: 'They called the outdoor ceremony off because of rain.',
      pressWord: 'called',
      expectedSet: ['call off'],
    },
    {
      sentence: 'In spite of the heavy snow, the train arrived on time.',
      pressWord: 'spite',
      expectedSet: ['in spite of'],
    },
    {
      sentence: 'He succeeded by means of careful planning.',
      pressWord: 'means',
      expectedSet: ['by means of'],
    },
    {
      sentence: 'She speaks French as well as Japanese.',
      pressWord: 'well',
      expectedSet: ['as well', 'as well as'],
    },
    {
      sentence: 'I cannot put up with this noise any longer.',
      pressWord: 'put',
      expectedSet: ['put up', 'put up with'],
    },
    {
      sentence: 'They came up with a way to break the ice quickly.',
      pressWord: 'came',
      expectedSet: ['come up', 'come up with'],
    },
    {
      sentence: 'They came up with a way to break the ice quickly.',
      pressWord: 'ice',
      expectedSet: ['break the ice'],
    },
    {
      sentence: 'The new policy was put off after the debate.',
      pressWord: 'put',
      expectedSet: ['put off'],
    },
    {
      sentence: 'She looked after her younger brother—and gave up her weekend.',
      pressWord: 'looked',
      expectedSet: ['look after'],
    },
    {
      sentence: 'She looked after her younger brother—and gave up her weekend.',
      pressWord: 'gave',
      expectedSet: ['give up'],
    },
    {
      sentence: 'Please carry out the inspection before noon.',
      pressWord: 'carry',
      expectedSet: ['carry out'],
    },
    {
      sentence: 'He found out the truth too late.',
      pressWord: 'found',
      expectedSet: ['find out'],
    },
    // Held-out negative controls
    {
      sentence: 'She gave the book to him, and later walked up the stairs.',
      pressWord: 'gave',
      expectedSet: [],
      mustNotEmit: ['give up'],
    },
    {
      sentence: 'He turned around the corner; the sun went down behind the hill.',
      pressWord: 'turned',
      expectedSet: ['turn around'],
      mustNotEmit: ['turn down'],
    },
    {
      sentence: 'She carried a large box outside.',
      pressWord: 'carried',
      expectedSet: [],
      mustNotEmit: ['carry out'],
    },
    {
      sentence: 'We looked at the sky after the storm passed.',
      pressWord: 'looked',
      expectedSet: ['look at'],
      mustNotEmit: ['look after'],
    },
    {
      sentence: 'He sat on speaking terms? No, the expression is absent in dict.',
      pressWord: 'speaking',
      expectedSet: [],
      absentInDict: ['on speaking terms'],
    },
  ];

  const validationCases: IdiomBenchCase[] = [
    {
      sentence: 'She picked up the phone before it stopped ringing.',
      pressWord: 'picked',
      expectedSet: ['pick up'],
    },
    {
      sentence: 'He set up a small workshop in the garage.',
      pressWord: 'set',
      expectedSet: ['set up'],
    },
    {
      sentence: 'Please look up the word in your dictionary.',
      pressWord: 'up',
      expectedSet: ['look up'],
    },
    {
      sentence: 'We finally got over the shock of the announcement.',
      pressWord: 'got',
      expectedSet: ['get over'],
    },
    {
      sentence: 'The plane took off despite the strong crosswind.',
      pressWord: 'took',
      expectedSet: ['take off'],
    },
    {
      sentence: 'They brought up an interesting objection during the review.',
      pressWord: 'brought',
      expectedSet: ['bring up'],
    },
    {
      sentence: 'He keeps up with the latest research papers.',
      pressWord: 'keeps',
      expectedSet: ['keep up', 'keep up with'],
    },
    {
      sentence: 'As a matter of fact, the experiment succeeded.',
      pressWord: 'matter',
      expectedSet: ['as a matter of fact'],
    },
    {
      sentence: 'On the other hand, the cost rose slightly.',
      pressWord: 'other',
      expectedSet: ['on the other hand'],
    },
    {
      sentence: 'At the same time, they expanded the storage pool.',
      pressWord: 'same',
      expectedSet: ['at the same time'],
    },
    // Duplicate occurrence in the same sentence: pressing the SECOND occurrence must still match!
    {
      sentence: 'She put the old notes away and then put the new draft off until noon.',
      pressWord: 'off',
      expectedSet: ['put off'],
    },
    // Negative controls
    {
      sentence: 'He looked through the window, then stepped up the ladder.',
      pressWord: 'looked',
      expectedSet: ['look through'],
      mustNotEmit: ['look up'],
    },
    {
      sentence: 'The box was set carefully, and the balloon drifted up.',
      pressWord: 'set',
      expectedSet: [],
      mustNotEmit: ['set up'],
    },
  ];

  // Final held-out evaluation set (distinct natural sentences covering separable NP, passive,
  // duplicate idiom occurrences, co-occurring idioms, and tricky negatives)
  const finalEvalCases: IdiomBenchCase[] = [
    ...heldOutCases,
    {
      sentence: 'Once in a blue moon, the entire committee agrees immediately.',
      pressWord: 'blue',
      expectedSet: ['once in a blue moon'],
    },
    {
      sentence: 'It rained cats and dogs throughout the entire afternoon.',
      pressWord: 'cats',
      expectedSet: ['rain cats and dogs'],
    },
    {
      sentence: 'Although the project seemed simple at first, the engineers had to call it a day after midnight.',
      pressWord: 'day',
      expectedSet: ['call it a day'],
    },
    {
      sentence: 'Wait a minute—let us hold on until the backup finishes.',
      pressWord: 'hold',
      expectedSet: ['hold on'],
    },
    {
      // Pressing inserted noun "music" inside separable "turned the music down" must NOT emit "turn down"
      sentence: 'She turned the offer down, while her brother turned the music down too.',
      pressWord: 'music',
      expectedSet: [],
      mustNotEmit: ['turn down'],
    },
    {
      sentence: 'She turned the offer down, while her brother turned the music down too.',
      pressWord: 'down',
      expectedSet: ['turn down'],
    },
  ];

  it('measures strict Dev-set Precision, Recall, F1, and ExactSet (F === E)', () => {
    const res = runIdiomBench('dev', devCases);
    assert.ok(res.recall >= 0.9, `dev recall too low: ${res.recall.toFixed(3)}`);
    assert.ok(res.tp >= 10, `expected at least 10 true positives on dev set, got ${res.tp}`);
  });

  it('measures strict Validation-set Precision, Recall, F1, and ExactSet (F === E)', () => {
    const res = runIdiomBench('validation', validationCases);
    assert.ok(res.recall >= 0.8, `validation recall too low: ${res.recall.toFixed(3)}`);
  });

  it('measures strict Final-Eval set Precision, Recall, F1, and ExactSet (F === E)', () => {
    const res = runIdiomBench('final-eval', finalEvalCases);
    assert.ok(res.recall >= 0.85, `final-eval recall too low: ${res.recall.toFixed(3)}`);
    assert.ok(res.tp >= 18, `expected at least 18 true positives on final-eval set, got ${res.tp}`);
  });

  it('matches duplicate occurrences when pressing the second occurrence in the same sentence', () => {
    const sent = 'First he took a break, then he took the final report into account.';
    const secondTookOffset = sent.lastIndexOf('took');
    const parsed = findTokenAtOffset(sent, secondTookOffset);
    const analysis = analyzeSentence(parsed.sentence.text, parsed.sentence.start);
    const hits = detectIdiomsForToken(
      parsed.sentence.text,
      parsed.tokens,
      parsed.token!.index,
      idioms,
      inflections,
      parsed.sentence.start,
      'dup-test',
      analysis
    );
    assert.ok(hits.some((h) => h.normalizedHeadword === 'take into account'));
  });

  it('enforces strict role==="f" matching so fixed words do not accept inflected variants', () => {
    const fixedIdx: IdiomsJson = {
      schemaVersion: 2,
      p: {
        '1': ['by the way', ['by', 'the', 'way'], 'fff', 3, -1, 0, 'f', 'e'],
      },
      i: { way: [1], ways: [1] },
    };
    // "way" has role 'f' (strictly fixed): inflected "ways" must NOT match
    const sentBad = 'She went by the ways near the river.';
    const parsedBad = findTokenAtOffset(sentBad, sentBad.indexOf('ways'));
    const hitsBad = detectIdiomsForToken(
      parsedBad.sentence.text,
      parsedBad.tokens,
      parsedBad.token!.index,
      fixedIdx,
      inflections,
      parsedBad.sentence.start,
      'fixed-role-test'
    );
    assert.ok(!hitsBad.some((h) => h.normalizedHeadword === 'by the way'));

    // Exact surface form "way" MUST still match
    const sentOk = 'By the way, she arrived early.';
    const parsedOk = findTokenAtOffset(sentOk, sentOk.indexOf('way'));
    const hitsOk = detectIdiomsForToken(
      parsedOk.sentence.text,
      parsedOk.tokens,
      parsedOk.token!.index,
      fixedIdx,
      inflections,
      parsedOk.sentence.start,
      'fixed-role-test-ok'
    );
    assert.ok(hitsOk.some((h) => h.normalizedHeadword === 'by the way'));
  });

  it('isolates idiom sentence cache across distinct IdiomsJson objects with identical schemaVersion', () => {
    const idxA = buildExternalIdiomIndex(['deal with'], inflections);
    const idxB = buildExternalIdiomIndex(['take off'], inflections);
    const sentenceText = 'She had to deal with the delay before take off.';
    const { sentence, tokens, token } = findTokenAtOffset(sentenceText, sentenceText.indexOf('deal'));
    const hitsA = detectIdiomsForToken(sentence.text, tokens, token!.index, idxA, inflections, sentence.start);
    const hitsB = detectIdiomsForToken(sentence.text, tokens, token!.index, idxB, inflections, sentence.start);
    assert.ok(hitsA.some((h) => h.normalizedHeadword === 'deal with'));
    assert.ok(!hitsB.some((h) => h.normalizedHeadword === 'deal with'));
  });

  it('evaluates real natural-English MWEs from STREUSLE with exact token offsets, categories, and FP/FN metrics', () => {
    const streuslePath = resolve(process.cwd(), 'tests/eval/streusle.ud_test.json');
    assert.ok(existsSync(streuslePath), 'required STREUSLE test corpus missing (must not skip silently)');
    const raw = JSON.parse(readFileSync(streuslePath, 'utf8')) as Array<{
      text: string;
      swes?: Record<string, unknown>;
      smwes?: Record<string, { lexlemma?: string; toknums?: number[]; lexcat?: string }>;
      toks: Array<{ '#': number; word: string; lemma?: string }>;
    }>;

    const shardCache = new Map<string, Record<string, unknown[]>>();
    const getEntryTuple = (hw: string): unknown[] | undefined => {
      const norm = normalizeHeadwordKey(hw);
      const k = /^[a-z]/.test(norm) ? norm[0] : '_';
      if (!shardCache.has(k)) shardCache.set(k, loadShardSync(k));
      return shardCache.get(k)![norm];
    };

    const resolveHeadwordSearchable = (hw: string): { found: boolean; canonical: string; kindCode?: string } => {
      const norm = normalizeHeadwordKey(hw);
      const direct = getEntryTuple(norm);
      if (direct) return { found: true, canonical: norm, kindCode: direct[5] as string | undefined };
      const infTargets = inflections[norm] ?? [];
      for (const it of infTargets) {
        const t = getEntryTuple(it);
        if (t) return { found: true, canonical: normalizeHeadwordKey(it), kindCode: t[5] as string | undefined };
      }
      const varTargets = resolveVariantTargets(norm, variants, { includeReferenceRelations: false });
      for (const vt of varTargets) {
        const t = getEntryTuple(vt.target);
        if (t) return { found: true, canonical: vt.target, kindCode: t[5] as string | undefined };
      }
      return { found: false, canonical: norm };
    };

    const classifyMwe = (lexcat: string | undefined, kindCode: string | undefined): string => {
      const lc = (lexcat || '').toUpperCase();
      if (lc === 'V.VPC.FULL' || lc === 'V.VPC.SEMI' || kindCode === 'p') return 'phrasal_verb';
      if (lc === 'V.VID' || lc === 'V.IAV' || lc === 'N' && kindCode === 'i' || kindCode === 'i') return 'idiom';
      if (lc === 'P' || lc === 'CONJ' || lc === 'ADV' || lc === 'DISC' || kindCode === 'e') return 'fixed_expression';
      if (lc === 'N' && kindCode === 'r') return 'proper_noun';
      if (lc === 'N' || lc === 'ADJ' || kindCode === 'c') return 'compound';
      return 'other_mwe';
    };

    // Map each STREUSLE token id to exact UTF-16 offset in `sent.text` sequentially (NEVER naive indexOf(word))
    const computeExactTokenOffsets = (sentText: string, toks: Array<{ '#': number; word: string }>) => {
      const map = new Map<number, { start: number; end: number }>();
      let cursor = 0;
      const lowerText = sentText.toLowerCase();
      for (const tok of toks) {
        const wLower = tok.word.toLowerCase();
        const pos = lowerText.indexOf(wLower, cursor);
        if (pos >= 0) {
          map.set(tok['#'], { start: pos, end: pos + tok.word.length });
          cursor = pos + tok.word.length;
        }
      }
      return map;
    };

    const cats: Record<string, { total: number; absent: number; inDict: number; tp: number; fp: number; fn: number; exact: number }> = {};
    const ensureCat = (c: string) => (cats[c] ??= { total: 0, absent: 0, inDict: 0, tp: 0, fp: 0, fn: 0, exact: 0 });

    let mweTotal = 0;
    let absentInDict = 0;
    let inDict = 0;
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let exactSet = 0;
    let constituentChecks = 0;
    let constituentHits = 0;

    for (const sent of raw) {
      if (!sent.smwes || !sent.text) continue;
      const tokOffsets = computeExactTokenOffsets(sent.text, sent.toks);

      // Build expected annotated MWE map per token number for honest FP calculation
      const expectedByTokNum = new Map<number, Set<string>>();
      const searchableMwes: Array<{ normLemma: string; canonical: string; toknums: number[]; category: string }> = [];

      for (const mwe of Object.values(sent.smwes)) {
        if (!mwe.lexlemma || !mwe.toknums || mwe.toknums.length < 2) continue;
        const normLemma = normalizeHeadwordKey(mwe.lexlemma);
        if (!normLemma.includes(' ')) continue;

        const searchInfo = resolveHeadwordSearchable(normLemma);
        const category = classifyMwe(mwe.lexcat, searchInfo.kindCode);
        const cs = ensureCat(category);
        mweTotal++;
        cs.total++;

        if (!searchInfo.found) {
          absentInDict++;
          cs.absent++;
          continue;
        }

        inDict++;
        cs.inDict++;
        searchableMwes.push({ normLemma, canonical: searchInfo.canonical, toknums: mwe.toknums, category });
        for (const tn of mwe.toknums) {
          const set = expectedByTokNum.get(tn) ?? new Set<string>();
          set.add(searchInfo.canonical);
          expectedByTokNum.set(tn, set);
        }
      }

      for (const sm of searchableMwes) {
        const cs = ensureCat(sm.category);
        let anyDetected = false;
        let firstFoundSet = new Set<string>();
        let firstExpectedSet = new Set<string>([sm.canonical]);

        for (let i = 0; i < sm.toknums.length; i++) {
          const tn = sm.toknums[i];
          const off = tokOffsets.get(tn);
          if (!off) continue;
          const parsed = findTokenAtOffset(sent.text, off.start);
          if (!parsed.token) continue;

          const analysis = analyzeSentence(parsed.sentence.text, parsed.sentence.start);
          const hits = detectIdiomsForToken(
            parsed.sentence.text,
            parsed.tokens,
            parsed.token.index,
            idioms,
            inflections,
            parsed.sentence.start,
            'streusle-eval-v5',
            analysis
          );
          const hitSet = new Set(hits.map((h) => h.normalizedHeadword));
          constituentChecks++;
          const matchedThis = hitSet.has(sm.canonical) || hitSet.has(sm.normLemma);
          if (matchedThis) constituentHits++;
          if (i === 0) {
            firstFoundSet = hitSet;
            firstExpectedSet = expectedByTokNum.get(tn) ?? new Set([sm.canonical]);
          }
          if (matchedThis) anyDetected = true;
        }

        if (anyDetected) {
          tp++;
          cs.tp++;
        } else {
          fn++;
          cs.fn++;
        }
        let extra = 0;
        for (const h of firstFoundSet) {
          if (!firstExpectedSet.has(h) && h !== sm.normLemma) extra++;
        }
        fp += extra;
        cs.fp += extra;
        if (anyDetected && extra === 0) {
          exactSet++;
          cs.exact++;
        }
      }
    }

    const p = tp + fp === 0 ? 1 : tp / (tp + fp);
    const r = inDict === 0 ? 1 : tp / inDict;
    const f1 = p + r === 0 ? 0 : (2 * p * r) / (p + r);
    console.log(
      `[STREUSLE MWE Eval] Total=${mweTotal} AbsentInDict=${absentInDict} (${((absentInDict / Math.max(1, mweTotal)) * 100).toFixed(1)}%) InDict=${inDict} TP=${tp} FP_unannotated=${fp} FN=${fn} P=${p.toFixed(3)} R=${r.toFixed(3)} F1=${f1.toFixed(3)} ExactSet=${exactSet}/${inDict} ConstituentRecall=${constituentHits}/${constituentChecks} (${((constituentHits / Math.max(1, constituentChecks)) * 100).toFixed(1)}%)`
    );
    const catSummary = Object.entries(cats)
      .sort((a, b) => b[1].total - a[1].total)
      .map(([c, s]) => `${c}: total=${s.total} inDict=${s.inDict} (${((s.inDict / Math.max(1, s.total)) * 100).toFixed(1)}%) TP=${s.tp} FN=${s.fn} FP=${s.fp} R=${((s.tp / Math.max(1, s.inDict)) * 100).toFixed(1)}%`)
      .join('\n  ');
    console.log(`[STREUSLE By Category]\n  ${catSummary}`);
    assert.ok(mweTotal >= 100, `expected >= 100 STREUSLE MWEs, got ${mweTotal}`);
  });

  it('builds and queries an external dictionary inverted idiom index conservatively', () => {
    // Explicit placeholder "sb"/"sth" marks separability; plain "put off" stays conservative (non-separable)
    const extIdx = buildExternalIdiomIndex(['deal with', 'put sth off', 'turn down'], inflections);
    const text = 'She dealt with the problem and put it off.';
    const { sentence, tokens, token } = findTokenAtOffset(text, text.indexOf('dealt'));
    const hits = detectIdiomsForToken(sentence.text, tokens, token!.index, extIdx, inflections, sentence.start);
    assert.ok(hits.some((h) => h.normalizedHeadword === 'deal with'));

    const putHit = findTokenAtOffset(text, text.indexOf('put'));
    const hits2 = detectIdiomsForToken(
      putHit.sentence.text,
      putHit.tokens,
      putHit.token!.index,
      extIdx,
      inflections,
      putHit.sentence.start
    );
    assert.ok(hits2.some((h) => h.normalizedHeadword === 'put sth off'));

    // Without placeholder evidence, "turn down" must NOT spuriously bridge across inserted objects
    const negText = 'He turned the music down.';
    const negHit = findTokenAtOffset(negText, negText.indexOf('turned'));
    const negHits = detectIdiomsForToken(
      negHit.sentence.text,
      negHit.tokens,
      negHit.token!.index,
      extIdx,
      inflections,
      negHit.sentence.start
    );
    assert.ok(!negHits.some((h) => h.normalizedHeadword === 'turn down'));
  });
});

describe('Lookup latency benchmark (cold disk shard parse + warm in-memory lookup)', () => {
  it('reports mean, median, p95, and p99 latency across representative queries', () => {
    const queries = [
      'take', 'took', 'account', 'make', 'effort', 'efforts', 'put', 'off', 'look', 'forward',
      'come', 'part', 'terms', 'spite', 'means', 'well', 'carry', 'found', 'give', 'turn',
      'ubiquitous', 'ephemeral', 'pragmatic', 'ambiguous', 'mitigate', 'paradigm', 'series',
      'morning', 'tiger', 'winter', 'studies', 'stopped', 'happier', 'children', 'boxes',
      'watches', 'saw', 'left', 'went', 'well-known',
    ];

    const stats = (samples: number[]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
      const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
      return { mean, median: pct(0.5), p95: pct(0.95), p99: pct(0.99) };
    };

    // Cold: read & parse shard on demand each time
    const coldMs: number[] = [];
    for (const q of queries) {
      const t0 = performance.now();
      const lemmas = expandTokenLemmas(q, inflections);
      const shardKeys = new Set<string>();
      for (const l of lemmas) shardKeys.add(/^[a-z]/.test(l) ? l[0] : '_');
      let found = 0;
      for (const sk of shardKeys) {
        const shard = loadShardSync(sk);
        for (const l of lemmas) {
          if (l in shard) found++;
        }
      }
      coldMs.push(performance.now() - t0);
      assert.ok(found >= 1, `expected at least 1 hit for "${q}"`);
    }

    // Warm: shards cached in memory
    const warmShards = new Map<string, Record<string, unknown[]>>();
    for (const k of Object.keys(meta.shards)) {
      warmShards.set(k, loadShardSync(k));
    }
    const warmMs: number[] = [];
    for (let round = 0; round < 5; round++) {
      for (const q of queries) {
        const t0 = performance.now();
        const lemmas = expandTokenLemmas(q, inflections);
        let found = 0;
        for (const l of lemmas) {
          const sk = /^[a-z]/.test(l) ? l[0] : '_';
          if (l in warmShards.get(sk)!) found++;
        }
        warmMs.push(performance.now() - t0);
        assert.ok(found >= 1);
      }
    }

    const c = stats(coldMs);
    const w = stats(warmMs);

    // Measure NLP + idiom detection timing and Node.js memory footprint
    const benchSents = [
      'He took the situation into account before deciding.',
      'We put the very important quarterly board meeting off until Friday.',
      'They came up with a way to break the ice quickly.',
      'In spite of the heavy snow, the train arrived on time.',
      'She looked after her younger brother—and gave up her weekend.',
    ];
    const nlpMs: number[] = [];
    const idiomMs: number[] = [];
    for (let r = 0; r < 6; r++) {
      for (const s of benchSents) {
        const parsed = findTokenAtOffset(s, Math.floor(s.length / 2));
        const tn0 = performance.now();
        const analysis = analyzeSentence(parsed.sentence.text, parsed.sentence.start);
        nlpMs.push(performance.now() - tn0);
        if (parsed.token) {
          const ti0 = performance.now();
          detectIdiomsForToken(
            parsed.sentence.text,
            parsed.tokens,
            parsed.token.index,
            idioms,
            inflections,
            parsed.sentence.start,
            `perf:${r}`,
            analysis
          );
          idiomMs.push(performance.now() - ti0);
        }
      }
    }
    const ns = stats(nlpMs);
    const ids = stats(idiomMs);
    const mem = process.memoryUsage();

    console.log(
      `[Lookup Latency] Cold(n=${coldMs.length}): mean=${c.mean.toFixed(2)}ms med=${c.median.toFixed(2)}ms p95=${c.p95.toFixed(2)}ms p99=${c.p99.toFixed(2)}ms | Warm(n=${warmMs.length}): mean=${w.mean.toFixed(3)}ms med=${w.median.toFixed(3)}ms p95=${w.p95.toFixed(3)}ms p99=${w.p99.toFixed(3)}ms`
    );
    console.log(
      `[NLP/Idiom Latency] NLP(n=${nlpMs.length}): mean=${ns.mean.toFixed(3)}ms p95=${ns.p95.toFixed(3)}ms | Idiom(n=${idiomMs.length}): mean=${ids.mean.toFixed(3)}ms p95=${ids.p95.toFixed(3)}ms | Mem(MB): rss=${(mem.rss / 1048576).toFixed(1)} heapUsed=${(mem.heapUsed / 1048576).toFixed(1)} heapTotal=${(mem.heapTotal / 1048576).toFixed(1)}`
    );
    assert.ok(w.p95 < 10, `warm p95 lookup latency should stay under 10ms, got ${w.p95.toFixed(3)}ms`);
  });
});

