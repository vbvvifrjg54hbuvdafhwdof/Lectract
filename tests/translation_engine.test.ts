import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildAnkiTxt } from '../src/engine/ankiExporter';
import {
  analyzeTranslationAlignment,
  normalizeRangeQueryForTranslation,
  sanitizeSingleLineTranslation,
  shouldSkipAutoTranslation,
  splitEnglishLinesForTranslation,
  splitLineIntoTranslationChunks,
} from '../src/engine/translation';
import {
  DEFAULT_TRANSLATION_MODEL_ID,
  TRANSLATION_MODELS,
  getTranslationModelOption,
  resolveSafeTranslationModelId,
} from '../src/engine/translationModels';
import type { RegisteredEntry } from '../src/types/models';

describe('Translation model catalog', () => {
  it('defaults to lightweight iPadOS-safe Opus-MT EN->JA model with optional high-accuracy NLLB', () => {
    assert.equal(DEFAULT_TRANSLATION_MODEL_ID, 'Xenova/opus-mt-en-jap');
    assert.ok(TRANSLATION_MODELS.length >= 2);
    const def = getTranslationModelOption(undefined);
    assert.equal(def.id, 'Xenova/opus-mt-en-jap');
    assert.equal(def.dtype, 'q8');

    const nllb = getTranslationModelOption('Xenova/nllb-200-distilled-600M');
    assert.equal(nllb.srcLang, 'eng_Latn');
    assert.equal(nllb.tgtLang, 'jpn_Jpan');

    assert.equal(resolveSafeTranslationModelId('unknown/model'), DEFAULT_TRANSLATION_MODEL_ID);
  });
});

describe('Logical line preservation and sentence chunking', () => {
  it('preserves exact hard newline breaks and blank lines for 1:1 alignment', () => {
    const en = 'First paragraph.\n\nSecond paragraph.\n';
    const lines = splitEnglishLinesForTranslation(en);
    assert.deepEqual(lines, ['First paragraph.', '', 'Second paragraph.']);

    const generated = ['最初の段落。', '', '2番目の段落。'].join('\n');
    const report = analyzeTranslationAlignment(en, generated);
    assert.equal(report.hasMismatch, false);
    assert.equal(report.enLineCount, 3);
    assert.equal(report.jaLineCount, 3);
    assert.equal(report.pairs[1].jaLine, '');
  });

  it('splits long exam-style lines at sentence boundaries without breaking abbreviations', () => {
    const longLine =
      'Dr. Smith argues that rapid technological progress changes society. ' +
      'However, many researchers note that institutional adaptation lags behind. ' +
      'In the U.S. economy, for example, workers often need years to acquire new skills that match emerging industries.';
    const chunks = splitLineIntoTranslationChunks(longLine, 120);
    assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);
    assert.ok(chunks[0].startsWith('Dr. Smith'), 'must not split on "Dr."');
    const rejoined = chunks.join(' ');
    assert.equal(rejoined, longLine);
  });

  it('keeps very short lines as a single chunk and splits oversized clauses safely', () => {
    assert.deepEqual(splitLineIntoTranslationChunks('  ', 100), []);
    assert.deepEqual(splitLineIntoTranslationChunks('Hello world.', 100), ['Hello world.']);

    const singleGiantSentence =
      'Although the rapid development of digital technology has transformed communication across borders, ' +
      'many educators remain deeply concerned about its long-term effects on reading comprehension; ' +
      'consequently, schools are experimenting with balanced curricula.';
    const chunks = splitLineIntoTranslationChunks(singleGiantSentence, 120);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
      assert.ok(c.length <= 125, `chunk exceeded target bound: ${c.length}`);
    }
  });

  it('sanitizes line outputs and normalizes dragged multi-line range queries', () => {
    assert.equal(sanitizeSingleLineTranslation('これは\nテスト\r\nです。'), 'これは テスト です。');
    assert.equal(
      normalizeRangeQueryForTranslation('the rapid\n  development of   technology'),
      'the rapid development of technology'
    );
  });
});

describe('Skip-if-up-to-date regeneration policy', () => {
  it('skips unchanged auto translations, respects manual edits, and regenerates when forced or content/model changes', () => {
    const base = {
      contentHash: 'hash-v1',
      translationText: '翻訳済み',
      translationSource: 'auto' as const,
      translationContentHash: 'hash-v1',
      translationModelId: 'Xenova/opus-mt-en-jap',
    };

    assert.equal(shouldSkipAutoTranslation(base, 'Xenova/opus-mt-en-jap', false), true);
    assert.equal(shouldSkipAutoTranslation(base, 'Xenova/opus-mt-en-jap', true), false);
    assert.equal(
      shouldSkipAutoTranslation(base, 'Xenova/nllb-200-distilled-600M', false),
      false
    );
    assert.equal(
      shouldSkipAutoTranslation({ ...base, contentHash: 'hash-v2' }, 'Xenova/opus-mt-en-jap', false),
      false
    );
    assert.equal(
      shouldSkipAutoTranslation(
        { ...base, translationSource: 'manual', contentHash: 'hash-v2' },
        'Xenova/nllb-200-distilled-600M',
        false
      ),
      true
    );
    assert.equal(
      shouldSkipAutoTranslation({ ...base, translationText: '' }, 'Xenova/opus-mt-en-jap', false),
      false
    );
  });
});

describe('Anki TXT export isolation from auto-translations', () => {
  it('exports strictly registered dictionary entries with no auto-translation contamination', () => {
    const entries: RegisteredEntry[] = [
      {
        id: 'r1',
        documentId: 'd1',
        headword: 'take into account',
        normalizedHeadword: 'take into account',
        ipa: '',
        primaryPos: 'idiom',
        isIdiom: true,
        senses: [
          {
            sourceId: 'ejdict',
            sourceOrder: 0,
            senseOrder: 0,
            pos: 'idiom',
            senseText: 'を考慮に入れる',
          },
        ],
        dictId: 'bundled',
        dictName: '内蔵辞書',
        registeredAt: 1,
        registeredOrder: 1,
      },
    ];
    const res = buildAnkiTxt(entries);
    assert.equal(res.cardCount, 1);
    assert.ok(res.content.includes('take into account\t'));
    assert.ok(!res.content.includes('自動翻訳'));
    assert.ok(!res.content.includes('Opus-MT'));
  });
});
