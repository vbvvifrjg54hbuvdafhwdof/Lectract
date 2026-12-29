import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Download, RefreshCw, ShieldCheck, X } from 'lucide-react';
import { PWAInstallCard } from '../components/PWAInstallCard';
import {
  isFullDictionaryCached,
  preloadAllBundledShards,
} from '../engine/dictionaryStore';
import {
  formatBytes,
  requestPersistentStorage,
  type OfflineReadinessReport,
} from '../engine/offlineStorage';
import {
  TRANSLATION_MODELS,
  getTranslationModelOption,
} from '../engine/translationModels';
import {
  deleteTranslationModelCache,
  downloadTranslationModel,
  isTranslationModelCached,
  useTranslationState,
} from '../engine/translationService';
import type { AppPreferences, DictionaryMetaJson, ThemeMode } from '../types/models';

interface GlobalSettingsScreenProps {
  prefs: AppPreferences;
  bundledMeta: DictionaryMetaJson | null;
  onUpdatePrefs: (patch: Partial<AppPreferences>) => Promise<void>;
  onBack: () => void;
  onOpenGlobalDisplaySettings: () => void;
  onOpenDictionaryManager: () => void;
  onOpenFontManager: () => void;
  onOpenBackupRestore: () => void;
  onMetaUpdated?: (meta: DictionaryMetaJson) => void;
  onNotify: (msg: string) => void;
}

