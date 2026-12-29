import React, { useEffect, useState } from 'react';
import { Bookmark, BookmarkCheck, Volume2 } from 'lucide-react';
import { getExternalDictResource } from '../db/indexedDb';
import type { DictionaryEntry, DictionarySourceMeta, MediaRef } from '../types/models';

const SAFE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const SAFE_AUDIO_MIMES = new Set(['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4']);

const EntryMediaAttachments: React.FC<{ dictId: string; mediaRefs?: MediaRef[] }> = ({
  dictId,
  mediaRefs,
}) => {
  const [resolved, setResolved] = useState<
    Array<{ ref: MediaRef; url: string | null; mimeType?: string }>
  >([]);

  useEffect(() => {
    if (!mediaRefs || mediaRefs.length === 0 || dictId === 'bundled') {
      setResolved([]);
      return;
    }

    let cancelled = false;
    const createdUrls: string[] = [];

    void (async () => {
      const next: Array<{ ref: MediaRef; url: string | null; mimeType?: string }> = [];
      for (const ref of mediaRefs) {
        try {
          const rec = await getExternalDictResource(dictId, ref.path);
          if (!rec || !(rec.bytes instanceof ArrayBuffer)) {
            next.push({ ref, url: null });
            continue;
          }
          const mimeOk =
            ref.kind === 'image'
              ? SAFE_IMAGE_MIMES.has(rec.mimeType)
              : SAFE_AUDIO_MIMES.has(rec.mimeType);
          if (!mimeOk) {
            next.push({ ref, url: null });
            continue;
          }
          const blob = new Blob([rec.bytes], { type: rec.mimeType });
          const url = URL.createObjectURL(blob);
          createdUrls.push(url);
          next.push({ ref, url, mimeType: rec.mimeType });
        } catch {
          next.push({ ref, url: null });
        }
      }
      if (cancelled) {
        for (const u of createdUrls) URL.revokeObjectURL(u);
        return;
      }
      setResolved(next);
    })();

    return () => {
      cancelled = true;
      for (const u of createdUrls) URL.revokeObjectURL(u);
    };
  }, [dictId, mediaRefs]);

  if (resolved.length === 0) return null;

  return (
    <div className="mt-2.5 flex flex-col gap-2">
      {resolved.map((item, idx) => {
        if (!item.url) {
          return (
            <div
              key={`${item.ref.kind}:${item.ref.path}:${idx}`}
              className="text-xs opacity-55"
            >
              メディア未収録: {item.ref.path}
            </div>
          );
        }
        if (item.ref.kind === 'image') {
          return (
            <img
              key={`${item.ref.kind}:${item.ref.path}:${idx}`}
              src={item.url}
              alt={item.ref.alt || item.ref.path}
              data-testid="dict-media-image"
              data-media-path={item.ref.path}
              loading="lazy"
              className="max-h-64 max-w-full rounded border object-contain"
            />
          );
        }
        return (
          <div
            key={`${item.ref.kind}:${item.ref.path}:${idx}`}
            className="flex flex-col gap-0.5"
          >
            <span className="text-[11px] opacity-60">{item.ref.path}</span>
            <audio
              controls
              preload="none"
              src={item.url}
              data-testid="dict-media-audio"
              data-media-path={item.ref.path}
              className="h-9 max-w-full"
            />
          </div>
        );
      })}
    </div>
  );
};

const SOURCE_LABELS_FALLBACK: Record<string, string> = {
  ejdict: 'EJDict-hand',
  freedict_wikdict: 'FreeDict + WikDict',
  jawiktionary: 'Japanese Wiktionary',
  enwiktionary: 'English Wiktionary',
  wnja: 'Japanese WordNet',
};

interface DictionaryResultsViewProps {
  entries: DictionaryEntry[];
  registeredHeadwords: Set<string>;
  sourcesMeta?: DictionarySourceMeta[];
  onToggleRegister?: (entry: DictionaryEntry) => void;
  onSpeak?: (text: string) => void;
  notFound?: boolean;
  errorMessage?: string;
  query?: string;
  readOnly?: boolean;
  paragraphSpacingPx?: number;
  textColor?: string;
}

