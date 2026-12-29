import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Toast } from './components/Toast';
import {
  DEFAULT_APP_PREFS,
  countVocabByDocument,
  deleteDisplayOverride,
  deleteDocumentsCascade,
  deleteExternalDictCascade,
  deleteFoldersCascade,
  generateId,
  getAllDisplayOverrides,
  getAllDocumentSummaries,
  getAllExternalDicts,
  getAllFolders,
  getDocumentById,
  getLatestRegisteredEntriesForExport,
  getReadingPosition,
  getRegisteredEntriesByDoc,
  loadAppPrefs,
  putDisplayOverride,
  putDocument,
  putExternalDict,
  putFolder,
  saveAppPrefs,
  saveReadingPosition,
  subscribeDictVersionChanges,
  subscribeVocabChanges,
  unregisterEntryByDocNorm,
  updateDocumentTranslation,
  deleteRegisteredEntryById,
  upsertRegisteredEntriesBatch,
  upsertRegisteredEntry,
  wouldCreateFolderCycle,
} from './db/indexedDb';
import {
  buildAnkiTxt,
  downloadTextFile,
  sanitizeExportFilename,
} from './engine/ankiExporter';
import {
  countWords,
  decodeTextBytes,
  detectCharset,
  sha256Hex,
} from './engine/charsetDetector';
import {
  clearBundledMemoryCaches,
  clearExternalLookupCache,
  isFullDictionaryCached,
  loadBundledMeta,
  preloadAllBundledShards,
} from './engine/dictionaryStore';
import { formatBytes, type OfflineReadinessReport } from './engine/offlineStorage';
import {
  flattenResolved,
  overrideRecordId,
  resolveDisplaySettings,
} from './engine/displaySettings';
import { initializeStoredFonts, removeImportedFont } from './engine/fontManager';
import {
  cancelActiveTranslationJob,
  enqueueDocumentTranslation,
  isTranslationModelCached,
  useTranslationState,
} from './engine/translationService';
import { usePWA } from './hooks/usePWA';
import { useTheme } from './hooks/useTheme';
import { BackupRestoreScreen } from './screens/BackupRestoreScreen';
import { DictionaryManagerScreen } from './screens/DictionaryManagerScreen';
import { DisplaySettingsScreen } from './screens/DisplaySettingsScreen';
import { FontManagerScreen } from './screens/FontManagerScreen';
import { GlobalSettingsScreen } from './screens/GlobalSettingsScreen';
import { LibraryScreen } from './screens/LibraryScreen';
import { ReaderScreen } from './screens/ReaderScreen';
import { VocabularyScreen } from './screens/VocabularyScreen';
import type {
  AppPreferences,
  CharsetName,
  DictionaryEntry,
  DictionaryMetaJson,
  DisplayOverrideRecord,
  DisplaySettings,
  DocumentItem,
  DocumentSummary,
  ExternalDictionaryMeta,
  FolderItem,
  ImportedFontMeta,
  RegisteredEntry,
  ScreenName,
  SettingsScope,
} from './types/models';

