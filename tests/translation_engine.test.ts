import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildMissingSentencesPrompt,
  buildSelectionTranslationPrompt,
  buildTranslationPrompts,
  extractJsonFromAiOutput,
  getSavedSentenceTranslation,
  lookupRangeSentenceFallback,
  parseAndValidateAiTranslationImport,
} from '../src/engine/aiTranslation';
import { buildAnkiTxt } from '../src/engine/ankiExporter';
import {
  findSentenceForOffset,
  segmentEnglishDocument,
} from '../src/engine/sentenceSegmenter';
import { analyzeTranslationAlignment, hasAnyTranslation } from '../src/engine/translation';
import type { RegisteredEntry } from '../src/types/models';

describe('Sentence segmentation (sentence-only, offset-preserving, zero word tokenization)', () => {
  it('assigns sequential numeric IDs, protects abbreviations/decimals/initials, merges cross-line sentences', () => {
    const content = [
      'Dr. Smith and J. K. Rowling met in the U.S. at 3.14 p.m.',
      'They discussed e.g. novels, i.e. fiction, across',
      'multiple lines without ending early.',
      '',
      'Wait... is that true? Yes!',
    ].join('\n');

    const sentences = segmentEnglishDocument(content);
    assert.equal(sentences.length, 4);
    assert.deepEqual(
      sentences.map((s) => s.id),
      [1, 2, 3, 4]
    );
    assert.equal(sentences[0].normalizedText, 'Dr. Smith and J. K. Rowling met in the U.S. at 3.14 p.m.');
    assert.equal(
      sentences[1].normalizedText,
      'They discussed e.g. novels, i.e. fiction, across multiple lines without ending early.'
    );
    assert.equal(sentences[2].normalizedText, 'Wait... is that true?');
    assert.equal(sentences[3].normalizedText, 'Yes!');

    // Confirm exact UTF-16 offset preservation & NO word-token fields
    for (const s of sentences) {
      assert.equal(content.slice(s.startOffset, s.endOffset), s.rawText);
      assert.equal('tokens' in s, false);
    }
  });

  it('locates sentences by UTF-16 range', () => {
    const content = 'First sentence here. Second sentence follows.';
    const sentences = segmentEnglishDocument(content);
    const secondStart = content.indexOf('Second');
    assert.equal(findSentenceForOffset(sentences, secondStart, secondStart + 6)?.id, 2);
  });
});

describe('21,000-word prompt generation and splitting rules', () => {
  // Build ~21,000 words: 1,050 sentences x 20 words = 21,000 words
  const sampleSentence =
    'The rapid development of modern digital technology has transformed how people communicate, learn, work, and understand complex global problems today.';
  const sentenceCount = 1050;
  const longContent = Array.from({ length: sentenceCount }, (_, i) =>
    i % 10 === 9 ? `${sampleSentence}\n` : sampleSentence
  ).join(' ');
  const longSentences = segmentEnglishDocument(longContent);
  const totalWords = longSentences.reduce((sum, s) => sum + s.wordCount, 0);

  it('produces EXACTLY 1 prompt by default (no split) with zero token bloat or duplicated text', () => {
    assert.equal(longSentences.length, sentenceCount);
    assert.ok(totalWords >= 20_900 && totalWords <= 21_100, `expected ~21,000 words, got ${totalWords}`);

    const prompts = buildTranslationPrompts(longSentences);
    assert.equal(prompts.length, 1);

    const text = prompts[0].promptText;
    assert.ok(!text.includes('[t1]'), 'must NOT contain word token IDs');
    assert.ok(!text.includes('"phrases"'), 'must NOT request phrase alignments');
    assert.ok(!text.includes('docHash'), 'must NOT include docHash bloat');
    assert.ok(text.includes('大学入試'));
    assert.ok(text.includes('[{"id":1,"ja":"ここに和訳"}]'));

    // Verify exact 1:1 sentence JSON payload with no duplicates
    const jsonStart = text.indexOf('[\n  {');
    assert.ok(jsonStart >= 0);
    const payload = JSON.parse(text.slice(jsonStart)) as Array<{ id: number; en: string }>;
    assert.equal(payload.length, sentenceCount);
    assert.equal(payload[0].id, 1);
    assert.equal(payload[payload.length - 1].id, sentenceCount);
    assert.deepEqual(Object.keys(payload[0]), ['id', 'en']);
  });

  it('splits cleanly by word count without breaking sentences or duplicating entries', () => {
    const by5000 = buildTranslationPrompts(longSentences, { mode: 'byWords', wordsPerPrompt: 5000 });
    const by3000 = buildTranslationPrompts(longSentences, { mode: 'byWords', wordsPerPrompt: 3000 });
    const by2000 = buildTranslationPrompts(longSentences, { mode: 'byWords', wordsPerPrompt: 2000 });
    const by1000 = buildTranslationPrompts(longSentences, { mode: 'byWords', wordsPerPrompt: 1000 });

    assert.equal(by5000.length, 5);
    assert.equal(by3000.length, 7);
    assert.equal(by2000.length, 11);
    assert.equal(by1000.length, 21);

    // Every sentence appears EXACTLY once across all chunks (no overlap/duplication)
    for (const group of [by5000, by3000, by2000, by1000]) {
      const seenIds = group.flatMap((c) => c.sentenceIds);
      assert.equal(seenIds.length, sentenceCount);
      assert.equal(new Set(seenIds).size, sentenceCount);
      assert.equal(seenIds[0], 1);
      assert.equal(seenIds[seenIds.length - 1], sentenceCount);
    }
  });

  it('splits cleanly by target prompt count without breaking sentences or duplicating entries', () => {
    const byCount = buildTranslationPrompts(longSentences, { mode: 'byCount', promptCount: 4 });
    assert.equal(byCount.length, 4);
    const seenIds = byCount.flatMap((c) => c.sentenceIds);
    assert.equal(seenIds.length, sentenceCount);
    assert.equal(new Set(seenIds).size, sentenceCount);
  });

  it('imports translated JSON array for 21,000 words accurately', () => {
    const mockOutput = JSON.stringify(
      longSentences.map((s) => ({
        id: s.id,
        ja: `文${s.id}の和訳。`,
      }))
    );
    const res = parseAndValidateAiTranslationImport({
      rawText: mockOutput,
      doc: { content: longContent, contentHash: 'hash-21k' },
      mode: 'replace',
    });
    assert.equal(res.ok, true);
    assert.equal(res.importedSentenceCount, sentenceCount);
    assert.equal(res.missingSentenceIds.length, 0);
    assert.equal(getSavedSentenceTranslation(res.data!, 1)?.ja, '文1の和訳。');
    assert.equal(getSavedSentenceTranslation(res.data!, sentenceCount)?.ja, `文${sentenceCount}の和訳。`);
  });
});

