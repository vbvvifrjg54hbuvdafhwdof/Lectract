import React, { useState } from 'react';
import { Download, Smartphone, Share } from 'lucide-react';
import { usePWA } from '../hooks/usePWA';

export const PWAInstallCard: React.FC = () => {
  const { canInstall, isInstalled, isIOS, isOnline, installApp } = usePWA();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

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

        {!isInstalled && !canInstall && isIOS && (
          <button
            type="button"
            onClick={() => setShowIOSGuide(true)}
            className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-3 py-1.5 text-xs font-medium text-[#14171D] dark:border-[#323846] dark:text-[#E8EAF0]"
          >
            <Smartphone className="h-3.5 w-3.5" />
            手順を表示
          </button>
        )}
      </div>

      {showIOSGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setShowIOSGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-[#14171D] dark:text-[#E8EAF0]">
              ホーム画面に追加
            </h3>
            <ol className="mt-3 space-y-2 text-sm text-[#4A4F5A] dark:text-[#A8B0C0]">
              <li className="flex items-start gap-2">
                <Share className="mt-0.5 h-4 w-4 shrink-0" />
                <span>Safari下部の共有ボタンをタップします。</span>
              </li>
              <li>「ホーム画面に追加」を選択して「追加」をタップします。</li>
            </ol>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="rounded bg-[#1F2A44] px-4 py-1.5 text-sm font-medium text-white dark:bg-[#3A518C]"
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
