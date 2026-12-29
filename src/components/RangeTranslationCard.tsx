import React, { useState } from 'react';
import { Check, ClipboardCopy, Languages, PlusCircle } from 'lucide-react';
import type { RangeTranslationResult } from '../types/models';

interface RangeTranslationCardProps {
  result: RangeTranslationResult;
  textColor?: string;
  onCopySupplementPrompt: () => Promise<boolean>;
  onSaveSupplementJson: (rawJson: string) => Promise<{ ok: boolean; message: string }>;
  onOpenAiTranslateModal: () => void;
}

/**
 * Displays Stage-2 offline AI phrase translation fallback for a selected multi-word
 * English range that had NO dictionary entry match.
 * Visually distinct from DictionaryResultsView, never offers vocabulary registration,
 * and is never included in Anki TXT exports.
 */
export const RangeTranslationCard: React.FC<RangeTranslationCardProps> = ({
  result,
  textColor,
  onCopySupplementPrompt,
  onSaveSupplementJson,
  onOpenAiTranslateModal,
}) => {
  const [copied, setCopied] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [draftJson, setDraftJson] = useState('');
  const [saving, setSaving] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const handleCopy = async () => {
    const ok = await onCopySupplementPrompt();
    if (ok) {
      setCopied(true);
      setPasteOpen(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleSave = async () => {
    if (saving || !draftJson.trim()) return;
    setSaving(true);
    setInlineError(null);
    try {
      const res = await onSaveSupplementJson(draftJson);
      if (res.ok) {
        setDraftJson('');
        setPasteOpen(false);
      } else {
        setInlineError(res.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const hasHit = result.status === 'exact' || result.status === 'combined';

  return (
    <div
      data-testid="range-translation-card"
      data-translation-status={result.status}
      className="my-2 rounded-md border border-dashed px-3.5 py-3"
      style={{
        borderColor: textColor ? `${textColor}38` : '#94A3B8',
        backgroundColor: textColor ? `${textColor}08` : 'rgba(100,116,139,0.06)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex items-center gap-1.5 font-medium opacity-80"
          style={{ fontSize: '0.78em' }}
        >
          <Languages className="h-3.5 w-3.5 shrink-0" />
          <span>
            {result.status === 'combined'
              ? 'AI和訳（語句結合・辞書未収録）'
              : 'AI和訳（辞書未収録）'}
          </span>
        </div>
        <span className="opacity-55" style={{ fontSize: '0.72em' }}>
          単語帳・Anki対象外
        </span>
      </div>

      {result.query && (
        <div className="mt-2 break-words font-medium" style={{ fontSize: '0.95em' }}>
          {result.query}
        </div>
      )}

      {hasHit && (
        <div className="mt-2">
          <div
            data-testid="range-translation-text"
            className="whitespace-pre-wrap break-words font-normal leading-relaxed"
            style={{ fontSize: '1.05em' }}
          >
            {result.translatedText}
          </div>

          {result.status === 'combined' &&
            result.matchedPhrases &&
            result.matchedPhrases.length > 1 && (
              <ul
                className="mt-2 space-y-1 border-t pt-2 opacity-80"
                style={{
                  borderColor: textColor ? `${textColor}22` : '#CBD5E1',
                  fontSize: '0.82em',
                }}
              >
                {result.matchedPhrases.map((p) => (
                  <li key={`${p.startOffset}:${p.endOffset}`} className="break-words">
                    <span className="font-medium">{p.en}</span>
                    <span className="mx-1.5 opacity-60">→</span>
                    <span>{p.ja}</span>
                  </li>
                ))}
              </ul>
            )}

          <p className="mt-2 opacity-60" style={{ fontSize: '0.74em' }}>
            辞書に一致する熟語がなかったため、インポート済みのAI語句対応を表示しています。
          </p>
        </div>
      )}

      {!hasHit && (
        <div className="mt-2 space-y-2.5" data-testid="range-translation-status">
          <p className="opacity-75" style={{ fontSize: '0.85em' }}>
            「{result.query}」は辞書にも一致する表現がありません。
            {result.errorMessage ? ` ${result.errorMessage}` : ''}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="copy-phrase-prompt-btn"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium hover:opacity-85"
              style={{ borderColor: textColor ? `${textColor}44` : '#1F2A44' }}
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  コピーしました
                </>
              ) : (
                <>
                  <ClipboardCopy className="h-3.5 w-3.5" />
                  追加翻訳プロンプトをコピー
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => setPasteOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs hover:opacity-85"
              style={{ borderColor: textColor ? `${textColor}33` : '#94A3B8' }}
            >
              <PlusCircle className="h-3.5 w-3.5" />
              結果を貼付
            </button>

            {result.status === 'no_ai_translation' && (
              <button
                type="button"
                onClick={onOpenAiTranslateModal}
                className="rounded border px-2.5 py-1 text-xs hover:opacity-85"
                style={{ borderColor: textColor ? `${textColor}33` : '#94A3B8' }}
              >
                一括AI翻訳を開く
              </button>
            )}
          </div>

          {pasteOpen && (
            <div className="space-y-1.5 pt-1">
              <textarea
                data-testid="phrase-supplement-textarea"
                value={draftJson}
                onChange={(e) => setDraftJson(e.target.value)}
                rows={4}
                placeholder="ChatGPTやGeminiが出力したJSON（コードブロック付き可）を貼り付けてください"
                className="w-full rounded border bg-transparent p-2 font-mono text-xs focus:outline-none"
                style={{ borderColor: textColor ? `${textColor}38` : '#94A3B8' }}
              />
              {inlineError && (
                <p className="text-xs text-[#B42318] dark:text-[#F87171]">{inlineError}</p>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="phrase-supplement-save-btn"
                  disabled={saving || !draftJson.trim()}
                  onClick={() => void handleSave()}
                  className="rounded bg-[#1F2A44] px-3 py-1 text-xs font-medium text-white disabled:opacity-45 dark:bg-[#3A518C]"
                >
                  {saving ? '保存中...' : '語句和訳を登録'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPasteOpen(false);
                    setInlineError(null);
                  }}
                  className="px-2 py-1 text-xs opacity-70 hover:opacity-100"
                >
                  閉じる
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
