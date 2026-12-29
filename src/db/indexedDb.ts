import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DB_NAME,
  DB_VERSION,
  DICT_SYNC_CHANNEL,
  VOCAB_SYNC_CHANNEL,
} from './constants';
import type {
  AppPreferences,
  DisplayOverrideRecord,
  DocumentItem,
  DocumentSummary,
  ExternalDictionaryMeta,
  FolderItem,
  ImportedFontMeta,
  ImportedFontRecord,
  MediaRef,
  ReadingPosition,
  RegisteredEntry,
} from '../types/models';

export interface ExternalDictEntryRecord {
  key: string; // `${dictId}\t${normalizedHeadword}`
  dictId: string;
  normalizedHeadword: string;
  headword: string;
  ipa: string;
  primaryPos: string;
  isIdiom: boolean;
  senses: Array<{
    pos: string;
    senseText: string;
    usageNote?: string;
    grammarPattern?: string;
    exampleEn?: string;
    exampleJa?: string;
  }>;
  mediaRefs?: MediaRef[];
}

export interface DictCacheRecord {
  key: string; // e.g. 'active:meta', 'v:4.0.0-...:inflections', 'v:4.0.0-...:shard:a'
  data: unknown;
  cachedAt: number;
  version?: string;
  sha256?: string; // Original source file SHA-256 (verified pre-parse)
  storedDigest?: string; // Read-back content integrity digest (distinct from source sha256)
  entryCount?: number;
}

interface LextractDBSchema extends DBSchema {
  folders: {
    key: string;
    value: FolderItem;
    indexes: { 'by-parent': string };
  };
  documents: {
    key: string;
    value: DocumentItem;
    indexes: { 'by-folder': string };
  };
  readingPositions: {
    key: string;
    value: ReadingPosition;
  };
  displayOverrides: {
    key: string;
    value: DisplayOverrideRecord;
  };
  registeredEntries: {
    key: string;
    value: RegisteredEntry;
    indexes: { 'by-document': string; 'by-doc-norm': [string, string] };
  };
  externalDicts: {
    key: string;
    value: ExternalDictionaryMeta;
  };
  externalDictEntries: {
    key: string;
    value: ExternalDictEntryRecord;
    indexes: { 'by-dict': string };
  };
  importedFonts: {
    key: string;
    value: ImportedFontRecord;
  };
  appPrefs: {
    key: string;
    value: AppPreferences;
  };
  dictCache: {
    key: string;
    value: DictCacheRecord;
  };
}

export const DEFAULT_APP_PREFS: AppPreferences = {
  themeMode: 'system',
  longPressMs: 500,
  longPressMoveCancelPx: 14,
  hapticFeedback: true,
  activeDictId: 'bundled',
  defaultSplitRatio: 0.56,
  sortMode: 'manual',
  sortDirection: 'asc',
};

export { DB_NAME, DB_VERSION, REQUIRED_OBJECT_STORES } from './constants';

let dbPromise: Promise<IDBPDatabase<LextractDBSchema>> | null = null;
let currentDbInstance: IDBPDatabase<LextractDBSchema> | null = null;

export async function closeDbConnection(): Promise<void> {
  if (currentDbInstance) {
    try {
      currentDbInstance.close();
    } catch {
      // ignore close errors
    }
    currentDbInstance = null;
  }
  if (dbPromise) {
    const pending = dbPromise;
    dbPromise = null;
    try {
      const db = await pending;
      db.close();
    } catch {
      // ignore
    }
  }
  if (vocabChannel) {
    try {
      vocabChannel.close();
    } catch {
      // ignore
    }
    vocabChannel = null;
  }
  if (dictSyncChannel) {
    try {
      dictSyncChannel.close();
    } catch {
      // ignore
    }
    dictSyncChannel = null;
  }
}