export const GlobalSettingsScreen: React.FC<GlobalSettingsScreenProps> = ({
  prefs,
  bundledMeta,
  onUpdatePrefs,
  onBack,
  onOpenGlobalDisplaySettings,
  onOpenDictionaryManager,
  onOpenFontManager,
  onOpenBackupRestore,
  onMetaUpdated,
  onNotify,
}) => {
  const [longPressInput, setLongPressInput] = useState(String(prefs.longPressMs));
  const [cacheState, setCacheState] = useState<OfflineReadinessReport | null>(null);
  const [preloading, setPreloading] = useState(false);
  const [preloadLabel, setPreloadLabel] = useState('');
  const [preloadProgress, setPreloadProgress] = useState(0);
  const [requestingPersist, setRequestingPersist] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setLongPressInput(String(prefs.longPressMs));
  }, [prefs.longPressMs]);

  const refreshCacheState = useCallback(async () => {
    try {
      const report = await isFullDictionaryCached();
      setCacheState(report);
    } catch {
      // Keep prior state on transient failure
    }
  }, []);

  const txState = useTranslationState();
  const selectedModel = getTranslationModelOption(prefs.translationModelId);

  useEffect(() => {
    void refreshCacheState();
    for (const m of TRANSLATION_MODELS) {
      void isTranslationModelCached(m.id);
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [refreshCacheState]);

  const handleDownloadTxModel = async (modelId: string) => {
    const opt = getTranslationModelOption(modelId);
    try {
      const ok = await downloadTranslationModel(opt.id);
      if (ok) {
        await refreshCacheState();
        onNotify(`翻訳モデル「${opt.name}」を端末内に保存しました。`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '翻訳モデルの取得に失敗しました。');
    }
  };

  const handleDeleteTxModel = async (modelId: string) => {
    const opt = getTranslationModelOption(modelId);
    try {
      await deleteTranslationModelCache(opt.id);
      await refreshCacheState();
      onNotify(`翻訳モデル「${opt.name}」のキャッシュを削除しました。`);
    } catch {
      onNotify('翻訳モデルの削除に失敗しました。');
    }
  };

  const commitLongPress = (raw: string) => {
    setLongPressInput(raw);
    const n = Math.round(Number(raw));
    if (Number.isFinite(n) && n >= 1) {
      void onUpdatePrefs({ longPressMs: n });
    }
  };

  const handlePreloadAll = async () => {
    const controller = new AbortController();
    abortRef.current = controller;
    setPreloading(true);
    setPreloadProgress(0);
    setPreloadLabel('準備中...');
    try {
      const meta = await preloadAllBundledShards((done, total, label) => {
        setPreloadProgress(total > 0 ? Math.round((done / total) * 100) : 0);
        setPreloadLabel(label);
      }, controller.signal);
      onMetaUpdated?.(meta);
      await refreshCacheState();
      onNotify(`内蔵辞書データ（${meta.version}）を端末内に保存・検証しました。`);
    } catch (err) {
      await refreshCacheState();
      onNotify(err instanceof Error ? err.message : '辞書キャッシュの保存に失敗しました。');
    } finally {
      setPreloading(false);
      abortRef.current = null;
    }
  };

  const handleRequestPersist = async () => {
    setRequestingPersist(true);
    try {
      const status = await requestPersistentStorage();
      await refreshCacheState();
      if (status.persisted) {
        onNotify('永続ストレージ保護（persist）が有効になりました。');
      } else {
        onNotify('ブラウザが永続ストレージ保護を許可しませんでした。定期的なバックアップを推奨します。');
      }
    } finally {
      setRequestingPersist(false);
    }
  };

  const dictComplete = cacheState?.dictComplete ?? false;
  const integrityOk = cacheState?.storedIntegrityVerified ?? false;
  const hasCorrupted = Boolean(cacheState?.corruptedKeys && cacheState.corruptedKeys.length > 0);
  const updateAvailable = cacheState?.updateAvailable ?? false;
  const transferSizeLabel = bundledMeta
    ? formatBytes(bundledMeta.grandTotalGz)
    : '約9.2 MB';

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      <header className="shrink-0 border-b border-[#E2E2DC] bg-[#F8F8F6] dark:border-[#242934] dark:bg-[#0F1115]">
        <div className="mx-auto flex h-14 max-w-4xl items-center gap-2 px-4">
          <button
            type="button"
            onClick={onBack}
            className="rounded p-2 hover:bg-[#ECECE6] dark:hover:bg-[#1E232D]"
            title="戻る"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <h1 className="text-base font-semibold">共通設定</h1>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-4 pb-10">
        <div className="mx-auto max-w-4xl">
          {/* App Theme (independent from reader/dict colors) */}
          <div className="border-b border-[#E5E5DF] py-4 dark:border-[#252A34]">
            <div className="text-sm font-medium">アプリ全体のテーマ</div>
            <p className="mt-1 text-xs text-[#6B707B] dark:text-[#8E96A6]">
              ライブラリ・設定画面の外観を切り替えます（英文・辞書の色設定とは独立しています）。
            </p>
            <div className="mt-3 flex gap-2">
              {(
                [
                  { id: 'light', label: 'ライト' },
                  { id: 'dark', label: 'ダーク' },
                  { id: 'system', label: 'システム連動' },
                ] as Array<{ id: ThemeMode; label: string }>
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => void onUpdatePrefs({ themeMode: m.id })}
                  className={`whitespace-nowrap shrink-0 rounded border px-3.5 py-1.5 text-xs font-medium ${
                    prefs.themeMode === m.id
                      ? 'border-[#1F2A44] bg-[#1F2A44] text-white dark:border-[#3A518C] dark:bg-[#3A518C]'
                      : 'border-[#D2D4D9] bg-white text-[#32363F] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Long-press duration (1ms precision) */}
          <div className="border-b border-[#E5E5DF] py-4 dark:border-[#252A34]">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-medium">長押し判定時間 (ms)</div>
                <p className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                  1ms単位で直接入力できます（初期値: 500ms）。
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={longPressInput}
                  onChange={(e) => commitLongPress(e.target.value)}
                  onBlur={() => setLongPressInput(String(prefs.longPressMs))}
                  className="w-20 rounded border border-[#D2D4D9] bg-white px-2 py-1 text-right text-sm tabular-nums dark:border-[#323846] dark:bg-[#12151B]"
                />
                <span className="text-xs text-[#6B707B] dark:text-[#8E96A6]">ms</span>
              </div>
            </div>
            <div className="mt-3 flex items-center gap-3">
              <span className="w-8 text-[11px] tabular-nums text-[#6B707B]">100</span>
              <input
                type="range"
                min={100}
                max={1500}
                step={10}
                value={Math.max(100, Math.min(1500, prefs.longPressMs))}
                onChange={(e) => void onUpdatePrefs({ longPressMs: Number(e.target.value) })}
                className="h-1.5 flex-1 accent-[#1F2A44] dark:accent-[#5A7BE0]"
              />
              <span className="w-10 text-right text-[11px] tabular-nums text-[#6B707B]">1500</span>
            </div>
          </div>

          {/* Haptic Feedback */}
          <div className="border-b border-[#E5E5DF] py-4 dark:border-[#252A34]">
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <div>
                <div className="text-sm font-medium">長押し検索時の振動</div>
                <p className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                  対応端末で辞書ヒット時に短く振動させます。
                </p>
              </div>
              <input
                type="checkbox"
                checked={prefs.hapticFeedback}
                onChange={(e) => void onUpdatePrefs({ hapticFeedback: e.target.checked })}
                className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
              />
            </label>
          </div>

          {/* Offline readiness: Service Worker, App Shell, Bundled Dictionary, StorageManager */}
          <div className="border-b border-[#E5E5DF] py-4 dark:border-[#252A34]">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-medium">完全オフライン保存状態</div>
                <p className="mt-1 text-xs leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
                  {cacheState
                    ? cacheState.offlineReady
                      ? 'アプリ本体・辞書ともに端末内へ保存済みです（オフライン動作準備完了）。'
                      : hasCorrupted
                        ? '保存済み辞書データの整合性異常を検出しました。再保存を実行してください。'
                        : 'オフラインで全機能を使うには、以下の各項目の準備完了が必要です。'
                    : '確認中...'}
                </p>
              </div>
              <button
                type="button"
                data-testid="preload-dict-btn"
                disabled={preloading || (dictComplete && integrityOk && !updateAvailable)}
                onClick={() => void handlePreloadAll()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-45 dark:bg-[#3A518C]"
              >
                {updateAvailable || hasCorrupted ? (
                  <RefreshCw className="h-3.5 w-3.5" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {preloading
                  ? '保存中...'
                  : updateAvailable
                    ? '更新を適用'
                    : hasCorrupted
                      ? '再保存'
                      : dictComplete && integrityOk
                        ? '保存済み'
                        : '一括保存'}
              </button>
            </div>

            {cacheState && (
              <div className="mt-3 space-y-2 rounded border border-[#E0E0DA] bg-white p-3 text-xs dark:border-[#2C313C] dark:bg-[#151820]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">Service Worker</span>
                  <span className="font-medium">
                    {cacheState.swActive ? '有効' : '未有効（初回オンライン読込・再読込後に有効化）'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">アプリ本体（App Shell）</span>
                  <span className="font-medium">
                    {cacheState.appShellCached ? 'キャッシュ済み' : '未確認'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">
                    内蔵辞書（圧縮転送 {transferSizeLabel}）
                  </span>
                  <span className="font-medium tabular-nums">
                    {cacheState.cachedShards}/{cacheState.totalShards} 分割
                    {cacheState.hasInflections ? ' · 活用形済' : ' · 活用形未'}
                    {cacheState.hasIdioms ? ' · 熟語済' : ' · 熟語未'}
                    {cacheState.hasVariants !== undefined
                      ? cacheState.hasVariants
                        ? ' · 異綴参照済'
                        : ' · 異綴参照未'
                      : ''}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">辞書整合性検証</span>
                  <span className={`font-medium ${hasCorrupted ? 'text-[#B42318] dark:text-[#F87171]' : ''}`}>
                    {cacheState.storedIntegrityVerified
                      ? '検証済み'
                      : hasCorrupted
                        ? `異常検出 (${cacheState.corruptedKeys!.length}件)`
                        : '未検証'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">辞書バージョン</span>
                  <span className="font-mono text-[11px]">
                    {cacheState.activeVersion ?? '未保存'}
                    {updateAvailable && cacheState.latestMetaVersion
                      ? ` → 最新 ${cacheState.latestMetaVersion}`
                      : ''}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#ECECE6] pt-2 dark:border-[#252A34]">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">ストレージ使用量</span>
                  <span className="font-medium tabular-nums">
                    {cacheState.storage.supported
                      ? `${formatBytes(cacheState.storage.usageBytes)} / ${formatBytes(cacheState.storage.quotaBytes)}`
                      : '非対応ブラウザ'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[#6B707B] dark:text-[#8E96A6]">永続ストレージ保護 (persist)</span>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">
                      {!cacheState.storage.supported
                        ? '非対応'
                        : cacheState.storage.persisted
                          ? '保護済み'
                          : '未保護'}
                    </span>
                    {cacheState.storage.supported && !cacheState.storage.persisted && (
                      <button
                        type="button"
                        disabled={requestingPersist}
                        onClick={() => void handleRequestPersist()}
                        className="inline-flex items-center gap-1 rounded border border-[#D2D4D9] bg-[#F8F8F6] px-2 py-0.5 text-[11px] font-medium hover:bg-[#ECECE6] disabled:opacity-50 dark:border-[#323846] dark:bg-[#1E232D] dark:hover:bg-[#272D3A]"
                      >
                        <ShieldCheck className="h-3 w-3" />
                        {requestingPersist ? '要求中...' : '保護を要求'}
                      </button>
                    )}
                  </div>
                </div>
                {cacheState.storage.warning && (
                  <p className="rounded border border-[#E0D4A8] bg-[#FCF9EC] p-2 text-[11px] leading-relaxed text-[#6B571A] dark:border-[#4C4223] dark:bg-[#201D14] dark:text-[#E5CFA0]">
                    {cacheState.storage.warning}
                  </p>
                )}
              </div>
            )}

            {preloading && (
              <div className="mt-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate text-[#6B707B] dark:text-[#8E96A6]">
                    {preloadLabel} ({preloadProgress}%)
                  </span>
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    className="inline-flex shrink-0 items-center gap-1 text-[#B42318] dark:text-[#F87171]"
                  >
                    <X className="h-3.5 w-3.5" />
                    キャンセル
                  </button>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-[#E0E0DA] dark:bg-[#242934]">
                  <div
                    className="h-full bg-[#1F2A44] transition-all dark:bg-[#5A7BE0]"
                    style={{ width: `${preloadProgress}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Offline EN->JA Auto Translation Model Settings */}
          <div
            data-testid="translation-model-settings"
            className="border-b border-[#E5E5DF] py-4 dark:border-[#252A34]"
          >
            <div className="text-sm font-medium">自動翻訳（オフラインAI）</div>
            <p className="mt-1 text-xs leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
              ブラウザ内で動作する英日翻訳モデル（APIキー不要・利用回数上限なし）。一度取得すればオフラインで英文の自動和訳および複数語句の補助翻訳に使用できます。
            </p>

            <div className="mt-3 space-y-2">
              {TRANSLATION_MODELS.map((model) => {
                const isSelected = selectedModel.id === model.id;
                const isCached = Boolean(txState.cachedModels[model.id]);
                const isDownloading = txState.downloadingModelId === model.id;
                return (
                  <div
                    key={model.id}
                    className={`rounded border p-3 text-xs ${
                      isSelected
                        ? 'border-[#1F2A44] bg-white dark:border-[#5A7BE0] dark:bg-[#151A26]'
                        : 'border-[#E0E0DA] bg-white/70 dark:border-[#2C313C] dark:bg-[#151820]'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                        <input
                          type="radio"
                          name="translation-model"
                          checked={isSelected}
                          onChange={() => void onUpdatePrefs({ translationModelId: model.id })}
                          className="mt-0.5 accent-[#1F2A44] dark:accent-[#5A7BE0]"
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 font-medium">
                            <span>{model.name}</span>
                            <span className="rounded border border-[#D2D4D9] bg-[#F8F8F6] px-1.5 py-0.5 text-[10px] font-normal dark:border-[#323846] dark:bg-[#1E232D]">
                              {model.badge}
                            </span>
                            <span className="tabular-nums text-[11px] font-normal text-[#6B707B] dark:text-[#8E96A6]">
                              {model.approxSizeLabel}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[11px] leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
                            {model.accuracyNote}
                          </p>
                          <div className="mt-0.5 text-[11px] text-[#5E6470] dark:text-[#969EAE]">
                            {model.memoryNote}
                          </div>
                        </div>
                      </label>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {isCached ? (
                          <>
                            <span className="text-[11px] font-medium text-[#1B6E42] dark:text-[#6EE7A8]">
                              保存済み
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleDeleteTxModel(model.id)}
                              className="rounded border border-[#D2D4D9] px-2 py-1 text-[11px] text-[#9E2A2B] hover:bg-[#FDF2F2] dark:border-[#323846] dark:text-[#FCA5A5] dark:hover:bg-[#241517]"
                            >
                              削除
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={isDownloading || Boolean(txState.downloadingModelId)}
                            onClick={() => void handleDownloadTxModel(model.id)}
                            className="inline-flex items-center gap-1 rounded bg-[#1F2A44] px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-45 dark:bg-[#3A518C]"
                          >
                            <Download className="h-3 w-3" />
                            {isDownloading ? '取得中...' : '取得'}
                          </button>
                        )}
                      </div>
                    </div>

                    {isDownloading && txState.downloadProgress && (
                      <div className="mt-2.5">
                        <div className="flex items-center justify-between text-[11px] text-[#555B66] dark:text-[#9CA3B0]">
                          <span className="truncate">
                            {txState.downloadProgress.file || 'モデルデータを取得中...'}
                          </span>
                          <span className="tabular-nums">
                            {txState.downloadProgress.progress}%
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-[#E0E0DA] dark:bg-[#242934]">
                          <div
                            className="h-full bg-[#1F2A44] transition-all dark:bg-[#5A7BE0]"
                            style={{ width: `${txState.downloadProgress.progress}%` }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {txState.lastError && (
              <p className="mt-2 text-xs text-[#B42318] dark:text-[#F87171]">
                {txState.lastError}
              </p>
            )}

            <label className="mt-3 flex cursor-pointer items-center justify-between gap-2 text-xs">
              <div>
                <div className="font-medium">英文インポート時に和訳を自動生成</div>
                <p className="mt-0.5 text-[11px] text-[#6B707B] dark:text-[#8E96A6]">
                  モデル保存済みの場合のみ、バックグラウンドで自動的に和訳を生成します（未取得時は通信しません）。
                </p>
              </div>
              <input
                type="checkbox"
                checked={prefs.autoTranslateOnImport}
                onChange={(e) => void onUpdatePrefs({ autoTranslateOnImport: e.target.checked })}
                className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
              />
            </label>
          </div>

          <PWAInstallCard />

          {/* Navigation links to auxiliary management screens */}
          <div className="divide-y divide-[#E5E5DF] dark:divide-[#252A34]">
            {[
              {
                title: '全体表示設定',
                desc: 'すべての英文・辞書の基準フォント、サイズ、余白、配色を設定',
                onClick: onOpenGlobalDisplaySettings,
              },
              {
                title: '辞書管理',
                desc: '使用辞書の切替、内蔵辞書ライセンス、外部辞書のインポート・管理',
                onClick: onOpenDictionaryManager,
              },
              {
                title: 'フォント管理',
                desc: 'TTF / OTF フォントの追加・プレビュー・削除',
                onClick: onOpenFontManager,
              },
              {
                title: 'バックアップ・復元',
                desc: '全データのZIPエクスポート、上書き復元・統合復元',
                onClick: onOpenBackupRestore,
              },
            ].map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={item.onClick}
                className="flex w-full items-center justify-between gap-3 py-4 text-left hover:opacity-80"
              >
                <div>
                  <div className="text-sm font-medium">{item.title}</div>
                  <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                    {item.desc}
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-[#8E939E]" />
              </button>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
};
