import React, { useState } from 'react';
import { Check, ClipboardCopy, Languages } from 'lucide-react';
import type { RangeTranslationResult } from '../types/models';

interface RangeTranslationCardProps {
  result: RangeTranslationResult;
  textColor?: string;
  onCopySelectionPrompt: () => Promise<boolean>;
  onOpenAiTranslateModal: () => void;
}

/**
 * Displays the Stage-2 fallback card when a selected multi-word English range has no
 * dictionary idiom match. Shows the saved translation of the containing sentence as
 * reference only, plus an optional on-demand prompt copy button for the selected phrase.
 * Visually distinct from DictionaryResultsView, never registers words, and never exports to Anki.
 */
export const RangeTranslationCard: React.FC<RangeTranslationCardProps> = ({
  result,
  textColor,
  onCopySelectionPrompt,
  onOpenAiTranslateModal,
}) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await onCopySelectionPrompt();
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  const hasSentenceRef = result.status === 'sentence_reference' && Boolean(result.sentenceJa);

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
            {hasSentenceRef ? 'AI和訳（一文全体の参考訳）' : 'AI和訳（辞書未収録）'}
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

      {hasSentenceRef ? (
        <div className="mt-2 space-y-1.5">
          <div
            data-testid="range-translation-text"
            className="whitespace-pre-wrap break-words font-normal leading-relaxed"
            style={{ fontSize: '1.02em' }}
          >
            {result.sentenceJa}
          </div>
          <p className="opacity-60" style={{ fontSize: '0.74em' }}>
            選択範囲に一致する熟語が辞書になかったため、該当する一文（ID: {result.sentenceId}）の和訳を参考表示しています。
          </p>
        </div>
      ) : (
        <p className="mt-2 opacity-75" style={{ fontSize: '0.85em' }} data-testid="range-translation-status">
          「{result.query}」に一致する熟語は辞書になく、保存済みの和訳もありません。
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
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
              選択範囲だけ追加翻訳プロンプトをコピー
            </>
          )}
        </button>

        {!hasSentenceRef && (
          <button
            type="button"
            onClick={onOpenAiTranslateModal}
            className="rounded border px-2.5 py-1 text-xs hover:opacity-85"
            style={{ borderColor: textColor ? `${textColor}33` : '#94A3B8' }}
          >
            AI翻訳を開く
          </button>
        )}
      </div>
    </div>
  );
};