export function getDb(): Promise<IDBPDatabase<LextractDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<LextractDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('folders')) {
          const store = db.createObjectStore('folders', { keyPath: 'id' });
          store.createIndex('by-parent', 'parentId');
        }
        if (!db.objectStoreNames.contains('documents')) {
          const store = db.createObjectStore('documents', { keyPath: 'id' });
          store.createIndex('by-folder', 'folderId');
        }
        if (!db.objectStoreNames.contains('readingPositions')) {
          db.createObjectStore('readingPositions', { keyPath: 'documentId' });
        }
        if (!db.objectStoreNames.contains('displayOverrides')) {
          db.createObjectStore('displayOverrides', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('registeredEntries')) {
          const store = db.createObjectStore('registeredEntries', { keyPath: 'id' });
          store.createIndex('by-document', 'documentId');
          store.createIndex('by-doc-norm', ['documentId', 'normalizedHeadword'], {
            unique: true,
          });
        }
        if (!db.objectStoreNames.contains('externalDicts')) {
          db.createObjectStore('externalDicts', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('externalDictEntries')) {
          const store = db.createObjectStore('externalDictEntries', { keyPath: 'key' });
          store.createIndex('by-dict', 'dictId');
        }
        if (!db.objectStoreNames.contains('importedFonts')) {
          db.createObjectStore('importedFonts', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('appPrefs')) {
          db.createObjectStore('appPrefs');
        }
        if (!db.objectStoreNames.contains('dictCache')) {
          db.createObjectStore('dictCache', { keyPath: 'key' });
        }
      },
    }).then((db) => {
      currentDbInstance = db;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        if (currentDbInstance === db) {
          currentDbInstance = null;
          dbPromise = null;
        }
      };
      return db;
    });
  }
  return dbPromise;
}

export function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Cross-tab vocabulary sync channel (gracefully skipped in non-browser/test runtimes)
let vocabChannel: BroadcastChannel | null = null;
function getVocabChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!vocabChannel) {
    try {
      vocabChannel = new BroadcastChannel(VOCAB_SYNC_CHANNEL);
    } catch {
      return null;
    }
  }
  return vocabChannel;
}

export function broadcastVocabChange(documentId: string): void {
  try {
    getVocabChannel()?.postMessage({ type: 'vocab-updated', documentId, ts: Date.now() });
  } catch {
    // Non-fatal
  }
}

export function subscribeVocabChanges(
  handler: (documentId: string) => void
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  let ch: BroadcastChannel;
  try {
    ch = new BroadcastChannel(VOCAB_SYNC_CHANNEL);
  } catch {
    return () => undefined;
  }
  const onMsg = (ev: MessageEvent) => {
    const data = ev.data as { type?: string; documentId?: string } | null;
    if (data?.type === 'vocab-updated' && typeof data.documentId === 'string') {
      handler(data.documentId);
    }
  };
  ch.addEventListener('message', onMsg);
  return () => {
    ch.removeEventListener('message', onMsg);
    ch.close();
  };
}

// Cross-tab dictionary version sync channel
let dictSyncChannel: BroadcastChannel | null = null;
function getDictSyncChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!dictSyncChannel) {
    try {
      dictSyncChannel = new BroadcastChannel(DICT_SYNC_CHANNEL);
    } catch {
      return null;
    }
  }
  return dictSyncChannel;
}

export function broadcastDictVersionChange(version: string): void {
  try {
    getDictSyncChannel()?.postMessage({ type: 'dict-version-updated', version, ts: Date.now() });
  } catch {
    // Non-fatal
  }
}

export function subscribeDictVersionChanges(
  handler: (version: string) => void
): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  let ch: BroadcastChannel;
  try {
    ch = new BroadcastChannel(DICT_SYNC_CHANNEL);
  } catch {
    return () => undefined;
  }
  const onMsg = (ev: MessageEvent) => {
    const data = ev.data as { type?: string; version?: string } | null;
    if (data?.type === 'dict-version-updated' && typeof data.version === 'string') {
      handler(data.version);
    }
  };
  ch.addEventListener('message', onMsg);
  return () => {
    ch.removeEventListener('message', onMsg);
    ch.close();
  };
}

// Exclusive dictionary update lock (Web Locks API across tabs + in-memory queue fallback)
let dictUpdateQueue: Promise<unknown> = Promise.resolve();
export async function withDictUpdateLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks =
    typeof navigator !== 'undefined' &&
    'locks' in navigator &&
    typeof navigator.locks?.request === 'function'
      ? navigator.locks
      : null;

  if (locks) {
    return locks.request('lextract-dict-update', { mode: 'exclusive' }, async () => {
      return fn();
    });
  }

  const next = dictUpdateQueue.then(fn, fn);
  dictUpdateQueue = next.catch(() => undefined);
  return next;
}