export default function App() {
  const { isOnline } = usePWA();
  const txState = useTranslationState();

  const [booted, setBooted] = useState(false);
  const [screen, setScreen] = useState<ScreenName>('library');
  const [prevScreen, setPrevScreen] = useState<ScreenName>('library');

  const [prefs, setPrefs] = useState<AppPreferences>(DEFAULT_APP_PREFS);
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [vocabCounts, setVocabCounts] = useState<Record<string, number>>({});
  const [overrides, setOverrides] = useState<DisplayOverrideRecord[]>([]);
  const [externalDicts, setExternalDicts] = useState<ExternalDictionaryMeta[]>([]);
  const [importedFonts, setImportedFonts] = useState<ImportedFontMeta[]>([]);
  const [bundledMeta, setBundledMeta] = useState<DictionaryMetaJson | null>(null);

  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [activeDoc, setActiveDoc] = useState<DocumentItem | null>(null);
  const [activeDocOffset, setActiveDocOffset] = useState(0);
  const [activeDocSplitRatio, setActiveDocSplitRatio] = useState(DEFAULT_APP_PREFS.defaultSplitRatio);
  const [activeDocVocab, setActiveDocVocab] = useState<RegisteredEntry[]>([]);
  const [vocabTargetDocTitle, setVocabTargetDocTitle] = useState('');
  const [vocabTargetDocId, setVocabTargetDocId] = useState<string | null>(null);

  const [displaySettingsCtx, setDisplaySettingsCtx] = useState<{
    scope: SettingsScope;
    targetId: string;
    targetLabel: string;
    folderId: string | null;
    previewText?: string;
    returnTo: ScreenName;
  } | null>(null);
  const [liveDocDraft, setLiveDocDraft] = useState<Partial<DisplaySettings> | null>(null);

  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [offlineReport, setOfflineReport] = useState<OfflineReadinessReport | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [bgDownloading, setBgDownloading] = useState(false);
  const [bgProgress, setBgProgress] = useState(0);
  const [bgLabel, setBgLabel] = useState('');
  const bgAbortRef = useRef<AbortController | null>(null);

  const notify = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2800);
  }, []);

  const isDarkTheme = useTheme(prefs.themeMode);

  const reloadAllUserData = useCallback(async () => {
    const [
      loadedPrefs,
      loadedFolders,
      loadedDocs,
      loadedVocabCounts,
      loadedOverrides,
      loadedExtDicts,
      loadedFonts,
    ] = await Promise.all([
      loadAppPrefs(),
      getAllFolders(),
      getAllDocumentSummaries(),
      countVocabByDocument(),
      getAllDisplayOverrides(),
      getAllExternalDicts(),
      initializeStoredFonts(),
    ]);
    setPrefs(loadedPrefs);
    setFolders(loadedFolders);
    setDocuments(loadedDocs);
    setVocabCounts(loadedVocabCounts);
    setOverrides(loadedOverrides);
    setExternalDicts(loadedExtDicts);
    setImportedFonts(loadedFonts);
  }, []);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        await reloadAllUserData();
        const meta = await loadBundledMeta().catch(() => null);
        if (mounted && meta) setBundledMeta(meta);
        const report = await isFullDictionaryCached().catch(() => null);
        if (mounted && report) setOfflineReport(report);
      } finally {
        if (mounted) setBooted(true);
      }
    })();

    const onSwReady = () => {
      void isFullDictionaryCached()
        .then((r) => {
          if (mounted) setOfflineReport(r);
        })
        .catch(() => undefined);
    };
    const onSwRefresh = () => {
      notify('新しいバージョンのアプリが利用可能です。再読み込みで反映されます。');
    };
    window.addEventListener('lextract:sw-offline-ready', onSwReady);
    window.addEventListener('lextract:sw-need-refresh', onSwRefresh);
    return () => {
      mounted = false;
      window.removeEventListener('lextract:sw-offline-ready', onSwReady);
      window.removeEventListener('lextract:sw-need-refresh', onSwRefresh);
      bgAbortRef.current?.abort();
    };
  }, [reloadAllUserData, notify]);

  const handleStartBgDictDownload = useCallback(async () => {
    if (bgDownloading) return;
    const controller = new AbortController();
    bgAbortRef.current = controller;
    setBgDownloading(true);
    setBgProgress(0);
    setBgLabel('辞書ダウンロードを開始中...');
    try {
      const meta = await preloadAllBundledShards((done, total, label) => {
        setBgProgress(total > 0 ? Math.round((done / total) * 100) : 0);
        setBgLabel(label);
      }, controller.signal);
      setBundledMeta(meta);
      const report = await isFullDictionaryCached().catch(() => null);
      setOfflineReport(report);
      notify(`内蔵辞書（${meta.version}）を完全オフライン保存しました。`);
    } catch (err) {
      notify(err instanceof Error ? err.message : '辞書の一括保存を中断しました。');
    } finally {
      setBgDownloading(false);
      bgAbortRef.current = null;
    }
  }, [bgDownloading, notify]);

  // Cross-tab vocabulary sync (keeps counts and open Reader/Vocabulary synced)
  useEffect(() => {
    return subscribeVocabChanges((docId) => {
      void (async () => {
        const counts = await countVocabByDocument();
        setVocabCounts(counts);
        if (activeDoc?.id === docId || vocabTargetDocId === docId) {
          const list = await getRegisteredEntriesByDoc(docId);
          setActiveDocVocab(list);
        }
      })();
    });
  }, [activeDoc?.id, vocabTargetDocId]);

  // Cross-tab dictionary version sync (prevents tabs from using stale cached versions)
  useEffect(() => {
    return subscribeDictVersionChanges((newVersion) => {
      void (async () => {
        clearBundledMemoryCaches();
        const meta = await loadBundledMeta().catch(() => null);
        if (meta) setBundledMeta(meta);
        const report = await isFullDictionaryCached().catch(() => null);
        setOfflineReport(report);
        notify(`別タブで辞書が更新されました (${newVersion})。`);
      })();
    });
  }, [notify]);

  const handleUpdatePrefs = useCallback(async (patch: Partial<AppPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      void saveAppPrefs(next);
      return next;
    });
  }, []);

  // --- Translation Sync Helper ---
  const syncTranslatedDocument = useCallback((updated: DocumentItem) => {
    setActiveDoc((prev) => (prev?.id === updated.id ? updated : prev));
    setDocuments((prev) =>
      prev.map((d) =>
        d.id === updated.id
          ? {
              ...d,
              updatedAt: updated.updatedAt,
              hasTranslation: Boolean(
                updated.translationText && updated.translationText.trim().length > 0
              ),
              showTranslation: Boolean(updated.showTranslation),
              translationSource: updated.translationSource,
              translationUpToDate:
                Boolean(updated.translationText && updated.translationText.trim().length > 0) &&
                (updated.translationSource === 'manual' ||
                  updated.translationContentHash === updated.contentHash),
            }
          : d
      )
    );
  }, []);

  // --- Library Operations ---
  const handleImportTxtFiles = useCallback(
    async (files: File[], targetFolderId: string | null) => {
      const existingInFolder = documents.filter((d) => d.folderId === targetFolderId);
      let maxOrder = existingInFolder.reduce((m, d) => Math.max(m, d.manualOrder), 0);
      let importedCount = 0;
      const importedDocs: DocumentItem[] = [];

      for (const file of files) {
        const rawBytes = await file.arrayBuffer();
        const charset = detectCharset(rawBytes);
        const content = decodeTextBytes(rawBytes, charset);
        const contentHash = await sha256Hex(rawBytes);
        const title = file.name.replace(/\.txt$/i, '').trim() || file.name;
        const now = Date.now();
        const doc: DocumentItem = {
          id: generateId(),
          title,
          folderId: targetFolderId,
          charset,
          rawBytes,
          content,
          charCount: content.length,
          wordCount: countWords(content),
          manualOrder: ++maxOrder,
          createdAt: now,
          updatedAt: now,
          lastReadAt: null,
          contentHash,
        };
        await putDocument(doc);
        importedDocs.push(doc);
        importedCount++;
        // Yield to keep UI responsive on large multi-file imports
        await new Promise((r) => setTimeout(r, 0));
      }

      const nextDocs = await getAllDocumentSummaries();
      setDocuments(nextDocs);
      notify(`${importedCount}件のTXTファイルをインポートしました。`);

      // Automatically generate Japanese translations in the background ONLY if the
      // selected local model is already cached (zero unexpected network requests offline).
      if (prefs.autoTranslateOnImport && importedDocs.length > 0) {
        const cached = await isTranslationModelCached(prefs.translationModelId);
        if (cached) {
          for (const doc of importedDocs) {
            enqueueDocumentTranslation({
              doc,
              modelId: prefs.translationModelId,
              force: false,
              onDocumentUpdated: syncTranslatedDocument,
              onFinished: (ok, msg) => {
                if (!ok && msg) notify(msg);
              },
            });
          }
        }
      }
    },
    [documents, prefs.autoTranslateOnImport, prefs.translationModelId, syncTranslatedDocument, notify]
  );

  const handleCreateFolder = useCallback(
    async (name: string, parentId: string | null) => {
      const siblings = folders.filter((f) => f.parentId === parentId);
      const maxOrder = siblings.reduce((m, f) => Math.max(m, f.manualOrder), 0);
      const now = Date.now();
      const folder: FolderItem = {
        id: generateId(),
        name,
        parentId,
        manualOrder: maxOrder + 1,
        createdAt: now,
        updatedAt: now,
      };
      await putFolder(folder);
      setFolders((prev) => [...prev, folder]);
      notify(`フォルダ「${name}」を作成しました。`);
    },
    [folders, notify]
  );

  const handleRenameFolder = useCallback(
    async (folderId: string, newName: string) => {
      const target = folders.find((f) => f.id === folderId);
      if (!target) return;
      const updated = { ...target, name: newName, updatedAt: Date.now() };
      await putFolder(updated);
      setFolders((prev) => prev.map((f) => (f.id === folderId ? updated : f)));
    },
    [folders]
  );

  const handleRenameDocument = useCallback(
    async (docId: string, newTitle: string) => {
      const full = await getDocumentById(docId);
      if (!full) return;
      const updated = { ...full, title: newTitle, updatedAt: Date.now() };
      await putDocument(updated);
      setDocuments(await getAllDocumentSummaries());
      if (activeDoc?.id === docId) setActiveDoc(updated);
    },
    [activeDoc]
  );

  const handleChangeDocumentCharset = useCallback(
    async (docId: string, charset: CharsetName) => {
      const full = await getDocumentById(docId);
      if (!full) return;
      const content = decodeTextBytes(full.rawBytes, charset);
      const updated: DocumentItem = {
        ...full,
        charset,
        content,
        charCount: content.length,
        wordCount: countWords(content),
        updatedAt: Date.now(),
      };
      await putDocument(updated);
      setDocuments(await getAllDocumentSummaries());
      if (activeDoc?.id === docId) setActiveDoc(updated);
      notify(`文字コードを ${charset} に変更して再読み込みしました。`);
    },
    [activeDoc, notify]
  );

  const handleMoveItems = useCallback(
    async (folderIds: string[], docIds: string[], targetFolderId: string | null) => {
      const now = Date.now();
      for (const fid of folderIds) {
        if (wouldCreateFolderCycle(fid, targetFolderId, folders)) {
          notify('循環参照になるフォルダへは移動できません。');
          return;
        }
      }
      for (const fid of folderIds) {
        const f = folders.find((item) => item.id === fid);
        if (f) await putFolder({ ...f, parentId: targetFolderId, updatedAt: now });
      }
      for (const did of docIds) {
        const full = await getDocumentById(did);
        if (full) await putDocument({ ...full, folderId: targetFolderId, updatedAt: now });
      }
      setFolders(await getAllFolders());
      setDocuments(await getAllDocumentSummaries());
      notify('移動しました。');
    },
    [folders, notify]
  );

  const handleDeleteItems = useCallback(
    async (folderIds: string[], docIds: string[]) => {
      if (folderIds.length > 0) await deleteFoldersCascade(folderIds);
      if (docIds.length > 0) await deleteDocumentsCascade(docIds);
      if (currentFolderId && folderIds.includes(currentFolderId)) {
        setCurrentFolderId(null);
      }
      setFolders(await getAllFolders());
      setDocuments(await getAllDocumentSummaries());
      setVocabCounts(await countVocabByDocument());
      setOverrides(await getAllDisplayOverrides());
      notify('削除しました。');
    },
    [currentFolderId, notify]
  );

  const handleReorderFolder = useCallback(
    async (folderId: string, direction: 'up' | 'down') => {
      const target = folders.find((f) => f.id === folderId);
      if (!target) return;
      const siblings = folders
        .filter((f) => f.parentId === target.parentId)
        .sort((a, b) => a.manualOrder - b.manualOrder);
      const idx = siblings.findIndex((f) => f.id === folderId);
      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (idx < 0 || swapIdx < 0 || swapIdx >= siblings.length) return;
      const a = siblings[idx];
      const b = siblings[swapIdx];
      await putFolder({ ...a, manualOrder: b.manualOrder, updatedAt: Date.now() });
      await putFolder({ ...b, manualOrder: a.manualOrder, updatedAt: Date.now() });
      setFolders(await getAllFolders());
    },
    [folders]
  );

  const handleReorderDocument = useCallback(
    async (docId: string, direction: 'up' | 'down') => {
      const target = documents.find((d) => d.id === docId);
      if (!target) return;
      const siblings = documents
        .filter((d) => d.folderId === target.folderId)
        .sort((a, b) => a.manualOrder - b.manualOrder);
      const idx = siblings.findIndex((d) => d.id === docId);
      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (idx < 0 || swapIdx < 0 || swapIdx >= siblings.length) return;
      const fullA = await getDocumentById(siblings[idx].id);
      const fullB = await getDocumentById(siblings[swapIdx].id);
      if (!fullA || !fullB) return;
      await putDocument({ ...fullA, manualOrder: fullB.manualOrder, updatedAt: Date.now() });
      await putDocument({ ...fullB, manualOrder: fullA.manualOrder, updatedAt: Date.now() });
      setDocuments(await getAllDocumentSummaries());
    },
    [documents]
  );

  // --- Reader Operations ---
  const handleOpenDocument = useCallback(
    async (docId: string) => {
      const full = await getDocumentById(docId);
      if (!full) return;
      const now = Date.now();
      const updated = { ...full, lastReadAt: now };
      await putDocument(updated);
      const [pos, vocab] = await Promise.all([
        getReadingPosition(docId),
        getRegisteredEntriesByDoc(docId),
      ]);
      setActiveDoc(updated);
      setActiveDocOffset(pos?.charOffset ?? 0);
      setActiveDocSplitRatio(pos?.splitRatio ?? prefs.defaultSplitRatio);
      setActiveDocVocab(vocab);
      setVocabTargetDocId(docId);
      setVocabTargetDocTitle(updated.title);
      setDocuments(await getAllDocumentSummaries());
      setScreen('reader');
    },
    [prefs.defaultSplitRatio]
  );

  const handleSavePosition = useCallback(
    (charOffset: number, splitRatio: number) => {
      if (!activeDoc) return;
      setActiveDocOffset(charOffset);
      setActiveDocSplitRatio(splitRatio);
      void saveReadingPosition({
        documentId: activeDoc.id,
        charOffset,
        splitRatio,
        updatedAt: Date.now(),
      });
    },
    [activeDoc]
  );

  const handleRegisterEntry = useCallback(
    async (entry: DictionaryEntry, autoRegistered: boolean, targetDocId?: string) => {
      const docId = targetDocId ?? activeDoc?.id;
      if (!docId) return;
      const { inserted } = await upsertRegisteredEntry(docId, {
        headword: entry.headword,
        normalizedHeadword: entry.normalizedHeadword,
        ipa: entry.ipa,
        primaryPos: entry.primaryPos,
        isIdiom: entry.isIdiom,
        senses: entry.senses,
        dictId: entry.dictId,
        dictName: entry.dictName,
      });
      const updatedList = await getRegisteredEntriesByDoc(docId);
      if (activeDoc?.id === docId) {
        setActiveDocVocab(updatedList);
      }
      setVocabCounts((prev) => ({ ...prev, [docId]: updatedList.length }));
      if (inserted && !autoRegistered) {
        notify(`「${entry.headword}」を単語帳に登録しました。`);
      }
    },
    [activeDoc, notify]
  );

  const handleRegisterEntriesBatch = useCallback(
    async (entries: DictionaryEntry[], targetDocId: string) => {
      if (!targetDocId || entries.length === 0) return;
      const { allForDoc } = await upsertRegisteredEntriesBatch(
        targetDocId,
        entries.map((entry) => ({
          headword: entry.headword,
          normalizedHeadword: entry.normalizedHeadword,
          ipa: entry.ipa,
          primaryPos: entry.primaryPos,
          isIdiom: entry.isIdiom,
          senses: entry.senses,
          dictId: entry.dictId,
          dictName: entry.dictName,
        }))
      );
      if (activeDoc?.id === targetDocId) {
        setActiveDocVocab(allForDoc);
      }
      setVocabCounts((prev) => ({ ...prev, [targetDocId]: allForDoc.length }));
    },
    [activeDoc]
  );

  const handleUnregisterByNorm = useCallback(
    async (normalizedHeadword: string) => {
      if (!activeDoc) return;
      const removed = await unregisterEntryByDocNorm(activeDoc.id, normalizedHeadword);
      if (removed) {
        const updatedList = await getRegisteredEntriesByDoc(activeDoc.id);
        setActiveDocVocab(updatedList);
        setVocabCounts((prev) => ({ ...prev, [activeDoc.id]: updatedList.length }));
        notify('単語帳から解除しました。');
      }
    },
    [activeDoc, notify]
  );

  const handleRemoveVocabById = useCallback(
    async (id: string) => {
      await deleteRegisteredEntryById(id);
      if (vocabTargetDocId) {
        const updatedList = await getRegisteredEntriesByDoc(vocabTargetDocId);
        setActiveDocVocab(updatedList);
        setVocabCounts((prev) => ({ ...prev, [vocabTargetDocId]: updatedList.length }));
      }
      notify('単語帳から削除しました。');
    },
    [vocabTargetDocId, notify]
  );

  const handleExportAnkiForVocab = useCallback(
    async (docId: string | null, title: string, fallbackEntries: RegisteredEntry[]) => {
      const latestEntries = docId
        ? await getLatestRegisteredEntriesForExport(docId)
        : fallbackEntries;
      if (docId && (activeDoc?.id === docId || vocabTargetDocId === docId)) {
        setActiveDocVocab(latestEntries);
      }
      const { content, cardCount } = buildAnkiTxt(latestEntries);
      if (cardCount === 0) {
        notify('出力できる単語がありません。');
        return;
      }
      downloadTextFile(sanitizeExportFilename(title), content);
      notify(`Anki TXTファイルを出力しました（${cardCount}件）。`);
    },
    [activeDoc?.id, vocabTargetDocId, notify]
  );

  const openVocabularyForDoc = useCallback(async (docId: string) => {
    const doc = documents.find((d) => d.id === docId);
    const list = await getRegisteredEntriesByDoc(docId);
    setVocabTargetDocId(docId);
    setVocabTargetDocTitle(doc?.title ?? '');
    setActiveDocVocab(list);
    setPrevScreen(screen);
    setScreen('vocabulary');
  }, [documents, screen]);

  // --- Display Settings ---
  const activeDisplaySettings = useMemo<DisplaySettings>(() => {
    const resolved = resolveDisplaySettings({
      scope: 'document',
      targetId: activeDoc?.id ?? '',
      folderId: activeDoc?.folderId ?? null,
      folders,
      overrides,
      draftValues: liveDocDraft ?? undefined,
      isDarkTheme,
    });
    return flattenResolved(resolved);
  }, [activeDoc, folders, overrides, liveDocDraft, isDarkTheme]);

  const handleApplyDisplaySettings = useCallback(
    async (scope: SettingsScope, targetId: string, values: Partial<DisplaySettings>) => {
      const id = overrideRecordId(scope, targetId);
      const cleaned: Partial<DisplaySettings> = {};
      for (const [k, v] of Object.entries(values)) {
        if (v !== undefined) {
          (cleaned as Record<string, unknown>)[k] = v;
        }
      }
      if (Object.keys(cleaned).length === 0) {
        await deleteDisplayOverride(id);
      } else {
        await putDisplayOverride({
          id,
          scope,
          targetId,
          values: cleaned,
          updatedAt: Date.now(),
        });
      }
      setOverrides(await getAllDisplayOverrides());
      setLiveDocDraft(null);
      notify('表示設定を適用しました。');
      if (displaySettingsCtx) {
        setScreen(displaySettingsCtx.returnTo);
        setDisplaySettingsCtx(null);
      } else {
        setScreen('library');
      }
    },
    [displaySettingsCtx, notify]
  );

  const registeredHeadwordSet = useMemo(
    () => new Set(activeDocVocab.map((e) => e.normalizedHeadword)),
    [activeDocVocab]
  );

  const handleToggleTranslation = useCallback(async () => {
    if (!activeDoc) return;
    const nextShow = !activeDoc.showTranslation;
    const updated = await updateDocumentTranslation(activeDoc.id, {
      showTranslation: nextShow,
    });
    if (updated) {
      setActiveDoc(updated);
      setDocuments((prev) =>
        prev.map((d) =>
          d.id === updated.id
            ? {
                ...d,
                updatedAt: updated.updatedAt,
                hasTranslation: Boolean(updated.translationText && updated.translationText.trim().length > 0),
                showTranslation: Boolean(updated.showTranslation),
              }
            : d
        )
      );
      if (nextShow && (!updated.translationText || !updated.translationText.trim())) {
        notify('和訳を表示ONにしました（「和訳管理」から登録できます）。');
      } else {
        notify(nextShow ? '和訳を表示しました。' : '和訳を非表示にしました。');
      }
    }
  }, [activeDoc, notify]);

  const handleSaveTranslation = useCallback(
    async (translationText: string | undefined) => {
      if (!activeDoc) return;
      const patch: {
        translationText?: string | undefined;
        showTranslation?: boolean;
        translationSource?: 'auto' | 'manual' | undefined;
        translationContentHash?: string | undefined;
        translationUpdatedAt?: number | undefined;
      } = {
        translationText,
      };
      if (translationText === undefined) {
        patch.showTranslation = false;
      } else {
        patch.translationSource = 'manual';
        patch.translationContentHash = activeDoc.contentHash;
        patch.translationUpdatedAt = Date.now();
      }
      const updated = await updateDocumentTranslation(activeDoc.id, patch);
      if (updated) {
        syncTranslatedDocument(updated);
        notify(translationText === undefined ? '和訳を削除しました。' : '和訳を保存しました。');
      }
    },
    [activeDoc, syncTranslatedDocument, notify]
  );

  const handleGenerateAutoTranslation = useCallback(
    (force: boolean) => {
      if (!activeDoc) return;
      const queued = enqueueDocumentTranslation({
        doc: activeDoc,
        modelId: prefs.translationModelId,
        force,
        onDocumentUpdated: (updated) => {
          syncTranslatedDocument(updated);
          notify(`「${updated.title}」の和訳を自動生成しました。`);
        },
        onFinished: (ok, msg) => {
          if (!ok && msg) notify(msg);
        },
      });
      if (queued) {
        notify(`「${activeDoc.title}」の自動翻訳を開始しました。`);
      }
    },
    [activeDoc, prefs.translationModelId, syncTranslatedDocument, notify]
  );

  const isReaderVisible =
    (screen === 'reader' ||
      (screen === 'displaySettings' && displaySettingsCtx?.scope === 'document')) &&
    Boolean(activeDoc);
  const chromeBg = isDarkTheme ? '#0F1115' : '#F8F8F6';
  const topSafeBg = isReaderVisible ? activeDisplaySettings.enBgColor : chromeBg;
  const bottomSafeBg = isReaderVisible ? activeDisplaySettings.dictBgColor : chromeBg;

  if (!booted) {
    return (
      <div className="app-safe-frame flex h-[100dvh] w-full items-center justify-center bg-[#F8F8F6] text-sm text-[#5E6470] dark:bg-[#0F1115] dark:text-[#969EAE]">
        読み込み中...
      </div>
    );
  }

  return (
    <div
      className="app-safe-frame h-[100dvh] w-full overflow-hidden"
      style={{
        background:
          topSafeBg === bottomSafeBg
            ? topSafeBg
            : `linear-gradient(to bottom, ${topSafeBg} 0%, ${topSafeBg} 50%, ${bottomSafeBg} 50%, ${bottomSafeBg} 100%)`,
      }}
    >
      {screen === 'library' && (
        <LibraryScreen
          folders={folders}
          documents={documents}
          vocabCounts={vocabCounts}
          currentFolderId={currentFolderId}
          prefs={prefs}
          isOnline={isOnline}
          onSelectFolder={setCurrentFolderId}
          onOpenDocument={(id) => void handleOpenDocument(id)}
          onImportTxtFiles={handleImportTxtFiles}
          onCreateFolder={handleCreateFolder}
          onRenameFolder={handleRenameFolder}
          onRenameDocument={handleRenameDocument}
          onChangeDocumentCharset={handleChangeDocumentCharset}
          onMoveItems={handleMoveItems}
          onDeleteItems={handleDeleteItems}
          onReorderFolder={handleReorderFolder}
          onReorderDocument={handleReorderDocument}
          onUpdatePrefs={handleUpdatePrefs}
          onOpenGlobalSettings={() => setScreen('globalSettings')}
          onOpenFolderDisplaySettings={(folderId) => {
            const f = folders.find((item) => item.id === folderId);
            setDisplaySettingsCtx({
              scope: 'folder',
              targetId: folderId,
              targetLabel: f?.name ?? 'フォルダ',
              folderId,
              returnTo: 'library',
            });
            setScreen('displaySettings');
          }}
          onOpenVocabularyForDoc={(docId) => void openVocabularyForDoc(docId)}
        />
      )}

      {(screen === 'reader' ||
        (screen === 'displaySettings' && displaySettingsCtx?.scope === 'document')) &&
        activeDoc && (
          <div className="relative flex h-full w-full flex-col overflow-hidden">
            <div
              className={
                screen === 'displaySettings' && displaySettingsCtx?.scope === 'document'
                  ? 'h-[48%] min-h-[200px] w-full shrink-0 overflow-hidden'
                  : 'h-full w-full overflow-hidden'
              }
            >
              <ReaderScreen
                document={activeDoc}
                displaySettings={activeDisplaySettings}
                prefs={prefs}
                importedFonts={importedFonts}
                externalDicts={externalDicts}
                sourcesMeta={bundledMeta?.sources}
                registeredHeadwords={registeredHeadwordSet}
                initialCharOffset={activeDocOffset}
                initialSplitRatio={activeDocSplitRatio}
                onSavePosition={handleSavePosition}
                onBack={() => setScreen('library')}
                onOpenDisplaySettings={() => {
                  const existing = overrides.find(
                    (o) => o.id === overrideRecordId('document', activeDoc.id)
                  );
                  setLiveDocDraft({ ...(existing?.values ?? {}) });
                  setDisplaySettingsCtx({
                    scope: 'document',
                    targetId: activeDoc.id,
                    targetLabel: activeDoc.title,
                    folderId: activeDoc.folderId,
                    previewText: activeDoc.content,
                    returnTo: 'reader',
                  });
                  setScreen('displaySettings');
                }}
                onOpenVocabulary={() => {
                  setVocabTargetDocId(activeDoc.id);
                  setVocabTargetDocTitle(activeDoc.title);
                  setPrevScreen('reader');
                  setScreen('vocabulary');
                }}
                onExportAnki={() => void handleExportAnkiForVocab(activeDoc.id, activeDoc.title, activeDocVocab)}
                onRegisterEntry={handleRegisterEntry}
                onRegisterEntriesBatch={handleRegisterEntriesBatch}
                onUnregisterEntry={handleUnregisterByNorm}
                onToggleTranslation={handleToggleTranslation}
                onSaveTranslation={handleSaveTranslation}
                onGenerateAutoTranslation={handleGenerateAutoTranslation}
                onNotify={notify}
              />
            </div>

            {screen === 'displaySettings' && displaySettingsCtx?.scope === 'document' && (
              <div className="min-h-0 flex-1 overflow-hidden border-t-2 border-[#1F2A44] shadow-2xl dark:border-[#5A7BE0]">
                <DisplaySettingsScreen
                  scope={displaySettingsCtx.scope}
                  targetId={displaySettingsCtx.targetId}
                  targetLabel={displaySettingsCtx.targetLabel}
                  folderId={displaySettingsCtx.folderId}
                  folders={folders}
                  overrides={overrides}
                  importedFonts={importedFonts}
                  sourcesMeta={bundledMeta?.sources}
                  isDarkTheme={isDarkTheme}
                  liveInlineMode
                  onDraftChange={setLiveDocDraft}
                  onApply={handleApplyDisplaySettings}
                  onCancel={() => {
                    setLiveDocDraft(null);
                    setScreen(displaySettingsCtx.returnTo);
                    setDisplaySettingsCtx(null);
                  }}
                />
              </div>
            )}
          </div>
        )}

      {screen === 'vocabulary' && (
        <VocabularyScreen
          docTitle={vocabTargetDocTitle}
          entries={activeDocVocab}
          sourcesMeta={bundledMeta?.sources}
          onBack={() => setScreen(prevScreen === 'reader' && activeDoc ? 'reader' : 'library')}
          onRemoveEntry={handleRemoveVocabById}
          onExportAnki={() => void handleExportAnkiForVocab(vocabTargetDocId, vocabTargetDocTitle, activeDocVocab)}
          onNotify={notify}
        />
      )}

      {screen === 'displaySettings' &&
        displaySettingsCtx &&
        displaySettingsCtx.scope !== 'document' && (
          <DisplaySettingsScreen
            scope={displaySettingsCtx.scope}
            targetId={displaySettingsCtx.targetId}
            targetLabel={displaySettingsCtx.targetLabel}
            folderId={displaySettingsCtx.folderId}
            folders={folders}
            overrides={overrides}
            importedFonts={importedFonts}
            sourcesMeta={bundledMeta?.sources}
            isDarkTheme={isDarkTheme}
            previewText={displaySettingsCtx.previewText}
            onApply={handleApplyDisplaySettings}
            onCancel={() => {
              setScreen(displaySettingsCtx.returnTo);
              setDisplaySettingsCtx(null);
            }}
          />
        )}

      {screen === 'globalSettings' && (
        <GlobalSettingsScreen
          prefs={prefs}
          bundledMeta={bundledMeta}
          onUpdatePrefs={handleUpdatePrefs}
          onBack={() => {
            setScreen('library');
            void isFullDictionaryCached()
              .then(setOfflineReport)
              .catch(() => undefined);
          }}
          onOpenGlobalDisplaySettings={() => {
            setDisplaySettingsCtx({
              scope: 'global',
              targetId: 'global',
              targetLabel: '全体設定',
              folderId: null,
              returnTo: 'globalSettings',
            });
            setScreen('displaySettings');
          }}
          onOpenDictionaryManager={() => setScreen('dictionaryManager')}
          onOpenFontManager={() => setScreen('fontManager')}
          onOpenBackupRestore={() => setScreen('backupRestore')}
          onMetaUpdated={setBundledMeta}
          onNotify={notify}
        />
      )}

      {screen === 'dictionaryManager' && (
        <DictionaryManagerScreen
          activeDictId={prefs.activeDictId}
          bundledMeta={bundledMeta}
          externalDicts={externalDicts}
          onBack={() => setScreen('globalSettings')}
          onSelectActiveDict={async (dictId) => {
            clearExternalLookupCache();
            await handleUpdatePrefs({ activeDictId: dictId });
            notify('使用する辞書を切り替えました。');
          }}
          onDictImported={async () => {
            clearExternalLookupCache();
            setExternalDicts(await getAllExternalDicts());
          }}
          onRenameDict={async (dictId, name) => {
            const target = externalDicts.find((d) => d.id === dictId);
            if (!target) return;
            await putExternalDict({ ...target, name });
            setExternalDicts(await getAllExternalDicts());
            notify('辞書名を変更しました。');
          }}
          onDeleteDict={async (dictId) => {
            await deleteExternalDictCascade(dictId);
            clearExternalLookupCache();
            if (prefs.activeDictId === dictId) {
              await handleUpdatePrefs({ activeDictId: 'bundled' });
            }
            setExternalDicts(await getAllExternalDicts());
            notify('外部辞書を削除しました。');
          }}
          onNotify={notify}
        />
      )}

      {screen === 'fontManager' && (
        <FontManagerScreen
          importedFonts={importedFonts}
          onBack={() => setScreen('globalSettings')}
          onFontAdded={(font) => setImportedFonts((prev) => [...prev, font])}
          onDeleteFont={async (id) => {
            await removeImportedFont(id);
            setImportedFonts((prev) => prev.filter((f) => f.id !== id));
            notify('フォントを削除しました。');
          }}
          onNotify={notify}
        />
      )}

      {screen === 'backupRestore' && (
        <BackupRestoreScreen
          onBack={() => setScreen('globalSettings')}
          onRestored={reloadAllUserData}
          onNotify={notify}
        />
      )}

      {/* Non-blocking first-visit offline dictionary download prompt */}
      {screen === 'library' &&
        !bannerDismissed &&
        (bgDownloading ||
          (isOnline &&
            offlineReport !== null &&
            (!offlineReport.dictComplete || offlineReport.updateAvailable))) && (
          <div className="safe-bottom fixed inset-x-0 bottom-0 z-40 border-t border-[#D2D4D9] bg-white/95 px-4 py-2.5 text-[#14171D] shadow-md backdrop-blur dark:border-[#2C313C] dark:bg-[#151820]/95 dark:text-[#E8EAF0]">
            <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 text-xs">
              <div className="min-w-0 flex-1">
                {bgDownloading ? (
                  <div>
                    <div className="truncate font-medium">
                      {bgLabel} ({bgProgress}%)
                    </div>
                    <div className="mt-1 h-1.5 w-full max-w-md overflow-hidden rounded bg-[#E0E0DA] dark:bg-[#242934]">
                      <div
                        className="h-full bg-[#1F2A44] transition-all dark:bg-[#5A7BE0]"
                        style={{ width: `${bgProgress}%` }}
                      />
                    </div>
                  </div>
                ) : offlineReport?.updateAvailable ? (
                  <span>
                    内蔵辞書の新しいバージョン（{offlineReport.latestMetaVersion}）があります。
                  </span>
                ) : (
                  <span>
                    内蔵辞書を端末内に一括保存すると、オフラインでも即座に全語義を検索できます（圧縮転送{' '}
                    {bundledMeta ? formatBytes(bundledMeta.grandTotalGz) : '約9.2 MB'}）。
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {bgDownloading ? (
                  <button
                    type="button"
                    onClick={() => bgAbortRef.current?.abort()}
                    className="rounded border border-[#E5B4B4] px-2.5 py-1 text-[11px] font-medium text-[#B42318] dark:border-[#5C292C] dark:text-[#F87171]"
                  >
                    キャンセル
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleStartBgDictDownload()}
                      className="rounded bg-[#1F2A44] px-3 py-1 text-[11px] font-medium text-white dark:bg-[#3A518C]"
                    >
                      {offlineReport?.updateAvailable ? '更新を保存' : '一括保存'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setBannerDismissed(true)}
                      className="rounded border border-[#D2D4D9] px-2.5 py-1 text-[11px] text-[#555B66] dark:border-[#323846] dark:text-[#9CA3B0]"
                    >
                      あとで
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

      {/* Non-blocking background auto-translation progress bar */}
      {screen === 'library' && txState.activeJob && (
        <div
          data-testid="bg-translation-progress"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-[#D2D4D9] bg-white/95 px-4 py-2 text-[#14171D] shadow-md backdrop-blur dark:border-[#2C313C] dark:bg-[#151820]/95 dark:text-[#E8EAF0]"
        >
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 text-xs">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">
                自動翻訳中: {txState.activeJob.docTitle} ({txState.activeJob.doneLines}/
                {txState.activeJob.totalLines} 行 · {txState.activeJob.percent}%)
              </div>
              <div className="mt-1 h-1.5 w-full max-w-md overflow-hidden rounded bg-[#E0E0DA] dark:bg-[#242934]">
                <div
                  className="h-full bg-[#1F2A44] transition-all dark:bg-[#5A7BE0]"
                  style={{ width: `${txState.activeJob.percent}%` }}
                />
              </div>
            </div>
            <button
              type="button"
              onClick={() => cancelActiveTranslationJob()}
              className="shrink-0 rounded border border-[#E5B4B4] px-2.5 py-1 text-[11px] font-medium text-[#B42318] dark:border-[#5C292C] dark:text-[#F87171]"
            >
              中止
            </button>
          </div>
        </div>
      )}

      <Toast message={toastMsg} />
    </div>
  );
}
