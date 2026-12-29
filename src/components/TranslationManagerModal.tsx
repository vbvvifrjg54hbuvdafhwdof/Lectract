import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  buildFullTranslationPromptChunks,
  buildMissingSentencesPrompt,
  getShortDocHash,
  parseAndValidateAiTranslationImport,
} from '../engine/aiTranslation';
import { decodeTextBytes, detectCharset } from '../engine/charsetDetector';
import { segmentEnglishDocument } from '../engine/sentenceSegmenter';
import {
  analyzeTranslationAlignment,
  normalizeTranslationLineEndings,
} from '../engine/translation';
import type {
  AiTranslationData,
  AiTranslationImportReport,
  DocumentItem,
} from '../types/models';
import { ConfirmDialog } from './ConfirmDialog';

interface TranslationManagerModalProps {
  doc: DocumentItem;
  initialTab?: 'ai' | 'review' | 'legacy';
  onSaveAiTranslation: (data: AiTranslationData | undefined, clearLegacy?: boolean) => Promise<void>;
  onSaveLegacyTranslation: (translationText: string | undefined) => Promise<void>;
  onDeleteAllTranslations: () => Promise<void>;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const TranslationManagerModal: React.FC<TranslationManagerModalProps> = ({
  doc,
  initialTab = 'ai',
  onSaveAiTranslation,
  onSaveLegacyTranslation,
  onDeleteAllTranslations,
  onClose,
  onNotify,
}) => {
  const [tab, setTab] = useState<'ai' | 'review' | 'legacy'>(initialTab);
  const [pasteInput, setPasteInput] = useState('');
  const [importMode, setImportMode] = useState<'replace' | 'merge'>('replace');
  const [importReport, setImportReport] = useState<AiTranslationImportReport | null>(null);
  const [copiedPart, setCopiedPart] = useState<string | null>(null);
  const [expandedSentenceId, setExpandedSentenceId] = useState<string | null>(null);
  const [editingSentenceId, setEditingSentenceId] = useState<string | null>(null);
  const [editingSentenceJa, setEditingSentenceJa] = useState('');
  const [legacyDraft, setLegacyDraft] = useState(doc.translationText ?? '');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const jsonFileInputRef = useRef<HTMLInputElement | null>(null);
  const legacyFileInputRef = useRef<HTMLInputElement | null>(null);

  const sentences = useMemo(() => segmentEnglishDocument(doc.content), [doc.content]);
  const promptChunks = useMemo(
    () =>
      buildFullTranslationPromptChunks({
        docTitle: doc.title,
        contentHash: doc.contentHash,
        sentences,
      }),
    [doc.title, doc.contentHash, sentences]
  );

  const validAiData =
    doc.aiTranslation && doc.aiTranslation.contentHash === doc.contentHash
      ? doc.aiTranslation
      : undefined;

  const translatedCount = useMemo(
    () =>
      validAiData
        ? sentences.filter((s) => Boolean(validAiData.sentences[s.id]?.ja?.trim())).length
        : 0,
    [sentences, validAiData]
  );

  const phraseCount = useMemo(
    () =>
      validAiData
        ? Object.values(validAiData.sentences).reduce(
            (sum, s) => sum + (Array.isArray(s.phrases) ? s.phrases.length : 0),
            0
          )
        : 0,
    [validAiData]
  );

  const missingSentenceIds = useMemo(
    () =>
      validAiData
        ? sentences
            .filter((s) => !validAiData.sentences[s.id]?.ja?.trim())
            .map((s) => s.id)
        : sentences.map((s) => s.id),
    [sentences, validAiData]
  );

  const legacyReport = useMemo(
    () => analyzeTranslationAlignment(doc.content, legacyDraft),
    [doc.content, legacyDraft]
  );

  const hasAnyStored =
    Boolean(validAiData && translatedCount > 0) ||
    Boolean(doc.translationText && doc.translationText.trim().length > 0);

  const handleCopyChunk = async (partKey: string, text: string, label: string) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedPart(partKey);
      onNotify(`${label}をクリップボードにコピーしました。ChatGPTやGemini等に貼り付けてください。`);
      window.setTimeout(() => setCopiedPart(null), 2200);
    } else {
      onNotify('クリップボードへのコピーに失敗しました。');
    }
  };

  const handleImportAiJson = async (rawText: string) => {
    if (!rawText.trim()) {
      onNotify('AIが出力したJSONを貼り付けるか、ファイルを選択してください。');
      return;
    }
    const report = parseAndValidateAiTranslationImport({
      rawText,
      doc,
      mode: importMode,
    });
    setImportReport(report);
    if (!report.ok || !report.data) {
      onNotify(report.errors[0] || '翻訳JSONの検証に失敗しました。');
      return;
    }

    setSaving(true);
    try {
      await onSaveAiTranslation(report.data, importMode === 'replace');
      setPasteInput('');
      if (report.missingSentenceIds.length > 0) {
        onNotify(
          `${report.importedSentenceCount}文・語句${report.importedPhraseCount}件を取り込みました（未翻訳 ${report.missingSentenceIds.length}文）。`
        );
      } else {
        onNotify(
          `${report.importedSentenceCount}文・語句${report.importedPhraseCount}件をすべて取り込みました。`
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAiFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const detected = detectCharset(buf);
      const decoded = decodeTextBytes(buf, detected);
      setPasteInput(decoded);
      await handleImportAiJson(decoded);
    } catch {
      onNotify('翻訳結果ファイルの読み込みに失敗しました。');
    }
  };

  const handleLegacyFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const detected = detectCharset(buf);
      const decoded = decodeTextBytes(buf, detected);
      setLegacyDraft(normalizeTranslationLineEndings(decoded));
      onNotify(`和訳TXTを読み込みました (${file.name} / ${detected})`);
    } catch {
      onNotify('和訳TXTの読み込みに失敗しました。');
    }
  };

  const handleSaveSentenceEdit = async (sentenceId: string) => {
    if (!validAiData) return;
    const target = sentences.find((s) => s.id === sentenceId);
    if (!target) return;
    const trimmed = editingSentenceJa.trim();
    const nextSentences = { ...validAiData.sentences };
    if (!trimmed) {
      delete nextSentences[sentenceId];
    } else {
      const prev = nextSentences[sentenceId];
      nextSentences[sentenceId] = {
        id: sentenceId,
        startOffset: target.startOffset,
        endOffset: target.endOffset,
        en: target.normalizedText,
        ja: trimmed,
        phrases: prev?.phrases ?? [],
        updatedAt: Date.now(),
      };
    }
    setSaving(true);
    try {
      await onSaveAiTranslation(
        Object.keys(nextSentences).length > 0
          ? { ...validAiData, sentences: nextSentences, updatedAt: Date.now() }
          : undefined,
        false
      );
      setEditingSentenceId(null);
      onNotify(`${sentenceId} の和訳を更新しました。`);
    } finally {
      setSaving(false);
    }
  };

  const handleDeletePhrase = async (sentenceId: string, startOffset: number, endOffset: number) => {
    if (!validAiData || !validAiData.sentences[sentenceId]) return;
    const rec = validAiData.sentences[sentenceId];
    const nextPhrases = rec.phrases.filter(
      (p) => !(p.startOffset === startOffset && p.endOffset === endOffset)
    );
    const nextData: AiTranslationData = {
      ...validAiData,
      sentences: {
        ...validAiData.sentences,
        [sentenceId]: { ...rec, phrases: nextPhrases, updatedAt: Date.now() },
      },
      updatedAt: Date.now(),
    };
    setSaving(true);
    try {
      await onSaveAiTranslation(nextData, false);
      onNotify('語句対応を削除しました。');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveLegacy = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const normalized = normalizeTranslationLineEndings(legacyDraft);
      await onSaveLegacyTranslation(normalized.trim().length === 0 ? undefined : normalized);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteConfirmed = async () => {
    setConfirmDeleteOpen(false);
    if (saving) return;
    setSaving(true);
    try {
      await onDeleteAllTranslations();
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="AI翻訳・和訳管理"
      data-testid="translation-manager-modal"
    >
      <div className="flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden rounded-md border border-[#D4D4CE] bg-white text-[#14171D] shadow-xl dark:border-[#2C313C] dark:bg-[#151820] dark:text-[#E8EAF0]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#E5E5DF] px-4 py-3 dark:border-[#252A34]">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-semibold">AI翻訳・和訳管理</h2>
              <span className="rounded border border-[#D2D4D9] bg-[#F8F8F6] px-1.5 py-0.5 font-mono text-[10px] text-[#555B66] dark:border-[#323846] dark:bg-[#1E232D] dark:text-[#B0B7C5]">
                {getShortDocHash(doc.contentHash)}
              </span>
            </div>
            <div className="truncate text-xs text-[#6B707B] dark:text-[#8E96A6]">
              {doc.title} · 全{sentences.length}文 / 翻訳済{translatedCount}文 / 語句対応{phraseCount}件
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-[#5E6470] hover:bg-[#F2F2EE] dark:text-[#9AA2B2] dark:hover:bg-[#232731]"
            aria-label="閉じる"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[#E5E5DF] bg-[#F8F8F6] px-4 py-2 text-xs dark:border-[#252A34] dark:bg-[#11141B]">
          <button
            type="button"
            data-testid="tab-ai-translate"
            onClick={() => setTab('ai')}
            className={`rounded px-2.5 py-1 whitespace-nowrap ${
              tab === 'ai'
                ? 'bg-[#1F2A44] text-white dark:bg-[#3A518C]'
                : 'border border-[#D2D4D9] bg-white text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]'
            }`}
          >
            AI翻訳（プロンプト・取込）
          </button>
          <button
            type="button"
            data-testid="translation-align-tab"
            onClick={() => setTab('review')}
            className={`rounded px-2.5 py-1 whitespace-nowrap ${
              tab === 'review'
                ? 'bg-[#1F2A44] text-white dark:bg-[#3A518C]'
                : 'border border-[#D2D4D9] bg-white text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]'
            }`}
          >
            文ごとの対応確認 ({translatedCount}/{sentences.length})
          </button>
          <button
            type="button"
            data-testid="tab-legacy-translation"
            onClick={() => setTab('legacy')}
            className={`rounded px-2.5 py-1 whitespace-nowrap ${
              tab === 'legacy'
                ? 'bg-[#1F2A44] text-white dark:bg-[#3A518C]'
                : 'border border-[#D2D4D9] bg-white text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]'
            }`}
          >
            手動和訳テキスト
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
          {tab === 'ai' && (
            <div className="space-y-4">
              {/* Step 1: Copy prompt */}
              <div
                data-testid="ai-prompt-panel"
                className="rounded border border-[#E0E0DA] bg-[#F8F8F6] p-3.5 dark:border-[#2C313C] dark:bg-[#11141B]"
              >
                <div className="font-semibold text-[#14171D] dark:text-[#E8EAF0]">
                  1. 翻訳用プロンプトをコピー（API不要・無料）
                </div>
                <p className="mt-1 leading-relaxed text-[#5E6470] dark:text-[#969EAE]">
                  下のボタンを押してプロンプトをコピーし、普段お使いの ChatGPT・Gemini などに貼り付けてください。出力されたJSONをそのまま手順2に貼り付けるだけで、一文ごとの和訳と語句対応を一括登録できます。
                </p>

                <div className="mt-3 flex flex-wrap gap-2">
                  {promptChunks.map((chunk) => {
                    const key = `part-${chunk.partIndex}`;
                    const label =
                      chunk.totalParts > 1
                        ? `パート ${chunk.partIndex}/${chunk.totalParts} (${chunk.startId}〜${chunk.endId})`
                        : `AI翻訳プロンプトをコピー（全${sentences.length}文）`;
                    return (
                      <button
                        key={key}
                        type="button"
                        data-testid={
                          chunk.partIndex === 1
                            ? 'copy-ai-prompt-btn'
                            : `copy-ai-prompt-part-${chunk.partIndex}`
                        }
                        onClick={() => void handleCopyChunk(key, chunk.promptText, label)}
                        className="inline-flex items-center gap-1.5 rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
                      >
                        {copiedPart === key ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <ClipboardCopy className="h-3.5 w-3.5" />
                        )}
                        {label}
                      </button>
                    );
                  })}

                  {translatedCount > 0 && missingSentenceIds.length > 0 && (
                    <button
                      type="button"
                      data-testid="copy-missing-prompt-btn"
                      onClick={() => {
                        const prompt = buildMissingSentencesPrompt({
                          docTitle: doc.title,
                          contentHash: doc.contentHash,
                          sentences,
                          missingIds: missingSentenceIds,
                        });
                        void handleCopyChunk(
                          'missing',
                          prompt,
                          `未翻訳 ${missingSentenceIds.length}文の再出力プロンプト`
                        );
                      }}
                      className="inline-flex items-center gap-1.5 rounded border border-[#1F2A44] bg-white px-3 py-1.5 text-xs font-medium text-[#1F2A44] hover:bg-[#EEF1F7] dark:border-[#5A7BE0] dark:bg-[#161921] dark:text-[#C5D2F5]"
                    >
                      {copiedPart === 'missing' ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <ClipboardCopy className="h-3.5 w-3.5" />
                      )}
                      未翻訳のみ再出力 ({missingSentenceIds.length}文)
                    </button>
                  )}
                </div>

                {promptChunks.length > 1 && (
                  <p className="mt-2 text-[11px] text-[#6B707B] dark:text-[#8E96A6]">
                    長文のため {promptChunks.length} パートに自動分割しました。各パートには前後の文脈（参照用）が含まれています。順番に取り込む場合は「差分統合」を選択してください。
                  </p>
                )}
              </div>

              {/* Step 2: Import AI output */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-[#14171D] dark:text-[#E8EAF0]">
                    2. AIが出力した翻訳JSONを取り込む
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      ref={jsonFileInputRef}
                      data-testid="ai-json-file-input"
                      type="file"
                      accept=".json,.txt,application/json,text/plain"
                      onChange={(e) => void handleAiFileSelected(e)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => jsonFileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded border border-[#D2D4D9] bg-white px-2.5 py-1 text-xs text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]"
                    >
                      <Upload className="h-3.5 w-3.5" />
                      JSON / TXT読込
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-[11px]">
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name="ai-import-mode"
                      checked={importMode === 'replace'}
                      onChange={() => setImportMode('replace')}
                      className="accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <span>一括置換（既存の和訳をすべて置き換え）</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name="ai-import-mode"
                      checked={importMode === 'merge'}
                      onChange={() => setImportMode('merge')}
                      className="accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <span>差分統合（パート分割・未翻訳分を追加）</span>
                  </label>
                </div>

                <textarea
                  data-testid="ai-json-textarea"
                  value={pasteInput}
                  onChange={(e) => setPasteInput(e.target.value)}
                  rows={8}
                  placeholder="ChatGPTやGeminiの回答（```json ... ``` で囲まれた形式でもそのまま可）をここに貼り付けてください"
                  className="w-full resize-y rounded border border-[#D2D4D9] bg-white p-3 font-mono text-xs leading-relaxed focus:border-[#1F2A44] focus:outline-none dark:border-[#323846] dark:bg-[#0F1115] dark:focus:border-[#5A7BE0]"
                />

                <div className="flex items-center justify-end">
                  <button
                    type="button"
                    data-testid="ai-json-import-btn"
                    disabled={saving || !pasteInput.trim()}
                    onClick={() => void handleImportAiJson(pasteInput)}
                    className="rounded bg-[#1F2A44] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-45 dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
                  >
                    {saving ? '検証・保存中...' : '検証して保存'}
                  </button>
                </div>
              </div>

              {/* Validation Report */}
              {importReport && (
                <div
                  data-testid="ai-import-report"
                  className={`rounded border p-3 text-xs ${
                    importReport.ok
                      ? 'border-[#A7D7B9] bg-[#F1FAF4] text-[#185A34] dark:border-[#2C593D] dark:bg-[#122419] dark:text-[#86EFAC]'
                      : 'border-[#E5B4B4] bg-[#FDF2F2] text-[#9E2A2B] dark:border-[#5C292C] dark:bg-[#241517] dark:text-[#FCA5A5]'
                  }`}
                >
                  {importReport.ok ? (
                    <div className="space-y-1">
                      <div className="font-semibold">
                        取り込み完了: {importReport.importedSentenceCount}文 / 語句対応{' '}
                        {importReport.importedPhraseCount}件
                      </div>
                      {importReport.missingSentenceIds.length > 0 && (
                        <div className="text-[11px]">
                          未翻訳の文 ({importReport.missingSentenceIds.length}件):{' '}
                          {importReport.missingSentenceIds.join(', ')}
                          （「未翻訳のみ再出力」ボタンで残りのみコピーできます）
                        </div>
                      )}
                    </div>
                  ) : (
                    <ul className="list-disc space-y-0.5 pl-4">
                      {importReport.errors.map((err, i) => (
                        <li key={i}>{err}</li>
                      ))}
                    </ul>
                  )}
                  {importReport.warnings.length > 0 && (
                    <ul className="mt-2 list-disc space-y-0.5 border-t border-current/20 pt-2 pl-4 text-[11px] opacity-90">
                      {importReport.warnings.slice(0, 8).map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                      {importReport.warnings.length > 8 && (
                        <li>ほか {importReport.warnings.length - 8} 件の警告</li>
                      )}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'review' && (
            <div className="space-y-2">
              {sentences.length === 0 ? (
                <p className="py-6 text-center text-[#6B707B] dark:text-[#8E96A6]">
                  分割できる英文が見つかりません。
                </p>
              ) : (
                sentences.map((s) => {
                  const rec = validAiData?.sentences[s.id];
                  const isExpanded = expandedSentenceId === s.id;
                  const isEditing = editingSentenceId === s.id;
                  return (
                    <div
                      key={s.id}
                      className="rounded border border-[#E0E0DA] bg-white p-3 dark:border-[#2C313C] dark:bg-[#11141B]"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-[11px] font-semibold text-[#1F2A44] dark:text-[#9CB3F0]">
                              {s.id}
                            </span>
                            {rec ? (
                              <span className="text-[11px] text-[#1B6E42] dark:text-[#6EE7A8]">
                                翻訳済
                              </span>
                            ) : (
                              <span className="text-[11px] text-[#9E6A03] dark:text-[#F5D27E]">
                                未翻訳
                              </span>
                            )}
                            {rec && rec.phrases.length > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedSentenceId(isExpanded ? null : s.id)
                                }
                                className="inline-flex items-center gap-0.5 text-[11px] text-[#555B66] hover:underline dark:text-[#9CA3B0]"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="h-3 w-3" />
                                ) : (
                                  <ChevronRight className="h-3 w-3" />
                                )}
                                語句対応 {rec.phrases.length}件
                              </button>
                            )}
                          </div>
                          <div className="mt-1 break-words text-[#14171D] dark:text-[#E8EAF0]">
                            {s.normalizedText}
                          </div>
                        </div>
                        {validAiData && !isEditing && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingSentenceId(s.id);
                              setEditingSentenceJa(rec?.ja ?? '');
                            }}
                            className="shrink-0 rounded border border-[#D2D4D9] px-2 py-0.5 text-[11px] hover:bg-[#EFEFEA] dark:border-[#323846] dark:hover:bg-[#232731]"
                          >
                            編集
                          </button>
                        )}
                      </div>

                      {isEditing ? (
                        <div className="mt-2 space-y-1.5">
                          <textarea
                            value={editingSentenceJa}
                            onChange={(e) => setEditingSentenceJa(e.target.value)}
                            rows={2}
                            className="w-full rounded border border-[#1F2A44] bg-white p-2 text-xs dark:border-[#5A7BE0] dark:bg-[#0F1115]"
                          />
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void handleSaveSentenceEdit(s.id)}
                              className="rounded bg-[#1F2A44] px-2.5 py-1 text-[11px] font-medium text-white dark:bg-[#3A518C]"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingSentenceId(null)}
                              className="px-2 py-1 text-[11px] text-[#6B707B]"
                            >
                              キャンセル
                            </button>
                          </div>
                        </div>
                      ) : rec?.ja ? (
                        <div className="mt-1.5 break-words border-l-2 border-[#1F2A44]/25 pl-2.5 text-[#3F4552] dark:border-[#5A7BE0]/40 dark:text-[#B8BFCC]">
                          {rec.ja}
                        </div>
                      ) : null}

                      {isExpanded && rec && rec.phrases.length > 0 && (
                        <ul className="mt-2 space-y-1 border-t border-[#ECECE6] pt-2 dark:border-[#252A34]">
                          {rec.phrases.map((p) => (
                            <li
                              key={`${p.startOffset}:${p.endOffset}`}
                              className="flex items-start justify-between gap-2 text-[11px]"
                            >
                              <div className="min-w-0 break-words">
                                <span className="font-mono opacity-60">
                                  [{p.startTokenId}–{p.endTokenId}]
                                </span>{' '}
                                <span className="font-medium">{p.en}</span>
                                <span className="mx-1.5 opacity-50">→</span>
                                <span>{p.ja}</span>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleDeletePhrase(s.id, p.startOffset, p.endOffset)
                                }
                                className="shrink-0 text-[#9E2A2B] opacity-70 hover:opacity-100 dark:text-[#FCA5A5]"
                                title="この語句対応を削除"
                              >
                                削除
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {tab === 'legacy' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[#6B707B] dark:text-[#8E96A6]">
                  行（Enter）単位で対応付ける手動和訳テキスト（TXT読込・直接編集）。AI翻訳が登録済みの場合はAI翻訳が優先表示されます。
                </p>
                <div className="flex items-center gap-2">
                  <input
                    ref={legacyFileInputRef}
                    data-testid="translation-file-input"
                    type="file"
                    accept=".txt,text/plain"
                    onChange={(e) => void handleLegacyFileSelected(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => legacyFileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded border border-[#D2D4D9] bg-white px-2.5 py-1 text-xs text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    TXT読込
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 tabular-nums text-[#5E6470] dark:text-[#9AA2B2]">
                <span data-testid="translation-line-counts">
                  英文 {legacyReport.enLineCount}行 / 和訳 {legacyReport.jaLineCount}行
                </span>
                {legacyReport.jaLineCount > 0 && !legacyReport.hasMismatch && (
                  <span className="inline-flex items-center gap-0.5 text-[#1B6E42] dark:text-[#6EE7A8]">
                    <Check className="h-3.5 w-3.5" />
                    一致
                  </span>
                )}
              </div>

              {legacyReport.hasMismatch && (
                <div
                  data-testid="translation-mismatch-warning"
                  className="flex items-start gap-2 rounded border border-[#E7C98A] bg-[#FFF8E8] px-3 py-2 text-xs text-[#7A5200] dark:border-[#6A521E] dark:bg-[#261E0E] dark:text-[#F5D27E]"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    英文と和訳の行数が一致していません（差分:{' '}
                    {legacyReport.delta > 0 ? `+${legacyReport.delta}` : legacyReport.delta}
                    行）。空行を含めて改行（\n）単位で対応させてください。
                  </span>
                </div>
              )}

              <textarea
                data-testid="translation-textarea"
                value={legacyDraft}
                onChange={(e) => setLegacyDraft(e.target.value)}
                rows={10}
                placeholder="1行目の和訳&#10;2行目の和訳"
                className="w-full resize-y rounded border border-[#D2D4D9] bg-white p-3 text-sm leading-relaxed focus:border-[#1F2A44] focus:outline-none dark:border-[#323846] dark:bg-[#0F1115] dark:focus:border-[#5A7BE0]"
              />

              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="translation-save-btn"
                  disabled={saving}
                  onClick={() => void handleSaveLegacy()}
                  className="rounded bg-[#1F2A44] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-50 dark:bg-[#3A518C]"
                >
                  手動和訳を保存
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[#E5E5DF] bg-[#F8F8F6] px-4 py-3 dark:border-[#252A34] dark:bg-[#11141B]">
          <div>
            {hasAnyStored && (
              <button
                type="button"
                data-testid="translation-delete-btn"
                onClick={() => setConfirmDeleteOpen(true)}
                disabled={saving}
                className="inline-flex items-center gap-1 rounded border border-[#D4A5A5] px-3 py-1.5 text-xs text-[#9E2A2B] hover:bg-[#FDF2F2] disabled:opacity-50 dark:border-[#5C292C] dark:text-[#FCA5A5] dark:hover:bg-[#241517]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                和訳を削除
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-[#D2D4D9] bg-white px-4 py-1.5 text-xs text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#232731]"
          >
            閉じる
          </button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="和訳を削除"
        message="この英文に登録されている和訳データ（AI翻訳・語句対応・手動和訳）をすべて削除しますか？英文本文や単語帳データは変更されません。"
        confirmLabel="削除する"
        destructive
        onConfirm={() => void handleDeleteConfirmed()}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </div>
  );
};
