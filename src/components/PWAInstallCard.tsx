import React, { useState } from 'react';
import { Download, Monitor, Share, Smartphone } from 'lucide-react';
import { usePWA } from '../hooks/usePWA';

export const PWAInstallCard: React.FC = () => {
  const { canInstall, isInstalled, isIOS, isAndroid, isOnline, lastInstallOutcome, installApp } =
    usePWA();
  const [showGuide, setShowGuide] = useState(false);

  return (
    <div className="border-b border-[#E5E5DF] py-4 dark:border-[#252A34]">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium text-[#14171D] dark:text-[#E8EAF0]">
            オフラインアプリとしてインストール
          </div>
          <p className="mt-1 text-xs leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
            {isInstalled
              ? 'この端末にインストール済みです。'
              : 'ホーム画面やデスクトップに追加すると、独立ウィンドウで起動できます。'}
            {' · '}
            {isOnline ? 'オンライン' : 'オフライン動作中'}
          </p>
          {!isInstalled && lastInstallOutcome === 'dismissed' && (
            <p className="mt-1.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
              インストールをキャンセルしました。再度行う場合は、ブラウザメニューからの直接インストール手順をご利用ください。
            </p>
          )}
          {!isInstalled && lastInstallOutcome === 'unavailable' && (
            <p className="mt-1.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
              自動インストールダイアログを開けませんでした。下の「手順を表示」からブラウザメニュー経由でインストールできます。
            </p>
          )}
          {!isInstalled && canInstall && (
            <button
              type="button"
              onClick={() => setShowGuide(true)}
              className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-[#1F2A44] underline underline-offset-2 hover:opacity-80 dark:text-[#7E9BE6]"
            >
              {isIOS || isAndroid ? (
                <Smartphone className="h-3.5 w-3.5" />
              ) : (
                <Monitor className="h-3.5 w-3.5" />
              )}
              ブラウザから直接インストールする手順
            </button>
          )}
        </div>

        {!isInstalled && canInstall && (
          <button
            type="button"
            onClick={() => void installApp()}
            className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
          >
            <Download className="h-3.5 w-3.5" />
            インストール
          </button>
        )}

        {!isInstalled && !canInstall && (
          <button
            type="button"
            onClick={() => setShowGuide(true)}
            className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-3 py-1.5 text-xs font-medium text-[#14171D] hover:bg-[#F1F1EC] dark:border-[#323846] dark:text-[#E8EAF0] dark:hover:bg-[#1E232D]"
          >
            {isIOS || isAndroid ? (
              <Smartphone className="h-3.5 w-3.5" />
            ) : (
              <Monitor className="h-3.5 w-3.5" />
            )}
            手順を表示
          </button>
        )}
      </div>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-md rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-[#14171D] dark:text-[#E8EAF0]">
              ブラウザから直接インストール
            </h3>

            <div className="mt-4 space-y-4 text-sm text-[#4A4F5A] dark:text-[#A8B0C0]">
              <section>
                <h4 className="font-medium text-[#14171D] dark:text-[#E8EAF0]">
                  Android（Chrome / Edge）
                </h4>
                <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-xs leading-relaxed">
                  <li>ブラウザ右上のメニュー（⋮）をタップします。</li>
                  <li>「アプリをインストール」または「ホーム画面に追加」を選択します。</li>
                  <li>確認ダイアログで「インストール」または「追加」をタップします。</li>
                </ol>
              </section>

              <section>
                <h4 className="font-medium text-[#14171D] dark:text-[#E8EAF0]">
                  iPhone / iPad（Safari）
                </h4>
                <ol className="mt-1.5 space-y-1 text-xs leading-relaxed">
                  <li className="flex items-start gap-1.5">
                    <Share className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>1. Safariの共有ボタンをタップします。</span>
                  </li>
                  <li>2. 「ホーム画面に追加」を選択し、「追加」をタップします。</li>
                </ol>
              </section>

              <section>
                <h4 className="font-medium text-[#14171D] dark:text-[#E8EAF0]">
                  PC（Chrome / Edge）
                </h4>
                <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-xs leading-relaxed">
                  <li>アドレスバー右端のインストールアイコンをクリックします。</li>
                  <li>
                    アイコンが表示されない場合は、右上メニュー（⋮）→「キャスト、保存、共有」→「ページをアプリとしてインストール」（Edgeは「アプリ」→「このサイトをアプリとしてインストール」）を選択します。
                  </li>
                </ol>
              </section>

              <p className="border-t border-[#E5E5DF] pt-3 text-[11px] leading-relaxed text-[#6B707B] dark:border-[#252A34] dark:text-[#8E96A6]">
                ※ 自動インストールボタンが表示されない場合は、ページを数秒開いたまま再読み込みするか、上記メニューから直接追加してください。
              </p>
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="rounded bg-[#1F2A44] px-4 py-1.5 text-sm font-medium text-white hover:bg-[#161F33] dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
              >
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
