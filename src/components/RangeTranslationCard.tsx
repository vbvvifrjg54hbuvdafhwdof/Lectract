import React from 'react';
import { Download, Languages, Loader2, RefreshCw } from 'lucide-react';
import { getTranslationModelOption } from '../engine/translationModels';
import { useTranslationState } from '../engine/translationService';
import type { RangeTranslationResult } from '../types/models';

interface RangeTranslationCardProps {
  result: RangeTranslationResult;
  textColor?: string;
  onDownloadModel: () => void;
  onRetry: () => void;
}

/**
 * Displays Stage-2 automatic translation fallback for a selected multi-word English range
 * that had NO dictionary entry match.
 * Visually distinct from DictionaryResultsView, never offers vocabulary registration,
 * and is never included in Anki TXT exports.
 */
export const RangeTranslationCard: React.FC<RangeTranslationCardProps> = ({
  result,
  textColor,
  onDownloadModel,
  onRetry,
}) => {
  const { downloadingModelId, downloadProgress } = useTranslationState();
  const model = getTranslationModelOption(result.modelId);
  const isDownloadingThis = downloadingModelId === result.modelId;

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
          <span>自動翻訳（辞書未収録）</span>
        </div>
        <span className="font-mono opacity-55" style={{ fontSize: '0.72em' }}>
          {model.name}
          {result.status === 'ok' && result.elapsedMs !== undefined
            ? ` · ${result.elapsedMs}ms`
            : ''}
        </span>
      </div>

      {result.query && (
        <div
          className="mt-2 font-medium break-words"
          style={{ fontSize: '0.95em' }}
        >
          {result.query}
        </div>
      )}

      {result.status === 'loading' && (
        <div
          className="mt-2 inline-flex items-center gap-1.5 opacity-75"
          style={{ fontSize: '0.88em' }}
          data-testid="range-translation-loading"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>選択範囲を自動翻訳中...</span>
        </div>
      )}

      {result.status === 'ok' && (
        <div className="mt-2">
          <div
            data-testid="range-translation-text"
            className="whitespace-pre-wrap break-words font-normal leading-relaxed"
            style={{ fontSize: '1.04em' }}
          >
            {result.translatedText}
          </div>
          <p className="mt-2 opacity-60" style={{ fontSize: '0.74em' }}>
            辞書に見つからなかった語句のオフライン自動翻訳です（単語帳・Anki出力には登録されません）。
          </p>
        </div>
      )}

      {result.status === 'model_not_cached' && (
        <div className="mt-2 space-y-2" data-testid="range-translation-status">
          <p className="opacity-75" style={{ fontSize: '0.85em' }}>
            「{result.query}」は辞書に該当がありません。自動翻訳モデル（{model.approxSizeLabel}）が未取得のため、和訳を表示できません。
          </p>
          {isDownloadingThis ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs opacity-80">
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  翻訳モデルを取得中...
                </span>
                <span className="tabular-nums">{downloadProgress?.progress ?? 0}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded bg-black/10 dark:bg-white/15">
                <div
                  className="h-full bg-[#1F2A44] transition-all dark:bg-[#5A7BE0]"
                  style={{ width: `${downloadProgress?.progress ?? 0}%` }}
                />
              </div>
            </div>
          ) : (
            <button
              type="button"
              data-testid="range-translation-download-btn"
              onClick={onDownloadModel}
              className="inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium hover:opacity-85"
              style={{
                borderColor: textColor ? `${textColor}44` : '#1F2A44',
              }}
            >
              <Download className="h-3.5 w-3.5" />
              翻訳モデルを取得して翻訳
            </button>
          )}
        </div>
      )}

      {result.status === 'offline' && (
        <p
          className="mt-2 opacity-75"
          style={{ fontSize: '0.85em' }}
          data-testid="range-translation-status"
        >
          「{result.query}」は辞書に該当がありません。現在オフラインかつ自動翻訳モデルが未取得のため、和訳を表示できません。
        </p>
      )}

      {result.status === 'error' && (
        <div className="mt-2 space-y-2" data-testid="range-translation-status">
          <p className="text-[#B42318] dark:text-[#F87171]" style={{ fontSize: '0.85em' }}>
            自動翻訳に失敗しました: {result.errorMessage || '不明なエラー'}
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs hover:opacity-85"
            style={{
              borderColor: textColor ? `${textColor}44` : '#9CA3AF',
            }}
          >
            <RefreshCw className="h-3 w-3" />
            再試行
          </button>
        </div>
      )}
    </div>
  );
};
