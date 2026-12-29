import JSZip from 'jszip';
import {
  generateId,
  getAllDisplayOverrides,
  getAllDocumentsFull,
  getAllExternalDictEntries,
  getAllExternalDictResources,
  getAllExternalDicts,
  getAllFolders,
  getAllImportedFontsFull,
  getAllReadingPositions,
  getAllRegisteredEntries,
  getCachedDictData,
  getDb,
  loadAppPrefs,
  type ExternalDictEntryRecord,
} from '../db/indexedDb';
import type {
  AppPreferences,
  BackupManifest,
  BackupValidationResult,
  DisplayOverrideRecord,
  DocumentItem,
  ExternalDictionaryMeta,
  FolderItem,
  ImportedFontRecord,
  ReadingPosition,
  RegisteredEntry,
} from '../types/models';
import { sha256Hex } from './charsetDetector';
import { clearExternalLookupCache } from './dictionaryStore';
import { detectSafeMdictResourceMime } from './externalDictParsers';
import { loadCustomFontFace } from './fontManager';
import { buildExternalIdiomIndex, type IdiomsJson } from './idiomIndex';

const BACKUP_SCHEMA_VERSION = 2;
const MAX_ZIP_ENTRIES = 10000;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024; // 512MB zip-bomb guard

const REQUIRED_DATA_FILES = [
  'data/folders.json',
  'data/documents.json',
  'data/readingPositions.json',
  'data/displayOverrides.json',
  'data/registeredEntries.json',
  'data/externalDicts.json',
  'data/importedFonts.json',
  'data/appPrefs.json',
] as const;

function isSafeZipPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.startsWith('\\')) return false;
  if (path.includes('\0') || path.includes(':')) return false;
  const parts = path.split(/[/\\]/);
  for (const part of parts) {
    if (part === '..') return false;
  }
  return true;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Validates common font binary signatures (TTF, OTF, WOFF, WOFF2, TrueType Collection).
 */
export function hasValidFontMagicBytes(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 12) return false;
  const view = new Uint8Array(buffer, 0, 4);
  const tag = String.fromCharCode(view[0], view[1], view[2], view[3]);
  // wOFF (WOFF1), wOF2 (WOFF2), OTTO (CFF OTF), ttcf (TTC)
  if (tag === 'wOFF' || tag === 'wOF2' || tag === 'OTTO' || tag === 'ttcf') return true;
  // TrueType sfnt version 0x00010000 or 'true' / 'typ1'
  if (view[0] === 0x00 && view[1] === 0x01 && view[2] === 0x00 && view[3] === 0x00) return true;
  if (tag === 'true' || tag === 'typ1') return true;
  return false;
}

function getDeclaredZipEntrySize(entry: JSZip.JSZipObject): number | null {
  const internal = entry as unknown as { _data?: { uncompressedSize?: number } };
  const sz = internal._data?.uncompressedSize;
  return typeof sz === 'number' && Number.isFinite(sz) && sz >= 0 ? sz : null;
}

function hasDuplicateIds(items: Array<{ id?: unknown }>): string[] {
  const seen = new Set<string>();
  const dups: string[] = [];
  for (const item of items) {
    if (typeof item.id !== 'string' || !item.id) continue;
    if (seen.has(item.id)) dups.push(item.id);
    else seen.add(item.id);
  }
  return dups;
}

interface MergeLedger {
  folderIdMap: Record<string, string>;
  docIdMap: Record<string, string>;
  dictIdMap: Record<string, string>;
  fontIdMap: Record<string, string>;
}

/**
 * Checks whether a folder array contains any parentId cycle or dangling parent reference.
 */
export function detectFolderGraphIssues(folders: FolderItem[]): string[] {
  const issues: string[] = [];
  const byId = new Map(folders.map((f) => [f.id, f]));

  for (const f of folders) {
    if (f.parentId !== null && !byId.has(f.parentId)) {
      issues.push(`フォルダ「${f.name}」の親フォルダ (${f.parentId}) が存在しません。`);
    }
    const visited = new Set<string>();
    let curr: FolderItem | undefined = f;
    while (curr) {
      if (visited.has(curr.id)) {
        issues.push(`フォルダ階層に循環参照が検出されました (${f.name})。`);
        break;
      }
      visited.add(curr.id);
      curr = curr.parentId ? byId.get(curr.parentId) : undefined;
    }
  }
  return issues;
}

/**
 * Orders folders topologically so parent folders are always inserted before children.
 */
export function sortFoldersTopologically(folders: FolderItem[]): FolderItem[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const depthCache = new Map<string, number>();

  const depthOf = (id: string, seen: Set<string>): number => {
    if (depthCache.has(id)) return depthCache.get(id)!;
    if (seen.has(id)) return 0;
    const f = byId.get(id);
    if (!f || !f.parentId || !byId.has(f.parentId)) {
      depthCache.set(id, 0);
      return 0;
    }
    seen.add(id);
    const d = 1 + depthOf(f.parentId, seen);
    depthCache.set(id, d);
    return d;
  };

  return [...folders].sort((a, b) => depthOf(a.id, new Set()) - depthOf(b.id, new Set()));
}

/**
 * Exports all IndexedDB user data (folders, docs w/ rawBytes, reading positions,
 * display overrides, vocab snapshots, external dicts + idiom indexes, fonts, app prefs)
 * into a single checksummed ZIP archive.
 */
