import React, { useRef, useState } from 'react';
import { ArrowLeft, Download, Upload } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  exportFullBackupZip,
  restoreBackupZip,
  validateBackupZip,
} from '../engine/backup';
import type { BackupValidationResult } from '../types/models';

interface BackupRestoreScreenProps {
  onBack: () => void;
  onRestored: () => Promise<void>;
  onNotify: (msg: string) => void;
}

export const BackupRestoreScreen: React.FC<BackupRestoreScreenProps> = ({
  onBack,
  onRestored,
  onNotify,
}) => {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [validation, setValidation] = useState<BackupValidationResult | null>(null);
  const [pendingMode, setPendingMode] = useState<'overwrite' | 'merge' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastRestoreResult, setLastRestoreResult] = useState<{
    mode: 'overwrite' | 'merge';
    summary: string;
    seq: number;
  } | null>(null);
  const restoreSeqRef = useRef(0);

  const handleExport = async () => {
    setBusy(true);
    setError(null);
    try {
      const { blob, filename, manifest } = await exportFullBackupZip(setStatusMsg);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotify(
        `バックアップZIPを出力しました（英文 ${manifest.counts.documents}件、単語 ${manifest.counts.registeredEntries}件）。`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'バックアップの作成に失敗しました。');
    } finally {
      setBusy(false);
      setStatusMsg('');
    }
  };

  const handleSelectZip = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    setLastRestoreResult(null);
    setValidation(null);
    setSelectedFile(file);
    setBusy(true);
    setStatusMsg('バックアップZIPとチェックサムを検証中...');
    try {
      const res = await validateBackupZip(file);
      setValidation(res);
      if (!res.valid) {
        setError(res.errors.join('\n'));
      }
    } finally {
      setBusy(false);
      setStatusMsg('');
    }
  };

  const executeRestore = async (mode: 'overwrite' | 'merge') => {
    if (!selectedFile) return;
    setBusy(true);
    setError(null);
    setLastRestoreResult(null);
    try {
      const { summary } = await restoreBackupZip({
        file: selectedFile,
        mode,
        onProgress: setStatusMsg,
      });
      await onRestored();
      setSelectedFile(null);
      setValidation(null);
      setLastRestoreResult({ mode, summary, seq: ++restoreSeqRef.current });
      onNotify(summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : '復元に失敗しました。');
    } finally {
      setBusy(false);
      setStatusMsg('');
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      <input
        ref={fileRef}
        data-testid="backup-zip-input"
        type="file"
        accept=".zip,application/zip"
        onChange={handleSelectZip}
        className="hidden"
      />

      <header className="safe-top shrink-0 border-b border-[#E2E2DC] bg-[#F8F8F6] dark:border-[#242934] dark:bg-[#0F1115]">
        <div className="mx-auto flex h-14 max-w-4xl items-center gap-2 px-4">
          <button
            type="button"
            onClick={onBack}
            className="rounded p-2 hover:bg-[#ECECE6] dark:hover:bg-[#1E232D]"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <h1 className="text-base font-semibold">バックアップ・復元</h1>
        </div>
      </header>

      <main className="safe-bottom flex-1 overflow-y-auto px-4 pb-10">
        <div className="mx-auto max-w-4xl space-y-6 py-5">
          {/* Export */}
          <section className="border-b border-[#E5E5DF] pb-5 dark:border-[#252A34]">
            <h2 className="text-sm font-semibold">バックアップを作成 (ZIP)</h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
              すべての英文（元バイトデータ含む）、フォルダ階層、読書位置、表示設定（全体・フォルダ・個別）、単語帳スナップショット、外部辞書、追加フォント、共通設定を、SHA-256チェックサム付きの単一ZIPファイルに出力します。
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleExport()}
              className="mt-3 inline-flex items-center gap-1.5 rounded bg-[#1F2A44] px-4 py-2 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-45 dark:bg-[#3A518C]"
            >
              <Download className="h-3.5 w-3.5" />
              ZIPファイルをエクスポート
            </button>
          </section>

          {/* Restore */}
          <section>
            <h2 className="text-sm font-semibold">バックアップから復元</h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
              復元前にアーカイブの整合性・危険なパス（..）・SHA-256チェックサムを検証します。問題がなければ「上書き復元」または「統合復元（重複除外）」を選択できます。
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
              className="mt-3 inline-flex items-center gap-1.5 rounded border border-[#D2D4D9] bg-white px-4 py-2 text-xs font-medium text-[#14171D] hover:bg-[#F2F2EE] disabled:opacity-45 dark:border-[#323846] dark:bg-[#161921] dark:text-[#E8EAF0]"
            >
              <Upload className="h-3.5 w-3.5" />
              バックアップZIPを選択
            </button>

            {busy && statusMsg && (
              <p className="mt-3 text-xs text-[#6B707B] dark:text-[#8E96A6]">{statusMsg}</p>
            )}

            {lastRestoreResult && (
              <div
                data-testid="backup-success"
                data-mode={lastRestoreResult.mode}
                data-seq={lastRestoreResult.seq}
                className="mt-3 rounded border border-[#B7D7C2] bg-[#F1F8F3] p-3 text-xs text-[#1E5B35] dark:border-[#2C4F3A] dark:bg-[#14231A] dark:text-[#86EFAC]"
              >
                {lastRestoreResult.summary}
              </div>
            )}

            {error && (
              <div
                data-testid="backup-error"
                className="mt-3 whitespace-pre-wrap rounded border border-[#E5B4B4] bg-[#FDF2F2] p-3 text-xs text-[#912018] dark:border-[#5C292C] dark:bg-[#241517] dark:text-[#FCA5A5]"
              >
                {error}
              </div>
            )}

            {validation?.valid && validation.manifest && selectedFile && (
              <div className="mt-4 rounded border border-[#D8D8D2] bg-white p-4 dark:border-[#2C313C] dark:bg-[#151820]">
                <div className="text-sm font-semibold">検証完了: {selectedFile.name}</div>
                <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs tabular-nums text-[#4A4F5A] dark:text-[#A8B0C0]">
                  <div>フォルダ: {validation.manifest.counts.folders}件</div>
                  <div>英文: {validation.manifest.counts.documents}件</div>
                  <div>単語帳エントリ: {validation.manifest.counts.registeredEntries}件</div>
                  <div>表示設定オーバーライド: {validation.manifest.counts.displayOverrides}件</div>
                  <div>外部辞書: {validation.manifest.counts.externalDicts}件</div>
                  <div>追加フォント: {validation.manifest.counts.importedFonts}件</div>
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPendingMode('merge')}
                    className="rounded bg-[#1F2A44] px-3.5 py-1.5 text-xs font-medium text-white dark:bg-[#3A518C]"
                  >
                    統合復元（重複を除外して追加）
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPendingMode('overwrite')}
                    className="rounded border border-[#B42318] px-3.5 py-1.5 text-xs font-medium text-[#B42318] dark:border-[#F87171] dark:text-[#F87171]"
                  >
                    上書き復元（現在のデータを置換）
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      <ConfirmDialog
        open={pendingMode !== null}
        title={pendingMode === 'overwrite' ? '上書き復元の確認' : '統合復元の確認'}
        message={
          pendingMode === 'overwrite'
            ? '現在の端末内データ（英文・フォルダ・単語帳・設定・外部辞書・フォント）をすべて削除し、バックアップの内容で置き換えます。よろしいですか？'
            : '現在のデータを保持したまま、バックアップのデータを統合します（同一ID・同一内容は重複登録せず、更新日時が新しい方を優先します）。'
        }
        confirmLabel={pendingMode === 'overwrite' ? '上書き復元する' : '統合復元する'}
        destructive={pendingMode === 'overwrite'}
        onCancel={() => setPendingMode(null)}
        onConfirm={() => {
          const mode = pendingMode;
          setPendingMode(null);
          if (mode) void executeRestore(mode);
        }}
      />
    </div>
  );
};
