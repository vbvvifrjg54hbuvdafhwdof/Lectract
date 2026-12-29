import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckSquare,
  ChevronRight,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  MoreVertical,
  Pencil,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  collectDescendantFolderIds,
  wouldCreateFolderCycle,
} from '../db/indexedDb';
import { SUPPORTED_CHARSETS } from '../engine/charsetDetector';
import { getFolderLineage } from '../engine/displaySettings';
import type {
  AppPreferences,
  CharsetName,
  DocumentSummary,
  FolderItem,
  SortMode,
} from '../types/models';

interface LibraryScreenProps {
  folders: FolderItem[];
  documents: DocumentSummary[];
  vocabCounts: Record<string, number>;
  currentFolderId: string | null;
  prefs: AppPreferences;
  isOnline: boolean;
  onSelectFolder: (folderId: string | null) => void;
  onOpenDocument: (docId: string) => void;
  onImportTxtFiles: (files: File[], targetFolderId: string | null) => Promise<void>;
  onCreateFolder: (name: string, parentId: string | null) => Promise<void>;
  onRenameFolder: (folderId: string, newName: string) => Promise<void>;
  onRenameDocument: (docId: string, newTitle: string) => Promise<void>;
  onChangeDocumentCharset: (docId: string, charset: CharsetName) => Promise<void>;
  onMoveItems: (
    folderIds: string[],
    docIds: string[],
    targetFolderId: string | null
  ) => Promise<void>;
  onDeleteItems: (folderIds: string[], docIds: string[]) => Promise<void>;
  onReorderFolder: (folderId: string, direction: 'up' | 'down') => Promise<void>;
  onReorderDocument: (docId: string, direction: 'up' | 'down') => Promise<void>;
  onUpdatePrefs: (patch: Partial<AppPreferences>) => Promise<void>;
  onOpenGlobalSettings: () => void;
  onOpenFolderDisplaySettings: (folderId: string) => void;
  onOpenVocabularyForDoc: (docId: string) => void;
}

const SORT_LABELS: Record<SortMode, string> = {
  manual: '手動順',
  name: '名前順',
  createdAt: '登録日順',
  lastReadAt: '最終閲覧日順',
};

