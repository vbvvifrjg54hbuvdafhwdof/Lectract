import type {
  AiPromptSplitOptions,
  AiSentenceTranslation,
  AiTranslationData,
  AiTranslationImportReport,
  AiTranslationPromptChunk,
  DocumentItem,
  RangeTranslationResult,
} from '../types/models';
import {
  findSentenceForOffset,
  normalizeSentenceText,
  segmentEnglishDocument,
  type SegmentedSentence,
} from './sentenceSegmenter';

export const AI_TRANSLATION_SCHEMA_VERSION = 2;
export const LEGACY_TRANSFORMERS_CACHE_NAME = 'transformers-cache';

const BASE_TRANSLATION_INSTRUCTION =
  '以下の英文を一文ずつ日本語に翻訳してください。前後の文脈を考慮し、原文の文法構造、修飾関係、論理関係を正確に反映した、大学入試の英文和訳問題の解答として適切な和訳を生成してください。各文のIDを維持し、指定されたJSON形式で出力してください。解説、構文解析、単語ごとの訳、語句単位の対応情報は不要です。';

/**
 * Best-effort cleanup of the legacy local Transformers.js model cache so upgrading users
 * reclaim browser storage automatically. Zero network calls.
 */
export async function clearLegacyLocalTranslationCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const exists = await caches.has(LEGACY_TRANSFORMERS_CACHE_NAME);
    if (exists) {
      await caches.delete(LEGACY_TRANSFORMERS_CACHE_NAME);
    }
  } catch {
    // Ignore storage cleanup errors in restricted browser contexts
  }
}

function buildMinimalPromptText(targetSentences: SegmentedSentence[]): string {
  const inputArray = targetSentences.map((s) => ({
    id: s.id,
    en: s.normalizedText,
  }));
  const sampleId = targetSentences[0]?.id ?? 1;
  return [
    BASE_TRANSLATION_INSTRUCTION,
    '',
    '出力形式（JSON配列のみ）:',
    `[{"id":${sampleId},"ja":"ここに和訳"}]`,
    '',
    JSON.stringify(inputArray, null, 2),
  ].join('\n');
}

