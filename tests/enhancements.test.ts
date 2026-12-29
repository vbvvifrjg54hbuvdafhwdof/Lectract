import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  DARK_MODE_DEFAULT_COLORS,
  DEFAULT_DISPLAY_SETTINGS,
  DISPLAY_SETTING_KEYS,
  DISPLAY_SETTING_LABELS,
  flattenResolved,
  resolveDisplaySettings,
} from '../src/engine/displaySettings';
import { detectIdiomsInRange, type IdiomsJson } from '../src/engine/idiomDetector';
import type { InflectionMap } from '../src/engine/lemmatizer';
import { tokenizeWithOffsets } from '../src/engine/tokenizer';
import {
  analyzeTranslationAlignment,
  hasNonEmptyTranslation,
  normalizeTranslationLineEndings,
  splitTranslationLines,
} from '../src/engine/translation';
import type { DisplayOverrideRecord, FolderItem } from '../src/types/models';

const DICT_DIR = resolve(process.cwd(), 'public/dict');
const inflections: InflectionMap = JSON.parse(
  readFileSync(resolve(DICT_DIR, 'inflections.json'), 'utf8')
);
const idioms: IdiomsJson = JSON.parse(
  readFileSync(resolve(DICT_DIR, 'idioms.json'), 'utf8')
);

function findIdiomsForPhrase(sentence: string, phrase: string): string[] {
  const tokens = tokenizeWithOffsets(sentence, 0);
  const start = sentence.indexOf(phrase);
  assert.ok(start >= 0, `phrase "${phrase}" not found in "${sentence}"`);
  const end = start + phrase.length;

  let startIdx = -1;
  let endIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    if (startIdx === -1 && tokens[i].end > start) startIdx = i;
    if (tokens[i].start < end) endIdx = i;
  }
  assert.ok(startIdx >= 0 && endIdx >= startIdx, `could not map token bounds for "${phrase}"`);

  return detectIdiomsInRange(sentence, tokens, startIdx, endIdx, idioms, inflections, 0).map(
    (m) => m.normalizedHeadword
  );
}

describe('Range-selection idiom lookup (detectIdiomsInRange)', () => {
  it('matches canonical multi-word idioms across inflections, separable NP insertions, and passive voice', () => {
    const tookPartIn = findIdiomsForPhrase('She took part in the discussion.', 'took part in');
    assert.ok(
      tookPartIn.includes('take part in'),
      `expected "take part in", got [${tookPartIn.join(', ')}]`
    );
    assert.ok(
      !tookPartIn.includes('take part'),
      `must not include non-exact submatch "take part", got [${tookPartIn.join(', ')}]`
    );

    const cameUpWith = findIdiomsForPhrase('He came up with a clever plan.', 'came up with');
    assert.ok(
      cameUpWith.includes('come up with'),
      `expected "come up with", got [${cameUpWith.join(', ')}]`
    );

    const putOff = findIdiomsForPhrase('They put the meeting off until Friday.', 'put the meeting off');
    assert.ok(
      putOff.includes('put off'),
      `expected "put off" for separable insertion, got [${putOff.join(', ')}]`
    );

    const passive = findIdiomsForPhrase(
      'Every detail was taken into account yesterday.',
      'was taken into account'
    );
    assert.ok(
      passive.includes('take into account'),
      `expected "take into account" for passive selection, got [${passive.join(', ')}]`
    );

    const passiveAdv = findIdiomsForPhrase(
      'Every detail was carefully taken into account yesterday.',
      'was carefully taken into account'
    );
    assert.ok(
      passiveAdv.includes('take into account'),
      `expected "take into account" with intervening adverb, got [${passiveAdv.join(', ')}]`
    );

    const lookedForward = findIdiomsForPhrase(
      'We looked forward to meeting you.',
      'looked forward to'
    );
    assert.ok(
      lookedForward.includes('look forward to'),
      `expected "look forward to", got [${lookedForward.join(', ')}]`
    );
  });

  it('matches idioms spanning across soft newline line wraps', () => {
    const multiline = 'She took\npart in the event.';
    const hits = findIdiomsForPhrase(multiline, 'took\npart in');
    assert.ok(
      hits.includes('take part in'),
      `expected cross-line match "take part in", got [${hits.join(', ')}]`
    );
  });

  it('returns empty for non-idioms and excludes extra leading non-auxiliary words', () => {
    assert.deepEqual(findIdiomsForPhrase('We walked in the quiet park.', 'in the quiet park'), []);
    assert.deepEqual(findIdiomsForPhrase('She took part in the discussion.', 'She took part in'), []);
  });
});