export async function exportFullBackupZip(
  onProgress?: (msg: string) => void
): Promise<{ blob: Blob; filename: string; manifest: BackupManifest }> {
  const zip = new JSZip();
  onProgress?.('ライブラリデータを収集中...');

  const [
    folders,
    documents,
    readingPositions,
    displayOverrides,
    registeredEntries,
    externalDicts,
    importedFonts,
    appPrefs,
  ] = await Promise.all([
    getAllFolders(),
    getAllDocumentsFull(),
    getAllReadingPositions(),
    getAllDisplayOverrides(),
    getAllRegisteredEntries(),
    getAllExternalDicts(),
    getAllImportedFontsFull(),
    loadAppPrefs(),
  ]);

  const checksums: Record<string, string> = {};
  const addJson = async (path: string, data: unknown) => {
    const str = JSON.stringify(data);
    checksums[path] = await sha256Hex(str);
    zip.file(path, str);
  };

  await addJson('data/folders.json', folders);
  await addJson(
    'data/documents.json',
    documents.map((d) => ({
      ...d,
      rawBytesB64: arrayBufferToBase64(d.rawBytes),
      rawBytes: undefined,
    }))
  );
  await addJson('data/readingPositions.json', readingPositions);
  await addJson('data/displayOverrides.json', displayOverrides);
  await addJson('data/registeredEntries.json', registeredEntries);
  await addJson('data/appPrefs.json', appPrefs);
  await addJson('data/externalDicts.json', externalDicts);

  onProgress?.('外部辞書・メディア・フォントを格納中...');
  let totalExternalResources = 0;
  for (const dict of externalDicts) {
    const entries = await getAllExternalDictEntries(dict.id);
    await addJson(`externalDicts/${dict.id}.json`, entries);
    const idiomIdx = await getCachedDictData<IdiomsJson>(`ext-idioms:${dict.id}`).catch(() => undefined);
    if (idiomIdx) {
      await addJson(`externalDicts/${dict.id}.idioms.json`, idiomIdx);
    }
    const resources = await getAllExternalDictResources(dict.id);
    if (resources.length > 0) {
      const resMeta: Array<{ resourcePath: string; mimeType: string; byteLength: number }> = [];
      for (const res of resources) {
        const resZipPath = `externalDictResources/${dict.id}/${res.resourcePath}`;
        if (!isSafeZipPath(resZipPath)) continue;
        checksums[resZipPath] = await sha256Hex(res.bytes);
        zip.file(resZipPath, res.bytes);
        resMeta.push({
          resourcePath: res.resourcePath,
          mimeType: res.mimeType,
          byteLength: res.bytes.byteLength,
        });
        totalExternalResources++;
      }
      if (resMeta.length > 0) {
        await addJson(`externalDictResources/${dict.id}.meta.json`, resMeta);
      }
    }
  }

  const fontMetas = importedFonts.map(({ data: _omit, ...meta }) => meta);
  await addJson('data/importedFonts.json', fontMetas);
  for (const font of importedFonts) {
    const path = `fonts/${font.id}.${font.format}`;
    checksums[path] = await sha256Hex(font.data);
    zip.file(path, font.data);
  }

  const manifest: BackupManifest = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appName: 'Lextract',
    createdAt: Date.now(),
    counts: {
      folders: folders.length,
      documents: documents.length,
      readingPositions: readingPositions.length,
      displayOverrides: displayOverrides.length,
      registeredEntries: registeredEntries.length,
      externalDicts: externalDicts.length,
      externalDictResources: totalExternalResources,
      importedFonts: importedFonts.length,
    },
    checksums,
  };
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));

  onProgress?.('ZIPアーカイブを生成中...');
  const blob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return {
    blob,
    filename: `lextract-backup-${dateStr}.zip`,
    manifest,
  };
}

interface ParsedBackupPayload {
  manifest: BackupManifest;
  folders: FolderItem[];
  documents: DocumentItem[];
  readingPositions: ReadingPosition[];
  displayOverrides: DisplayOverrideRecord[];
  registeredEntries: RegisteredEntry[];
  externalDicts: ExternalDictionaryMeta[];
  externalDictEntriesById: Map<string, ExternalDictEntryRecord[]>;
  externalDictIdiomsById: Map<string, IdiomsJson>;
  externalDictResourcesById: Map<string, Array<{ resourcePath: string; mimeType: string; bytes: ArrayBuffer }>>;
  fontRecords: ImportedFontRecord[];
  appPrefs: AppPreferences;
}

