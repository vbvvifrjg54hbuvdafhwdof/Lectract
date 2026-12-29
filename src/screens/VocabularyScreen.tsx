import React from 'react';
import { ArrowLeft, Download, Trash2, Volume2 } from 'lucide-react';
import { speakEnglishOffline } from '../engine/dictionaryStore';
import type { DictionarySourceMeta, RegisteredEntry } from '../types/models';

const SOURCE_FALLBACK: Record<string, string> = {
  ejdict: 'EJDict-hand',
  freedict_wikdict: 'FreeDict + WikDict',
  jawiktionary: 'Japanese Wiktionary',
  enwiktionary: 'English Wiktionary',
  wnja: 'Japanese WordNet',
};

interface VocabularyScreenProps {
  docTitle: string;
  entries: RegisteredEntry[];
  sourcesMeta?: DictionarySourceMeta[];
  onBack: () => void;
  onRemoveEntry: (id: string) => Promise<void>;
  onExportAnki: () => void;
  onNotify: (msg: string) => void;
}

export const VocabularyScreen: React.FC<VocabularyScreenProps> = ({
  docTitle,
  entries,
  sourcesMeta,
  onBack,
  onRemoveEntry,
  onExportAnki,
  onNotify,
}) => {
  const sourceMap = new Map<string, string>();
  if (sourcesMeta) {
    for (const s of sourcesMeta) sourceMap.set(s.source_id, s.name);
  }

  const ordered = [...entries].sort((a, b) => a.registeredOrder - b.registeredOrder);

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      <header className="safe-top shrink-0 border-b border-[#E2E2DC] bg-[#F8F8F6] dark:border-[#242934] dark:bg-[#0F1115]">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={onBack}
              className="rounded p-2 hover:bg-[#ECECE6] dark:hover:bg-[#1E232D]"
              title="戻る"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold">単語帳</h1>
              <div className="truncate text-xs text-[#6B707B] dark:text-[#8E96A6]">
                {docTitle} · 登録 {ordered.length}件（登録順）
              </div>
            </div>
          </div>

          <button
            type="button"
            disabled={ordered.length === 0}
            onClick={onExportAnki}
            className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-40 dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
          >
            <Download className="h-3.5 w-3.5" />
            Anki TXT出力
          </button>
        </div>
      </header>

      <main className="safe-bottom flex-1 overflow-y-auto px-4 py-3">
        <div className="mx-auto max-w-4xl">
          {ordered.length === 0 ? (
            <div className="py-20 text-center">
              <p className="text-sm text-[#4A4F5A] dark:text-[#A8B0C0]">
                まだ登録された単語・熟語はありません。
              </p>
              <p className="mt-2 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                英文閲覧画面で分からない単語を長押しすると、辞書検索と同時にここへ自動登録されます。
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-[#E5E5DF] dark:divide-[#232833]">
              {ordered.map((entry, idx) => (
                <li key={entry.id} className="py-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-xs tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
                          {idx + 1}.
                        </span>
                        <h2 className="text-base font-semibold tracking-tight">{entry.headword}</h2>
                        {entry.ipa && (
                          <span className="font-mono text-xs text-[#6B707B] dark:text-[#8E96A6]">
                            /{entry.ipa.replace(/^\/|\/$/g, '')}/
                          </span>
                        )}
                        <span className="text-xs text-[#6B707B] dark:text-[#8E96A6]">
                          {entry.dictName}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          void speakEnglishOffline(entry.headword).then((res) => {
                            if (!res.ok && res.reason) onNotify(res.reason);
                          });
                        }}
                        title="発音を再生"
                        className="rounded p-1.5 text-[#5E6470] hover:bg-[#ECECE6] dark:text-[#969EAE] dark:hover:bg-[#1E232D]"
                      >
                        <Volume2 className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void onRemoveEntry(entry.id)}
                        title="登録解除"
                        className="rounded p-1.5 text-[#B42318] hover:bg-[#FDF2F2] dark:text-[#F87171] dark:hover:bg-[#2C1B1E]"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {/* Full sense snapshot preserved verbatim */}
                  <ol className="mt-2 space-y-1 pl-5 text-sm leading-relaxed text-[#2C313A] dark:text-[#D5DAE4]">
                    {entry.senses.map((s, sIdx) => (
                      <li key={sIdx} className="whitespace-pre-wrap">
                        {s.pos && <span className="mr-1 font-medium">【{s.pos}】</span>}
                        <span>{s.senseText}</span>
                        {s.usageNote && (
                          <span className="ml-1.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                            ({s.usageNote})
                          </span>
                        )}
                        {s.sourceId && entry.dictId === 'bundled' && (
                          <span className="ml-2 text-[11px] text-[#7A808D] dark:text-[#7E8696]">
                            {sourceMap.get(s.sourceId) ?? SOURCE_FALLBACK[s.sourceId] ?? s.sourceId}
                          </span>
                        )}
                      </li>
                    ))}
                  </ol>
                </li>
              ))}
            </ul>
          )}
        </div>
      </main>
    </div>
  );
};