export const DictionaryResultsView: React.FC<DictionaryResultsViewProps> = ({
  entries,
  registeredHeadwords,
  sourcesMeta,
  onToggleRegister,
  onSpeak,
  notFound = false,
  errorMessage,
  query = '',
  readOnly = false,
  paragraphSpacingPx = 8,
  textColor,
}) => {
  const sourceLabelMap = new Map<string, string>();
  if (sourcesMeta) {
    for (const s of sourcesMeta) sourceLabelMap.set(s.source_id, s.name);
  }

  if (errorMessage) {
    return (
      <div className="py-6" data-testid="dict-error">
        <p className="text-base font-medium text-[#B42318] dark:text-[#F87171]">辞書読み込みエラー</p>
        <p className="mt-1.5 text-sm opacity-80">{errorMessage}</p>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="py-6" data-testid="dict-not-found">
        <p className="text-base font-medium">該当なし</p>
        {query && (
          <p className="mt-1.5 text-sm opacity-70">
            「{query}」に一致する見出し語は現在の辞書に見つかりませんでした。
          </p>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: `${Math.max(12, paragraphSpacingPx * 2)}px` }}>
      {entries.map((entry) => {
        const isRegistered = registeredHeadwords.has(entry.normalizedHeadword);
        // Group senses strictly preserving original fixed sourceOrder & senseOrder
        const grouped: Array<{ sourceId: string; senses: typeof entry.senses }> = [];
        for (const s of entry.senses) {
          const last = grouped[grouped.length - 1];
          if (last && last.sourceId === s.sourceId) {
            last.senses.push(s);
          } else {
            grouped.push({ sourceId: s.sourceId, senses: [s] });
          }
        }

        return (
          <article
            key={`${entry.dictId}:${entry.normalizedHeadword}`}
            data-testid="dict-entry-card"
            data-headword={entry.normalizedHeadword}
            data-reference-only={entry.isReferenceOnly ? 'true' : 'false'}
            className="border-b pb-4 last:border-b-0"
            style={{ borderColor: textColor ? `${textColor}22` : undefined }}
          >
            {/* Header row: headword + IPA + pronunciation + register/unregister button always visible */}
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <h3 className="font-semibold tracking-tight" style={{ fontSize: '1.18em' }}>
                    {entry.headword}
                  </h3>
                  {entry.ipa && (
                    <span className="font-mono opacity-65" style={{ fontSize: '0.86em' }}>
                      /{entry.ipa.replace(/^\/|\/$/g, '')}/
                    </span>
                  )}
                  {entry.isIdiom && (
                    <span className="opacity-65" style={{ fontSize: '0.8em' }}>
                      熟語
                    </span>
                  )}
                </div>
                {entry.matchedReason && (
                  <div className="mt-0.5 opacity-60" style={{ fontSize: '0.78em' }}>
                    {entry.matchedReason}
                    {entry.isReferenceOnly ? ' · 参照のみ（自動登録対象外）' : ''}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {onSpeak && (
                  <button
                    type="button"
                    onClick={() => onSpeak(entry.headword)}
                    title="オフライン発音を再生"
                    aria-label={`${entry.headword} の発音を再生`}
                    className="rounded p-1.5 opacity-75 transition-opacity hover:opacity-100"
                  >
                    <Volume2 className="h-4 w-4" />
                  </button>
                )}
                {!readOnly && onToggleRegister && (
                  <button
                    type="button"
                    onClick={() => onToggleRegister(entry)}
                    className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border px-2.5 py-1 text-xs font-medium"
                    style={{
                      borderColor: isRegistered ? '#1F2A44' : textColor ? `${textColor}38` : '#9CA3AF',
                      backgroundColor: isRegistered ? '#1F2A44' : 'transparent',
                      color: isRegistered ? '#FFFFFF' : textColor || 'inherit',
                    }}
                  >
                    {isRegistered ? (
                      <>
                        <BookmarkCheck className="h-3.5 w-3.5" />
                        登録済み
                      </>
                    ) : (
                      <>
                        <Bookmark className="h-3.5 w-3.5" />
                        登録
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* All senses in fixed source order & original sense order (NO filtering/emphasis/reordering) */}
            <div
              className="mt-2.5"
              style={{ display: 'flex', flexDirection: 'column', gap: `${Math.max(4, paragraphSpacingPx)}px` }}
            >
              {grouped.map((group, gIdx) => {
                const sourceName =
                  entry.dictId !== 'bundled'
                    ? entry.dictName
                    : sourceLabelMap.get(group.sourceId) ??
                      SOURCE_LABELS_FALLBACK[group.sourceId] ??
                      group.sourceId;
                return (
                  <div key={`${group.sourceId}-${gIdx}`}>
                    <div
                      className="mb-1 opacity-55"
                      style={{ fontSize: '0.78em' }}
                    >
                      {sourceName}
                    </div>
                    <ol
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: `${Math.max(2, paragraphSpacingPx * 0.6)}px`,
                        margin: 0,
                        paddingLeft: 0,
                        listStyle: 'none',
                      }}
                    >
                      {group.senses.map((s, sIdx) => (
                        <li key={sIdx} className="whitespace-pre-wrap">
                          <span className="mr-1.5 tabular-nums opacity-55" style={{ fontSize: '0.88em' }}>
                            {sIdx + 1}.
                          </span>
                          {s.pos && (
                            <span className="mr-1.5 font-medium opacity-80" style={{ fontSize: '0.9em' }}>
                              【{s.pos}】
                            </span>
                          )}
                          <span>{s.senseText}</span>
                          {s.usageNote && (
                            <span className="ml-1.5 opacity-70" style={{ fontSize: '0.9em' }}>
                              ({s.usageNote})
                            </span>
                          )}
                          {s.grammarPattern && (
                            <span className="ml-1.5 font-mono opacity-65" style={{ fontSize: '0.85em' }}>
                              [{s.grammarPattern}]
                            </span>
                          )}
                          {(s.exampleEn || s.exampleJa) && (
                            <div className="mt-0.5 pl-4 opacity-75" style={{ fontSize: '0.9em' }}>
                              {s.exampleEn && <div>{s.exampleEn}</div>}
                              {s.exampleJa && <div>{s.exampleJa}</div>}
                            </div>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                );
              })}
            </div>
            {entry.mediaRefs && entry.mediaRefs.length > 0 && entry.dictId !== 'bundled' && (
              <EntryMediaAttachments dictId={entry.dictId} mediaRefs={entry.mediaRefs} />
            )}
          </article>
        );
      })}
    </div>
  );
};