describe('JSON import, partial merge, missing re-export, and whole-sentence fallback', () => {
  const content = 'The rapid development of technology changed daily life. However, not all changes have been beneficial.';
  const contentHash = 'hash-sample';
  const sentences = segmentEnglishDocument(content);

  it('extracts JSON arrays from raw text, code fences, and prose wrappers', () => {
    const arr = '[{"id":1,"ja":"訳1"}]';
    assert.equal(extractJsonFromAiOutput(arr), arr);
    assert.equal(extractJsonFromAiOutput('```json\n' + arr + '\n```'), arr);
    assert.equal(extractJsonFromAiOutput('結果です。\n' + arr + '\n以上。'), arr);
  });

  it('supports partial import, missing re-export prompt, and merge without losing prior sentences', () => {
    const partial = parseAndValidateAiTranslationImport({
      rawText: '```json\n[{"id": 1, "ja": "技術の急速な発展は日常生活を変えた。"}]\n```',
      doc: { content, contentHash },
      mode: 'replace',
    });
    assert.equal(partial.ok, true);
    assert.equal(partial.importedSentenceCount, 1);
    assert.deepEqual(partial.missingSentenceIds, [2]);
    assert.ok(hasAnyTranslation({ aiTranslation: partial.data! }));

    const missingPrompt = buildMissingSentencesPrompt(sentences, partial.missingSentenceIds);
    assert.ok(missingPrompt.includes('"id": 2'));
    assert.ok(!missingPrompt.includes('"id": 1'));

    const merged = parseAndValidateAiTranslationImport({
      rawText: '[{"id": 2, "ja": "しかし、すべての変化が有益だったわけではない。"}]',
      doc: { content, contentHash, aiTranslation: partial.data! },
      mode: 'merge',
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.missingSentenceIds.length, 0);
    assert.equal(getSavedSentenceTranslation(merged.data!, 1)?.ja, '技術の急速な発展は日常生活を変えた。');
    assert.equal(getSavedSentenceTranslation(merged.data!, 2)?.ja, 'しかし、すべての変化が有益だったわけではない。');
  });

  it('returns whole-sentence reference translation on dictionary miss and generates on-demand selection prompt', () => {
    const imported = parseAndValidateAiTranslationImport({
      rawText: '[{"id": 1, "ja": "技術の急速な発展は日常生活を変えた。"}]',
      doc: { content, contentHash },
      mode: 'replace',
    });
    assert.ok(imported.ok && imported.data);

    const start = content.indexOf('rapid development');
    const end = start + 'rapid development'.length;

    const hit = lookupRangeSentenceFallback({
      doc: { content, contentHash, aiTranslation: imported.data },
      sentences,
      startOffset: start,
      endOffset: end,
    });
    assert.equal(hit.status, 'sentence_reference');
    assert.equal(hit.sentenceId, 1);
    assert.equal(hit.sentenceJa, '技術の急速な発展は日常生活を変えた。');

    const miss = lookupRangeSentenceFallback({
      doc: { content, contentHash },
      sentences,
      startOffset: start,
      endOffset: end,
    });
    assert.equal(miss.status, 'no_ai_translation');

    const selPrompt = buildSelectionTranslationPrompt({
      selectedText: 'rapid development',
      sentenceText: hit.sentenceEn,
    });
    assert.ok(selPrompt.includes('rapid development'));
    assert.ok(selPrompt.includes('文脈:'));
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
