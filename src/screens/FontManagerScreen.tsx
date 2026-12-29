import React, { useRef, useState } from 'react';
import { ArrowLeft, Trash2, Upload } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { BUILT_IN_FONTS } from '../engine/displaySettings';
import { importFontFile } from '../engine/fontManager';
import type { ImportedFontMeta } from '../types/models';

interface FontManagerScreenProps {
  importedFonts: ImportedFontMeta[];
  onBack: () => void;
  onFontAdded: (font: ImportedFontMeta) => void;
  onDeleteFont: (id: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

export const FontManagerScreen: React.FC<FontManagerScreenProps> = ({
  importedFonts,
  onBack,
  onFontAdded,
  onDeleteFont,
  onNotify,
}) => {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ImportedFontMeta | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const meta = await importFontFile(file);
      onFontAdded(meta);
      onNotify(`フォント「${meta.name}」を追加しました。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'フォントの追加に失敗しました。');
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      <input
        ref={fileRef}
        data-testid="font-file-input"
        type="file"
        accept=".ttf,.otf"
        onChange={handleFileChange}
        className="hidden"
      />

      <header className="safe-top shrink-0 border-b border-[#E2E2DC] bg-[#F8F8F6] dark:border-[#242934] dark:bg-[#0F1115]">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-4">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onBack}
              className="rounded p-2 hover:bg-[#ECECE6] dark:hover:bg-[#1E232D]"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <h1 className="text-base font-semibold">フォント管理</h1>
          </div>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white dark:bg-[#3A518C]"
          >
            <Upload className="h-3.5 w-3.5" />
            TTF / OTF追加
          </button>
        </div>
      </header>

      <main className="safe-bottom flex-1 overflow-y-auto px-4 pb-10">
        <div className="mx-auto max-w-4xl space-y-6 py-4">
          {error && (
            <div className="rounded border border-[#E5B4B4] bg-[#FDF2F2] p-3 text-xs text-[#912018] dark:border-[#5C292C] dark:bg-[#241517] dark:text-[#FCA5A5]">
              {error}
            </div>
          )}

          <section>
            <h2 className="text-xs font-semibold tracking-wider text-[#6B707B] dark:text-[#8E96A6]">
              追加済みフォント ({importedFonts.length})
            </h2>
            {importedFonts.length === 0 ? (
              <p className="mt-2 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                追加されたカスタムフォントはありません。TTF / OTF ファイルを追加して英文・辞書それぞれで個別に選択できます。
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-[#E5E5DF] rounded border border-[#D8D8D2] bg-white dark:divide-[#252A34] dark:border-[#2C313C] dark:bg-[#151820]">
                {importedFonts.map((font) => (
                  <li key={font.id} className="flex items-start justify-between gap-3 p-4">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">{font.name}</div>
                      <div className="mt-0.5 text-xs tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
                        {font.format.toUpperCase()} · {(font.byteSize / 1024).toFixed(1)} KB
                      </div>
                      <div
                        className="mt-2 text-base"
                        style={{ fontFamily: `"${font.familyName}", serif` }}
                      >
                        The quick brown fox jumps over the lazy dog. 英文読解・辞書表示
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(font)}
                      className="rounded p-1.5 text-[#B42318] hover:bg-[#FDF2F2] dark:text-[#F87171] dark:hover:bg-[#2C1B1E]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h2 className="text-xs font-semibold tracking-wider text-[#6B707B] dark:text-[#8E96A6]">
              標準フォント
            </h2>
            <ul className="mt-2 divide-y divide-[#E5E5DF] rounded border border-[#D8D8D2] bg-white dark:divide-[#252A34] dark:border-[#2C313C] dark:bg-[#151820]">
              {BUILT_IN_FONTS.map((font) => (
                <li key={font.id} className="p-4">
                  <div className="text-sm font-medium">{font.name}</div>
                  <div className="mt-1.5 text-base" style={{ fontFamily: font.cssFamily }}>
                    Reading carefully develops lasting vocabulary. 複数の語義から文脈に合う意味を判断する。
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </main>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="フォントを削除"
        message={`「${deleteTarget?.name ?? ''}」を削除しますか？\nこのフォントを参照している設定は自動的に標準フォントへフォールバックします。`}
        confirmLabel="削除する"
        destructive
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) void onDeleteFont(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
};
