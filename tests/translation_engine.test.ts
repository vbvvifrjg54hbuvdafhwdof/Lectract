import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AI_TRANSLATION_SCHEMA_VERSION,
  buildFullTranslationPromptChunks,
  buildMissingSentencesPrompt,
  buildPhraseSupplementPrompt,
  extractJsonFromAiOutput,
  getShortDocHash,
  lookupRangePhraseTranslation,
  parseAndMergePhraseSupplement,
  parseAndValidateAiTranslationImport,
} from '../src/engine/aiTranslation';
import { buildAnkiTxt } from '../src/engine/ankiExporter';
import {
  findSentenceForOffset,
  formatSentenceWithTokenIds,
  segmentEnglishDocument,
} from '../src/engine/sentenceSegmenter';
import { analyzeTranslationAlignment, hasAnyTranslation } from '../src/engine/translation';
import type { RegisteredEntry } from '../src/types/models';

describe('Sentence segmentation (offset-preserving)', () => {
  it('protects abbreviations, decimals, initials, and merges cross-line sentences while keeping blank-line paragraph boundaries', () => {
    const content = [
      'Dr. Smith and J. K. Rowling met in the U.S. at 3.14 p.m.',
      'They discussed e.g. novels, i.e. fiction, across',
      'multiple lines without ending early.',
      '',
      'Wait... is that true? Yes!',
    ].join('\n');

    const sentences = segmentEnglishDocument(content);
    assert.equal(sentences.length, 4, `expected 4 sentences, got ${sentences.length}: ${sentences.map((s) => s.normalizedText).join(' | ')}`);
    assert.equal(sentences[0].id, 'S001');
    assert.equal(sentences[0].normalizedText, 'Dr. Smith and J. K. Rowling met in the U.S. at 3.14 p.m.');
    assert.equal(sentences[1].id, 'S002');
    assert.equal(
      sentences[1].normalizedText,
      'They discussed e.g. novels, i.e. fiction, across multiple lines without ending early.'
    );
    assert.equal(sentences[2].id, 'S003');
    assert.equal(sentences[2].normalizedText, 'Wait... is that true?');
    assert.equal(sentences[3].id, 'S004');
    assert.equal(sentences[3].normalizedText, 'Yes!');

    // Verify exact UTF-16 offset preservation (never mutates original text)
    for (const s of sentences) {
      assert.equal(content.slice(s.startOffset, s.endOffset), s.rawText);
      for (const t of s.tokens) {
        assert.equal(content.slice(t.start, t.end), t.text);
      }
    }

    // Token ID formatting embeds [t1], [t2], ...
    const tokenized = formatSentenceWithTokenIds(sentences[0]);
    assert.ok(tokenized.includes('[t1]Dr.'));
  });

  it('locates sentences by UTF-16 range', () => {
    const content = 'First sentence here. Second sentence follows.';
    const sentences = segmentEnglishDocument(content);
    const secondStart = content.indexOf('Second');
    const found = findSentenceForOffset(sentences, secondStart, secondStart + 6);
    assert.equal(found?.id, 'S002');
  });
});

