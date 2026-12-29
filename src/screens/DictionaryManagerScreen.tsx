import React, { useRef, useState } from 'react';
import { ArrowLeft, Check, Code2, FileText, Trash2, Upload, X } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  JSON_DICT_SCHEMA_EXAMPLE,
  importEpwing,
  importJsonDict,
  importMDict,
  importStarDict,
  importTextDelimitedDict,
  type ImportProgress,
} from '../engine/externalDictParsers';
import { getLicenseAssetUrl } from '../utils/paths';
import type { DictionaryMetaJson, ExternalDictionaryMeta } from '../types/models';

const DEFAULT_LICENSE_FILES = [
  'THIRD_PARTY_NOTICES.md',
  'EJDICT_CC0_LICENSE.txt',
  'FREEDICT_WIKDICT_COPYING.txt',
  'JAWIKTIONARY_CC_BY_SA_LICENSE.txt',
  'ENWIKTIONARY_CC_BY_SA_LICENSE.txt',
  'WNJA_LICENSE.txt',
  'PRINCETON_WORDNET_LICENSE.txt',
  'IPA_DICT_MIT_LICENSE.txt',
  'LEMMATIZATION_ODBL_LICENSE.txt',
  'WINK_NLP_MIT_LICENSE.txt',
];

const ENTRY_KIND_LABELS: Record<string, string> = {
  single_word: '単語',
  phrasal_verb: '句動詞',
  idiom: '熟語',
  fixed_expression: '定型表現',
  compound: '複合語',
  technical_term: '専門用語',
  proper_noun: '固有名詞',
  multi_word_unknown: 'その他複数語',
};