function splitSentencesByWords(
  sentences: SegmentedSentence[],
  maxWordsPerPrompt: number
): SegmentedSentence[][] {
  const limit = Math.max(100, Math.floor(maxWordsPerPrompt));
  const groups: SegmentedSentence[][] = [];
  let current: SegmentedSentence[] = [];
  let currentWords = 0;

  for (const s of sentences) {
    if (current.length > 0 && currentWords + s.wordCount > limit) {
      groups.push(current);
      current = [];
      currentWords = 0;
    }
    current.push(s);
    currentWords += s.wordCount;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function splitSentencesByCount(
  sentences: SegmentedSentence[],
  desiredCount: number
): SegmentedSentence[][] {
  const count = Math.max(1, Math.min(sentences.length, Math.floor(desiredCount)));
  if (count === 1) return [sentences];

  const totalWords = sentences.reduce((sum, s) => sum + Math.max(1, s.wordCount), 0);
  const groups: SegmentedSentence[][] = [];
  let cursor = 0;
  let consumedWords = 0;

  for (let g = 0; g < count; g++) {
    const remainingGroups = count - g;
    const remainingSentences = sentences.length - cursor;
    if (remainingGroups === 1 || remainingSentences <= remainingGroups) {
      if (remainingGroups === 1) {
        groups.push(sentences.slice(cursor));
        break;
      }
      groups.push([sentences[cursor++]]);
      consumedWords += Math.max(1, sentences[cursor - 1].wordCount);
      continue;
    }

    const targetEndWords = totalWords * ((g + 1) / count);
    const maxEndIdx = sentences.length - (remainingGroups - 1);
    const chunk: SegmentedSentence[] = [];

    while (cursor < maxEndIdx) {
      const s = sentences[cursor];
      const w = Math.max(1, s.wordCount);
      if (chunk.length > 0) {
        const distIfTake = Math.abs(consumedWords + w - targetEndWords);
        const distIfStop = Math.abs(consumedWords - targetEndWords);
        if (consumedWords >= targetEndWords || distIfStop <= distIfTake) {
          break;
        }
      }
      chunk.push(s);
      consumedWords += w;
      cursor++;
    }

    if (chunk.length === 0 && cursor < sentences.length) {
      chunk.push(sentences[cursor]);
      consumedWords += Math.max(1, sentences[cursor].wordCount);
      cursor++;
    }
    groups.push(chunk);
  }

  return groups.filter((g) => g.length > 0);
}

/**
 * Generates copy-ready AI translation prompts for a document.
 * Default split mode is `'none'` (1 single prompt for the entire text, no arbitrary chunk cap).
 * Never splits mid-sentence and never duplicates sentences across prompts.
 */
export function buildTranslationPrompts(
  sentences: SegmentedSentence[],
  options: AiPromptSplitOptions = { mode: 'none' }
): AiTranslationPromptChunk[] {
  if (sentences.length === 0) return [];

  let groups: SegmentedSentence[][];
  if (options.mode === 'byWords' && options.wordsPerPrompt && options.wordsPerPrompt > 0) {
    groups = splitSentencesByWords(sentences, options.wordsPerPrompt);
  } else if (options.mode === 'byCount' && options.promptCount && options.promptCount > 1) {
    groups = splitSentencesByCount(sentences, options.promptCount);
  } else {
    groups = [sentences];
  }

  const totalParts = groups.length;
  return groups.map((targetSentences, idx) => ({
    partIndex: idx + 1,
    totalParts,
    wordCount: targetSentences.reduce((sum, s) => sum + s.wordCount, 0),
    sentenceIds: targetSentences.map((s) => s.id),
    startId: targetSentences[0].id,
    endId: targetSentences[targetSentences.length - 1].id,
    promptText: buildMinimalPromptText(targetSentences),
  }));
}

/**
 * Generates a minimal prompt containing ONLY missing/untranslated sentences.
 */
export function buildMissingSentencesPrompt(
  sentences: SegmentedSentence[],
  missingIds: number[]
): string {
  const missingSet = new Set(missingIds);
  const targets = sentences.filter((s) => missingSet.has(s.id));
  if (targets.length === 0) return '';
  return buildMinimalPromptText(targets);
}

/**
 * Generates an on-demand prompt strictly for the user's selected multi-word range
 * (only when the user explicitly requests an exact translation for the selection).
 */
export function buildSelectionTranslationPrompt(params: {
  selectedText: string;
  sentenceText?: string;
}): string {
  const selected = normalizeSentenceText(params.selectedText);
  const ctx = params.sentenceText ? normalizeSentenceText(params.sentenceText) : '';
  const lines = [
    '以下の英文中の指定語句を、文脈に即して自然かつ正確な日本語に翻訳してください。指定語句の訳のみを簡潔に出力し、解説や構文解析は不要です。',
    '',
    `翻訳対象: ${selected}`,
  ];
  if (ctx) {
    lines.push(`文脈: ${ctx}`);
  }
  return lines.join('\n');
}

/**
 * Extracts raw JSON from AI responses — supports plain JSON arrays/objects,
 * Markdown fenced code blocks (```json ... ```), and JSON embedded inside prose.
 */
export function extractJsonFromAiOutput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('貼り付けられた内容が空です。');
  }

  // 1. Prefer fenced Markdown code block if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]?.trim()) {
    const inner = fenceMatch[1].trim();
    if (inner.startsWith('[') || inner.startsWith('{')) {
      return inner;
    }
  }

  // 2. Direct JSON
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return trimmed;
  }

  // 3. Extract first balanced top-level [...] or {...}
  const firstBracket = trimmed.indexOf('[');
  const firstBrace = trimmed.indexOf('{');
  let startIdx = -1;
  let openCh = '';
  let closeCh = '';
  if (firstBracket >= 0 && (firstBrace < 0 || firstBracket < firstBrace)) {
    startIdx = firstBracket;
    openCh = '[';
    closeCh = ']';
  } else if (firstBrace >= 0) {
    startIdx = firstBrace;
    openCh = '{';
    closeCh = '}';
  }

  if (startIdx >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === openCh) {
        depth++;
      } else if (ch === closeCh) {
        depth--;
        if (depth === 0) {
          return trimmed.slice(startIdx, i + 1);
        }
      }
    }
  }

  throw new Error('有効なJSONが見つかりませんでした。');
}

