import type {
  AiPhraseAlignment,
  AiSentenceTranslation,
  AiTranslationData,
  AiTranslationImportReport,
  AiTranslationPromptChunk,
  DocumentItem,
  RangeTranslationResult,
} from '../types/models';
import {
  findSentenceForOffset,
  formatSentenceWithTokenIds,
  normalizeSentenceText,
  segmentEnglishDocument,
  type SegmentedSentence,
} from './sentenceSegmenter';

export const AI_TRANSLATION_SCHEMA_VERSION = 1;
export const LEGACY_TRANSFORMERS_CACHE_NAME = 'transformers-cache';

/**
 * Computes the short content-hash fingerprint embedded in prompts and validated on import
 * so translation JSON generated for one document cannot be accidentally imported into another.
 */
export function getShortDocHash(contentHash: string): string {
  return (contentHash || '').slice(0, 12);
}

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

const QUALITY_GUIDELINES = [
  '大学入試の英文和訳問題の模範解答として通用する品質を目指すこと。',
  '英文全体の文脈を考慮して訳語・指示語・論理関係を選ぶこと。',
  '原文の文法構造・修飾関係・論理関係を正確に反映すること。',
  '時制、否定、比較、仮定法、助動詞などの意味を省略しないこと。',
  '過度な意訳や、原文に存在しない情報の補足を避けること。',
  '日本語として自然でありながら、原文に忠実な和訳にすること。',
  '各文の固有ID（id）と和訳（ja）の対応関係を厳密に維持すること。',
  '指定されたJSON形式以外の文章（前置き・解説・挨拶など）を出力しないこと。',
];

export interface TranslationPromptParams {
  docTitle: string;
  contentHash: string;
  sentences: SegmentedSentence[];
  maxCharsPerChunk?: number;
  contextCount?: number;
}

function buildPromptText(args: {
  docTitle: string;
  docHash: string;
  targetSentences: SegmentedSentence[];
  contextBefore: SegmentedSentence[];
  contextAfter: SegmentedSentence[];
  partLabel?: string;
}): string {
  const { docTitle, docHash, targetSentences, contextBefore, contextAfter, partLabel } = args;
  const header = partLabel ? `【英文和訳タスク ${partLabel}】` : '【英文和訳タスク】';

  const lines: string[] = [
    header,
    `対象文書: ${docTitle}`,
    `docHash: ${docHash}`,
    '',
    '以下の英語の文を日本語に翻訳し、あわせて意味的・文法的にまとまりのある語句単位の対応情報（phrases）を作成してください。',
    '',
    '## 翻訳方針（厳守）',
    ...QUALITY_GUIDELINES.map((g) => `- ${g}`),
    '',
    '## 語句対応（phrases）のルール',
    '- 各文には [t1], [t2], ... の語単位トークンIDを付与してあります。',
    '- 各語句の "start" と "end" には、その語句の開始・終了トークンIDを指定してください（1語以上、start <= end）。',
    '- 入れ子（nested）の語句や、英語と日本語で語順が異なる構造も含めて構いません。',
    '- ただし、すべての単語の組み合わせを列挙する必要はありません。主語部・述語部・目的語句・前置詞句・重要表現など、読解に役立つまとまりのある語句（1文あたり2〜8個程度）に絞って出力量を抑えてください。',
    '- "en" には対応する英語語句（トークンIDを除いた原文）、"ja" にはその部分に対応する自然な日本語のみを記入してください。',
    '',
    '## 出力形式（JSONのみ出力すること）',
    '```json',
    JSON.stringify(
      {
        schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
        docHash,
        sentences: [
          {
            id: targetSentences[0]?.id ?? 'S001',
            ja: 'ここに一文全体の模範和訳',
            phrases: [
              {
                start: 't1',
                end: 't5',
                en: 'The rapid development of technology',
                ja: '技術の急速な発展',
              },
            ],
          },
        ],
      },
      null,
      2
    ),
    '```',
  ];

  if (contextBefore.length > 0) {
    lines.push('', '## 直前の文脈（翻訳不要・参照用）');
    for (const s of contextBefore) {
      lines.push(`${s.id}: ${s.normalizedText}`);
    }
  }

  lines.push('', '## 翻訳対象の英文（トークンID付き・すべて翻訳すること）');
  for (const s of targetSentences) {
    lines.push(`${s.id}: ${formatSentenceWithTokenIds(s)}`);
  }

  if (contextAfter.length > 0) {
    lines.push('', '## 直後の文脈（翻訳不要・参照用）');
    for (const s of contextAfter) {
      lines.push(`${s.id}: ${s.normalizedText}`);
    }
  }

  return lines.join('\n');
}