interface DictionaryManagerScreenProps {
  activeDictId: string;
  bundledMeta: DictionaryMetaJson | null;
  externalDicts: ExternalDictionaryMeta[];
  onBack: () => void;
  onSelectActiveDict: (dictId: string) => Promise<void>;
  onDictImported: (meta: ExternalDictionaryMeta) => Promise<void>;
  onRenameDict: (dictId: string, name: string) => Promise<void>;
  onDeleteDict: (dictId: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

export const DictionaryManagerScreen: React.FC<DictionaryManagerScreenProps> = ({
  activeDictId,
  bundledMeta,
  externalDicts,
  onBack,
  onSelectActiveDict,
  onDictImported,
  onRenameDict,
  onDeleteDict,
  onNotify,
}) => {
  const fileRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [formatHint, setFormatHint] = useState<'auto' | 'txt' | 'tsv' | 'csv' | 'json' | 'stardict' | 'mdict' | 'epwing'>('auto');
  const [delimiterOverride, setDelimiterOverride] = useState<string>('');
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [showJsonSchema, setShowJsonSchema] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ExternalDictionaryMeta | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: string; value: string } | null>(null);
  const [licenseModal, setLicenseModal] = useState<{
    filename: string;
    content: string;
    loading: boolean;
    error: string | null;
  } | null>(null);

  const openLicenseFile = async (filename: string) => {
    setLicenseModal({ filename, content: '', loading: true, error: null });
    try {
      const res = await fetch(getLicenseAssetUrl(filename));
      if (!res.ok) {
        throw new Error(`ライセンスファイルを取得できませんでした (${res.status})`);
      }
      const text = await res.text();
      setLicenseModal({ filename, content: text, loading: false, error: null });
    } catch (err) {
      setLicenseModal({
        filename,
        content: '',
        loading: false,
        error: err instanceof Error ? err.message : '読み込みに失敗しました。',
      });
    }
  };

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    e.target.value = '';
    setErrorDetail(null);
    setWarnings([]);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const lowerNames = files.map((f) => f.name.toLowerCase());
      const hasIfo = lowerNames.some((n) => n.endsWith('.ifo'));
      const hasMdx = lowerNames.some((n) => n.endsWith('.mdx'));
      const hasCatalog = lowerNames.some((n) => /^(catalog|catalogs)$/.test(n.split('/').pop() ?? n));

      let resolvedFormat = formatHint;
      if (resolvedFormat === 'auto') {
        if (hasIfo) resolvedFormat = 'stardict';
        else if (hasMdx) resolvedFormat = 'mdict';
        else if (hasCatalog) resolvedFormat = 'epwing';
        else if (lowerNames[0].endsWith('.json')) resolvedFormat = 'json';
        else if (lowerNames[0].endsWith('.tsv')) resolvedFormat = 'tsv';
        else if (lowerNames[0].endsWith('.csv')) resolvedFormat = 'csv';
        else resolvedFormat = 'txt';
      }

      let result;
      if (resolvedFormat === 'stardict') {
        result = await importStarDict({
          files,
          name: '',
          onProgress: setProgress,
          signal: controller.signal,
        });
      } else if (resolvedFormat === 'mdict') {
        const mdxFile = files.find((f) => f.name.toLowerCase().endsWith('.mdx')) ?? files[0];
        const mddFile = files.find((f) => f.name.toLowerCase().endsWith('.mdd'));
        result = await importMDict({
          file: mdxFile,
          mddFile,
          name: '',
          onProgress: setProgress,
          signal: controller.signal,
        });
      } else if (resolvedFormat === 'epwing') {
        result = await importEpwing({ files });
      } else if (resolvedFormat === 'json') {
        result = await importJsonDict({
          file: files[0],
          name: '',
          onProgress: setProgress,
          signal: controller.signal,
        });
      } else {
        result = await importTextDelimitedDict({
          file: files[0],
          name: '',
          format: resolvedFormat,
          delimiterOverride: delimiterOverride || undefined,
          onProgress: setProgress,
          signal: controller.signal,
        });
      }

      setWarnings(result.warnings);
      await onDictImported(result.meta);
      onNotify(`辞書「${result.meta.name}」を追加しました（${result.meta.entryCount.toLocaleString()}見出し語）。`);
    } catch (err) {
      setErrorDetail(err instanceof Error ? err.message : '辞書のインポートに失敗しました。');
    } finally {
      setProgress(null);
      abortRef.current = null;
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      <input
        ref={fileRef}
        data-testid="ext-dict-file-input"
        type="file"
        multiple
        onChange={handleFilesSelected}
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
          <h1 className="text-base font-semibold">辞書管理</h1>
        </div>
      </header>

      <main className="safe-bottom flex-1 overflow-y-auto px-4 pb-10">
        <div className="mx-auto max-w-4xl space-y-6 py-4">
          {/* Active Dictionary Selection */}
          <section>
            <h2 className="text-xs font-semibold tracking-wider text-[#6B707B] dark:text-[#8E96A6]">
              使用中の辞書
            </h2>
            <div className="mt-2 divide-y divide-[#E5E5DF] rounded border border-[#D8D8D2] bg-white dark:divide-[#252A34] dark:border-[#2C313C] dark:bg-[#151820]">
              {/* Bundled Integrated Dictionary */}
              <div className="flex items-start justify-between gap-3 p-4">
                <button
                  type="button"
                  onClick={() => void onSelectActiveDict('bundled')}
                  className="flex min-w-0 flex-1 items-start gap-3 text-left"
                >
                  <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                    {activeDictId === 'bundled' && (
                      <Check className="h-4 w-4 text-[#1F2A44] dark:text-[#7B9BFF]" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold">内蔵統合英和辞書</div>
                    {bundledMeta && (
                      <div className="mt-0.5 space-y-0.5 text-xs tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
                        <div>
                          {bundledMeta.totals.entries.toLocaleString()}見出し語 ·{' '}
                          {bundledMeta.totals.senses.toLocaleString()}語義 ·{' '}
                          {bundledMeta.totals.idiomPatterns.toLocaleString()}熟語パターン
                        </div>
                        <div className="text-[11px]">
                          v{bundledMeta.version} · 発音記号あり{' '}
                          {(bundledMeta.totals.entriesWithIpa ?? 0).toLocaleString()}見出し語
                          （元IPA表 {(bundledMeta.totals.rawIpaEntries ?? 0).toLocaleString()}語）
                          {bundledMeta.totals.separablePatterns !== undefined
                            ? ` · 分離可能 ${bundledMeta.totals.separablePatterns} / 受動態 ${bundledMeta.totals.passivePatterns ?? 0}`
                            : ''}
                        </div>
                      </div>
                    )}
                  </div>
                </button>
              </div>

              {/* Imported External Dictionaries */}
              {externalDicts.map((dict) => (
                <div key={dict.id} className="flex items-start justify-between gap-3 p-4">
                  <button
                    type="button"
                    onClick={() => void onSelectActiveDict(dict.id)}
                    className="flex min-w-0 flex-1 items-start gap-3 text-left"
                  >
                    <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                      {activeDictId === dict.id && (
                        <Check className="h-4 w-4 text-[#1F2A44] dark:text-[#7B9BFF]" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold">{dict.name}</div>
                      <div className="mt-0.5 text-xs tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
                        {dict.format.toUpperCase()} · {dict.entryCount.toLocaleString()}見出し語 ·{' '}
                        {dict.senseCount.toLocaleString()}語義
                        {dict.idiomCount > 0 ? ` · 熟語 ${dict.idiomCount.toLocaleString()}` : ''}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[#7A808D] dark:text-[#7E8696]">
                        {dict.sourceNote}
                      </div>
                    </div>
                  </button>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setRenameTarget({ id: dict.id, value: dict.name })}
                      className="rounded border border-[#D2D4D9] px-2 py-1 text-[11px] dark:border-[#323846]"
                    >
                      名前変更
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(dict)}
                      className="rounded p-1.5 text-[#B42318] hover:bg-[#FDF2F2] dark:text-[#F87171] dark:hover:bg-[#2C1B1E]"
                      title="削除"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-2 text-xs text-[#6B707B] dark:text-[#8E96A6]">
              辞書を切り替えても、または外部辞書を削除しても、単語帳に登録済みのスナップショット（語義・品詞・用例）は失われません。
            </p>
          </section>

          {/* External Dictionary Import */}
          <section className="border-t border-[#E5E5DF] pt-5 dark:border-[#252A34]">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold tracking-wider text-[#6B707B] dark:text-[#8E96A6]">
                外部辞書のインポート
              </h2>
              <button
                type="button"
                onClick={() => setShowJsonSchema(true)}
                className="inline-flex items-center gap-1 text-xs text-[#1F2A44] hover:underline dark:text-[#8FB0FF]"
              >
                <Code2 className="h-3.5 w-3.5" />
                JSON形式スキーマ
              </button>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <select
                value={formatHint}
                onChange={(e) => setFormatHint(e.target.value as typeof formatHint)}
                className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#161921]"
              >
                <option value="auto">形式を自動判別</option>
                <option value="tsv">TSV (タブ区切り)</option>
                <option value="csv">CSV (カンマ区切り)</option>
                <option value="txt">TXT (自動/手動区切り)</option>
                <option value="json">JSON</option>
                <option value="stardict">StarDict (.ifo + .idx + .dict)</option>
                <option value="mdict">MDict (.mdx 非暗号化 v1.2/2.0)</option>
                <option value="epwing">EPWING (CATALOG 検査のみ・未展開)</option>
              </select>

              {(formatHint === 'txt' || formatHint === 'csv' || formatHint === 'tsv') && (
                <select
                  value={delimiterOverride}
                  onChange={(e) => setDelimiterOverride(e.target.value)}
                  className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#161921]"
                >
                  <option value="">区切り: 自動</option>
                  <option value={'\t'}>TAB</option>
                  <option value=",">カンマ (,)</option>
                  <option value=";">セミコロン (;)</option>
                  <option value=":">コロン (:)</option>
                </select>
              )}

              <button
                type="button"
                disabled={progress !== null}
                onClick={() => fileRef.current?.click()}
                className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-45 dark:bg-[#3A518C]"
              >
                <Upload className="h-3.5 w-3.5" />
                ファイルを選択して追加
              </button>
            </div>

            <p className="mt-2 text-xs leading-relaxed text-[#6B707B] dark:text-[#8E96A6]">
              対応: TXT / TSV / CSV（RFC-4180複数行引用対応） / JSON / StarDict（.ifo・.idx/.idx.gz・.dict/.dict.dz を同時選択、sametypesequence対応） / MDict（非暗号化・非圧縮/LZO1X/zlib の .mdx v1.2/2.0、同時選択した .mdd の安全な画像・音声リソース保存に対応）。HTMLを含む語義はスクリプトを実行せず安全なプレーンテキストへ変換して保存します。
              暗号化済み・v3 の MDict、SVG/HTML等の実行可能MDDリソース、および EPWING（HONMON本文圧縮・外字テーブル）の展開は未対応のため、明確なエラー理由またはスキップ注意を表示します。
            </p>

            {progress && (
              <div className="mt-3 rounded border border-[#D8D8D2] bg-white p-3 dark:border-[#2C313C] dark:bg-[#151820]">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span>{progress.phase}</span>
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    className="inline-flex items-center gap-1 text-[#B42318] dark:text-[#F87171]"
                  >
                    <X className="h-3.5 w-3.5" />
                    キャンセル
                  </button>
                </div>
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded bg-[#E0E0DA] dark:bg-[#242934]">
                  <div
                    className="h-full bg-[#1F2A44] transition-all dark:bg-[#5A7BE0]"
                    style={{
                      width: `${progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {errorDetail && (
              <div className="mt-3 whitespace-pre-wrap rounded border border-[#E5B4B4] bg-[#FDF2F2] p-3 text-xs leading-relaxed text-[#912018] dark:border-[#5C292C] dark:bg-[#241517] dark:text-[#FCA5A5]">
                {errorDetail}
              </div>
            )}

            {warnings.length > 0 && (
              <div className="mt-3 rounded border border-[#E0D4A8] bg-[#FCF9EC] p-3 text-xs text-[#6B571A] dark:border-[#4C4223] dark:bg-[#201D14] dark:text-[#E5CFA0]">
                <div className="font-medium">インポート時の注意（先頭10件）</div>
                <ul className="mt-1 list-disc pl-4 space-y-0.5">
                  {warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          {/* Bundled Dictionary Provenance & Licenses */}
          {bundledMeta && (
            <section className="border-t border-[#E5E5DF] pt-5 dark:border-[#252A34]">
              <h2 className="text-xs font-semibold tracking-wider text-[#6B707B] dark:text-[#8E96A6]">
                内蔵統合辞書の収録ソース・ライセンス
              </h2>
              <div className="mt-2 divide-y divide-[#E5E5DF] dark:divide-[#252A34]">
                {bundledMeta.sources.map((s) => (
                  <div key={s.source_id} className="py-3 text-xs">
                    <div className="font-semibold text-[#14171D] dark:text-[#E8EAF0]">
                      {s.name} ({s.version})
                    </div>
                    <div className="mt-0.5 tabular-nums text-[#4A4F5A] dark:text-[#A8B0C0]">
                      見出し語 {s.entry_count.toLocaleString()} · 熟語 {s.idiom_count.toLocaleString()} · 語義 {s.sense_count.toLocaleString()}
                    </div>
                    <div className="mt-0.5 text-[#6B707B] dark:text-[#8E96A6]">
                      ライセンス: {s.license_name}
                    </div>
                  </div>
                ))}
                <div className="py-3 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                  <div>発音記号: {bundledMeta.metaKv.ipa_source}</div>
                  <div className="mt-0.5">活用形対応表: {bundledMeta.metaKv.lemma_source}</div>
                  {bundledMeta.entryKindBreakdown && (
                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
                      {Object.entries(bundledMeta.entryKindBreakdown).map(([kind, count]) => (
                        <span key={kind}>
                          {ENTRY_KIND_LABELS[kind] ?? kind}: {count.toLocaleString()}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="py-3 text-xs">
                  <div className="font-semibold text-[#14171D] dark:text-[#E8EAF0]">
                    ライセンス全文（オフライン閲覧可）
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {Array.from(
                      new Set([
                        ...(bundledMeta.licenseFiles ?? []),
                        ...DEFAULT_LICENSE_FILES,
                      ])
                    ).map((file) => (
                      <button
                        key={file}
                        type="button"
                        onClick={() => void openLicenseFile(file)}
                        className="inline-flex items-center gap-1 rounded border border-[#D2D4D9] bg-white px-2.5 py-1 text-[11px] hover:bg-[#ECECE6] dark:border-[#323846] dark:bg-[#161921] dark:hover:bg-[#1E232D]"
                      >
                        <FileText className="h-3 w-3" />
                        {file}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          )}
        </div>
      </main>

      {/* JSON Schema Modal */}
      {showJsonSchema && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setShowJsonSchema(false)}
        >
          <div
            className="w-full max-w-lg rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">JSON辞書スキーマ例</h3>
            <pre className="mt-3 max-h-72 overflow-auto rounded border border-[#E5E5DF] bg-[#F8F8F5] p-3 text-[11px] leading-relaxed dark:border-[#2C313C] dark:bg-[#11141B]">
              {JSON_DICT_SCHEMA_EXAMPLE}
            </pre>
            <p className="mt-2 text-xs text-[#6B707B] dark:text-[#8E96A6]">
              ※ `&#123;&quot;word&quot;: [&quot;意味1&quot;, &quot;意味2&quot;]&#125;` のような簡易オブジェクト形式にも対応しています。
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setShowJsonSchema(false)}
                className="rounded bg-[#1F2A44] px-4 py-1.5 text-xs font-medium text-white dark:bg-[#3A518C]"
              >
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setRenameTarget(null)}
        >
          <div
            className="w-full max-w-sm rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">辞書名を変更</h3>
            <input
              type="text"
              autoFocus
              value={renameTarget.value}
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
              className="mt-3 w-full rounded border border-[#D2D4D9] bg-white px-3 py-2 text-sm dark:border-[#323846] dark:bg-[#12151B]"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="rounded border border-[#D2D4D9] px-3 py-1.5 text-xs dark:border-[#323846]"
              >
                キャンセル
              </button>
              <button
                type="button"
                disabled={!renameTarget.value.trim()}
                onClick={() => {
                  void onRenameDict(renameTarget.id, renameTarget.value.trim());
                  setRenameTarget(null);
                }}
                className="rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40 dark:bg-[#3A518C]"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* License Viewer Modal */}
      {licenseModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setLicenseModal(null)}
        >
          <div
            className="flex max-h-[85dvh] w-full max-w-2xl flex-col rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="truncate font-mono text-sm font-semibold">
                {licenseModal.filename}
              </h3>
              <button
                type="button"
                onClick={() => setLicenseModal(null)}
                className="rounded p-1 hover:bg-[#ECECE6] dark:hover:bg-[#232833]"
                title="閉じる"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-3 min-h-0 flex-1 overflow-auto rounded border border-[#E5E5DF] bg-[#F8F8F5] p-3 dark:border-[#2C313C] dark:bg-[#11141B]">
              {licenseModal.loading ? (
                <p className="text-xs text-[#6B707B] dark:text-[#8E96A6]">読み込み中...</p>
              ) : licenseModal.error ? (
                <p className="text-xs text-[#B42318] dark:text-[#F87171]">{licenseModal.error}</p>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
                  {licenseModal.content}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="外部辞書の削除"
        message={`「${deleteTarget?.name ?? ''}」を削除しますか？\n単語帳に登録済みの語義スナップショットは保持されます。`}
        confirmLabel="削除する"
        destructive
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) void onDeleteDict(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
};