// Simple per-document mutex for vocab registration integrity (serializes auto-register vs unregister)
const vocabLocks = new Map<string, Promise<unknown>>();
async function withVocabLock<T>(documentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = vocabLocks.get(documentId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  vocabLocks.set(documentId, next);
  try {
    return await next;
  } finally {
    if (vocabLocks.get(documentId) === next) {
      vocabLocks.delete(documentId);
    }
  }
}

/**
 * Waits until all pending vocab register/unregister operations for `documentId` have settled.
 */
export async function flushVocabLocks(documentId: string): Promise<void> {
  while (vocabLocks.has(documentId)) {
    const p = vocabLocks.get(documentId);
    if (p) await p.catch(() => undefined);
  }
}

/**
 * Waits for pending writes on `documentId`, then reads fresh persisted entries directly from IndexedDB
 * for Anki TXT export (never relying on stale React UI state).
 */
export async function getLatestRegisteredEntriesForExport(
  documentId: string
): Promise<RegisteredEntry[]> {
  await flushVocabLocks(documentId);
  return getRegisteredEntriesByDoc(documentId);
}

// --- App Preferences ---
export async function loadAppPrefs(): Promise<AppPreferences> {
  const db = await getDb();
  const stored = await db.get('appPrefs', 'default');
  return stored ? { ...DEFAULT_APP_PREFS, ...stored } : { ...DEFAULT_APP_PREFS };
}

export async function saveAppPrefs(prefs: AppPreferences): Promise<void> {
  const db = await getDb();
  await db.put('appPrefs', prefs, 'default');
}

// --- Folders ---
export async function getAllFolders(): Promise<FolderItem[]> {
  const db = await getDb();
  return db.getAll('folders');
}

export async function putFolder(folder: FolderItem): Promise<void> {
  const db = await getDb();
  await db.put('folders', folder);
}

/**
 * Returns true if `targetParentId` is `folderId` itself or any descendant of `folderId`.
 */
export function wouldCreateFolderCycle(
  folderId: string,
  targetParentId: string | null,
  folders: FolderItem[]
): boolean {
  if (!targetParentId) return false;
  if (folderId === targetParentId) return true;
  const map = new Map(folders.map((f) => [f.id, f]));
  const visited = new Set<string>();
  let curr: string | null = targetParentId;
  while (curr && !visited.has(curr)) {
    if (curr === folderId) return true;
    visited.add(curr);
    curr = map.get(curr)?.parentId ?? null;
  }
  return false;
}

export function collectDescendantFolderIds(rootFolderId: string, folders: FolderItem[]): Set<string> {
  const childrenMap = new Map<string, string[]>();
  for (const f of folders) {
    if (f.parentId) {
      const list = childrenMap.get(f.parentId) ?? [];
      list.push(f.id);
      childrenMap.set(f.parentId, list);
    }
  }
  const result = new Set<string>([rootFolderId]);
  const stack = [rootFolderId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    for (const childId of childrenMap.get(id) ?? []) {
      if (!result.has(childId)) {
        result.add(childId);
        stack.push(childId);
      }
    }
  }
  return result;
}

/**
 * Cascades deletion of folders, their descendant folders, documents inside them,
 * reading positions, vocabulary entries, and display overrides.
 */
export async function deleteFoldersCascade(folderIds: string[]): Promise<void> {
  if (folderIds.length === 0) return;
  const db = await getDb();
  const allFolders = await db.getAll('folders');
  const allDocs = await db.getAll('documents');

  const toDeleteFolders = new Set<string>();
  for (const fid of folderIds) {
    for (const d of collectDescendantFolderIds(fid, allFolders)) {
      toDeleteFolders.add(d);
    }
  }

  const toDeleteDocs = allDocs
    .filter((d) => d.folderId !== null && toDeleteFolders.has(d.folderId))
    .map((d) => d.id);

  const tx = db.transaction(
    ['folders', 'documents', 'readingPositions', 'registeredEntries', 'displayOverrides'],
    'readwrite'
  );

  for (const fid of toDeleteFolders) {
    await tx.objectStore('folders').delete(fid);
    await tx.objectStore('displayOverrides').delete(`folder:${fid}`);
  }

  const regIdx = tx.objectStore('registeredEntries').index('by-document');
  for (const docId of toDeleteDocs) {
    await tx.objectStore('documents').delete(docId);
    await tx.objectStore('readingPositions').delete(docId);
    await tx.objectStore('displayOverrides').delete(`document:${docId}`);
    const regKeys = await regIdx.getAllKeys(docId);
    for (const rk of regKeys) {
      await tx.objectStore('registeredEntries').delete(rk);
    }
  }

  await tx.done;
}

// --- Documents ---
export async function getAllDocumentSummaries(): Promise<DocumentSummary[]> {
  const db = await getDb();
  const docs = await db.getAll('documents');
  return docs.map((d) => {
    const aiSentences =
      d.aiTranslation && d.aiTranslation.contentHash === d.contentHash
        ? Object.values(d.aiTranslation.sentences ?? {})
        : [];
    const aiTranslatedCount = aiSentences.filter((s) => Boolean(s.ja?.trim())).length;
    const aiPhraseCount = aiSentences.reduce(
      (sum, s) => sum + (Array.isArray(s.phrases) ? s.phrases.length : 0),
      0
    );
    const hasLegacy = Boolean(d.translationText && d.translationText.trim().length > 0);
    return {
      id: d.id,
      title: d.title,
      folderId: d.folderId,
      charset: d.charset,
      charCount: d.charCount,
      wordCount: d.wordCount,
      manualOrder: d.manualOrder,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      lastReadAt: d.lastReadAt,
      contentHash: d.contentHash,
      hasTranslation: hasLegacy || aiTranslatedCount > 0,
      showTranslation: Boolean(d.showTranslation),
      translationSource: d.translationSource,
      translationUpToDate:
        (aiTranslatedCount > 0 && d.aiTranslation?.contentHash === d.contentHash) ||
        (hasLegacy && (d.translationSource === 'manual' || d.translationContentHash === d.contentHash)),
      aiTranslatedCount,
      aiPhraseCount,
    };
  });
}

export async function getAllDocumentsFull(): Promise<DocumentItem[]> {
  const db = await getDb();
  return db.getAll('documents');
}

export async function getDocumentById(id: string): Promise<DocumentItem | undefined> {
  const db = await getDb();
  return db.get('documents', id);
}

export async function putDocument(doc: DocumentItem): Promise<void> {
  const db = await getDb();
  await db.put('documents', doc);
}

export async function updateDocumentTranslation(
  docId: string,
  patch: {
    translationText?: string | undefined;
    showTranslation?: boolean;
    translationSource?: 'ai' | 'auto' | 'manual' | undefined;
    translationContentHash?: string | undefined;
    translationUpdatedAt?: number | undefined;
    aiTranslation?: DocumentItem['aiTranslation'];
  }
): Promise<DocumentItem | undefined> {
  const db = await getDb();
  const tx = db.transaction('documents', 'readwrite');
  const existing = await tx.store.get(docId);
  if (!existing) {
    await tx.done;
    return undefined;
  }
  const updated: DocumentItem = {
    ...existing,
    updatedAt: Date.now(),
  };
  if ('translationText' in patch) {
    if (patch.translationText === undefined || patch.translationText === '') {
      delete updated.translationText;
      if (!('aiTranslation' in patch) && !updated.aiTranslation) {
        delete updated.translationSource;
        delete updated.translationContentHash;
        delete updated.translationUpdatedAt;
      }
    } else {
      updated.translationText = patch.translationText;
    }
  }
  if ('aiTranslation' in patch) {
    if (patch.aiTranslation === undefined) {
      delete updated.aiTranslation;
      if (!updated.translationText) {
        delete updated.translationSource;
        delete updated.translationContentHash;
        delete updated.translationUpdatedAt;
      }
    } else {
      updated.aiTranslation = patch.aiTranslation;
    }
  }
  if ('translationSource' in patch) {
    if (patch.translationSource === undefined) delete updated.translationSource;
    else updated.translationSource = patch.translationSource;
  }
  if ('translationContentHash' in patch) {
    if (patch.translationContentHash === undefined) delete updated.translationContentHash;
    else updated.translationContentHash = patch.translationContentHash;
  }
  if ('translationUpdatedAt' in patch) {
    if (patch.translationUpdatedAt === undefined) delete updated.translationUpdatedAt;
    else updated.translationUpdatedAt = patch.translationUpdatedAt;
  }
  if ('showTranslation' in patch && patch.showTranslation !== undefined) {
    updated.showTranslation = patch.showTranslation;
  }
  await tx.store.put(updated);
  await tx.done;
  return updated;
}

export async function deleteDocumentsCascade(docIds: string[]): Promise<void> {
  if (docIds.length === 0) return;
  const db = await getDb();
  const tx = db.transaction(
    ['documents', 'readingPositions', 'registeredEntries', 'displayOverrides'],
    'readwrite'
  );
  const regIdx = tx.objectStore('registeredEntries').index('by-document');
  for (const docId of docIds) {
    await tx.objectStore('documents').delete(docId);
    await tx.objectStore('readingPositions').delete(docId);
    await tx.objectStore('displayOverrides').delete(`document:${docId}`);
    const regKeys = await regIdx.getAllKeys(docId);
    for (const rk of regKeys) {
      await tx.objectStore('registeredEntries').delete(rk);
    }
  }
  await tx.done;
}

// --- Reading Positions ---
export async function getReadingPosition(documentId: string): Promise<ReadingPosition | undefined> {
  const db = await getDb();
  return db.get('readingPositions', documentId);
}

export async function getAllReadingPositions(): Promise<ReadingPosition[]> {
  const db = await getDb();
  return db.getAll('readingPositions');
}

export async function saveReadingPosition(pos: ReadingPosition): Promise<void> {
  const db = await getDb();
  await db.put('readingPositions', pos);
}

// --- Display Overrides ---
export async function getAllDisplayOverrides(): Promise<DisplayOverrideRecord[]> {
  const db = await getDb();
  return db.getAll('displayOverrides');
}

export async function putDisplayOverride(record: DisplayOverrideRecord): Promise<void> {
  const db = await getDb();
  await db.put('displayOverrides', record);
}

export async function deleteDisplayOverride(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('displayOverrides', id);
}

// --- Registered Vocabulary Entries ---
export async function getRegisteredEntriesByDoc(documentId: string): Promise<RegisteredEntry[]> {
  const db = await getDb();
  const list = await db.getAllFromIndex('registeredEntries', 'by-document', documentId);
  return list.sort((a, b) => a.registeredOrder - b.registeredOrder);
}

export async function getAllRegisteredEntries(): Promise<RegisteredEntry[]> {
  const db = await getDb();
  return db.getAll('registeredEntries');
}

export async function upsertRegisteredEntry(
  documentId: string,
  entry: Omit<RegisteredEntry, 'id' | 'documentId' | 'registeredAt' | 'registeredOrder'>
): Promise<{ entry: RegisteredEntry; inserted: boolean }> {
  const res = await upsertRegisteredEntriesBatch(documentId, [entry]);
  return {
    entry: res.entries[0],
    inserted: res.insertedCount > 0,
  };
}

/**
 * Atomically registers ALL candidate entries in a single IndexedDB readwrite transaction.
 * Duplicate normalizedHeadwords within the same document are skipped strictly.
 */
export async function upsertRegisteredEntriesBatch(
  documentId: string,
  entries: Array<Omit<RegisteredEntry, 'id' | 'documentId' | 'registeredAt' | 'registeredOrder'>>
): Promise<{ entries: RegisteredEntry[]; insertedCount: number; allForDoc: RegisteredEntry[] }> {
  return withVocabLock(documentId, async () => {
    const db = await getDb();
    const tx = db.transaction('registeredEntries', 'readwrite');
    const byDocIdx = tx.store.index('by-document');
    const existingList = await byDocIdx.getAll(documentId);
    const existingByNorm = new Map(existingList.map((e) => [e.normalizedHeadword, e]));
    let maxOrder = existingList.reduce((m, e) => Math.max(m, e.registeredOrder), 0);

    const outEntries: RegisteredEntry[] = [];
    let insertedCount = 0;
    const now = Date.now();

    for (const entry of entries) {
      const existing = existingByNorm.get(entry.normalizedHeadword);
      if (existing) {
        outEntries.push(existing);
        continue;
      }
      const record: RegisteredEntry = {
        ...entry,
        id: generateId(),
        documentId,
        registeredAt: now,
        registeredOrder: ++maxOrder,
      };
      await tx.store.put(record);
      existingByNorm.set(record.normalizedHeadword, record);
      existingList.push(record);
      outEntries.push(record);
      insertedCount++;
    }

    await tx.done;
    if (insertedCount > 0) {
      broadcastVocabChange(documentId);
    }
    existingList.sort((a, b) => a.registeredOrder - b.registeredOrder);
    return { entries: outEntries, insertedCount, allForDoc: existingList };
  });
}

export async function unregisterEntryByDocNorm(
  documentId: string,
  normalizedHeadword: string
): Promise<boolean> {
  return withVocabLock(documentId, async () => {
    const db = await getDb();
    const tx = db.transaction('registeredEntries', 'readwrite');
    const existing = await tx.store
      .index('by-doc-norm')
      .get([documentId, normalizedHeadword]);
    if (!existing) {
      await tx.done;
      return false;
    }
    await tx.store.delete(existing.id);
    await tx.done;
    broadcastVocabChange(documentId);
    return true;
  });
}

export async function deleteRegisteredEntryById(id: string): Promise<void> {
  const db = await getDb();
  const existing = await db.get('registeredEntries', id);
  if (!existing) return;
  await withVocabLock(existing.documentId, async () => {
    const tx = db.transaction('registeredEntries', 'readwrite');
    await tx.store.delete(id);
    await tx.done;
    broadcastVocabChange(existing.documentId);
  });
}

export async function countVocabByDocument(): Promise<Record<string, number>> {
  const db = await getDb();
  const all = await db.getAll('registeredEntries');
  const counts: Record<string, number> = {};
  for (const e of all) {
    counts[e.documentId] = (counts[e.documentId] ?? 0) + 1;
  }
  return counts;
}

// --- External Dictionaries ---
export async function getAllExternalDicts(): Promise<ExternalDictionaryMeta[]> {
  const db = await getDb();
  return db.getAll('externalDicts');
}

export async function putExternalDict(meta: ExternalDictionaryMeta): Promise<void> {
  const db = await getDb();
  await db.put('externalDicts', meta);
}

export async function putExternalDictEntriesBatch(
  entries: ExternalDictEntryRecord[]
): Promise<void> {
  if (entries.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('externalDictEntries', 'readwrite');
  for (const e of entries) {
    await tx.store.put(e);
  }
  await tx.done;
}

export async function getExternalDictEntry(
  dictId: string,
  normalizedHeadword: string
): Promise<ExternalDictEntryRecord | undefined> {
  const db = await getDb();
  return db.get('externalDictEntries', `${dictId}\t${normalizedHeadword}`);
}

export async function getAllExternalDictEntries(dictId: string): Promise<ExternalDictEntryRecord[]> {
  const db = await getDb();
  return db.getAllFromIndex('externalDictEntries', 'by-dict', dictId);
}

export async function deleteExternalDictCascade(dictId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['externalDicts', 'externalDictEntries', 'dictCache'], 'readwrite');
  await tx.objectStore('externalDicts').delete(dictId);
  const cacheStore = tx.objectStore('dictCache');
  await cacheStore.delete(`ext-idioms:${dictId}`);
  const resPrefix = `ext-res:${dictId}:`;
  const allCacheKeys = await cacheStore.getAllKeys();
  for (const ck of allCacheKeys) {
    if (String(ck).startsWith(resPrefix)) {
      await cacheStore.delete(ck);
    }
  }
  const idx = tx.objectStore('externalDictEntries').index('by-dict');
  let cursor = await idx.openKeyCursor(dictId);
  while (cursor) {
    await tx.objectStore('externalDictEntries').delete(cursor.primaryKey);
    cursor = await cursor.continue();
  }
  await tx.done;
}

// --- Imported Fonts ---
export async function getAllImportedFontMetas(): Promise<ImportedFontMeta[]> {
  const db = await getDb();
  const records = await db.getAll('importedFonts');
  return records.map(({ data: _omit, ...meta }) => meta);
}

export async function getAllImportedFontsFull(): Promise<ImportedFontRecord[]> {
  const db = await getDb();
  return db.getAll('importedFonts');
}

export async function putImportedFont(font: ImportedFontRecord): Promise<void> {
  const db = await getDb();
  await db.put('importedFonts', font);
}

export async function deleteImportedFont(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('importedFonts', id);
}

// --- Dictionary Shard Cache (Strict, Verified, Versioned) ---
export async function getCachedDictData<T>(key: string): Promise<T | undefined> {
  const db = await getDb();
  const rec = await db.get('dictCache', key);
  return rec?.data as T | undefined;
}

export async function getCachedDictRecord(key: string): Promise<DictCacheRecord | undefined> {
  const db = await getDb();
  return db.get('dictCache', key);
}

export function computeFastContentDigest(data: unknown): string {
  // Fast deterministic structural digest over serialized parsed payload (non-blocking, distinct from source SHA-256)
  let s = '';
  try {
    s = JSON.stringify(data) ?? '';
  } catch {
    return 'unserializable';
  }
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}:${s.length}`;
}

export async function setCachedDictData(
  key: string,
  data: unknown,
  meta?: { version?: string; sha256?: string; storedDigest?: string; entryCount?: number }
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('dictCache', 'readwrite');
  try {
    await tx.store.put({
      key,
      data,
      cachedAt: Date.now(),
      version: meta?.version,
      sha256: meta?.sha256,
      storedDigest: meta?.storedDigest,
      entryCount: meta?.entryCount,
    });
    await tx.done;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // ignore abort error
    }
    throw err;
  }
}

/**
 * Writes a dictionary record and verifies BOTH metadata (version/source sha256/count)
 * AND actual read-back content integrity digest from IndexedDB. Throws on any mismatch or quota failure.
 */
export async function setCachedDictDataVerified(
  key: string,
  data: unknown,
  expected?: { version?: string; sha256?: string; entryCount?: number; requireObject?: boolean }
): Promise<void> {
  const computedCount =
    expected?.entryCount ??
    (data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data as Record<string, unknown>).length
      : Array.isArray(data)
        ? data.length
        : undefined);
  const writeDigest = computeFastContentDigest(data);

  await setCachedDictData(key, data, {
    version: expected?.version,
    sha256: expected?.sha256,
    storedDigest: writeDigest,
    entryCount: computedCount,
  });

  const db = await getDb();
  const check = await db.get('dictCache', key);
  if (!check || check.data === undefined || check.data === null) {
    throw new Error(`IndexedDB への保存検証に失敗しました (${key})`);
  }
  if (expected?.requireObject !== false && typeof data === 'object' && data !== null) {
    if (typeof check.data !== 'object' || check.data === null) {
      throw new Error(`IndexedDB 保存データの型が破損しています (${key})`);
    }
    if (computedCount !== undefined && !Array.isArray(check.data)) {
      const readCount = Object.keys(check.data as Record<string, unknown>).length;
      if (readCount !== computedCount) {
        throw new Error(
          `IndexedDB 保存データの件数が不一致です (${key}: ${readCount} != ${computedCount})`
        );
      }
    }
  }
  const readDigest = computeFastContentDigest(check.data);
  if (readDigest !== writeDigest) {
    throw new Error(`IndexedDB 読戻し内容の整合性ハッシュが不一致です (${key})`);
  }
  if (expected?.version && check.version !== expected.version) {
    throw new Error(`IndexedDB 保存バージョンが不一致です (${key})`);
  }
  if (expected?.sha256 && check.sha256 !== expected.sha256) {
    throw new Error(`IndexedDB 保存ハッシュ情報が不一致です (${key})`);
  }
}

export async function saveExternalDictResource(
  dictId: string,
  resourcePath: string,
  mimeType: string,
  bytes: ArrayBuffer
): Promise<void> {
  const norm = resourcePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  await setCachedDictData(`ext-res:${dictId}:${norm}`, { mimeType, bytes });
}

export async function getExternalDictResource(
  dictId: string,
  resourcePath: string
): Promise<{ mimeType: string; bytes: ArrayBuffer } | undefined> {
  const norm = resourcePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  return getCachedDictData<{ mimeType: string; bytes: ArrayBuffer }>(`ext-res:${dictId}:${norm}`);
}

export async function getAllExternalDictResources(
  dictId: string
): Promise<Array<{ resourcePath: string; mimeType: string; bytes: ArrayBuffer }>> {
  const db = await getDb();
  const prefix = `ext-res:${dictId}:`;
  const all = await db.getAll('dictCache');
  const out: Array<{ resourcePath: string; mimeType: string; bytes: ArrayBuffer }> = [];
  for (const rec of all) {
    if (!rec.key.startsWith(prefix)) continue;
    const payload = rec.data as { mimeType?: unknown; bytes?: unknown } | undefined;
    if (
      payload &&
      typeof payload.mimeType === 'string' &&
      payload.bytes instanceof ArrayBuffer
    ) {
      out.push({
        resourcePath: rec.key.slice(prefix.length),
        mimeType: payload.mimeType,
        bytes: payload.bytes,
      });
    }
  }
  return out;
}

export async function deleteExternalDictResources(dictId: string): Promise<void> {
  const all = await getAllCachedDictKeys();
  const target = all.filter((k) => k.startsWith(`ext-res:${dictId}:`));
  if (target.length > 0) await deleteCachedDictKeys(target);
}

export async function deleteAllExternalDictResources(): Promise<void> {
  const all = await getAllCachedDictKeys();
  const target = all.filter((k) => k.startsWith('ext-res:'));
  if (target.length > 0) await deleteCachedDictKeys(target);
}

export async function getAllCachedDictKeys(): Promise<string[]> {
  const db = await getDb();
  const keys = await db.getAllKeys('dictCache');
  return keys.map(String);
}

export async function deleteCachedDictKeys(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('dictCache', 'readwrite');
  try {
    for (const k of keys) {
      await tx.store.delete(k);
    }
    await tx.done;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function promoteStagedDictVersion(params: {
  stagingPrefix: string;
  activePrefix: string;
  activeVersion: string;
  meta: unknown;
  keys: string[];
}): Promise<void> {
  const { stagingPrefix, activePrefix, activeVersion, meta, keys } = params;
  const db = await getDb();

  // Step 1: Copy all staged entries into active version namespace and flip active pointer in ONE atomic tx.
  // Never delete the old active version until AFTER the new version is durably committed!
  const commitTx = db.transaction('dictCache', 'readwrite');
  try {
    for (const k of keys) {
      const staged = await commitTx.store.get(`${stagingPrefix}${k}`);
      if (!staged || staged.data === undefined || staged.data === null) {
        throw new Error(`ステージングデータが見つかりません (${k})`);
      }
      await commitTx.store.put({
        key: `${activePrefix}${k}`,
        data: staged.data,
        cachedAt: Date.now(),
        version: activeVersion,
        sha256: staged.sha256,
        storedDigest: staged.storedDigest,
        entryCount: staged.entryCount,
      });
    }
    await commitTx.store.put({
      key: `integrity:${activeVersion}`,
      data: {
        version: activeVersion,
        verifiedKeys: keys.length,
        committedAt: Date.now(),
        deepVerified: false,
      },
      cachedAt: Date.now(),
      version: activeVersion,
    });
    await commitTx.store.put({
      key: 'active:version',
      data: activeVersion,
      cachedAt: Date.now(),
      version: activeVersion,
    });
    await commitTx.store.put({
      key: 'active:meta',
      data: meta,
      cachedAt: Date.now(),
      version: activeVersion,
    });
    await commitTx.done;
  } catch (err) {
    try {
      commitTx.abort();
    } catch {
      // ignore
    }
    throw err;
  }

  // Step 2: Best-effort cleanup of this operation's staging keys, stale orphan staging keys (>1h old),
  // and obsolete legacy/older bundled versions (NEVER touches user stores!).
  try {
    const existing = await db.getAll('dictCache');
    const cutoff = Date.now() - 60 * 60 * 1000;
    const toDelete: string[] = [];
    for (const rec of existing) {
      const k = rec.key;
      const isOwnStaging = k.startsWith(stagingPrefix);
      const isStaleOtherStaging = k.startsWith('staging:') && !isOwnStaging && rec.cachedAt < cutoff;
      const isOldBundled =
        (k.startsWith('v:') && !k.startsWith(activePrefix)) ||
        (k.startsWith('integrity:') && k !== `integrity:${activeVersion}`) ||
        k === 'meta' ||
        k === 'inflections' ||
        k === 'variants' ||
        k === 'idioms' ||
        k.startsWith('shard:');
      if (isOwnStaging || isStaleOtherStaging || isOldBundled) {
        toDelete.push(k);
      }
    }
    if (toDelete.length > 0) {
      await deleteCachedDictKeys(toDelete);
    }
  } catch {
    // Cleanup failure must not roll back a committed active version
  }
}

export async function markDictIntegrityDeepVerified(
  version: string,
  verifiedKeys: number
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('dictCache', 'readwrite');
  const existing = await tx.store.get(`integrity:${version}`);
  const prevData =
    existing && typeof existing.data === 'object' && existing.data !== null
      ? (existing.data as Record<string, unknown>)
      : {};
  await tx.store.put({
    key: `integrity:${version}`,
    data: {
      ...prevData,
      version,
      verifiedKeys,
      deepVerified: true,
      deepVerifiedAt: Date.now(),
    },
    cachedAt: Date.now(),
    version,
  });
  await tx.done;
}
