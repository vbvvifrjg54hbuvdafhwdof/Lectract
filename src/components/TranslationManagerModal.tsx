import React, { useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Trash2, Upload, X } from 'lucide-react';
import { decodeTextBytes, detectCharset } from '../engine/charsetDetector';
import {
  analyzeTranslationAlignment,
  normalizeTranslationLineEndings,
} from '../engine/translation';
import { ConfirmDialog } from './ConfirmDialog';

interface TranslationManagerModalProps {
  docTitle: string;
  enContent: string;
  initialTranslation: string;
  onSave: (translationText: string | undefined) => Promise<void>;
  onClose: () => void;
  onNotify: (msg: string) => void;
}

export const TranslationManagerModal: React.FC<TranslationManagerModalProps> = ({
  docTitle,
  enContent,
  initialTranslation,
  onSave,
  onClose,
  onNotify,
}) => {
  const [draft, setDraft] = useState<string>(initialTranslation);
  const [mode, setMode] = useState<'edit' | 'align'>('edit');
  const [saving, setSaving] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const report = useMemo(
    () => analyzeTranslationAlignment(enContent, draft),
    [enContent, draft]
  );

  const hasSavedOrDraft = draft.trim().length > 0 || initialTranslation.trim().length > 0;

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const detected = detectCharset(buf);
      const decoded = decodeTextBytes(buf, detected);
      setDraft(normalizeTranslationLineEndings(decoded));
      onNotify(`和訳TXTを読み込みました (${file.name} / ${detected})`);
    } catch {
      onNotify('和訳TXTの読み込みに失敗しました。');
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const normalized = normalizeTranslationLineEndings(draft);
      await onSave(normalized.trim().length === 0 ? undefined : normalized);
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
      await onSave(undefined);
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
      aria-label="和訳管理"
      data-testid="translation-manager-modal"
    >
      <div className="flex max-h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-md border border-[#D4D4CE] bg-white text-[#14171D] shadow-xl dark:border-[#2C313C] dark:bg-[#151820] dark:text-[#E8EAF0]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#E5E5DF] px-4 py-3 dark:border-[#252A34]">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">和訳の管理</h2>
            <div className="truncate text-xs text-[#6B707B] dark:text-[#8E96A6]">
              {docTitle}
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

        {/* Toolbar & Line-count status */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#E5E5DF] bg-[#F8F8F6] px-4 py-2 text-xs dark:border-[#252A34] dark:bg-[#11141B]">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setMode('edit')}
              className={`rounded px-2.5 py-1 whitespace-nowrap ${
                mode === 'edit'
                  ? 'bg-[#1F2A44] text-white dark:bg-[#3A518C]'
                  : 'border border-[#D2D4D9] bg-white text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]'
              }`}
            >
              編集
            </button>
            <button
              type="button"
              data-testid="translation-align-tab"
              onClick={() => setMode('align')}
              className={`rounded px-2.5 py-1 whitespace-nowrap ${
                mode === 'align'
                  ? 'bg-[#1F2A44] text-white dark:bg-[#3A518C]'
                  : 'border border-[#D2D4D9] bg-white text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE]'
              }`}
            >
              対応確認
            </button>
            <input
              ref={fileInputRef}
              data-testid="translation-file-input"
              type="file"
              accept=".txt,text/plain"
              onChange={(e) => void handleImportFile(e)}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded border border-[#D2D4D9] bg-white px-2.5 py-1 whitespace-nowrap text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#232731]"
            >
              <Upload className="h-3.5 w-3.5" />
              TXT読込
            </button>
          </div>
          <div className="flex items-center gap-2 tabular-nums text-[#5E6470] dark:text-[#9AA2B2]">
            <span data-testid="translation-line-counts">
              英文 {report.enLineCount}行 / 和訳 {report.jaLineCount}行
            </span>
            {report.jaLineCount > 0 && !report.hasMismatch && (
              <span className="inline-flex items-center gap-0.5 text-[#1B6E42] dark:text-[#6EE7A8]">
                <Check className="h-3.5 w-3.5" />
                一致
              </span>
            )}
          </div>
        </div>

        {/* Mismatch warning */}
        {report.hasMismatch && (
          <div
            data-testid="translation-mismatch-warning"
            className="flex shrink-0 items-start gap-2 border-b border-[#E7C98A] bg-[#FFF8E8] px-4 py-2 text-xs text-[#7A5200] dark:border-[#6A521E] dark:bg-[#261E0E] dark:text-[#F5D27E]"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              英文と和訳の行数が一致していません（差分:{' '}
              <span className="tabular-nums font-medium">
                {report.delta > 0 ? `+${report.delta}` : report.delta}行
              </span>
              ）。空行を含めて改行（\n）単位で対応させてください。「対応確認」タブで各行のズレを確認できます。
            </div>
          </div>
        )}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {mode === 'edit' ? (
            <div className="flex h-full flex-col gap-2">
              <p className="text-xs text-[#6B707B] dark:text-[#8E96A6]">
                英文の改行（Enter）ごとに1行ずつ対応する和訳を入力・貼り付けしてください。英文本文・文字オフセット・辞書検索・Anki出力には影響しません。
              </p>
              <textarea
                data-testid="translation-textarea"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="1行目の和訳&#10;2行目の和訳&#10;（英文の空行に対応する位置は空行にしてください）"
                rows={12}
                className="min-h-[240px] w-full flex-1 resize-y rounded border border-[#D2D4D9] bg-white p-3 text-sm leading-relaxed focus:border-[#1F2A44] focus:outline-none dark:border-[#323846] dark:bg-[#0F1115] dark:focus:border-[#5A7BE0]"
              />
            </div>
          ) : (
            <div className="overflow-hidden rounded border border-[#E5E5DF] dark:border-[#252A34]">
              <table className="w-full table-fixed border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#E5E5DF] bg-[#F8F8F6] text-left dark:border-[#252A34] dark:bg-[#11141B]">
                    <th className="w-10 px-2 py-2 text-center font-medium tabular-nums">#</th>
                    <th className="px-2.5 py-2 font-medium">英文</th>
                    <th className="px-2.5 py-2 font-medium">和訳</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E5DF] dark:divide-[#252A34]">
                  {report.pairs.map((pair) => {
                    const enEmpty = pair.enLine.trim().length === 0;
                    const jaEmpty = pair.jaLine.trim().length === 0;
                    const mismatchRow = enEmpty !== jaEmpty && report.jaLineCount > 0;
                    return (
                      <tr
                        key={pair.lineNumber}
                        className={
                          mismatchRow
                            ? 'bg-[#FFF8E8]/80 dark:bg-[#261E0E]/60'
                            : 'bg-white dark:bg-[#151820]'
                        }
                      >
                        <td className="px-2 py-2 text-center align-top tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
                          {pair.lineNumber}
                        </td>
                        <td className="break-words px-2.5 py-2 align-top text-[#14171D] dark:text-[#E8EAF0]">
                          {pair.enLine || (
                            <span className="text-[#9AA0AC] italic">（空行）</span>
                          )}
                        </td>
                        <td className="break-words px-2.5 py-2 align-top text-[#4A505C] dark:text-[#B0B7C5]">
                          {pair.jaLine || (
                            <span className="text-[#9AA0AC] italic">（未入力）</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[#E5E5DF] bg-[#F8F8F6] px-4 py-3 dark:border-[#252A34] dark:bg-[#11141B]">
          <div>
            {hasSavedOrDraft && (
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
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-[#D2D4D9] bg-white px-3.5 py-1.5 text-xs text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#232731]"
            >
              キャンセル
            </button>
            <button
              type="button"
              data-testid="translation-save-btn"
              onClick={() => void handleSave()}
              disabled={saving}
              className="rounded bg-[#1F2A44] px-4 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-50 dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
            >
              保存
            </button>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="和訳を削除"
        message="この英文に登録されている和訳データをすべて削除しますか？英文本文や単語帳データは変更されません。"
        confirmLabel="削除する"
        destructive
        onConfirm={() => void handleDeleteConfirmed()}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </div>
  );
};