describe('Prompt generation and chunking', () => {
  it('embeds docHash, quality guidelines, token IDs, and splits long docs with context sentences', () => {
    const content = Array.from(
      { length: 20 },
      (_, i) => `Sentence number ${i + 1} explains an important historical development in modern society.`
    ).join(' ');
    const sentences = segmentEnglishDocument(content);
    const hash = 'abcdef1234567890fedcba';

    const chunks = buildFullTranslationPromptChunks({
      docTitle: 'History Essay',
      contentHash: hash,
      sentences,
      maxCharsPerChunk: 500,
      contextCount: 1,
    });
    assert.ok(chunks.length >= 2, `expected multi-chunk split, got ${chunks.length}`);
    assert.ok(chunks[0].promptText.includes(getShortDocHash(hash)));
    assert.ok(chunks[0].promptText.includes('大学入試'));
    assert.ok(chunks[0].promptText.includes('[t1]'));
    assert.ok(chunks[1].promptText.includes('参照用'));

    const missing = buildMissingSentencesPrompt({
      docTitle: 'History Essay',
      contentHash: hash,
      sentences,
      missingIds: ['S005', 'S006'],
    });
    assert.ok(missing);
    assert.ok(missing.includes('S005'));
    assert.ok(missing.includes('S006'));
    assert.ok(missing.includes('未翻訳分の再出力'));

    const supplement = buildPhraseSupplementPrompt({
      docTitle: 'History Essay',
      contentHash: hash,
      sentences,
      startOffset: sentences[0].tokens[0].start,
      endOffset: sentences[0].tokens[2].end,
    });
    assert.ok(supplement);
    assert.equal(supplement.sentenceId, 'S001');
    assert.ok(supplement.promptText.includes(getShortDocHash(hash)));
  });
});