describe('Interlinear Japanese translation alignment helpers', () => {
  it('normalizes line endings and preserves blank lines verbatim', () => {
    assert.equal(normalizeTranslationLineEndings('a\r\nb\rc\n'), 'a\nb\nc\n');
    assert.deepEqual(splitTranslationLines('1行目\r\n\r\n3行目'), ['1行目', '', '3行目']);
    assert.equal(hasNonEmptyTranslation(undefined), false);
    assert.equal(hasNonEmptyTranslation('   \n\t  '), false);
    assert.equal(hasNonEmptyTranslation('テスト'), true);
  });

  it('aligns strictly by hard \\n breaks, tolerates single trailing newline, and reports mismatch deltas', () => {
    const en = 'Line one with a very long sentence that wraps visually.\n\nLine three.\n';
    const jaExact = 'とても長い1行目の和訳。\n\n3行目の和訳。';
    const ok = analyzeTranslationAlignment(en, jaExact);
    assert.equal(ok.enLineCount, 3);
    assert.equal(ok.jaLineCount, 3);
    assert.equal(ok.hasMismatch, false);
    assert.equal(ok.delta, 0);
    assert.equal(ok.pairs[0].jaLine, 'とても長い1行目の和訳。');
    assert.equal(ok.pairs[1].jaLine, '');
    assert.equal(ok.pairs[2].jaLine, '3行目の和訳。');

    const mismatch = analyzeTranslationAlignment(en, '1行目のみ');
    assert.equal(mismatch.hasMismatch, true);
    assert.equal(mismatch.delta, -2);
    assert.equal(mismatch.enLineCount, 3);
    assert.equal(mismatch.jaLineCount, 1);

    const extra = analyzeTranslationAlignment('Hello.\nWorld.', 'あ\nい\nう');
    assert.equal(extra.hasMismatch, true);
    assert.equal(extra.delta, 1);
  });
});

describe('Japanese translation display settings (8 keys & 3-tier inheritance)', () => {
  const jaKeys = [
    'jaFontId',
    'jaFontSizePx',
    'jaFontWeight',
    'jaTextColor',
    'jaLetterSpacingEm',
    'jaLineHeight',
    'enJaGapPx',
    'jaNextEnGapPx',
  ] as const;

  it('registers all 8 Japanese translation keys with defaults, labels, and dark color', () => {
    for (const k of jaKeys) {
      assert.ok(DISPLAY_SETTING_KEYS.includes(k), `missing key ${k}`);
      assert.ok(DISPLAY_SETTING_LABELS[k]?.length > 0, `missing label for ${k}`);
      assert.notEqual(DEFAULT_DISPLAY_SETTINGS[k], undefined, `missing default for ${k}`);
    }
    assert.ok(DARK_MODE_DEFAULT_COLORS.jaTextColor);
  });

  it('resolves Global -> Folder -> Document inheritance independently from en* and dict*', () => {
    const folders: FolderItem[] = [
      { id: 'f1', name: 'Root', parentId: null, manualOrder: 0, createdAt: 1, updatedAt: 1 },
    ];
    const overrides: DisplayOverrideRecord[] = [
      {
        id: 'global',
        scope: 'global',
        targetId: 'global',
        values: { jaFontSizePx: 16, enJaGapPx: 6, enFontSizePx: 20 },
        updatedAt: 1,
      },
      {
        id: 'folder:f1',
        scope: 'folder',
        targetId: 'f1',
        values: { jaFontSizePx: 18, jaLineHeight: 1.9 },
        updatedAt: 2,
      },
      {
        id: 'document:d1',
        scope: 'document',
        targetId: 'd1',
        values: { jaNextEnGapPx: 22, jaTextColor: '#223344' },
        updatedAt: 3,
      },
    ];

    const resolved = resolveDisplaySettings({
      scope: 'document',
      targetId: 'd1',
      folderId: 'f1',
      folders,
      overrides,
      isDarkTheme: false,
    });
    const flat = flattenResolved(resolved);

    assert.equal(flat.enFontSizePx, 20);
    assert.equal(flat.jaFontSizePx, 18);
    assert.equal(resolved.jaFontSizePx.originLabel, 'フォルダ: Root');
    assert.equal(flat.enJaGapPx, 6);
    assert.equal(resolved.enJaGapPx.originLabel, '全体設定');
    assert.equal(flat.jaLineHeight, 1.9);
    assert.equal(flat.jaNextEnGapPx, 22);
    assert.equal(resolved.jaNextEnGapPx.originLabel, '個別設定');
    assert.equal(flat.jaTextColor, '#223344');
    assert.equal(flat.jaFontWeight, DEFAULT_DISPLAY_SETTINGS.jaFontWeight);
  });
});