function formatDateShort(ts: number | null): string {
  if (!ts) return '未読';
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

export const LibraryScreen: React.FC<LibraryScreenProps> = ({
  folders,
  documents,
  vocabCounts,
  currentFolderId,
  prefs,
  isOnline,
  onSelectFolder,
  onOpenDocument,
  onImportTxtFiles,
  onCreateFolder,
  onRenameFolder,
  onRenameDocument,
  onChangeDocumentCharset,
  onMoveItems,
  onDeleteItems,
  onReorderFolder,
  onReorderDocument,
  onUpdatePrefs,
  onOpenGlobalSettings,
  onOpenFolderDisplaySettings,
  onOpenVocabularyForDoc,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedFolderIds, setSelectedFolderIds] = useState<Set<string>>(new Set());
  const [selectedDocIds, setSelectedDocIds] = useState<Set<string>>(new Set());

  const [importing, setImporting] = useState(false);
  const [showSortMenu, setShowSortMenu] = useState(false);
  const [activeItemMenu, setActiveItemMenu] = useState<{
    type: 'folder' | 'doc';
    id: string;
  } | null>(null);

  // Modals
  const [folderDialog, setFolderDialog] = useState<{
    mode: 'create' | 'rename-folder' | 'rename-doc';
    targetId?: string;
    value: string;
  } | null>(null);
  const [charsetDialogDoc, setCharsetDialogDoc] = useState<DocumentSummary | null>(null);
  const [moveDialog, setMoveDialog] = useState<{
    folderIds: string[];
    docIds: string[];
    targetFolderId: string | null;
  } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    folderIds: string[];
    docIds: string[];
    message: string;
  } | null>(null);

  const lineage = useMemo(
    () => getFolderLineage(currentFolderId, folders),
    [currentFolderId, folders]
  );

  const isSearching = searchQuery.trim().length > 0;

  const { visibleFolders, visibleDocs } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const dir = prefs.sortDirection === 'asc' ? 1 : -1;

    const cmpFolders = (a: FolderItem, b: FolderItem) => {
      if (prefs.sortMode === 'manual') return (a.manualOrder - b.manualOrder) * dir;
      if (prefs.sortMode === 'createdAt') return (a.createdAt - b.createdAt) * dir;
      return a.name.localeCompare(b.name, 'ja') * dir;
    };

    const cmpDocs = (a: DocumentSummary, b: DocumentSummary) => {
      if (prefs.sortMode === 'manual') return (a.manualOrder - b.manualOrder) * dir;
      if (prefs.sortMode === 'createdAt') return (a.createdAt - b.createdAt) * dir;
      if (prefs.sortMode === 'lastReadAt') {
        const av = a.lastReadAt ?? 0;
        const bv = b.lastReadAt ?? 0;
        return (av - bv) * dir;
      }
      return a.title.localeCompare(b.title, 'ja') * dir;
    };

    if (q) {
      return {
        visibleFolders: folders.filter((f) => f.name.toLowerCase().includes(q)).sort(cmpFolders),
        visibleDocs: documents.filter((d) => d.title.toLowerCase().includes(q)).sort(cmpDocs),
      };
    }

    return {
      visibleFolders: folders
        .filter((f) => f.parentId === currentFolderId)
        .sort(cmpFolders),
      visibleDocs: documents
        .filter((d) => d.folderId === currentFolderId)
        .sort(cmpDocs),
    };
  }, [folders, documents, currentFolderId, searchQuery, prefs.sortMode, prefs.sortDirection]);

  const clearSelection = () => {
    setSelectionMode(false);
    setSelectedFolderIds(new Set());
    setSelectedDocIds(new Set());
  };

  const toggleSelectFolder = (id: string) => {
    setSelectedFolderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectDoc = (id: string) => {
    setSelectedDocIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const totalSelected = selectedFolderIds.size + selectedDocIds.size;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList).filter((f) =>
      f.name.toLowerCase().endsWith('.txt') || f.type === 'text/plain'
    );
    e.target.value = '';
    if (files.length === 0) return;
    setImporting(true);
    try {
      await onImportTxtFiles(files, currentFolderId);
    } finally {
      setImporting(false);
    }
  };

  const buildDeleteMessage = (fIds: string[], dIds: string[]) => {
    const nestedFolders = new Set<string>();
    for (const fid of fIds) {
      for (const desc of collectDescendantFolderIds(fid, folders)) {
        nestedFolders.add(desc);
      }
    }
    const nestedDocsCount = documents.filter(
      (d) => d.folderId !== null && nestedFolders.has(d.folderId)
    ).length;
    const totalDocs = new Set([
      ...dIds,
      ...documents
        .filter((d) => d.folderId !== null && nestedFolders.has(d.folderId))
        .map((d) => d.id),
    ]).size;

    const parts: string[] = [];
    if (fIds.length > 0) {
      parts.push(`フォルダ ${nestedFolders.size}件（配下のサブフォルダ含む）`);
    }
    if (totalDocs > 0) {
      parts.push(`英文 ${totalDocs}件（紐づく単語帳・読書位置・個別設定含む）`);
    }
    void nestedDocsCount;
    return `以下を削除しますか？この操作は取り消せません。\n${parts.join('\n')}`;
  };

  // Build flat folder list with depth for move destination picker
  const folderTreeOptions = useMemo(() => {
    const byParent = new Map<string | null, FolderItem[]>();
    for (const f of folders) {
      const list = byParent.get(f.parentId) ?? [];
      list.push(f);
      byParent.set(f.parentId, list);
    }
    const out: Array<{ folder: FolderItem; depth: number }> = [];
    const walk = (parentId: string | null, depth: number) => {
      const children = (byParent.get(parentId) ?? []).sort((a, b) =>
        a.name.localeCompare(b.name, 'ja')
      );
      for (const child of children) {
        out.push({ folder: child, depth });
        walk(child.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [folders]);

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      {/* Hidden multi-TXT input */}
      <input
        ref={fileInputRef}
        data-testid="txt-file-input"
        type="file"
        accept=".txt,text/plain"
        multiple
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Header */}
      <header className="safe-top shrink-0 border-b border-[#E2E2DC] bg-[#F8F8F6] dark:border-[#242934] dark:bg-[#0F1115]">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <img
              src={`${import.meta.env.BASE_URL}pwa-192x192.png`}
              alt="Lextract"
              className="h-7 w-7 rounded-sm object-cover shrink-0"
            />
            <h1 className="truncate text-lg font-semibold tracking-tight">Lextract</h1>
            {!isOnline && (
              <span className="whitespace-nowrap shrink-0 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                · オフライン
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={importing}
              title="TXTファイルをインポート"
              className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] disabled:opacity-50 dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
            >
              <FilePlus className="h-3.5 w-3.5" />
              {importing ? '読込中...' : 'TXT追加'}
            </button>
            <button
              type="button"
              onClick={() =>
                setFolderDialog({ mode: 'create', value: '' })
              }
              title="フォルダ作成"
              className="rounded p-2 text-[#3B404C] hover:bg-[#ECECE6] dark:text-[#B9C0CE] dark:hover:bg-[#1E222B]"
            >
              <FolderPlus className="h-4 w-4" />
            </button>
            {currentFolderId && (
              <button
                type="button"
                onClick={() => onOpenFolderDisplaySettings(currentFolderId)}
                title="このフォルダの表示設定"
                className="rounded p-2 text-[#3B404C] hover:bg-[#ECECE6] dark:text-[#B9C0CE] dark:hover:bg-[#1E222B]"
              >
                <SlidersHorizontal className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              data-testid="open-global-settings"
              onClick={onOpenGlobalSettings}
              title="共通設定"
              aria-label="共通設定"
              className="rounded p-2 text-[#3B404C] hover:bg-[#ECECE6] dark:text-[#B9C0CE] dark:hover:bg-[#1E222B]"
            >
              <Settings className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Search + Sort + Select toolbar */}
        <div className="mx-auto flex max-w-4xl items-center gap-2 px-4 pb-3">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#7A808D]" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="英文タイトル・フォルダ名を検索"
              className="w-full rounded border border-[#D8D8D2] bg-white py-1.5 pl-8 pr-8 text-sm text-[#14171D] placeholder:text-[#8E939E] focus:border-[#1F2A44] focus:outline-none dark:border-[#2C313C] dark:bg-[#161921] dark:text-[#E8EAF0] dark:focus:border-[#6B8AFD]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#7A808D] hover:text-[#14171D] dark:hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => setShowSortMenu((v) => !v)}
              className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border border-[#D8D8D2] bg-white px-2.5 py-1.5 text-xs text-[#32363F] hover:bg-[#F2F2EE] dark:border-[#2C313C] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#1E232D]"
            >
              <ArrowUpDown className="h-3.5 w-3.5" />
              {SORT_LABELS[prefs.sortMode]}
            </button>
            {showSortMenu && (
              <div
                className="absolute right-0 top-full z-30 mt-1 w-44 rounded border border-[#D8D8D2] bg-white py-1 shadow-md dark:border-[#2C313C] dark:bg-[#181B22]"
                onMouseLeave={() => setShowSortMenu(false)}
              >
                {(Object.keys(SORT_LABELS) as SortMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      const nextDir =
                        prefs.sortMode === mode
                          ? prefs.sortDirection === 'asc'
                            ? 'desc'
                            : 'asc'
                          : mode === 'createdAt' || mode === 'lastReadAt'
                            ? 'desc'
                            : 'asc';
                      void onUpdatePrefs({ sortMode: mode, sortDirection: nextDir });
                      setShowSortMenu(false);
                    }}
                    className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833] ${
                      prefs.sortMode === mode
                        ? 'font-semibold text-[#1F2A44] dark:text-[#8FB0FF]'
                        : 'text-[#32363F] dark:text-[#CFD4DE]'
                    }`}
                  >
                    <span>{SORT_LABELS[mode]}</span>
                    {prefs.sortMode === mode && (
                      <span>{prefs.sortDirection === 'asc' ? '↑' : '↓'}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              if (selectionMode) clearSelection();
              else setSelectionMode(true);
            }}
            className={`whitespace-nowrap shrink-0 rounded border px-2.5 py-1.5 text-xs ${
              selectionMode
                ? 'border-[#1F2A44] bg-[#1F2A44] text-white dark:border-[#3A518C] dark:bg-[#3A518C]'
                : 'border-[#D8D8D2] bg-white text-[#32363F] hover:bg-[#F2F2EE] dark:border-[#2C313C] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#1E232D]'
            }`}
          >
            {selectionMode ? '選択終了' : '選択'}
          </button>
        </div>

        {/* Breadcrumbs */}
        {!isSearching && (
          <nav className="no-scrollbar mx-auto flex max-w-4xl items-center gap-1 overflow-x-auto px-4 pb-2.5 text-xs text-[#5E6470] dark:text-[#969EAE]">
            <button
              type="button"
              onClick={() => onSelectFolder(null)}
              className={`whitespace-nowrap shrink-0 hover:text-[#14171D] dark:hover:text-white ${
                currentFolderId === null ? 'font-semibold text-[#14171D] dark:text-white' : ''
              }`}
            >
              ライブラリ
            </button>
            {lineage.map((folder, idx) => (
              <React.Fragment key={folder.id}>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-60" />
                <button
                  type="button"
                  onClick={() => onSelectFolder(folder.id)}
                  className={`whitespace-nowrap shrink-0 hover:text-[#14171D] dark:hover:text-white ${
                    idx === lineage.length - 1
                      ? 'font-semibold text-[#14171D] dark:text-white'
                      : ''
                  }`}
                >
                  {folder.name}
                </button>
              </React.Fragment>
            ))}
          </nav>
        )}
      </header>

      {/* Batch action bar when multi-select is active */}
      {selectionMode && (
        <div className="shrink-0 border-b border-[#D8D8D2] bg-[#EFEFEA] px-4 py-2 dark:border-[#2C313C] dark:bg-[#161A23]">
          <div className="mx-auto flex max-w-4xl items-center justify-between gap-2">
            <span className="text-xs font-medium tabular-nums">
              選択中: {totalSelected}件
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={totalSelected === 0}
                onClick={() =>
                  setMoveDialog({
                    folderIds: Array.from(selectedFolderIds),
                    docIds: Array.from(selectedDocIds),
                    targetFolderId: currentFolderId,
                  })
                }
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border border-[#C6C8CE] bg-white px-2.5 py-1 text-xs text-[#14171D] disabled:opacity-40 dark:border-[#3A4150] dark:bg-[#1E232D] dark:text-[#E8EAF0]"
              >
                <FolderInput className="h-3.5 w-3.5" />
                一括移動
              </button>
              <button
                type="button"
                disabled={totalSelected === 0}
                onClick={() => {
                  const fIds = Array.from(selectedFolderIds);
                  const dIds = Array.from(selectedDocIds);
                  setDeleteConfirm({
                    folderIds: fIds,
                    docIds: dIds,
                    message: buildDeleteMessage(fIds, dIds),
                  });
                }}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded bg-[#B42318] px-2.5 py-1 text-xs text-white disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                一括削除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content List */}
      <main
        className="flex-1 overflow-y-auto px-4 py-2"
        onClick={() => {
          if (activeItemMenu) setActiveItemMenu(null);
          if (showSortMenu) setShowSortMenu(false);
        }}
      >
        <div className="mx-auto max-w-4xl">
          {visibleFolders.length === 0 && visibleDocs.length === 0 ? (
            <div className="py-20 text-center">
              <p className="text-sm font-medium text-[#3B404C] dark:text-[#C0C6D4]">
                {isSearching
                  ? '一致する英文・フォルダが見つかりませんでした。'
                  : 'このフォルダにはまだ英文がありません。'}
              </p>
              {!isSearching && (
                <>
                  <p className="mt-2 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                    TXTファイルをインポートすると端末内に保存され、オフラインで閲覧・辞書検索できます。
                  </p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="mt-5 inline-flex items-center gap-1.5 rounded bg-[#1F2A44] px-4 py-2 text-sm font-medium text-white hover:bg-[#161F33] dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
                  >
                    <FilePlus className="h-4 w-4" />
                    TXTファイルをインポート
                  </button>
                </>
              )}
            </div>
          ) : (
            <ul className="divide-y divide-[#E5E5DF] dark:divide-[#232833]">
              {/* Folders */}
              {visibleFolders.map((folder, idx) => {
                const isSelected = selectedFolderIds.has(folder.id);
                const childCount =
                  folders.filter((f) => f.parentId === folder.id).length +
                  documents.filter((d) => d.folderId === folder.id).length;
                const menuOpen =
                  activeItemMenu?.type === 'folder' && activeItemMenu.id === folder.id;

                return (
                  <li key={`f:${folder.id}`} className="relative flex items-center gap-2 py-3">
                    <button
                      type="button"
                      onClick={() => {
                        if (selectionMode) toggleSelectFolder(folder.id);
                        else onSelectFolder(folder.id);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      {selectionMode ? (
                        isSelected ? (
                          <CheckSquare className="h-5 w-5 shrink-0 text-[#1F2A44] dark:text-[#7B9BFF]" />
                        ) : (
                          <Square className="h-5 w-5 shrink-0 text-[#9CA3AF]" />
                        )
                      ) : (
                        <Folder className="h-5 w-5 shrink-0 text-[#4A5568] dark:text-[#8E9AB3]" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-[#14171D] dark:text-[#E8EAF0]">
                          {folder.name}
                        </div>
                        <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6] tabular-nums">
                          {childCount}件 · 作成 {formatDateShort(folder.createdAt)}
                        </div>
                      </div>
                    </button>

                    {!selectionMode && (
                      <div className="flex items-center gap-0.5 shrink-0">
                        {!isSearching && prefs.sortMode === 'manual' && (
                          <>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => void onReorderFolder(folder.id, 'up')}
                              className="rounded p-1.5 text-[#6B707B] hover:bg-[#ECECE6] disabled:opacity-25 dark:hover:bg-[#1E232D]"
                              aria-label="上へ移動"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === visibleFolders.length - 1}
                              onClick={() => void onReorderFolder(folder.id, 'down')}
                              className="rounded p-1.5 text-[#6B707B] hover:bg-[#ECECE6] disabled:opacity-25 dark:hover:bg-[#1E232D]"
                              aria-label="下へ移動"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveItemMenu(menuOpen ? null : { type: 'folder', id: folder.id });
                          }}
                          className="rounded p-1.5 text-[#5E6470] hover:bg-[#ECECE6] dark:text-[#969EAE] dark:hover:bg-[#1E232D]"
                        >
                          <MoreVertical className="h-4 w-4" />
                        </button>
                      </div>
                    )}

                    {menuOpen && (
                      <div
                        className="absolute right-0 top-11 z-30 w-48 rounded border border-[#D8D8D2] bg-white py-1 shadow-md dark:border-[#2C313C] dark:bg-[#181B22]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setFolderDialog({
                              mode: 'rename-folder',
                              targetId: folder.id,
                              value: folder.name,
                            });
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          フォルダ名を変更
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            onOpenFolderDisplaySettings(folder.id);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" />
                          表示設定
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setMoveDialog({
                              folderIds: [folder.id],
                              docIds: [],
                              targetFolderId: folder.parentId,
                            });
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <FolderInput className="h-3.5 w-3.5" />
                          移動
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setDeleteConfirm({
                              folderIds: [folder.id],
                              docIds: [],
                              message: buildDeleteMessage([folder.id], []),
                            });
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[#B42318] hover:bg-[#FDF2F2] dark:text-[#F87171] dark:hover:bg-[#2C1B1E]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          削除
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}

              {/* Documents */}
              {visibleDocs.map((doc, idx) => {
                const isSelected = selectedDocIds.has(doc.id);
                const vocabCount = vocabCounts[doc.id] ?? 0;
                const menuOpen =
                  activeItemMenu?.type === 'doc' && activeItemMenu.id === doc.id;

                return (
                  <li key={`d:${doc.id}`} className="relative flex items-center gap-2 py-3">
                    <button
                      type="button"
                      onClick={() => {
                        if (selectionMode) toggleSelectDoc(doc.id);
                        else onOpenDocument(doc.id);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      {selectionMode ? (
                        isSelected ? (
                          <CheckSquare className="h-5 w-5 shrink-0 text-[#1F2A44] dark:text-[#7B9BFF]" />
                        ) : (
                          <Square className="h-5 w-5 shrink-0 text-[#9CA3AF]" />
                        )
                      ) : (
                        <FileText className="h-5 w-5 shrink-0 text-[#6B7280] dark:text-[#8E96A6]" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium text-[#14171D] dark:text-[#E8EAF0]">
                          {doc.title}
                        </div>
                        <div className="mt-0.5 text-xs tabular-nums text-[#6B707B] dark:text-[#8E96A6]">
                          {doc.wordCount.toLocaleString()}語 · 単語帳 {vocabCount}件 · {doc.charset} · 閲覧 {formatDateShort(doc.lastReadAt)}
                        </div>
                      </div>
                    </button>

                    {!selectionMode && (
                      <div className="flex items-center gap-0.5 shrink-0">
                        {!isSearching && prefs.sortMode === 'manual' && (
                          <>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => void onReorderDocument(doc.id, 'up')}
                              className="rounded p-1.5 text-[#6B707B] hover:bg-[#ECECE6] disabled:opacity-25 dark:hover:bg-[#1E232D]"
                              aria-label="上へ移動"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === visibleDocs.length - 1}
                              onClick={() => void onReorderDocument(doc.id, 'down')}
                              className="rounded p-1.5 text-[#6B707B] hover:bg-[#ECECE6] disabled:opacity-25 dark:hover:bg-[#1E232D]"
                              aria-label="下へ移動"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveItemMenu(menuOpen ? null : { type: 'doc', id: doc.id });
                          }}
                          className="rounded p-1.5 text-[#5E6470] hover:bg-[#ECECE6] dark:text-[#969EAE] dark:hover:bg-[#1E232D]"
                        >
                          <MoreVertical className="h-4 w-4" />
                        </button>
                      </div>
                    )}

                    {menuOpen && (
                      <div
                        className="absolute right-0 top-11 z-30 w-48 rounded border border-[#D8D8D2] bg-white py-1 shadow-md dark:border-[#2C313C] dark:bg-[#181B22]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setFolderDialog({
                              mode: 'rename-doc',
                              targetId: doc.id,
                              value: doc.title,
                            });
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          タイトルを変更
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            onOpenVocabularyForDoc(doc.id);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          単語帳を開く ({vocabCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setCharsetDialogDoc(doc);
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <Settings className="h-3.5 w-3.5" />
                          文字コード変更 ({doc.charset})
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setMoveDialog({
                              folderIds: [],
                              docIds: [doc.id],
                              targetFolderId: doc.folderId,
                            });
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[#F2F2EE] dark:hover:bg-[#232833]"
                        >
                          <FolderInput className="h-3.5 w-3.5" />
                          移動
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveItemMenu(null);
                            setDeleteConfirm({
                              folderIds: [],
                              docIds: [doc.id],
                              message: buildDeleteMessage([], [doc.id]),
                            });
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[#B42318] hover:bg-[#FDF2F2] dark:text-[#F87171] dark:hover:bg-[#2C1B1E]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          削除
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </main>

      {/* Folder Create / Rename Dialog */}
      {folderDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setFolderDialog(null)}
        >
          <div
            className="w-full max-w-sm rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">
              {folderDialog.mode === 'create'
                ? '新規フォルダ作成'
                : folderDialog.mode === 'rename-folder'
                  ? 'フォルダ名を変更'
                  : '英文タイトルを変更'}
            </h3>
            <input
              type="text"
              autoFocus
              value={folderDialog.value}
              onChange={(e) =>
                setFolderDialog((prev) => (prev ? { ...prev, value: e.target.value } : null))
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter' && folderDialog.value.trim()) {
                  const val = folderDialog.value.trim();
                  if (folderDialog.mode === 'create') {
                    void onCreateFolder(val, currentFolderId);
                  } else if (folderDialog.mode === 'rename-folder' && folderDialog.targetId) {
                    void onRenameFolder(folderDialog.targetId, val);
                  } else if (folderDialog.mode === 'rename-doc' && folderDialog.targetId) {
                    void onRenameDocument(folderDialog.targetId, val);
                  }
                  setFolderDialog(null);
                }
              }}
              placeholder={folderDialog.mode === 'rename-doc' ? 'タイトル' : 'フォルダ名'}
              className="mt-3 w-full rounded border border-[#D2D4D9] bg-white px-3 py-2 text-sm text-[#14171D] focus:border-[#1F2A44] focus:outline-none dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFolderDialog(null)}
                className="rounded border border-[#D2D4D9] px-3.5 py-1.5 text-sm dark:border-[#323846]"
              >
                キャンセル
              </button>
              <button
                type="button"
                disabled={!folderDialog.value.trim()}
                onClick={() => {
                  const val = folderDialog.value.trim();
                  if (folderDialog.mode === 'create') {
                    void onCreateFolder(val, currentFolderId);
                  } else if (folderDialog.mode === 'rename-folder' && folderDialog.targetId) {
                    void onRenameFolder(folderDialog.targetId, val);
                  } else if (folderDialog.mode === 'rename-doc' && folderDialog.targetId) {
                    void onRenameDocument(folderDialog.targetId, val);
                  }
                  setFolderDialog(null);
                }}
                className="rounded bg-[#1F2A44] px-3.5 py-1.5 text-sm font-medium text-white disabled:opacity-40 dark:bg-[#3A518C]"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Charset Change Dialog */}
      {charsetDialogDoc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setCharsetDialogDoc(null)}
        >
          <div
            className="w-full max-w-sm rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">文字コードを変更</h3>
            <p className="mt-1 text-xs text-[#6B707B] dark:text-[#8E96A6]">
              元のバイトデータから再デコードします。文字化けする場合に手動で選択してください。
            </p>
            <div className="mt-3 divide-y divide-[#E5E5DF] dark:divide-[#252A34]">
              {SUPPORTED_CHARSETS.map((cs) => (
                <button
                  key={cs}
                  type="button"
                  onClick={() => {
                    void onChangeDocumentCharset(charsetDialogDoc.id, cs);
                    setCharsetDialogDoc(null);
                  }}
                  className={`flex w-full items-center justify-between py-2.5 text-left text-sm ${
                    charsetDialogDoc.charset === cs
                      ? 'font-semibold text-[#1F2A44] dark:text-[#8FB0FF]'
                      : ''
                  }`}
                >
                  <span>{cs}</span>
                  {charsetDialogDoc.charset === cs && <span className="text-xs">現在</span>}
                </button>
              ))}
            </div>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setCharsetDialogDoc(null)}
                className="rounded border border-[#D2D4D9] px-3.5 py-1.5 text-sm dark:border-[#323846]"
              >
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Move Dialog with Cycle Prevention */}
      {moveDialog && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setMoveDialog(null)}
        >
          <div
            className="w-full max-w-sm rounded border border-[#D8D8D2] bg-white p-5 shadow-lg dark:border-[#2C313C] dark:bg-[#181B22]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold">移動先フォルダを選択</h3>
            <div className="mt-3 max-h-64 overflow-y-auto divide-y divide-[#E5E5DF] rounded border border-[#D8D8D2] dark:divide-[#252A34] dark:border-[#2C313C]">
              <button
                type="button"
                onClick={() =>
                  setMoveDialog((prev) => (prev ? { ...prev, targetFolderId: null } : null))
                }
                className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm ${
                  moveDialog.targetFolderId === null
                    ? 'bg-[#EEF1F8] font-semibold text-[#1F2A44] dark:bg-[#222B40] dark:text-[#9CB7FF]'
                    : ''
                }`}
              >
                <Folder className="h-4 w-4 shrink-0" />
                ライブラリ（最上位）
              </button>
              {folderTreeOptions.map(({ folder, depth }) => {
                const createsCycle = moveDialog.folderIds.some((srcId) =>
                  wouldCreateFolderCycle(srcId, folder.id, folders)
                );
                return (
                  <button
                    key={folder.id}
                    type="button"
                    disabled={createsCycle}
                    onClick={() =>
                      setMoveDialog((prev) =>
                        prev ? { ...prev, targetFolderId: folder.id } : null
                      )
                    }
                    className={`flex w-full items-center gap-2 py-2 pr-3 text-left text-sm disabled:cursor-not-allowed disabled:opacity-35 ${
                      moveDialog.targetFolderId === folder.id
                        ? 'bg-[#EEF1F8] font-semibold text-[#1F2A44] dark:bg-[#222B40] dark:text-[#9CB7FF]'
                        : ''
                    }`}
                    style={{ paddingLeft: `${12 + depth * 18}px` }}
                  >
                    <Folder className="h-4 w-4 shrink-0" />
                    <span className="truncate">{folder.name}</span>
                    {createsCycle && (
                      <span className="ml-auto shrink-0 text-[11px]">移動不可</span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMoveDialog(null)}
                className="rounded border border-[#D2D4D9] px-3.5 py-1.5 text-sm dark:border-[#323846]"
              >
                キャンセル
              </button>
              <button
                type="button"
                onClick={() => {
                  void onMoveItems(
                    moveDialog.folderIds,
                    moveDialog.docIds,
                    moveDialog.targetFolderId
                  );
                  setMoveDialog(null);
                  clearSelection();
                }}
                className="rounded bg-[#1F2A44] px-3.5 py-1.5 text-sm font-medium text-white dark:bg-[#3A518C]"
              >
                ここへ移動
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirm Dialog */}
      <ConfirmDialog
        open={deleteConfirm !== null}
        title="削除の確認"
        message={deleteConfirm?.message ?? ''}
        confirmLabel="削除する"
        destructive
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={() => {
          if (deleteConfirm) {
            void onDeleteItems(deleteConfirm.folderIds, deleteConfirm.docIds);
          }
          setDeleteConfirm(null);
          clearSelection();
        }}
      />
    </div>
  );
};