describe('JSON extraction, validation, partial import, and merge/replace', () => {
  const content = 'The rapid development of technology changed daily life. Workers adapted quickly.';
  const contentHash = '0123456789abcdef0123456789abcdef';
  const shortHash = getShortDocHash(contentHash);

  it('extracts JSON from plain text, markdown code fences, and prose-wrapped AI output', () => {
    const raw = '{"schemaVersion":1,"sentences":[]}';
    assert.equal(extractJsonFromAiOutput(raw), raw);
    assert.equal(extractJsonFromAiOutput('```json\n' + raw + '\n```'), raw);
    assert.equal(
      extractJsonFromAiOutput('こちらが翻訳結果です。\n' + raw + '\nよろしくお願いします。'),
      raw
    );
  });

  it('rejects mismatched docHash and supports partial import + merge + token validation', () => {
    const wrongHash = parseAndValidateAiTranslationImport({
      rawText: JSON.stringify({
        schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
        docHash: 'deadbeef9999',
        sentences: [{ id: 'S001', ja: '誤った文書', phrases: [] }],
      }),
      doc: { content, contentHash },
      mode: 'replace',
    });
    assert.equal(wrongHash.ok, false);
    assert.ok(wrongHash.errors[0].includes('docHash'));

    const partial = parseAndValidateAiTranslationImport({
      rawText: [
        '```json',
        JSON.stringify({
          schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
          docHash: shortHash,
          sentences: [
            {
              id: 'S001',
              ja: '技術の急速な発展は日常生活を変えた。',
              phrases: [
                {
                  start: 't1',
                  end: 't5',
                  en: 'The rapid development of technology',
                  ja: '技術の急速な発展',
                },
                {
                  start: 't99',
                  end: 't100',
                  en: 'out of bounds',
                  ja: '範囲外',
                },
              ],
            },
          ],
        }),
        '```',
      ].join('\n'),
      doc: { content, contentHash },
      mode: 'replace',
    });

    assert.equal(partial.ok, true);
    assert.equal(partial.importedSentenceCount, 1);
    assert.equal(partial.importedPhraseCount, 1);
    assert.deepEqual(partial.missingSentenceIds, ['S002']);
    assert.ok(partial.warnings.length >= 1);
    assert.ok(hasAnyTranslation({ aiTranslation: partial.data! }));

    // Merge S002 without losing S001
    const merged = parseAndValidateAiTranslationImport({
      rawText: JSON.stringify({
        schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
        docHash: shortHash,
        sentences: [
          {
            id: 'S002',
            ja: '労働者たちは素早く適応した。',
            phrases: [],
          },
        ],
      }),
      doc: { content, contentHash, aiTranslation: partial.data! },
      mode: 'merge',
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.missingSentenceIds.length, 0);
    assert.ok(merged.data?.sentences.S001);
    assert.ok(merged.data?.sentences.S002);
  });
});

describe('Stage-2 offline phrase lookup (exact, combined, never dumps whole sentence)', () => {
  const content = 'A red wooden chair stood in the corner.';
  const contentHash = 'fedcba9876543210fedcba9876543210';
  const shortHash = getShortDocHash(contentHash);
  const sentences = segmentEnglishDocument(content);

  it('returns exact match, DP contiguous combined cover, not_found, and supports supplement merge', () => {
    const startRed = content.indexOf('red');
    const endChair = content.indexOf('chair') + 'chair'.length;

    // No AI translation data yet
    const none = lookupRangePhraseTranslation({
      doc: { content, contentHash },
      sentences,
      startOffset: startRed,
      endOffset: endChair,
    });
    assert.equal(none.status, 'no_ai_translation');

    // Import two contiguous non-overlapping phrases ("red wooden" and "chair")
    const imported = parseAndValidateAiTranslationImport({
      rawText: JSON.stringify({
        schemaVersion: 1,
        docHash: shortHash,
        sentences: [
          {
            id: 'S001',
            ja: '赤い木製の椅子が隅に置かれていた。',
            phrases: [
              { start: 't2', end: 't3', en: 'red wooden', ja: '赤い木製の' },
              { start: 't4', end: 't4', en: 'chair', ja: '椅子' },
            ],
          },
        ],
      }),
      doc: { content, contentHash },
      mode: 'replace',
    });
    assert.ok(imported.ok && imported.data);

    // Exact match on "red wooden"
    const exact = lookupRangePhraseTranslation({
      doc: { content, contentHash, aiTranslation: imported.data },
      sentences,
      startOffset: startRed,
      endOffset: content.indexOf('wooden') + 'wooden'.length,
    });
    assert.equal(exact.status, 'exact');
    assert.equal(exact.translatedText, '赤い木製の');

    // Combined DP cover on "red wooden chair"
    const combined = lookupRangePhraseTranslation({
      doc: { content, contentHash, aiTranslation: imported.data },
      sentences,
      startOffset: startRed,
      endOffset: endChair,
    });
    assert.equal(combined.status, 'combined');
    assert.equal(combined.matchedPhrases?.length, 2);

    // Uncovered range "stood in the" -> MUST return not_found (never dump full sentence!)
    const miss = lookupRangePhraseTranslation({
      doc: { content, contentHash, aiTranslation: imported.data },
      sentences,
      startOffset: content.indexOf('stood'),
      endOffset: content.indexOf('the') + 'the'.length,
    });
    assert.equal(miss.status, 'not_found');
    assert.equal(miss.translatedText, undefined);

    // Supplement merge adds "stood in the" and turns lookup into exact hit
    const supp = parseAndMergePhraseSupplement({
      rawText: JSON.stringify({
        schemaVersion: 1,
        docHash: shortHash,
        phrases: [
          { sentenceId: 'S001', start: 't5', end: 't7', en: 'stood in the', ja: '〜の中に立っていた' },
        ],
      }),
      doc: { content, contentHash, aiTranslation: imported.data },
    });
    assert.equal(supp.ok, true);
    const afterSupp = lookupRangePhraseTranslation({
      doc: { content, contentHash, aiTranslation: supp.data! },
      sentences,
      startOffset: content.indexOf('stood'),
      endOffset: content.indexOf('the') + 'the'.length,
    });
    assert.equal(afterSupp.status, 'exact');
    assert.equal(afterSupp.translatedText, '〜の中に立っていた');
  });
});

describe('Legacy line alignment helper and Anki TXT isolation', () => {
  it('checks legacy line alignment counts accurately', () => {
    const en = 'First paragraph.\n\nSecond paragraph.\n';
    const report = analyzeTranslationAlignment(en, '最初の段落。\n\n2番目の段落。');
    assert.equal(report.hasMismatch, false);
    assert.equal(report.enLineCount, 3);
    assert.equal(report.jaLineCount, 3);
  });

  it('exports strictly registered dictionary entries with no AI translation contamination', () => {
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
    assert.ok(!res.content.includes('AI和訳'));
  });
});