async function parseAndValidateBackupPayload(
  zip: JSZip,
  manifest: BackupManifest
): Promise<{ payload: ParsedBackupPayload | null; errors: string[]; warnings: string[] }> {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Enforce required data files strictly (NO silent fallback: [])
  for (const reqPath of REQUIRED_DATA_FILES) {
    if (!zip.file(reqPath)) {
      errors.push(`必須ファイルが不足しています: ${reqPath}`);
    }
    if (!manifest.checksums || !manifest.checksums[reqPath]) {
      errors.push(`チェックサム情報が不足しています: ${reqPath}`);
    }
  }
  if (errors.length > 0) return { payload: null, errors, warnings };

  const readStrictJson = async <T>(path: string): Promise<T> => {
    const f = zip.file(path);
    if (!f) throw new Error(`必須ファイルがありません: ${path}`);
    return JSON.parse(await f.async('string')) as T;
  };

  let folders: FolderItem[];
  let rawDocs: Array<DocumentItem & { rawBytesB64?: string }>;
  let readingPositions: ReadingPosition[];
  let displayOverrides: DisplayOverrideRecord[];
  let registeredEntries: RegisteredEntry[];
  let externalDicts: ExternalDictionaryMeta[];
  let fontMetas: Array<Omit<ImportedFontRecord, 'data'>>;
  let appPrefs: AppPreferences;

  try {
    folders = await readStrictJson<FolderItem[]>('data/folders.json');
    rawDocs = await readStrictJson<Array<DocumentItem & { rawBytesB64?: string }>>('data/documents.json');
    readingPositions = await readStrictJson<ReadingPosition[]>('data/readingPositions.json');
    displayOverrides = await readStrictJson<DisplayOverrideRecord[]>('data/displayOverrides.json');
    registeredEntries = await readStrictJson<RegisteredEntry[]>('data/registeredEntries.json');
    externalDicts = await readStrictJson<ExternalDictionaryMeta[]>('data/externalDicts.json');
    fontMetas = await readStrictJson<Array<Omit<ImportedFontRecord, 'data'>>>('data/importedFonts.json');
    appPrefs = await readStrictJson<AppPreferences>('data/appPrefs.json');
  } catch (err) {
    errors.push(`JSONデータの解析に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return { payload: null, errors, warnings };
  }

  if (
    !Array.isArray(folders) ||
    !Array.isArray(rawDocs) ||
    !Array.isArray(readingPositions) ||
    !Array.isArray(displayOverrides) ||
    !Array.isArray(registeredEntries) ||
    !Array.isArray(externalDicts) ||
    !Array.isArray(fontMetas) ||
    !appPrefs ||
    typeof appPrefs !== 'object'
  ) {
    errors.push('バックアップJSONの構造が不正です。');
    return { payload: null, errors, warnings };
  }

  // Validate duplicate IDs & basic field types strictly
  for (const dup of hasDuplicateIds(folders)) {
    errors.push(`重複したフォルダIDが存在します: ${dup}`);
  }
  for (const dup of hasDuplicateIds(rawDocs)) {
    errors.push(`重複した英文IDが存在します: ${dup}`);
  }
  for (const dup of hasDuplicateIds(registeredEntries)) {
    errors.push(`重複した単語帳IDが存在します: ${dup}`);
  }
  for (const dup of hasDuplicateIds(displayOverrides)) {
    errors.push(`重複した表示設定IDが存在します: ${dup}`);
  }
  for (const dup of hasDuplicateIds(externalDicts)) {
    errors.push(`重複した外部辞書IDが存在します: ${dup}`);
  }
  for (const dup of hasDuplicateIds(fontMetas)) {
    errors.push(`重複したフォントIDが存在します: ${dup}`);
  }

  for (const f of folders) {
    if (typeof f.id !== 'string' || typeof f.name !== 'string') {
      errors.push('フォルダレコードの型が不正です。');
      break;
    }
  }
  for (const d of rawDocs) {
    if (typeof d.id !== 'string' || typeof d.title !== 'string' || typeof d.content !== 'string') {
      errors.push('英文レコードの型が不正です。');
      break;
    }
  }

  // Validate folder graph cycles & parent refs
  errors.push(...detectFolderGraphIssues(folders));

  const folderIdSet = new Set(folders.map((f) => f.id));
  const documents: DocumentItem[] = rawDocs.map(({ rawBytesB64, ...document }) => ({
    ...document,
    rawBytes: rawBytesB64 ? base64ToArrayBuffer(rawBytesB64) : new ArrayBuffer(0),
  }));
  const docById = new Map(documents.map((d) => [d.id, d]));
  const docIdSet = new Set(documents.map((d) => d.id));
  const dictIdSet = new Set(['bundled', ...externalDicts.map((d) => d.id)]);
  const fontIdSet = new Set(fontMetas.map((f) => f.id));

  for (const d of documents) {
    if (d.folderId !== null && !folderIdSet.has(d.folderId)) {
      errors.push(`英文「${d.title}」が存在しないフォルダ (${d.folderId}) を参照しています。`);
    }
  }
  // Strict dangling reference & bounds checks (rejected rather than silently restored as orphans)
  const seenPosDocIds = new Set<string>();
  for (const p of readingPositions) {
    if (seenPosDocIds.has(p.documentId)) {
      errors.push(`読書位置レコードのdocumentIdが重複しています (${p.documentId})。`);
      continue;
    }
    seenPosDocIds.add(p.documentId);
    const targetDoc = docById.get(p.documentId);
    if (!targetDoc) {
      errors.push(`読書位置レコードが存在しない英文を参照しています (docId=${p.documentId})。`);
      continue;
    }
    if (
      typeof p.charOffset !== 'number' ||
      !Number.isFinite(p.charOffset) ||
      p.charOffset < 0 ||
      p.charOffset > targetDoc.content.length
    ) {
      errors.push(`読書位置のcharOffsetが範囲外です (docId=${p.documentId}, offset=${p.charOffset})。`);
    }
    if (
      typeof p.splitRatio !== 'number' ||
      !Number.isFinite(p.splitRatio) ||
      p.splitRatio < 0.1 ||
      p.splitRatio > 0.9
    ) {
      errors.push(`読書位置のsplitRatioが範囲外です (docId=${p.documentId}, ratio=${p.splitRatio})。`);
    }
  }
  for (const r of registeredEntries) {
    if (!docIdSet.has(r.documentId)) {
      errors.push(`単語帳レコードが存在しない英文を参照しています (docId=${r.documentId})。`);
    }
    if (r.dictId && !dictIdSet.has(r.dictId)) {
      warnings.push(`単語帳「${r.headword}」の参照元辞書 (${r.dictId}) は未同梱です（スナップショット語義は保持されます）。`);
    }
  }
  for (const ov of displayOverrides) {
    if (ov.scope === 'folder' && !folderIdSet.has(ov.targetId)) {
      errors.push(`表示設定が存在しないフォルダを参照しています (${ov.targetId})。`);
    }
    if (ov.scope === 'document' && !docIdSet.has(ov.targetId)) {
      errors.push(`表示設定が存在しない英文を参照しています (${ov.targetId})。`);
    }
    if (
      ov.values?.enFontId &&
      !ov.values.enFontId.startsWith('builtin:') &&
      !fontIdSet.has(ov.values.enFontId)
    ) {
      errors.push(`表示設定が存在しない英語フォントを参照しています (${ov.values.enFontId})。`);
    }
    if (
      ov.values?.dictFontId &&
      !ov.values.dictFontId.startsWith('builtin:') &&
      !fontIdSet.has(ov.values.dictFontId)
    ) {
      errors.push(`表示設定が存在しない辞書フォントを参照しています (${ov.values.dictFontId})。`);
    }
    if (
      ov.values?.jaFontId &&
      !ov.values.jaFontId.startsWith('builtin:') &&
      !fontIdSet.has(ov.values.jaFontId)
    ) {
      errors.push(`表示設定が存在しない和訳フォントを参照しています (${ov.values.jaFontId})。`);
    }
  }

  // Load external dictionary entries & idiom indexes strictly before mutating DB
  const externalDictEntriesById = new Map<string, ExternalDictEntryRecord[]>();
  const externalDictIdiomsById = new Map<string, IdiomsJson>();
  for (const ed of externalDicts) {
    const entryPath = `externalDicts/${ed.id}.json`;
    if (!zip.file(entryPath)) {
      errors.push(`外部辞書データが不足しています: ${entryPath}`);
      continue;
    }
    try {
      const entries = await readStrictJson<ExternalDictEntryRecord[]>(entryPath);
      if (!Array.isArray(entries)) {
        errors.push(`外部辞書データの形式が不正です: ${entryPath}`);
        continue;
      }
      if (typeof ed.entryCount === 'number' && entries.length !== ed.entryCount) {
        errors.push(
          `外部辞書「${ed.name}」の収録件数がメタデータと一致しません (${entries.length} != ${ed.entryCount})。`
        );
        continue;
      }
      externalDictEntriesById.set(ed.id, entries);
      const idiomPath = `externalDicts/${ed.id}.idioms.json`;
      if (zip.file(idiomPath)) {
        externalDictIdiomsById.set(ed.id, await readStrictJson<IdiomsJson>(idiomPath));
      } else {
        const idiomHws = entries.filter((e) => e.normalizedHeadword?.includes(' ')).map((e) => e.normalizedHeadword);
        if (idiomHws.length > 0) {
          externalDictIdiomsById.set(ed.id, buildExternalIdiomIndex(idiomHws));
        }
      }
    } catch {
      errors.push(`外部辞書データの解析に失敗しました: ${entryPath}`);
    }
  }

  // Load & validate external dictionary MDD binary resources strictly (optional for legacy backups)
  const externalDictResourcesById = new Map<
    string,
    Array<{ resourcePath: string; mimeType: string; bytes: ArrayBuffer }>
  >();
  for (const ed of externalDicts) {
    const resMetaPath = `externalDictResources/${ed.id}.meta.json`;
    if (!zip.file(resMetaPath)) continue;
    try {
      const resMetaList = await readStrictJson<
        Array<{ resourcePath: string; mimeType: string; byteLength: number }>
      >(resMetaPath);
      if (!Array.isArray(resMetaList)) {
        errors.push(`外部辞書メディアメタデータの形式が不正です: ${resMetaPath}`);
        continue;
      }
      const list: Array<{ resourcePath: string; mimeType: string; bytes: ArrayBuffer }> = [];
      for (const rm of resMetaList) {
        if (!rm || typeof rm.resourcePath !== 'string' || typeof rm.mimeType !== 'string') {
          errors.push(`外部辞書メディアメタデータ項目が不正です: ${resMetaPath}`);
          continue;
        }
        const zipPath = `externalDictResources/${ed.id}/${rm.resourcePath}`;
        if (!isSafeZipPath(zipPath)) {
          errors.push(`不正な外部辞書メディアパスです: ${zipPath}`);
          continue;
        }
        const zf = zip.file(zipPath);
        if (!zf) {
          errors.push(`外部辞書メディアファイルが不足しています: ${zipPath}`);
          continue;
        }
        const bytes = await zf.async('arraybuffer');
        const detectedMime = detectSafeMdictResourceMime(rm.resourcePath, new Uint8Array(bytes));
        if (!detectedMime || detectedMime !== rm.mimeType) {
          errors.push(`外部辞書メディアのMIMEまたはバイナリ署名が不正です: ${zipPath}`);
          continue;
        }
        list.push({
          resourcePath: rm.resourcePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase(),
          mimeType: detectedMime,
          bytes,
        });
      }
      externalDictResourcesById.set(ed.id, list);
    } catch {
      errors.push(`外部辞書メディアメタデータの解析に失敗しました: ${resMetaPath}`);
    }
  }

  // Load & verify font binaries strictly (magic bytes check)
  const fontRecords: ImportedFontRecord[] = [];
  for (const fm of fontMetas) {
    const fPath = `fonts/${fm.id}.${fm.format}`;
    const zf = zip.file(fPath);
    if (!zf) {
      errors.push(`フォントファイルが不足しています: ${fPath}`);
      continue;
    }
    const data = await zf.async('arraybuffer');
    if (!hasValidFontMagicBytes(data)) {
      errors.push(`フォントファイルのバイナリ署名が不正です: ${fPath}`);
      continue;
    }
    fontRecords.push({ ...fm, data });
  }

  if (errors.length > 0) return { payload: null, errors, warnings };

  return {
    payload: {
      manifest,
      folders,
      documents,
      readingPositions,
      displayOverrides,
      registeredEntries,
      externalDicts,
      externalDictEntriesById,
      externalDictIdiomsById,
      externalDictResourcesById,
      fontRecords,
      appPrefs,
    },
    errors,
    warnings,
  };
}

/**
 * Safely validates a backup ZIP archive before touching IndexedDB.
 * Guards against Zip Slip, zip bombs, missing required files, schema errors,
 * SHA-256 mismatches, folder cycles, and dangling references.
 */
export async function validateBackupZip(file: File): Promise<BackupValidationResult> {
  const errors: string[] = [];
  const warnings: string[] = [];

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(await file.arrayBuffer());
  } catch {
    return {
      valid: false,
      manifest: null,
      errors: ['ZIPファイルとして開けませんでした。破損していないか確認してください。'],
      warnings: [],
    };
  }

  const zipPaths = Object.keys(zip.files);
  if (zipPaths.length > MAX_ZIP_ENTRIES) {
    return {
      valid: false,
      manifest: null,
      errors: [`ZIP内のファイル数が上限 (${MAX_ZIP_ENTRIES}) を超えています。`],
      warnings: [],
    };
  }

  for (const path of zipPaths) {
    if (!isSafeZipPath(path)) {
      return {
        valid: false,
        manifest: null,
        errors: [`不正なパスが含まれているため拒否しました: ${path}`],
        warnings: [],
      };
    }
  }

  const manifestFile = zip.file('manifest.json');
  if (!manifestFile) {
    return {
      valid: false,
      manifest: null,
      errors: ['manifest.json が見つかりません。LextractのバックアップZIPではない可能性があります。'],
      warnings: [],
    };
  }

  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await manifestFile.async('string')) as BackupManifest;
  } catch {
    return {
      valid: false,
      manifest: null,
      errors: ['manifest.json のJSON形式が不正です。'],
      warnings: [],
    };
  }

  if (manifest.appName !== 'Lextract') {
    errors.push('バックアップ元のアプリ識別子が Lextract と一致しません。');
  }
  if (typeof manifest.schemaVersion !== 'number' || manifest.schemaVersion > BACKUP_SCHEMA_VERSION) {
    errors.push(`未対応のスキーマバージョンです (${manifest.schemaVersion})。`);
  }

  // Pre-decompression declared size guard across ALL archive entries
  let declaredTotal = 0;
  for (const path of zipPaths) {
    const entry = zip.files[path];
    if (!entry || entry.dir) continue;
    const decl = getDeclaredZipEntrySize(entry);
    if (decl !== null) {
      declaredTotal += decl;
      if (declaredTotal > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        return {
          valid: false,
          manifest,
          errors: ['ZIPヘッダ上の展開後サイズが安全上限 (512MB) を超えるため拒否しました。'],
          warnings: [],
        };
      }
    }
  }

  let totalUncompressed = 0;
  for (const [path, expectedHash] of Object.entries(manifest.checksums ?? {})) {
    const entry = zip.file(path);
    if (!entry) {
      errors.push(`必須ファイルが不足しています: ${path}`);
      continue;
    }
    const bytes = await entry.async('uint8array');
    totalUncompressed += bytes.byteLength;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      errors.push('展開後サイズが安全上限 (512MB) を超えるため拒否しました。');
      break;
    }
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== expectedHash) {
      errors.push(`チェックサムが一致しません: ${path}`);
    }
  }

  // Ensure every non-manifest file in the archive is covered by a checksum (prevent silent tampering)
  for (const path of zipPaths) {
    const entry = zip.files[path];
    if (!entry || entry.dir || path === 'manifest.json') continue;
    if (!manifest.checksums || !(path in manifest.checksums)) {
      errors.push(`チェックサム未登録のファイルが含まれています: ${path}`);
    }
  }

  if (errors.length === 0) {
    const parsed = await parseAndValidateBackupPayload(zip, manifest);
    errors.push(...parsed.errors);
    warnings.push(...parsed.warnings);
  }

  return {
    valid: errors.length === 0,
    manifest,
    errors,
    warnings,
  };
}

/**
 * Restores a validated backup ZIP atomically:
 * - 'overwrite': replaces ALL 9 user stores (including externalDictEntries!) in ONE transaction
 * - 'merge': non-destructive UUID-remapped merge preserving distinct documents even with identical text,
 *   handling folder topology and repeated-merge idempotency.
 */
export async function restoreBackupZip(params: {
  file: File;
  mode: 'overwrite' | 'merge';
  onProgress?: (msg: string) => void;
}): Promise<{ summary: string }> {
  const { file, mode, onProgress } = params;
  onProgress?.('バックアップを検証中...');
  const validation = await validateBackupZip(file);
  if (!validation.valid || !validation.manifest) {
    throw new Error(validation.errors.join('\n') || 'バックアップの検証に失敗しました。');
  }

  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const parsed = await parseAndValidateBackupPayload(zip, validation.manifest);
  if (!parsed.payload) {
    throw new Error(parsed.errors.join('\n') || 'バックアップデータの解析に失敗しました。');
  }

  const {
    folders,
    documents,
    readingPositions,
    displayOverrides,
    registeredEntries,
    externalDicts,
    externalDictEntriesById,
    externalDictIdiomsById,
    externalDictResourcesById,
    fontRecords,
    appPrefs,
  } = parsed.payload;

  const sortedFolders = sortFoldersTopologically(folders);
  const db = await getDb();

  if (mode === 'overwrite') {
    onProgress?.('既存データを単一トランザクションで完全に置き換え中...');
    const tx = db.transaction(
      [
        'folders',
        'documents',
        'readingPositions',
        'displayOverrides',
        'registeredEntries',
        'externalDicts',
        'externalDictEntries',
        'importedFonts',
        'appPrefs',
        'dictCache',
      ],
      'readwrite'
    );

    try {
      await Promise.all([
        tx.objectStore('folders').clear(),
        tx.objectStore('documents').clear(),
        tx.objectStore('readingPositions').clear(),
        tx.objectStore('displayOverrides').clear(),
        tx.objectStore('registeredEntries').clear(),
        tx.objectStore('externalDicts').clear(),
        tx.objectStore('externalDictEntries').clear(),
        tx.objectStore('importedFonts').clear(),
      ]);

      // Clear old external dict idiom indexes, MDD resources, and merge ledgers (preserve bundled offline dict!)
      const allCacheKeys = await tx.objectStore('dictCache').getAllKeys();
      for (const k of allCacheKeys) {
        const ks = String(k);
        if (ks.startsWith('ext-idioms:') || ks.startsWith('ext-res:') || ks.startsWith('backup-merge-map:')) {
          await tx.objectStore('dictCache').delete(k);
        }
      }

      for (const f of sortedFolders) await tx.objectStore('folders').put(f);
      for (const d of documents) await tx.objectStore('documents').put(d);
      for (const p of readingPositions) await tx.objectStore('readingPositions').put(p);
      for (const o of displayOverrides) await tx.objectStore('displayOverrides').put(o);
      for (const r of registeredEntries) await tx.objectStore('registeredEntries').put(r);
      for (const ed of externalDicts) {
        await tx.objectStore('externalDicts').put(ed);
        const entries = externalDictEntriesById.get(ed.id) ?? [];
        for (const e of entries) await tx.objectStore('externalDictEntries').put(e);
        const idm = externalDictIdiomsById.get(ed.id);
        if (idm) {
          await tx.objectStore('dictCache').put({
            key: `ext-idioms:${ed.id}`,
            data: idm,
            cachedAt: Date.now(),
          });
        }
        const resources = externalDictResourcesById.get(ed.id) ?? [];
        for (const res of resources) {
          await tx.objectStore('dictCache').put({
            key: `ext-res:${ed.id}:${res.resourcePath}`,
            data: { mimeType: res.mimeType, bytes: res.bytes },
            cachedAt: Date.now(),
          });
        }
      }
      for (const fn of fontRecords) await tx.objectStore('importedFonts').put(fn);
      await tx.objectStore('appPrefs').put(appPrefs, 'default');
      await tx.done;
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // ignore abort error
      }
      throw err;
    }

    clearExternalLookupCache();
    for (const fn of fontRecords) {
      try {
        await loadCustomFontFace(fn);
      } catch {
        // Ignore invalid font binary during restore
      }
    }
    return {
      summary: `上書き復元が完了しました（英文 ${documents.length}件、フォルダ ${folders.length}件、単語 ${registeredEntries.length}件）。`,
    };
  }

  // --- MERGE MODE (atomic read-decide-write inside ONE readwrite transaction!) ---
  onProgress?.('既存データと安全に統合中...');

  // Compute manifest fingerprint BEFORE opening the IDB transaction so awaiting WebCrypto
  // never causes the transaction to auto-commit prematurely.
  const manifestFingerprint = await sha256Hex(
    JSON.stringify({
      createdAt: validation.manifest.createdAt,
      counts: validation.manifest.counts,
      checksums: validation.manifest.checksums,
    })
  );
  const ledgerKey = `backup-merge-map:${manifestFingerprint.slice(0, 24)}`;

  // Single atomic readwrite transaction: IndexedDB serializes concurrent readwrite transactions
  // across tabs, preventing stale-read lost updates when another tab writes during merge!
  const tx = db.transaction(
    [
      'folders',
      'documents',
      'readingPositions',
      'displayOverrides',
      'registeredEntries',
      'externalDicts',
      'externalDictEntries',
      'importedFonts',
      'appPrefs',
      'dictCache',
    ],
    'readwrite'
  );

  let addedDocs = 0;
  let updatedDocs = 0;
  let mergedFolderCount = 0;
  let fontsToLoadAfterCommit: ImportedFontRecord[] = [];

  try {
    const [
      existingFoldersList,
      existingDocsList,
      existingPosList,
      existingOvList,
      existingRegList,
      existingDictsList,
      existingFontsList,
      storedPrefs,
      prevLedgerRec,
    ] = await Promise.all([
      tx.objectStore('folders').getAll(),
      tx.objectStore('documents').getAll(),
      tx.objectStore('readingPositions').getAll(),
      tx.objectStore('displayOverrides').getAll(),
      tx.objectStore('registeredEntries').getAll(),
      tx.objectStore('externalDicts').getAll(),
      tx.objectStore('importedFonts').getAll(),
      tx.objectStore('appPrefs').get('default'),
      tx.objectStore('dictCache').get(ledgerKey),
    ]);

    const currentPrefs: AppPreferences = storedPrefs
      ? {
          themeMode: storedPrefs.themeMode ?? appPrefs.themeMode,
          longPressMs: storedPrefs.longPressMs ?? appPrefs.longPressMs,
          longPressMoveCancelPx: storedPrefs.longPressMoveCancelPx ?? appPrefs.longPressMoveCancelPx,
          hapticFeedback: storedPrefs.hapticFeedback ?? appPrefs.hapticFeedback,
          activeDictId: storedPrefs.activeDictId ?? 'bundled',
          defaultSplitRatio: storedPrefs.defaultSplitRatio ?? appPrefs.defaultSplitRatio,
          sortMode: storedPrefs.sortMode ?? appPrefs.sortMode,
          sortDirection: storedPrefs.sortDirection ?? appPrefs.sortDirection,
          translationModelId:
            storedPrefs.translationModelId ??
            appPrefs.translationModelId ??
            'Xenova/opus-mt-en-jap',
          autoTranslateOnImport:
            storedPrefs.autoTranslateOnImport ??
            appPrefs.autoTranslateOnImport ??
            true,
        }
      : {
          ...appPrefs,
          activeDictId: 'bundled',
          translationModelId: appPrefs.translationModelId ?? 'Xenova/opus-mt-en-jap',
          autoTranslateOnImport: appPrefs.autoTranslateOnImport ?? true,
        };

    const existingFolders = new Map(existingFoldersList.map((f) => [f.id, f]));
    const existingDocs = new Map(existingDocsList.map((d) => [d.id, d]));
    const existingPos = new Map(existingPosList.map((p) => [p.documentId, p]));
    const existingOv = new Map(existingOvList.map((o) => [o.id, o]));
    const existingDicts = new Map(existingDictsList.map((d) => [d.id, d]));
    const existingFonts = new Map(existingFontsList.map((f) => [f.id, f]));
    const prevLedger = prevLedgerRec?.data as MergeLedger | undefined;

    const folderIdMap = new Map<string, string>(Object.entries(prevLedger?.folderIdMap ?? {}));
    const docIdMap = new Map<string, string>(Object.entries(prevLedger?.docIdMap ?? {}));
    const dictIdMap = new Map<string, string>(Object.entries(prevLedger?.dictIdMap ?? {}));
    const fontIdMap = new Map<string, string>(Object.entries(prevLedger?.fontIdMap ?? {}));

    // Detect collisions vs idempotent identical records synchronously inside tx
    const foldersToPut: FolderItem[] = [];
    for (const f of sortedFolders) {
      const ledgerTarget = folderIdMap.get(f.id);
      if (ledgerTarget && existingFolders.has(ledgerTarget)) {
        const prev = existingFolders.get(ledgerTarget)!;
        if (f.updatedAt > prev.updatedAt) {
          const mappedParent = f.parentId ? folderIdMap.get(f.parentId) ?? f.parentId : null;
          foldersToPut.push({ ...f, id: ledgerTarget, parentId: mappedParent });
        }
        continue;
      }
      const prev = existingFolders.get(f.id);
      if (!prev) {
        folderIdMap.set(f.id, f.id);
        const mappedParent = f.parentId ? folderIdMap.get(f.parentId) ?? f.parentId : null;
        foldersToPut.push({ ...f, parentId: mappedParent });
      } else if (prev.name === f.name && prev.createdAt === f.createdAt) {
        folderIdMap.set(f.id, f.id);
        if (f.updatedAt > prev.updatedAt) {
          const mappedParent = f.parentId ? folderIdMap.get(f.parentId) ?? f.parentId : null;
          foldersToPut.push({ ...f, parentId: mappedParent });
        }
      } else {
        const newId = generateId();
        folderIdMap.set(f.id, newId);
        const mappedParent = f.parentId ? folderIdMap.get(f.parentId) ?? f.parentId : null;
        foldersToPut.push({ ...f, id: newId, parentId: mappedParent });
      }
    }
    mergedFolderCount = foldersToPut.length;

    const docsToPut: DocumentItem[] = [];
    for (const d of documents) {
      const mappedFolderId = d.folderId ? folderIdMap.get(d.folderId) ?? d.folderId : null;
      const ledgerTarget = docIdMap.get(d.id);
      if (ledgerTarget && existingDocs.has(ledgerTarget)) {
        const prev = existingDocs.get(ledgerTarget)!;
        if (d.updatedAt > prev.updatedAt) {
          docsToPut.push({ ...d, id: ledgerTarget, folderId: mappedFolderId });
          updatedDocs++;
        }
        continue;
      }
      const prev = existingDocs.get(d.id);
      if (!prev) {
        docIdMap.set(d.id, d.id);
        docsToPut.push({ ...d, folderId: mappedFolderId });
        addedDocs++;
      } else if (prev.createdAt === d.createdAt && prev.contentHash === d.contentHash) {
        docIdMap.set(d.id, d.id);
        if (d.updatedAt > prev.updatedAt) {
          docsToPut.push({ ...d, folderId: mappedFolderId });
          updatedDocs++;
        }
      } else {
        const newId = generateId();
        docIdMap.set(d.id, newId);
        docsToPut.push({ ...d, id: newId, folderId: mappedFolderId });
        addedDocs++;
      }
    }

    const dictsToPut: ExternalDictionaryMeta[] = [];
    const dictEntriesToPut: ExternalDictEntryRecord[] = [];
    const dictIdiomsToPut: Array<{ key: string; data: IdiomsJson }> = [];
    const dictResourcesToPut: Array<{ key: string; data: { mimeType: string; bytes: ArrayBuffer } }> = [];
    for (const ed of externalDicts) {
      const ledgerTarget = dictIdMap.get(ed.id);
      if (ledgerTarget && existingDicts.has(ledgerTarget)) {
        const prev = existingDicts.get(ledgerTarget)!;
        if (ed.importedAt > prev.importedAt) {
          dictsToPut.push({ ...ed, id: ledgerTarget });
          const remappedEntries = (externalDictEntriesById.get(ed.id) ?? []).map((e) => ({
            ...e,
            key: `${ledgerTarget}\t${e.normalizedHeadword}`,
            dictId: ledgerTarget,
          }));
          dictEntriesToPut.push(...remappedEntries);
          const idm = externalDictIdiomsById.get(ed.id);
          if (idm) dictIdiomsToPut.push({ key: `ext-idioms:${ledgerTarget}`, data: idm });
          for (const res of externalDictResourcesById.get(ed.id) ?? []) {
            dictResourcesToPut.push({
              key: `ext-res:${ledgerTarget}:${res.resourcePath}`,
              data: { mimeType: res.mimeType, bytes: res.bytes },
            });
          }
        }
        continue;
      }
      const prev = existingDicts.get(ed.id);
      if (!prev) {
        dictIdMap.set(ed.id, ed.id);
        dictsToPut.push(ed);
        dictEntriesToPut.push(...(externalDictEntriesById.get(ed.id) ?? []));
        const idm = externalDictIdiomsById.get(ed.id);
        if (idm) dictIdiomsToPut.push({ key: `ext-idioms:${ed.id}`, data: idm });
        for (const res of externalDictResourcesById.get(ed.id) ?? []) {
          dictResourcesToPut.push({
            key: `ext-res:${ed.id}:${res.resourcePath}`,
            data: { mimeType: res.mimeType, bytes: res.bytes },
          });
        }
      } else if (prev.name === ed.name && prev.importedAt === ed.importedAt) {
        dictIdMap.set(ed.id, ed.id);
      } else {
        const newId = generateId();
        dictIdMap.set(ed.id, newId);
        dictsToPut.push({ ...ed, id: newId });
        const remappedEntries = (externalDictEntriesById.get(ed.id) ?? []).map((e) => ({
          ...e,
          key: `${newId}\t${e.normalizedHeadword}`,
          dictId: newId,
        }));
        dictEntriesToPut.push(...remappedEntries);
        const idm = externalDictIdiomsById.get(ed.id);
        if (idm) dictIdiomsToPut.push({ key: `ext-idioms:${newId}`, data: idm });
        for (const res of externalDictResourcesById.get(ed.id) ?? []) {
          dictResourcesToPut.push({
            key: `ext-res:${newId}:${res.resourcePath}`,
            data: { mimeType: res.mimeType, bytes: res.bytes },
          });
        }
      }
    }

    const fontsToPut: ImportedFontRecord[] = [];
    for (const fn of fontRecords) {
      const ledgerTarget = fontIdMap.get(fn.id);
      if (ledgerTarget && existingFonts.has(ledgerTarget)) {
        const prev = existingFonts.get(ledgerTarget)!;
        if (fn.importedAt > prev.importedAt) {
          fontsToPut.push({
            ...fn,
            id: ledgerTarget,
            familyName: prev.familyName,
          });
        }
        continue;
      }
      const prev = existingFonts.get(fn.id);
      if (!prev) {
        fontIdMap.set(fn.id, fn.id);
        fontsToPut.push(fn);
      } else if (prev.fileName === fn.fileName && prev.importedAt === fn.importedAt) {
        fontIdMap.set(fn.id, fn.id);
      } else {
        const newId = generateId();
        fontIdMap.set(fn.id, newId);
        fontsToPut.push({
          ...fn,
          id: newId,
          familyName: `LextractCustom_${newId.replace(/[^a-zA-Z0-9]/g, '')}`,
        });
      }
    }
    fontsToLoadAfterCommit = fontsToPut;

    const remapOverrideValues = (vals: DisplayOverrideRecord['values']): DisplayOverrideRecord['values'] => {
      const next = { ...vals };
      if (next.enFontId && fontIdMap.has(next.enFontId)) {
        next.enFontId = fontIdMap.get(next.enFontId);
      }
      if (next.dictFontId && fontIdMap.has(next.dictFontId)) {
        next.dictFontId = fontIdMap.get(next.dictFontId);
      }
      if (next.jaFontId && fontIdMap.has(next.jaFontId)) {
        next.jaFontId = fontIdMap.get(next.jaFontId);
      }
      return next;
    };

    for (const f of foldersToPut) await tx.objectStore('folders').put(f);
    for (const d of docsToPut) await tx.objectStore('documents').put(d);

    for (const p of readingPositions) {
      const mappedDocId = docIdMap.get(p.documentId) ?? p.documentId;
      const prev = existingPos.get(mappedDocId);
      if (!prev || p.updatedAt > prev.updatedAt) {
        await tx.objectStore('readingPositions').put({ ...p, documentId: mappedDocId });
      }
    }

    for (const o of displayOverrides) {
      const mappedTargetId =
        o.scope === 'folder'
          ? folderIdMap.get(o.targetId) ?? o.targetId
          : o.scope === 'document'
            ? docIdMap.get(o.targetId) ?? o.targetId
            : 'global';
      const mappedId = o.scope === 'global' ? 'global' : `${o.scope}:${mappedTargetId}`;
      const prev = existingOv.get(mappedId);
      if (!prev || o.updatedAt > prev.updatedAt) {
        await tx.objectStore('displayOverrides').put({
          ...o,
          id: mappedId,
          targetId: mappedTargetId,
          values: remapOverrideValues(o.values),
        });
      }
    }

    const existingRegKeys = new Set(
      existingRegList.map((r) => `${r.documentId}\t${r.normalizedHeadword}`)
    );
    const existingRegIds = new Set(existingRegList.map((r) => r.id));
    for (const r of registeredEntries) {
      const mappedDocId = docIdMap.get(r.documentId) ?? r.documentId;
      const key = `${mappedDocId}\t${r.normalizedHeadword}`;
      if (existingRegKeys.has(key)) continue;
      const mappedDictId = r.dictId !== 'bundled' ? dictIdMap.get(r.dictId) ?? r.dictId : 'bundled';
      const newEntryId = existingRegIds.has(r.id) ? generateId() : r.id;
      await tx.objectStore('registeredEntries').put({
        ...r,
        id: newEntryId,
        documentId: mappedDocId,
        dictId: mappedDictId,
      });
      existingRegKeys.add(key);
      existingRegIds.add(newEntryId);
    }

    for (const ed of dictsToPut) await tx.objectStore('externalDicts').put(ed);
    for (const e of dictEntriesToPut) await tx.objectStore('externalDictEntries').put(e);
    for (const idm of dictIdiomsToPut) {
      await tx.objectStore('dictCache').put({
        key: idm.key,
        data: idm.data,
        cachedAt: Date.now(),
      });
    }
    for (const res of dictResourcesToPut) {
      await tx.objectStore('dictCache').put({
        key: res.key,
        data: res.data,
        cachedAt: Date.now(),
      });
    }
    for (const fn of fontsToPut) await tx.objectStore('importedFonts').put(fn);

    const nextLedger: MergeLedger = {
      folderIdMap: Object.fromEntries(folderIdMap),
      docIdMap: Object.fromEntries(docIdMap),
      dictIdMap: Object.fromEntries(dictIdMap),
      fontIdMap: Object.fromEntries(fontIdMap),
    };
    await tx.objectStore('dictCache').put({
      key: ledgerKey,
      data: nextLedger,
      cachedAt: Date.now(),
    });

    const validDictIds = new Set([
      'bundled',
      ...existingDictsList.map((d) => d.id),
      ...dictsToPut.map((d) => d.id),
    ]);
    if (!validDictIds.has(currentPrefs.activeDictId)) {
      const remapped = dictIdMap.get(appPrefs.activeDictId) ?? 'bundled';
      await tx.objectStore('appPrefs').put(
        { ...currentPrefs, activeDictId: validDictIds.has(remapped) ? remapped : 'bundled' },
        'default'
      );
    }

    await tx.done;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // ignore abort error
    }
    throw err;
  }

  clearExternalLookupCache();
  for (const fn of fontsToLoadAfterCommit) {
    try {
      await loadCustomFontFace(fn);
    } catch {
      // Ignore invalid font binary during restore
    }
  }

  return {
    summary: `統合復元が完了しました（新規追加 ${addedDocs}件、更新 ${updatedDocs}件、フォルダ ${mergedFolderCount}件）。`,
  };
}