function parseSentenceId(rawId: unknown): number | null {
  if (typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0) {
    return rawId;
  }
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    const legacyMatch = /^S0*(\d+)$/i.exec(trimmed);
    if (legacyMatch) {
      const n = Number(legacyMatch[1]);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

/**
 * Looks up a saved Japanese translation record for a numeric sentence ID,
 * supporting both current keys (`"1"`) and legacy `"S001"` keys.
 */
export function getSavedSentenceTranslation(
  aiData: AiTranslationData | undefined,
  sentenceId: number
): AiSentenceTranslation | undefined {
  if (!aiData?.sentences) return undefined;
  return (
    aiData.sentences[String(sentenceId)] ??
    aiData.sentences[`S${String(sentenceId).padStart(3, '0')}`]
  );
}

/**
 * Parses and validates AI translation JSON (`[{"id": 1, "ja": "..."}, ...]`).
 * Supports partial imports and reports missing sentence IDs for targeted re-export.
 */
export function parseAndValidateAiTranslationImport(params: {
  rawText: string;
  doc: Pick<DocumentItem, 'content' | 'contentHash' | 'aiTranslation'>;
  mode: 'replace' | 'merge';
}): AiTranslationImportReport {
  const { rawText, doc, mode } = params;
  const sentences = segmentEnglishDocument(doc.content);
  const sentenceById = new Map(sentences.map((s) => [s.id, s]));

  let parsed: unknown;
  try {
    const jsonStr = extractJsonFromAiOutput(rawText);
    parsed = JSON.parse(jsonStr);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : 'JSONの解析に失敗しました。'],
      warnings: [],
      importedSentenceCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  // Primary format: JSON array [{ id, ja }]. Also tolerate { sentences: [...] } wrapper.
  let rawItems: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.sentences)) {
      rawItems = obj.sentences;
    }
  }

  if (!rawItems) {
    return {
      ok: false,
      errors: ['JSONは [{"id": 1, "ja": "..."}] の配列形式である必要があります。'],
      warnings: [],
      importedSentenceCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const now = Date.now();
  const nextSentences: Record<string, AiSentenceTranslation> = {};

  if (mode === 'merge' && doc.aiTranslation?.contentHash === doc.contentHash) {
    for (const s of sentences) {
      const existing = getSavedSentenceTranslation(doc.aiTranslation, s.id);
      if (existing && existing.ja?.trim()) {
        nextSentences[String(s.id)] = {
          id: s.id,
          startOffset: s.startOffset,
          endOffset: s.endOffset,
          en: s.normalizedText,
          ja: existing.ja,
          updatedAt: existing.updatedAt ?? now,
        };
      }
    }
  }

  let importedSentenceCount = 0;

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') {
      warnings.push('不正な項目（オブジェクト以外）をスキップしました。');
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = parseSentenceId(rec.id);
    if (id === null) {
      warnings.push('id が無効な項目をスキップしました。');
      continue;
    }
    const sentence = sentenceById.get(id);
    if (!sentence) {
      warnings.push(`存在しない文ID (${id}) をスキップしました。`);
      continue;
    }
    const ja = typeof rec.ja === 'string' ? rec.ja.trim() : '';
    if (!ja) {
      warnings.push(`文ID ${id}: 和訳（ja）が空のためスキップしました。`);
      continue;
    }

    nextSentences[String(sentence.id)] = {
      id: sentence.id,
      startOffset: sentence.startOffset,
      endOffset: sentence.endOffset,
      en: sentence.normalizedText,
      ja,
      updatedAt: now,
    };
    importedSentenceCount++;
  }

  if (importedSentenceCount === 0) {
    errors.push('この英文に一致する有効な翻訳文が1件も含まれていませんでした。');
    return {
      ok: false,
      errors,
      warnings,
      importedSentenceCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  const missingSentenceIds = sentences
    .filter((s) => !nextSentences[String(s.id)]?.ja?.trim())
    .map((s) => s.id);

  return {
    ok: true,
    errors,
    warnings,
    importedSentenceCount,
    totalSentenceCount: sentences.length,
    missingSentenceIds,
    data: {
      schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
      contentHash: doc.contentHash,
      sentences: nextSentences,
      updatedAt: now,
    },
  };
}

/**
 * Stage-2 fallback when a multi-word range selection has no dictionary idiom match.
 * Returns the saved Japanese translation of the containing sentence as reference only.
 * Never pre-generates or guesses phrase-level alignments.
 */
export function lookupRangeSentenceFallback(params: {
  doc: Pick<DocumentItem, 'content' | 'contentHash' | 'aiTranslation'>;
  sentences: SegmentedSentence[];
  startOffset: number;
  endOffset: number;
}): RangeTranslationResult {
  const { doc, sentences, startOffset, endOffset } = params;
  const query = normalizeSentenceText(doc.content.slice(startOffset, endOffset));
  const sentence = findSentenceForOffset(sentences, startOffset, endOffset);

  const aiData =
    doc.aiTranslation && doc.aiTranslation.contentHash === doc.contentHash
      ? doc.aiTranslation
      : undefined;

  if (sentence && aiData) {
    const saved = getSavedSentenceTranslation(aiData, sentence.id);
    if (saved?.ja?.trim()) {
      return {
        query,
        status: 'sentence_reference',
        startOffset,
        endOffset,
        sentenceId: sentence.id,
        sentenceEn: sentence.normalizedText,
        sentenceJa: saved.ja.trim(),
      };
    }
  }

  return {
    query,
    status: 'no_ai_translation',
    startOffset,
    endOffset,
    sentenceId: sentence?.id,
    sentenceEn: sentence?.normalizedText,
    errorMessage: '保存済みの和訳が見つかりません。',
  };
}