/**
 * Generates one or more copy-ready AI translation prompts for a document.
 * Automatically splits long texts by sentence count / char budget while keeping
 * surrounding context sentences in every chunk.
 */
export function buildFullTranslationPromptChunks(
  params: TranslationPromptParams
): AiTranslationPromptChunk[] {
  const {
    docTitle,
    contentHash,
    sentences,
    maxCharsPerChunk = 2800,
    contextCount = 2,
  } = params;
  if (sentences.length === 0) return [];

  const docHash = getShortDocHash(contentHash);
  const groups: SegmentedSentence[][] = [];
  let current: SegmentedSentence[] = [];
  let currentChars = 0;

  for (const s of sentences) {
    const tokenLineLen = formatSentenceWithTokenIds(s).length + 12;
    if (current.length > 0 && currentChars + tokenLineLen > maxCharsPerChunk) {
      groups.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(s);
    currentChars += tokenLineLen;
  }
  if (current.length > 0) groups.push(current);

  const totalParts = groups.length;
  return groups.map((targetSentences, idx) => {
    const firstIdx = targetSentences[0].index;
    const lastIdx = targetSentences[targetSentences.length - 1].index;
    const contextBefore = sentences.slice(Math.max(0, firstIdx - contextCount), firstIdx);
    const contextAfter = sentences.slice(
      lastIdx + 1,
      Math.min(sentences.length, lastIdx + 1 + contextCount)
    );
    const partLabel = totalParts > 1 ? `パート ${idx + 1} / ${totalParts}` : undefined;
    return {
      partIndex: idx + 1,
      totalParts,
      sentenceIds: targetSentences.map((s) => s.id),
      startId: targetSentences[0].id,
      endId: targetSentences[targetSentences.length - 1].id,
      promptText: buildPromptText({
        docTitle,
        docHash,
        targetSentences,
        contextBefore,
        contextAfter,
        partLabel,
      }),
    };
  });
}

/**
 * Generates a targeted prompt ONLY for missing/untranslated sentence IDs,
 * including surrounding context sentences for accurate translation.
 */
export function buildMissingSentencesPrompt(params: {
  docTitle: string;
  contentHash: string;
  sentences: SegmentedSentence[];
  missingIds: string[];
  contextCount?: number;
}): string {
  const { docTitle, contentHash, sentences, missingIds, contextCount = 2 } = params;
  const missingSet = new Set(missingIds);
  const targets = sentences.filter((s) => missingSet.has(s.id));
  if (targets.length === 0) return '';

  const firstIdx = targets[0].index;
  const lastIdx = targets[targets.length - 1].index;
  const contextBefore = sentences.slice(Math.max(0, firstIdx - contextCount), firstIdx);
  const contextAfter = sentences.slice(
    lastIdx + 1,
    Math.min(sentences.length, lastIdx + 1 + contextCount)
  );
  const docHash = getShortDocHash(contentHash);
  return buildPromptText({
    docTitle,
    docHash,
    targetSentences: targets,
    contextBefore,
    contextAfter,
    partLabel: `未翻訳分の再出力（${targets.length}文）`,
  });
}

/**
 * Generates a compact supplement prompt for a selected multi-word range that had
 * neither a dictionary hit nor an imported phrase alignment.
 */
export function buildPhraseSupplementPrompt(params: {
  docTitle: string;
  contentHash: string;
  sentences: SegmentedSentence[];
  startOffset: number;
  endOffset: number;
}): { promptText: string; sentenceId: string; startTokenId: string; endTokenId: string; en: string } | null {
  const { docTitle, contentHash, sentences, startOffset, endOffset } = params;
  const sentence = findSentenceForOffset(sentences, startOffset, endOffset);
  if (!sentence) return null;

  let startTok = sentence.tokens.find((t) => t.end > startOffset) ?? sentence.tokens[0];
  let endTok = [...sentence.tokens].reverse().find((t) => t.start < endOffset) ?? sentence.tokens[sentence.tokens.length - 1];
  if (!startTok || !endTok) return null;
  if (startTok.start > endTok.start) {
    const tmp = startTok;
    startTok = endTok;
    endTok = tmp;
  }

  const en = normalizeSentenceText(sentence.rawText.slice(
    Math.max(0, startTok.start - sentence.startOffset),
    Math.min(sentence.rawText.length, endTok.end - sentence.startOffset)
  ));
  const docHash = getShortDocHash(contentHash);
  const contextBefore = sentences.slice(Math.max(0, sentence.index - 1), sentence.index);
  const contextAfter = sentences.slice(
    sentence.index + 1,
    Math.min(sentences.length, sentence.index + 2)
  );

  const lines: string[] = [
    '【選択語句の追加和訳タスク】',
    `対象文書: ${docTitle}`,
    `docHash: ${docHash}`,
    '',
    '以下の文脈を踏まえ、指定された英語語句のみに対応する正確で自然な日本語訳をJSON形式のみで出力してください。',
    '- 大学入試の模範解答レベルで、時制・否定・助動詞・修飾関係を省略しないこと。',
    '- 文全体ではなく、指定範囲（start〜end）に対応する訳のみを "ja" に入れること。',
    '- JSON以外の文章は出力しないこと。',
    '',
    '## 対象文（トークンID付き）',
    `${sentence.id}: ${formatSentenceWithTokenIds(sentence)}`,
    '',
    `## 翻訳対象語句: ${startTok.id} 〜 ${endTok.id} 「${en}」`,
  ];

  if (contextBefore.length > 0) {
    lines.push('', '## 直前の文脈（参照用）');
    for (const s of contextBefore) lines.push(`${s.id}: ${s.normalizedText}`);
  }
  if (contextAfter.length > 0) {
    lines.push('', '## 直後の文脈（参照用）');
    for (const s of contextAfter) lines.push(`${s.id}: ${s.normalizedText}`);
  }

  lines.push(
    '',
    '## 出力形式（JSONのみ）',
    '```json',
    JSON.stringify(
      {
        schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
        docHash,
        phrases: [
          {
            sentenceId: sentence.id,
            start: startTok.id,
            end: endTok.id,
            en,
            ja: 'ここに対応する日本語訳',
          },
        ],
      },
      null,
      2
    ),
    '```'
  );

  return {
    promptText: lines.join('\n'),
    sentenceId: sentence.id,
    startTokenId: startTok.id,
    endTokenId: endTok.id,
    en,
  };
}

/**
 * Extracts raw JSON from AI responses — supports plain JSON, Markdown fenced code blocks
 * (```json ... ``` or ``` ... ```), and JSON embedded inside explanatory prose.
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
    if (inner.startsWith('{') || inner.startsWith('[')) {
      return inner;
    }
  }

  // 2. Direct JSON
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return trimmed;
  }

  // 3. Balanced top-level object extraction (handles stray intro/outro text)
  const firstBrace = trimmed.indexOf('{');
  if (firstBrace >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = firstBrace; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return trimmed.slice(firstBrace, i + 1);
        }
      }
    }
  }

  throw new Error('有効なJSONが見つかりませんでした。AIが出力したJSONをそのまま貼り付けてください。');
}

function parseTokenIndex(tokenId: string): number {
  const m = String(tokenId).trim().match(/^t(\d+)$/i);
  return m ? Number(m[1]) : -1;
}

function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9'\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolvePhraseFromTokens(
  sentence: SegmentedSentence,
  rawPhrase: Record<string, unknown>,
  warnings: string[]
): AiPhraseAlignment | null {
  const startId = typeof rawPhrase.start === 'string' ? rawPhrase.start.trim() : '';
  const endId = typeof rawPhrase.end === 'string' ? rawPhrase.end.trim() : '';
  const ja = typeof rawPhrase.ja === 'string' ? rawPhrase.ja.trim() : '';
  if (!startId || !endId || !ja) {
    warnings.push(`${sentence.id}: 語句対応の項目（start/end/ja）が不足しているためスキップしました。`);
    return null;
  }

  const startTokIdx = sentence.tokens.findIndex((t) => t.id.toLowerCase() === startId.toLowerCase());
  const endTokIdx = sentence.tokens.findIndex((t) => t.id.toLowerCase() === endId.toLowerCase());
  if (startTokIdx < 0 || endTokIdx < 0 || startTokIdx > endTokIdx) {
    const parsedS = parseTokenIndex(startId);
    const parsedE = parseTokenIndex(endId);
    warnings.push(
      `${sentence.id}: トークン範囲 (${startId}〜${endId}, idx ${parsedS}〜${parsedE}) が無効なためスキップしました。`
    );
    return null;
  }

  const startTok = sentence.tokens[startTokIdx];
  const endTok = sentence.tokens[endTokIdx];
  const actualEn = normalizeSentenceText(
    sentence.rawText.slice(
      Math.max(0, startTok.start - sentence.startOffset),
      Math.min(sentence.rawText.length, endTok.end - sentence.startOffset)
    )
  );

  // Sanity-check provided `en` against actual token slice when AI included it
  if (typeof rawPhrase.en === 'string' && rawPhrase.en.trim()) {
    const expectedNorm = normalizeForMatch(rawPhrase.en);
    const actualNorm = normalizeForMatch(actualEn);
    if (expectedNorm && actualNorm && expectedNorm !== actualNorm) {
      // Allow substring overlap (minor punctuation/article mismatch), reject wildly unrelated text
      if (!actualNorm.includes(expectedNorm) && !expectedNorm.includes(actualNorm)) {
        warnings.push(
          `${sentence.id}: 語句テキスト「${rawPhrase.en}」がトークン範囲「${actualEn}」と一致しないためスキップしました。`
        );
        return null;
      }
    }
  }

  return {
    sentenceId: sentence.id,
    startTokenId: startTok.id,
    endTokenId: endTok.id,
    startOffset: startTok.start,
    endOffset: endTok.end,
    en: actualEn,
    ja,
  };
}

/**
 * Validates and merges/replaces an imported AI translation JSON response against a document.
 * Strictly rejects mismatched `docHash` (prevents importing another document's translation).
 * Supports partial imports and reports missing sentence IDs for targeted re-export.
 */
export function parseAndValidateAiTranslationImport(params: {
  rawText: string;
  doc: Pick<DocumentItem, 'content' | 'contentHash' | 'aiTranslation'>;
  mode: 'replace' | 'merge';
}): AiTranslationImportReport {
  const { rawText, doc, mode } = params;
  const sentences = segmentEnglishDocument(doc.content);
  const sentenceById = new Map(sentences.map((s) => [s.id.toUpperCase(), s]));
  const expectedShort = getShortDocHash(doc.contentHash);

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
      importedPhraseCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: ['JSONのルート要素はオブジェクト形式である必要があります。'],
      warnings: [],
      importedSentenceCount: 0,
      importedPhraseCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];
  const warnings: string[] = [];

  // Strict docHash check to block importing translations from a different English document
  if (typeof obj.docHash === 'string' && obj.docHash.trim()) {
    const incoming = obj.docHash.trim().toLowerCase();
    const fullLower = doc.contentHash.toLowerCase();
    const shortLower = expectedShort.toLowerCase();
    if (incoming !== fullLower && incoming !== shortLower && !fullLower.startsWith(incoming)) {
      return {
        ok: false,
        errors: [
          `docHashが一致しません（この英文: ${expectedShort} / 入力JSON: ${obj.docHash.trim()}）。別の英文の翻訳結果である可能性があります。`,
        ],
        warnings: [],
        importedSentenceCount: 0,
        importedPhraseCount: 0,
        totalSentenceCount: sentences.length,
        missingSentenceIds: sentences.map((s) => s.id),
        data: null,
      };
    }
  } else {
    warnings.push('docHashが含まれていません。英文IDとの整合性を確認して取り込みました。');
  }

  const rawSentences = obj.sentences;
  if (!Array.isArray(rawSentences)) {
    return {
      ok: false,
      errors: ['"sentences" 配列が見つかりません。指定されたJSON形式か確認してください。'],
      warnings,
      importedSentenceCount: 0,
      importedPhraseCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  const now = Date.now();
  const baseSentences: Record<string, AiSentenceTranslation> =
    mode === 'merge' &&
    doc.aiTranslation &&
    doc.aiTranslation.contentHash === doc.contentHash
      ? { ...doc.aiTranslation.sentences }
      : {};

  let importedSentenceCount = 0;
  let importedPhraseCount = 0;

  for (const item of rawSentences) {
    if (!item || typeof item !== 'object') {
      warnings.push('不正な文レコード（オブジェクト以外）をスキップしました。');
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === 'string' ? rec.id.trim().toUpperCase() : '';
    const sentence = sentenceById.get(rawId);
    if (!sentence) {
      warnings.push(`存在しない文ID "${rawId || '(空)'}" をスキップしました。`);
      continue;
    }
    const ja = typeof rec.ja === 'string' ? rec.ja.trim() : '';
    if (!ja) {
      warnings.push(`${sentence.id}: 和訳（ja）が空のためスキップしました。`);
      continue;
    }

    const phraseMap = new Map<string, AiPhraseAlignment>();
    if (mode === 'merge' && baseSentences[sentence.id]) {
      for (const existing of baseSentences[sentence.id].phrases) {
        phraseMap.set(`${existing.startOffset}:${existing.endOffset}`, existing);
      }
    }

    if (Array.isArray(rec.phrases)) {
      for (const rp of rec.phrases) {
        if (!rp || typeof rp !== 'object') continue;
        const resolved = resolvePhraseFromTokens(
          sentence,
          rp as Record<string, unknown>,
          warnings
        );
        if (resolved) {
          phraseMap.set(`${resolved.startOffset}:${resolved.endOffset}`, resolved);
          importedPhraseCount++;
        }
      }
    }

    const phrases = Array.from(phraseMap.values()).sort(
      (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset
    );

    baseSentences[sentence.id] = {
      id: sentence.id,
      startOffset: sentence.startOffset,
      endOffset: sentence.endOffset,
      en: sentence.normalizedText,
      ja,
      phrases,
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
      importedPhraseCount: 0,
      totalSentenceCount: sentences.length,
      missingSentenceIds: sentences.map((s) => s.id),
      data: null,
    };
  }

  const missingSentenceIds = sentences
    .filter((s) => !baseSentences[s.id]?.ja?.trim())
    .map((s) => s.id);

  return {
    ok: true,
    errors,
    warnings,
    importedSentenceCount,
    importedPhraseCount,
    totalSentenceCount: sentences.length,
    missingSentenceIds,
    data: {
      schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
      contentHash: doc.contentHash,
      sentences: baseSentences,
      updatedAt: now,
    },
  };
}

/**
 * Parses and merges a supplemental phrase JSON response (from Stage-2 range selection prompt).
 */
export function parseAndMergePhraseSupplement(params: {
  rawText: string;
  doc: Pick<DocumentItem, 'content' | 'contentHash' | 'aiTranslation'>;
}): {
  ok: boolean;
  error?: string;
  addedPhrases: AiPhraseAlignment[];
  data: AiTranslationData | null;
} {
  const { rawText, doc } = params;
  const sentences = segmentEnglishDocument(doc.content);
  const sentenceById = new Map(sentences.map((s) => [s.id.toUpperCase(), s]));
  const expectedShort = getShortDocHash(doc.contentHash);

  let obj: Record<string, unknown>;
  try {
    const jsonStr = extractJsonFromAiOutput(rawText);
    const parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'JSONオブジェクト形式ではありません。', addedPhrases: [], data: null };
    }
    obj = parsed as Record<string, unknown>;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'JSONの解析に失敗しました。',
      addedPhrases: [],
      data: null,
    };
  }

  if (typeof obj.docHash === 'string' && obj.docHash.trim()) {
    const incoming = obj.docHash.trim().toLowerCase();
    const fullLower = doc.contentHash.toLowerCase();
    if (incoming !== fullLower && incoming !== expectedShort.toLowerCase() && !fullLower.startsWith(incoming)) {
      return {
        ok: false,
        error: `docHashが一致しません（この英文: ${expectedShort}）。`,
        addedPhrases: [],
        data: null,
      };
    }
  }

  const rawPhrases = Array.isArray(obj.phrases) ? obj.phrases : [];
  const warnings: string[] = [];
  const addedPhrases: AiPhraseAlignment[] = [];
  const now = Date.now();
  const nextSentences: Record<string, AiSentenceTranslation> =
    doc.aiTranslation && doc.aiTranslation.contentHash === doc.contentHash
      ? { ...doc.aiTranslation.sentences }
      : {};

  for (const rp of rawPhrases) {
    if (!rp || typeof rp !== 'object') continue;
    const rec = rp as Record<string, unknown>;
    const sid = typeof rec.sentenceId === 'string' ? rec.sentenceId.trim().toUpperCase() : '';
    const sentence = sentenceById.get(sid);
    if (!sentence) continue;
    const resolved = resolvePhraseFromTokens(sentence, rec, warnings);
    if (!resolved) continue;

    const existing = nextSentences[sentence.id] ?? {
      id: sentence.id,
      startOffset: sentence.startOffset,
      endOffset: sentence.endOffset,
      en: sentence.normalizedText,
      ja: '',
      phrases: [],
      updatedAt: now,
    };
    const mergedMap = new Map(
      existing.phrases.map((p) => [`${p.startOffset}:${p.endOffset}`, p])
    );
    mergedMap.set(`${resolved.startOffset}:${resolved.endOffset}`, resolved);
    nextSentences[sentence.id] = {
      ...existing,
      phrases: Array.from(mergedMap.values()).sort(
        (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset
      ),
      updatedAt: now,
    };
    addedPhrases.push(resolved);
  }

  if (addedPhrases.length === 0) {
    return {
      ok: false,
      error: warnings[0] ?? '有効な語句対応が見つかりませんでした。',
      addedPhrases: [],
      data: null,
    };
  }

  return {
    ok: true,
    addedPhrases,
    data: {
      schemaVersion: AI_TRANSLATION_SCHEMA_VERSION,
      contentHash: doc.contentHash,
      sentences: nextSentences,
      updatedAt: now,
    },
  };
}

/**
 * Finds the best phrase alignment for a selected UTF-16 `[startOffset, endOffset]` range:
 * 1. Exact span match (ignoring surrounding whitespace/punctuation via token snapping).
 * 2. Exact contiguous non-overlapping combination of 2+ stored phrases (DP cover).
 * 3. Otherwise returns `not_found` (NEVER dumps the whole sentence translation!).
 */
export function lookupRangePhraseTranslation(params: {
  doc: Pick<DocumentItem, 'content' | 'contentHash' | 'aiTranslation'>;
  sentences: SegmentedSentence[];
  startOffset: number;
  endOffset: number;
}): RangeTranslationResult {
  const { doc, sentences, startOffset, endOffset } = params;
  const query = normalizeSentenceText(doc.content.slice(startOffset, endOffset));

  const aiData = doc.aiTranslation;
  if (!aiData || aiData.contentHash !== doc.contentHash) {
    return {
      query,
      status: 'no_ai_translation',
      startOffset,
      endOffset,
      errorMessage: 'この英文にはAI翻訳データ（語句対応）がまだ登録されていません。',
    };
  }

  // Collect all stored phrase alignments overlapping the selected range
  const allPhrases: AiPhraseAlignment[] = [];
  for (const sRec of Object.values(aiData.sentences)) {
    for (const p of sRec.phrases) {
      if (p.endOffset > startOffset && p.startOffset < endOffset) {
        allPhrases.push(p);
      }
    }
  }

  // Snap requested range to first/last word tokens inside the selected slice
  let snappedStart = startOffset;
  let snappedEnd = endOffset;
  const overlappingTokens = sentences
    .flatMap((s) => s.tokens)
    .filter((t) => t.end > startOffset && t.start < endOffset);
  if (overlappingTokens.length > 0) {
    snappedStart = overlappingTokens[0].start;
    snappedEnd = overlappingTokens[overlappingTokens.length - 1].end;
  }

  // 1. Exact match (either raw or snapped token span)
  const exact = allPhrases.find(
    (p) =>
      (p.startOffset === startOffset && p.endOffset === endOffset) ||
      (p.startOffset === snappedStart && p.endOffset === snappedEnd)
  );
  if (exact) {
    return {
      query,
      status: 'exact',
      translatedText: exact.ja,
      matchedPhrases: [exact],
      startOffset: exact.startOffset,
      endOffset: exact.endOffset,
    };
  }

  // 2. Exact contiguous non-overlapping combination cover over overlappingTokens
  if (overlappingTokens.length >= 2 && allPhrases.length >= 2) {
    const tokenIndexByStart = new Map<number, number>();
    const tokenIndexByEnd = new Map<number, number>();
    overlappingTokens.forEach((t, idx) => {
      tokenIndexByStart.set(t.start, idx);
      tokenIndexByEnd.set(t.end, idx);
    });

    const edges: Array<Array<{ to: number; phrase: AiPhraseAlignment }>> = Array.from(
      { length: overlappingTokens.length },
      () => []
    );
    for (const p of allPhrases) {
      const sIdx = tokenIndexByStart.get(p.startOffset);
      const eIdx = tokenIndexByEnd.get(p.endOffset);
      if (sIdx !== undefined && eIdx !== undefined && sIdx <= eIdx) {
        edges[sIdx].push({ to: eIdx + 1, phrase: p });
      }
    }

    const n = overlappingTokens.length;
    const dp: Array<{ count: number; path: AiPhraseAlignment[] } | null> = new Array(
      n + 1
    ).fill(null);
    dp[0] = { count: 0, path: [] };

    for (let i = 0; i < n; i++) {
      const cur = dp[i];
      if (!cur) continue;
      for (const edge of edges[i]) {
        const nextCount = cur.count + 1;
        const existing = dp[edge.to];
        if (!existing || nextCount < existing.count) {
          dp[edge.to] = { count: nextCount, path: [...cur.path, edge.phrase] };
        }
      }
    }

    const cover = dp[n];
    if (cover && cover.path.length >= 2) {
      return {
        query,
        status: 'combined',
        translatedText: cover.path.map((p) => p.ja).join(' / '),
        matchedPhrases: cover.path,
        startOffset: snappedStart,
        endOffset: snappedEnd,
      };
    }
  }

  return {
    query,
    status: 'not_found',
    startOffset: snappedStart,
    endOffset: snappedEnd,
    errorMessage:
      '選択範囲に厳密に一致する語句対応が見つかりませんでした。追加翻訳プロンプトでAIに翻訳させて登録できます。',
  };
}
