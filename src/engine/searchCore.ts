import {
  computeFastContentDigest,
  getAllExternalDictEntries,
  getCachedDictData,
  getCachedDictRecord,
  getExternalDictEntry,
  setCachedDictDataVerified,
} from '../db/indexedDb';
import type {
  DictionaryEntry,
  DictionaryMetaJson,
  DictionarySense,
  EntryKind,
  ExternalDictionaryMeta,
  LookupResult,
} from '../types/models';
import { getDictAssetUrl } from '../utils/paths';
import { sha256Hex } from './charsetDetector';
import {
  buildExternalIdiomIndex,
  clearIdiomSentenceCache,
  detectIdiomsForToken,
  detectIdiomsInRange,
  type IdiomsJson,
} from './idiomDetector';
import { getLemmaCandidates, type InflectionMap } from './lemmatizer';
import {
  analyzeSentence,
  clearNlpAnalysisCache,
  getAlignedToken,
  NLP_MODEL_INFO,
} from './nlpAnalyzer';
import {
  findTokenAtOffset,
  normalizeHeadwordKey,
  tokenizeWithOffsets,
} from './tokenizer';
import {
  buildMultiWordVariantIndex,
  EMPTY_VARIANTS,
  findMultiWordVariantMatches,
  resolveVariantTargets,
  type MultiWordVariantIndex,
  type VariantsJson,
} from './variants';

// Compact Schema v2 shard tuple format from public/dict/<ch>.json:
// [headword, ipa, primaryPos, isIdiom(0|1), senses[], entryKindCode?]
// sense tuple: [sourceIdx, pos, senseText, usageNote?, grammarPattern?, exampleEn?, exampleJa?]
type SenseTuple = [number, string, string, string?, string?, string?, string?];
type EntryTuple = [string, string, string, number, SenseTuple[], string?];
type ShardMap = Record<string, EntryTuple>;

const ENTRY_KIND_FROM_CODE: Record<string, EntryKind> = {
  s: 'single_word',
  p: 'phrasal_verb',
  i: 'idiom',
  e: 'fixed_expression',
  c: 'compound',
  t: 'technical_term',
  r: 'proper_noun',
  u: 'multi_word_unknown',
};

let metaCache: DictionaryMetaJson | null = null;
let activeVersionCache: string | null = null;
let inflectionsCache: InflectionMap | null = null;
let idiomsCache: IdiomsJson | null = null;
let variantsCache: VariantsJson | null = null;
let multiWordVariantIndexCache: MultiWordVariantIndex | null = null;
let activeSnapshotCache: BundledDictSnapshot | null = null;
let snapshotLoadCount = 0;
let cacheGeneration = 1;
let customDictBaseUrl: string | null = null;
const externalIdiomsCache = new Map<string, IdiomsJson | null>();
// Registered open documents kept in Worker memory so long-press sends only { docId, docVersion, charOffset }
const registeredDocs = new Map<string, { version: number; text: string }>();

// Bounded LRU shard cache keyed by `${version}:${shardChar}` to prevent mixing versions
export const MAX_SHARD_MEMORY_CACHE = 8;
const shardMemoryCache = new Map<string, ShardMap>();
const shardInFlight = new Map<string, Promise<ShardMap>>();

// Bounded LRU cache for lookup entries keyed by `${dictId}@${version}\t${norm}`
const lookupCache = new Map<string, DictionaryEntry | null>();
const MAX_LOOKUP_CACHE = 400;

export function setSearchCoreDictBaseUrl(baseUrl: string): void {
  customDictBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

export function registerDocumentCore(docId: string, version: number, text: string): void {
  // Keep only the active document(s) without unbounded growth
  if (registeredDocs.size >= 4 && !registeredDocs.has(docId)) {
    const oldest = registeredDocs.keys().next().value;
    if (oldest !== undefined) registeredDocs.delete(oldest);
  }
  registeredDocs.set(docId, { version, text });
}

export function unregisterDocumentCore(docId: string): void {
  registeredDocs.delete(docId);
}

function resolveDictUrl(filename: string): string {
  if (customDictBaseUrl) {
    return `${customDictBaseUrl}${filename.replace(/^\/+/, '')}`;
  }
  return getDictAssetUrl(filename);
}

export function getSearchCoreMemoryStats(): {
  activeVersion: string | null;
  cachedShards: number;
  maxShards: number;
  lookupCacheSize: number;
  hasInflections: boolean;
  hasIdioms: boolean;
  hasVariants: boolean;
  multiWordVariantKeys: number;
  maxVariantPhraseTokens: number;
  registeredDocsCount: number;
  snapshotLoadCount: number;
  nlpModelVersion: string;
} {
  return {
    activeVersion: activeVersionCache,
    cachedShards: shardMemoryCache.size,
    maxShards: MAX_SHARD_MEMORY_CACHE,
    lookupCacheSize: lookupCache.size,
    hasInflections: inflectionsCache !== null,
    hasIdioms: idiomsCache !== null,
    hasVariants: variantsCache !== null,
    multiWordVariantKeys: multiWordVariantIndexCache?.totalMultiWordKeys ?? 0,
    maxVariantPhraseTokens: multiWordVariantIndexCache?.maxPhraseTokens ?? 0,
    registeredDocsCount: registeredDocs.size,
    snapshotLoadCount,
    nlpModelVersion: NLP_MODEL_INFO.modelVersion,
  };
}

function getCacheEntry(key: string): DictionaryEntry | null | undefined {
  if (!lookupCache.has(key)) return undefined;
  const val = lookupCache.get(key)!;
  lookupCache.delete(key);
  lookupCache.set(key, val);
  return val;
}

function setCacheEntry(key: string, val: DictionaryEntry | null): void {
  if (lookupCache.size >= MAX_LOOKUP_CACHE) {
    const oldest = lookupCache.keys().next().value;
    if (oldest !== undefined) lookupCache.delete(oldest);
  }
  lookupCache.set(key, val);
}

function getShardFromMemory(shardKey: string): ShardMap | undefined {
  if (!shardMemoryCache.has(shardKey)) return undefined;
  const data = shardMemoryCache.get(shardKey)!;
  shardMemoryCache.delete(shardKey);
  shardMemoryCache.set(shardKey, data);
  return data;
}

function putShardInMemory(shardKey: string, data: ShardMap): void {
  if (shardMemoryCache.has(shardKey)) {
    shardMemoryCache.delete(shardKey);
  } else if (shardMemoryCache.size >= MAX_SHARD_MEMORY_CACHE) {
    const oldest = shardMemoryCache.keys().next().value;
    if (oldest !== undefined) shardMemoryCache.delete(oldest);
  }
  shardMemoryCache.set(shardKey, data);
}

export function clearExternalLookupCacheCore(dictId?: string): void {
  cacheGeneration++;
  if (!dictId) {
    lookupCache.clear();
    externalIdiomsCache.clear();
    clearIdiomSentenceCache();
    return;
  }
  externalIdiomsCache.delete(dictId);
  for (const key of Array.from(lookupCache.keys())) {
    if (key.startsWith(`${dictId}@`)) lookupCache.delete(key);
  }
  clearIdiomSentenceCache(`${dictId}@`);
}

export function clearBundledMemoryCachesCore(): void {
  cacheGeneration++;
  metaCache = null;
  activeVersionCache = null;
  inflectionsCache = null;
  idiomsCache = null;
  variantsCache = null;
  multiWordVariantIndexCache = null;
  activeSnapshotCache = null;
  shardMemoryCache.clear();
  shardInFlight.clear();
  lookupCache.clear();
  clearIdiomSentenceCache();
  clearNlpAnalysisCache();
}

export function setActiveBundledMetaCore(meta: DictionaryMetaJson, version?: string): void {
  clearBundledMemoryCachesCore();
  metaCache = meta;
  activeVersionCache = version ?? meta.version;
}

function getShardKey(normHeadword: string): string {
  const first = normHeadword[0];
  return first && first >= 'a' && first <= 'z' ? first : '_';
}

function versionedKey(version: string, name: string): string {
  return `v:${version}:${name}`;
}

export async function verifyAndParseJsonDirect<T>(
  buffer: ArrayBuffer,
  expectedSha256?: string
): Promise<T> {
  if (expectedSha256) {
    const actualSha = await sha256Hex(buffer);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `SHA-256 不一致 (expected=${expectedSha256.slice(0, 12)}..., actual=${actualSha.slice(0, 12)}...)`
      );
    }
  }
  const text = new TextDecoder('utf-8').decode(buffer);
  return JSON.parse(text) as T;
}

async function fetchRawVerifiedJson<T>(
  url: string,
  expectedSha256?: string
): Promise<T> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) {
    throw new Error(`辞書ファイルの取得に失敗しました: ${url} (${res.status})`);
  }
  const buffer = await res.arrayBuffer();
  return verifyAndParseJsonDirect<T>(buffer, expectedSha256);
}

export async function loadBundledMetaCore(options?: {
  preferNetwork?: boolean;
}): Promise<DictionaryMetaJson> {
  if (metaCache && !options?.preferNetwork) return metaCache;

  const preferNetwork = options?.preferNetwork ?? false;
  if (!preferNetwork) {
    const activeMeta = await getCachedDictData<DictionaryMetaJson>('active:meta').catch(
      () => undefined
    );
    const activeVer = await getCachedDictData<string>('active:version').catch(() => undefined);
    if (activeMeta && activeVer && activeMeta.version === activeVer) {
      metaCache = activeMeta;
      activeVersionCache = activeVer;
      return activeMeta;
    }
  }

  try {
    const fetched = await fetchRawVerifiedJson<DictionaryMetaJson>(resolveDictUrl('meta.json'));
    if (preferNetwork) {
      return fetched;
    }
    metaCache = fetched;
    if (!activeVersionCache) {
      const storedVer = await getCachedDictData<string>('active:version').catch(() => undefined);
      activeVersionCache = storedVer && storedVer === fetched.version ? storedVer : fetched.version;
    }
    return fetched;
  } catch (err) {
    const fallbackMeta = await getCachedDictData<DictionaryMetaJson>('active:meta').catch(
      () => undefined
    );
    const fallbackVer = await getCachedDictData<string>('active:version').catch(() => undefined);
    if (fallbackMeta && fallbackVer && fallbackMeta.version === fallbackVer) {
      metaCache = fallbackMeta;
      activeVersionCache = fallbackVer;
      return fallbackMeta;
    }
    throw err;
  }
}

async function getActiveVersionCore(): Promise<string> {
  if (activeVersionCache) return activeVersionCache;
  const stored = await getCachedDictData<string>('active:version').catch(() => undefined);
  if (stored) {
    activeVersionCache = stored;
    return stored;
  }
  const meta = await loadBundledMetaCore();
  return meta.version;
}

export interface BundledDictSnapshot {
  version: string;
  meta: DictionaryMetaJson;
  inflections: InflectionMap;
  idioms: IdiomsJson;
  variants: VariantsJson;
  multiWordVariantIndex: MultiWordVariantIndex;
  nlpModelVersion: string;
  generation: number;
}

/**
 * Strictly pins metadata, version, inflections, idioms, variants, and NLP model version
 * to ONE consistent snapshot.
 * NEVER mixes assets across different versions! Throws an explicit error if a complete
 * version-consistent snapshot cannot be secured.
 */
async function acquireBundledSnapshot(attempt = 0): Promise<BundledDictSnapshot> {
  // Fast path: reuse verified in-memory snapshot for the current pinned version & generation
  if (
    activeSnapshotCache &&
    activeSnapshotCache.generation === cacheGeneration &&
    activeVersionCache === activeSnapshotCache.version
  ) {
    return activeSnapshotCache;
  }

  const genAtStart = cacheGeneration;

  // Prefer the complete persisted active version in IndexedDB so offline/active state is 100% consistent
  const [storedMeta, storedVer] = await Promise.all([
    getCachedDictData<DictionaryMetaJson>('active:meta').catch(() => undefined),
    getCachedDictData<string>('active:version').catch(() => undefined),
  ]);

  let meta: DictionaryMetaJson;
  let version: string;

  if (storedMeta && storedVer) {
    if (storedMeta.version !== storedVer) {
      throw new Error(
        `辞書メタデータのバージョン不整合を検出しました (active=${storedVer}, meta=${storedMeta.version})。設定画面から内蔵辞書を再保存してください。`
      );
    }
    meta = storedMeta;
    version = storedVer;
    metaCache = meta;
    activeVersionCache = version;
  } else {
    meta = await loadBundledMetaCore();
    version = meta.version;
    if (activeVersionCache && activeVersionCache !== meta.version) {
      metaCache = null;
      activeVersionCache = null;
      activeSnapshotCache = null;
      if (attempt < 1) return acquireBundledSnapshot(attempt + 1);
      throw new Error(
        `辞書バージョン切り替えを確定できませんでした (${activeVersionCache} vs ${meta.version})。`
      );
    }
    activeVersionCache = version;
  }

  // If the stored active version matches our already-built snapshot, avoid rebuilding indexes
  if (
    activeSnapshotCache &&
    activeSnapshotCache.version === version &&
    activeSnapshotCache.generation === genAtStart
  ) {
    return activeSnapshotCache;
  }

  const hasVariantsMeta = Boolean(meta.aux.variants);
  const [inflections, idioms, variants] = await Promise.all([
    loadVersionedDictAsset<InflectionMap>('inflections', 'inflections.json', meta.aux.inflections.sha256, version),
    loadVersionedDictAsset<IdiomsJson>('idioms', 'idioms.json', meta.aux.idioms.sha256, version),
    hasVariantsMeta
      ? loadVersionedDictAsset<VariantsJson>('variants', 'variants.json', meta.aux.variants?.sha256, version)
      : Promise.resolve(EMPTY_VARIANTS),
  ]);

  if (genAtStart !== cacheGeneration) {
    if (attempt < 1) return acquireBundledSnapshot(attempt + 1);
    throw new Error('辞書バージョンが検索中に連続して変更されたため中断しました。もう一度お試しください。');
  }

  const mwIdx = buildMultiWordVariantIndex(variants);
  snapshotLoadCount++;
  inflectionsCache = inflections;
  idiomsCache = idioms;
  variantsCache = variants;
  multiWordVariantIndexCache = mwIdx;

  const snap: BundledDictSnapshot = {
    version,
    meta,
    inflections,
    idioms,
    variants,
    multiWordVariantIndex: mwIdx,
    nlpModelVersion: NLP_MODEL_INFO.modelVersion,
    generation: genAtStart,
  };
  activeSnapshotCache = snap;
  return snap;
}

async function loadVersionedDictAsset<T>(
  assetName: string,
  filename: string,
  expectedSha256?: string,
  pinnedVersion?: string
): Promise<T> {
  const version = pinnedVersion ?? (await getActiveVersionCore());
  const vKey = versionedKey(version, assetName);

  // 1. Check active versioned IndexedDB record strictly (version, source sha256 metadata, and storedDigest MUST all be present and match)
  let corruptionReason: string | null = null;
  const rec = await getCachedDictRecord(vKey).catch(() => undefined);
  if (rec !== undefined) {
    const hasVersion = typeof rec.version === 'string' && rec.version.length > 0;
    const versionOk = hasVersion && rec.version === version;
    const hasSha = typeof rec.sha256 === 'string' && rec.sha256.length > 0;
    const shaOk = !expectedSha256 || (hasSha && rec.sha256 === expectedSha256);
    const typeOk = rec.data !== undefined && rec.data !== null && typeof rec.data === 'object';
    const hasDigest = typeof rec.storedDigest === 'string' && rec.storedDigest.length > 0;
    const digestOk = typeOk && hasDigest && computeFastContentDigest(rec.data) === rec.storedDigest;

    if (versionOk && shaOk && typeOk && digestOk) {
      return rec.data as T;
    }

    corruptionReason = !hasVersion
      ? `version-missing(${assetName})`
      : !versionOk
        ? `version-mismatch(${rec.version}!=${version})`
        : !hasSha && expectedSha256
          ? `sha256-missing(${assetName})`
          : !shaOk
            ? `sha256-mismatch(${assetName})`
            : !typeOk
              ? `invalid-type(${assetName})`
              : !hasDigest
                ? `digest-missing(${assetName})`
                : `digest-mismatch(${assetName})`;
  }

  // 2. Fallback: fetch from network (verify SHA-256 strictly so mismatched deploys cannot mix versions),
  //    then persist & verify read-back. If corruption/missing integrity was detected and offline fetch fails, throw explicit error!
  let data: T;
  try {
    data = await fetchRawVerifiedJson<T>(resolveDictUrl(filename), expectedSha256);
  } catch (err) {
    if (corruptionReason) {
      throw new Error(
        `保存済み辞書データの整合性を確認できず、再取得もできませんでした (${corruptionReason})。オンライン状態で共通設定から内蔵辞書を再保存してください。`
      );
    }
    throw err;
  }
  try {
    await setCachedDictDataVerified(vKey, data, { version, sha256: expectedSha256 });
  } catch {
    // Serving verified payload for current request; offline readiness check reports incomplete status
  }
  return data;
}

export async function verifyStoredDictDigestsCore(
  meta: DictionaryMetaJson,
  version: string
): Promise<{
  valid: boolean;
  corruptedKeys: string[];
  verifiedCount: number;
  reasons: Record<string, string>;
}> {
  const prefix = `v:${version}:`;
  const corruptedKeys: string[] = [];
  const reasons: Record<string, string> = {};
  let verifiedCount = 0;

  const checks: Array<{ name: string; expectedSha?: string }> = [
    { name: 'inflections', expectedSha: meta.aux.inflections.sha256 },
    { name: 'idioms', expectedSha: meta.aux.idioms.sha256 },
  ];
  if (meta.aux.variants) {
    checks.push({ name: 'variants', expectedSha: meta.aux.variants.sha256 });
  }
  for (const sk of Object.keys(meta.shards)) {
    checks.push({ name: `shard:${sk}`, expectedSha: meta.shards[sk]?.sha256 });
  }

  for (const item of checks) {
    const rec = await getCachedDictRecord(`${prefix}${item.name}`).catch(() => undefined);
    if (!rec || rec.data === undefined || rec.data === null || typeof rec.data !== 'object') {
      corruptedKeys.push(item.name);
      reasons[item.name] = rec ? 'invalid-type' : 'missing-record';
      continue;
    }
    if (typeof rec.version !== 'string' || rec.version !== version) {
      corruptedKeys.push(item.name);
      reasons[item.name] = rec.version ? 'version-mismatch' : 'version-missing';
      continue;
    }
    if (item.expectedSha) {
      if (typeof rec.sha256 !== 'string' || rec.sha256.length === 0) {
        corruptedKeys.push(item.name);
        reasons[item.name] = 'sha256-missing';
        continue;
      }
      if (rec.sha256 !== item.expectedSha) {
        corruptedKeys.push(item.name);
        reasons[item.name] = 'sha256-mismatch';
        continue;
      }
    }
    if (typeof rec.storedDigest !== 'string' || rec.storedDigest.length === 0) {
      corruptedKeys.push(item.name);
      reasons[item.name] = 'digest-missing';
      continue;
    }
    if (computeFastContentDigest(rec.data) !== rec.storedDigest) {
      corruptedKeys.push(item.name);
      reasons[item.name] = 'digest-mismatch';
      continue;
    }
    verifiedCount++;
  }

  return { valid: corruptedKeys.length === 0, corruptedKeys, verifiedCount, reasons };
}

export async function loadShardCore(
  shardChar: string,
  pinnedVersion: string,
  pinnedMeta: DictionaryMetaJson
): Promise<ShardMap> {
  const memKey = `${pinnedVersion}:${shardChar}`;
  const existing = getShardFromMemory(memKey);
  if (existing) return existing;

  const inFlight = shardInFlight.get(memKey);
  if (inFlight) return inFlight;

  const genAtStart = cacheGeneration;
  const promise = (async () => {
    const expectedSha = pinnedMeta.shards[shardChar]?.sha256;
    const data = await loadVersionedDictAsset<ShardMap>(
      `shard:${shardChar}`,
      `${shardChar}.json`,
      expectedSha,
      pinnedVersion
    );
    if (genAtStart === cacheGeneration) {
      putShardInMemory(memKey, data);
    }
    return data;
  })().finally(() => {
    shardInFlight.delete(memKey);
  });

  shardInFlight.set(memKey, promise);
  return promise;
}

async function loadExternalIdiomIndex(dictId: string): Promise<IdiomsJson | null> {
  if (externalIdiomsCache.has(dictId)) {
    return externalIdiomsCache.get(dictId) ?? null;
  }
  const idx = await getCachedDictData<IdiomsJson>(`ext-idioms:${dictId}`).catch(() => undefined);
  if (idx && idx.p && idx.i) {
    externalIdiomsCache.set(dictId, idx);
    return idx;
  }

  // Legacy external dictionary migration: auto-rebuild inverted idiom index without forcing re-import
  try {
    const entries = await getAllExternalDictEntries(dictId);
    const multiWords = entries
      .filter((e) => e.normalizedHeadword.includes(' '))
      .map((e) => e.normalizedHeadword);
    if (multiWords.length > 0) {
      const snap = await acquireBundledSnapshot().catch(() => null);
      const inf = snap?.inflections ?? ({} as InflectionMap);
      const rebuilt = buildExternalIdiomIndex(multiWords, inf);
      await setCachedDictDataVerified(`ext-idioms:${dictId}`, rebuilt).catch(() => undefined);
      externalIdiomsCache.set(dictId, rebuilt);
      return rebuilt;
    }
  } catch {
    // Fall back safely if migration fails
  }
  externalIdiomsCache.set(dictId, null);
  return null;
}

function hydrateBundledEntry(
  normKey: string,
  tuple: EntryTuple,
  sourceOrder: string[],
  matchedReason?: string,
  isReferenceOnly = false
): DictionaryEntry {
  const [headword, ipa, primaryPos, isIdiomNum, senseTuples, kindCode] = tuple;
  const senses: DictionarySense[] = senseTuples.map((st, idx) => {
    const sourceId = sourceOrder[st[0]] ?? 'bundled';
    return {
      sourceId,
      sourceOrder: st[0],
      senseOrder: idx,
      pos: st[1] || '',
      senseText: st[2] || '',
      usageNote: st[3] || undefined,
      grammarPattern: st[4] || undefined,
      exampleEn: st[5] || undefined,
      exampleJa: st[6] || undefined,
    };
  });

  return {
    headword,
    normalizedHeadword: normKey,
    ipa: ipa || '',
    primaryPos: primaryPos || '',
    isIdiom: isIdiomNum === 1,
    entryKind: kindCode ? ENTRY_KIND_FROM_CODE[kindCode] ?? 'multi_word_unknown' : undefined,
    senses,
    dictId: 'bundled',
    dictName: '内蔵統合英和辞書',
    matchedReason,
    isReferenceOnly: isReferenceOnly || undefined,
  };
}

export async function lookupExactHeadwordCore(
  rawHeadword: string,
  activeDictId: string,
  externalDicts: ExternalDictionaryMeta[],
  matchedReason?: string,
  pinnedVersion?: string,
  pinnedMeta?: DictionaryMetaJson,
  isReferenceOnly = false
): Promise<DictionaryEntry | null> {
  const norm = normalizeHeadwordKey(rawHeadword);
  if (!norm) return null;

  const genAtStart = cacheGeneration;
  let version = pinnedVersion;
  let meta = pinnedMeta;
  if (activeDictId === 'bundled' && (!version || !meta)) {
    const snap = await acquireBundledSnapshot();
    version = snap.version;
    meta = snap.meta;
  }

  const versionTag =
    activeDictId === 'bundled'
      ? (version ?? 'live')
      : String(externalDicts.find((d) => d.id === activeDictId)?.importedAt ?? '0');

  const cacheKey = `${activeDictId}@${versionTag}\t${norm}`;
  const cached = getCacheEntry(cacheKey);
  if (cached !== undefined) {
    if (!cached) return null;
    if (matchedReason !== undefined || isReferenceOnly) {
      return {
        ...cached,
        matchedReason: matchedReason ?? cached.matchedReason,
        isReferenceOnly: isReferenceOnly || undefined,
      };
    }
    return cached;
  }

  let entry: DictionaryEntry | null = null;
  if (activeDictId === 'bundled') {
    const shard = await loadShardCore(getShardKey(norm), version!, meta!);
    const tuple = shard[norm];
    if (tuple) {
      entry = hydrateBundledEntry(norm, tuple, meta!.sourceOrder, matchedReason, isReferenceOnly);
    }
  } else {
    const extMeta = externalDicts.find((d) => d.id === activeDictId);
    const extRec = await getExternalDictEntry(activeDictId, norm);
    if (extRec && extMeta) {
      entry = {
        headword: extRec.headword,
        normalizedHeadword: extRec.normalizedHeadword,
        ipa: extRec.ipa,
        primaryPos: extRec.primaryPos,
        isIdiom: extRec.isIdiom,
        senses: extRec.senses.map((s, idx) => ({
          sourceId: extMeta.id,
          sourceOrder: 0,
          senseOrder: idx,
          pos: s.pos,
          senseText: s.senseText,
          usageNote: s.usageNote,
          grammarPattern: s.grammarPattern,
          exampleEn: s.exampleEn,
          exampleJa: s.exampleJa,
        })),
        dictId: extMeta.id,
        dictName: extMeta.name,
        matchedReason,
        isReferenceOnly: isReferenceOnly || undefined,
        mediaRefs: extRec.mediaRefs,
      };
    }
  }

  if (genAtStart === cacheGeneration) {
    setCacheEntry(cacheKey, entry);
  }
  return entry;
}

function makeErrorResult(
  query: string,
  isManual: boolean,
  t0: number,
  err: unknown,
  tokens: LookupResult['sentenceTokens'] = [],
  tappedToken: LookupResult['tappedToken'] = null
): LookupResult {
  const message =
    err instanceof Error
      ? err.message
      : '辞書データの読み込みまたは整合性確認に失敗しました。';
  return {
    query,
    isManual,
    entries: [],
    highlightRange: tappedToken ? { start: tappedToken.start, end: tappedToken.end } : null,
    sentenceTokens: tokens,
    tappedToken,
    elapsedMs: performance.now() - t0,
    notFound: false,
    errorMessage: message,
  };
}

/**
 * Context-aware long-press lookup (runs inside Web Worker in browsers; directly in Node tests):
 * - Strictly pins metadata, version, inflections, idioms, variants, and NLP model to ONE snapshot
 * - Returns explicit `errorMessage` on snapshot/cache corruption (never fakes `notFound`)
 * - Excludes `abbreviation` / `cross_ref` relations from automatic context lookup & registration
 * - Uses uncapped inverted anchor index for multi-word variants (handles 7+ word phrases!)
 * - Preserves ALL senses in fixed source order and original sense order (ZERO sense filtering)
 */
export async function lookupAtOffsetCore(
  params: {
    fullText: string;
    charOffset: number;
    activeDictId: string;
    externalDicts: ExternalDictionaryMeta[];
  },
  _retryCount = 0
): Promise<LookupResult> {
  const t0 = performance.now();
  const { fullText, charOffset, activeDictId, externalDicts } = params;
  const { sentence, tokens, token } = findTokenAtOffset(fullText, charOffset);

  if (!token) {
    return {
      query: '',
      isManual: false,
      entries: [],
      highlightRange: null,
      sentenceTokens: tokens,
      tappedToken: null,
      elapsedMs: performance.now() - t0,
      notFound: true,
    };
  }

  let snapshot: BundledDictSnapshot | null = null;
  if (activeDictId === 'bundled') {
    try {
      snapshot = await acquireBundledSnapshot();
    } catch (err) {
      return makeErrorResult(token.text, false, t0, err, tokens, token);
    }
  }

  const pinnedVersion =
    activeDictId === 'bundled'
      ? snapshot!.version
      : String(externalDicts.find((d) => d.id === activeDictId)?.importedAt ?? '0');
  const pinnedMeta = snapshot?.meta;
  const genAtStart = snapshot?.generation ?? cacheGeneration;
  const cacheScope = `${activeDictId}@${pinnedVersion}`;

  const inflections = snapshot?.inflections ?? ({} as InflectionMap);
  const prevWord = token.index > 0 ? tokens[token.index - 1].lower : undefined;
  const nextWord = token.index < tokens.length - 1 ? tokens[token.index + 1].lower : undefined;

  let sentenceAnalysis: ReturnType<typeof analyzeSentence> | undefined;
  let nlpHint: { upos?: string; lemma?: string } | undefined;
  try {
    sentenceAnalysis = analyzeSentence(sentence.text, sentence.start);
    const aligned = getAlignedToken(sentenceAnalysis, token);
    if (aligned) {
      nlpHint = { upos: aligned.upos, lemma: aligned.lemma };
    }
  } catch {
    sentenceAnalysis = undefined;
  }

  const entries: DictionaryEntry[] = [];
  const seenHeadwords = new Set<string>();

  try {
    // 1. Word & morphological lemma candidates
    const candidates = getLemmaCandidates(token.text, inflections, prevWord, nextWord, nlpHint);
    for (const cand of candidates) {
      const reason =
        cand.reason === 'exact'
          ? undefined
          : cand.reason === 'inflection'
            ? `原形候補 (${token.text})`
            : `変化形推定 (${token.text})`;
      const found = await lookupExactHeadwordCore(
        cand.lemma,
        activeDictId,
        externalDicts,
        reason,
        activeDictId === 'bundled' ? pinnedVersion : undefined,
        pinnedMeta
      );
      if (found && !seenHeadwords.has(found.normalizedHeadword)) {
        seenHeadwords.add(found.normalizedHeadword);
        entries.push(found);
      }
    }

    // 1b. Relation-aware variant resolution (LEXICAL_EQUIVALENT_RELATIONS ONLY in context lookup!)
    // Excludes `abbreviation` and `cross_ref` so e.g. possessive "John's" never auto-registers "cambridge"/"oxford".
    if (activeDictId === 'bundled' && snapshot) {
      const formatVariantReason = (fromForm: string, label: string, srcIdx: number, hop: number) => {
        const srcName = pinnedMeta?.sourceOrder?.[srcIdx];
        const hopNote = hop > 1 ? '・多段' : '';
        const srcNote = srcName ? ` [${srcName}]` : '';
        return `${label}${hopNote} (${fromForm})${srcNote}`;
      };

      const singleVariants = resolveVariantTargets(token.lower, snapshot.variants, {
        includeReferenceRelations: false,
      });
      for (const rv of singleVariants) {
        if (seenHeadwords.has(rv.target)) continue;
        const found = await lookupExactHeadwordCore(
          rv.target,
          activeDictId,
          externalDicts,
          formatVariantReason(token.text, rv.relationLabel, rv.sourceIdx, rv.hop),
          pinnedVersion,
          pinnedMeta
        );
        if (found && !seenHeadwords.has(found.normalizedHeadword)) {
          seenHeadwords.add(found.normalizedHeadword);
          entries.push(found);
        }
      }

      // Uncapped inverted anchor-index scan for multi-word lexical variants (covers 2-word through 20+ word expressions!)
      const mwMatches = findMultiWordVariantMatches(
        tokens,
        token.index,
        snapshot.multiWordVariantIndex
      );
      for (const phraseKey of mwMatches) {
        const phraseVariants = resolveVariantTargets(phraseKey, snapshot.variants, {
          includeReferenceRelations: false,
        });
        for (const rv of phraseVariants) {
          if (seenHeadwords.has(rv.target)) continue;
          const found = await lookupExactHeadwordCore(
            rv.target,
            activeDictId,
            externalDicts,
            formatVariantReason(phraseKey, rv.relationLabel, rv.sourceIdx, rv.hop),
            pinnedVersion,
            pinnedMeta
          );
          if (found && !seenHeadwords.has(found.normalizedHeadword)) {
            seenHeadwords.add(found.normalizedHeadword);
            entries.push(found);
          }
        }
      }
    }

    // 2. Idiom detection using inverted index (bundled OR external dict)
    const idiomsIndex =
      activeDictId === 'bundled'
        ? snapshot!.idioms
        : await loadExternalIdiomIndex(activeDictId);

    if (idiomsIndex) {
      const idiomMatches = detectIdiomsForToken(
        sentence.text,
        tokens,
        token.index,
        idiomsIndex,
        inflections,
        sentence.start,
        cacheScope,
        sentenceAnalysis
      );
      for (const im of idiomMatches) {
        if (seenHeadwords.has(im.normalizedHeadword)) continue;
        const found = await lookupExactHeadwordCore(
          im.normalizedHeadword,
          activeDictId,
          externalDicts,
          im.isPassive ? '熟語一致（受動態）' : '熟語一致',
          activeDictId === 'bundled' ? pinnedVersion : undefined,
          pinnedMeta
        );
        if (found) {
          seenHeadwords.add(found.normalizedHeadword);
          entries.push(found);
        }
      }
    } else if (activeDictId !== 'bundled') {
      for (let len = 4; len >= 2; len--) {
        for (let s = Math.max(0, token.index - len + 1); s <= token.index; s++) {
          const e = s + len - 1;
          if (e >= tokens.length) continue;
          const phrase = tokens.slice(s, e + 1).map((t) => t.lower).join(' ');
          if (seenHeadwords.has(phrase)) continue;
          const found = await lookupExactHeadwordCore(phrase, activeDictId, externalDicts, '熟語一致');
          if (found) {
            seenHeadwords.add(found.normalizedHeadword);
            entries.push(found);
          }
        }
      }
    }
  } catch (err) {
    if (activeDictId === 'bundled' && genAtStart !== cacheGeneration && _retryCount < 1) {
      return lookupAtOffsetCore(params, _retryCount + 1);
    }
    return makeErrorResult(token.text, false, t0, err, tokens, token);
  }

  // If dictionary version swapped mid-search, cleanly re-run once against the new snapshot
  if (activeDictId === 'bundled' && genAtStart !== cacheGeneration && _retryCount < 1) {
    return lookupAtOffsetCore(params, _retryCount + 1);
  }

  return {
    query: token.text,
    isManual: false,
    entries,
    highlightRange: { start: token.start, end: token.end },
    sentenceTokens: tokens,
    tappedToken: token,
    elapsedMs: performance.now() - t0,
    notFound: entries.length === 0,
  };
}

/**
 * Manual search bar lookup:
 * - Strictly pins metadata, version, inflections, idioms, and variants to ONE snapshot
 * - Returns explicit `errorMessage` on snapshot/cache corruption (never fakes `notFound`)
 * - Includes lexical-equivalent variants first, plus direct hop-1 `abbreviation`/`cross_ref`
 *   targets tagged with `isReferenceOnly: true` (never chained across incompatible relations).
 */
export async function lookupManualQueryCore(
  params: {
    query: string;
    activeDictId: string;
    externalDicts: ExternalDictionaryMeta[];
  },
  _retryCount = 0
): Promise<LookupResult> {
  const t0 = performance.now();
  const { query, activeDictId, externalDicts } = params;
  const norm = normalizeHeadwordKey(query);

  if (!norm) {
    return {
      query: '',
      isManual: true,
      entries: [],
      highlightRange: null,
      sentenceTokens: [],
      tappedToken: null,
      elapsedMs: performance.now() - t0,
      notFound: true,
    };
  }

  let snapshot: BundledDictSnapshot | null = null;
  if (activeDictId === 'bundled') {
    try {
      snapshot = await acquireBundledSnapshot();
    } catch (err) {
      return makeErrorResult(query.trim(), true, t0, err);
    }
  }

  const pinnedVersion = activeDictId === 'bundled' ? snapshot!.version : undefined;
  const pinnedMeta = snapshot?.meta;
  const genAtStart = snapshot?.generation ?? cacheGeneration;

  const entries: DictionaryEntry[] = [];
  const seen = new Set<string>();

  try {
    const exact = await lookupExactHeadwordCore(
      norm,
      activeDictId,
      externalDicts,
      undefined,
      pinnedVersion,
      pinnedMeta
    );
    if (exact) {
      seen.add(exact.normalizedHeadword);
      entries.push(exact);
    }

    if (!norm.includes(' ')) {
      const inflections = snapshot?.inflections ?? ({} as InflectionMap);
      const cands = getLemmaCandidates(norm, inflections);
      for (const c of cands) {
        if (seen.has(c.lemma)) continue;
        const reason = c.reason === 'exact' ? undefined : `原形候補 (${query.trim()})`;
        const found = await lookupExactHeadwordCore(
          c.lemma,
          activeDictId,
          externalDicts,
          reason,
          pinnedVersion,
          pinnedMeta
        );
        if (found && !seen.has(found.normalizedHeadword)) {
          seen.add(found.normalizedHeadword);
          entries.push(found);
        }
      }
    }

    // Relation-aware variant resolution for manual search (includes direct hop-1 abbreviations/cross_ref clearly tagged)
    if (activeDictId === 'bundled' && snapshot?.variants?.v) {
      const resolved = resolveVariantTargets(norm, snapshot.variants, {
        includeReferenceRelations: true,
      });
      for (const rv of resolved) {
        if (seen.has(rv.target)) continue;
        const srcName = pinnedMeta?.sourceOrder?.[rv.sourceIdx];
        const hopNote = rv.hop > 1 ? '・多段' : '';
        const srcNote = srcName ? ` [${srcName}]` : '';
        const found = await lookupExactHeadwordCore(
          rv.target,
          activeDictId,
          externalDicts,
          `${rv.relationLabel}${hopNote} (${query.trim()})${srcNote}`,
          pinnedVersion,
          pinnedMeta,
          rv.isReferenceOnly
        );
        if (found && !seen.has(found.normalizedHeadword)) {
          seen.add(found.normalizedHeadword);
          entries.push(found);
        }
      }
    }
  } catch (err) {
    if (activeDictId === 'bundled' && genAtStart !== cacheGeneration && _retryCount < 1) {
      return lookupManualQueryCore(params, _retryCount + 1);
    }
    return makeErrorResult(query.trim(), true, t0, err);
  }

  if (activeDictId === 'bundled' && genAtStart !== cacheGeneration && _retryCount < 1) {
    return lookupManualQueryCore(params, _retryCount + 1);
  }

  return {
    query: query.trim(),
    isManual: true,
    entries,
    highlightRange: null,
    sentenceTokens: [],
    tappedToken: null,
    elapsedMs: performance.now() - t0,
    notFound: entries.length === 0,
  };
}

export async function lookupRegisteredDocAtOffsetCore(params: {
  docId: string;
  docVersion: number;
  charOffset: number;
  activeDictId: string;
  externalDicts: ExternalDictionaryMeta[];
}): Promise<LookupResult> {
  const reg = registeredDocs.get(params.docId);
  if (!reg) {
    return makeErrorResult(
      '',
      false,
      performance.now(),
      new Error(`英文本文がワーカーに登録されていません (docId=${params.docId})。`)
    );
  }
  if (reg.version !== params.docVersion) {
    return makeErrorResult(
      '',
      false,
      performance.now(),
      new Error(`英文本文バージョンが不一致です (worker=${reg.version}, req=${params.docVersion})。`)
    );
  }
  return lookupAtOffsetCore({
    fullText: reg.text,
    charOffset: params.charOffset,
    activeDictId: params.activeDictId,
    externalDicts: params.externalDicts,
  });
}

/**
 * Range-selection lookup (triggered by long-press + drag across multiple words).
 * - If the range resolves to a single word token, delegates to normal single-word lookup.
 * - If the range spans 2+ tokens, searches ONLY exact phrases, lexical-equivalent
 *   multi-word variants, and range-matching idioms (separable / passive / multi-line).
 * - NEVER falls back to single constituent words or registers them automatically.
 */
export async function lookupRangeCore(
  params: {
    fullText: string;
    startOffset: number;
    endOffset: number;
    activeDictId: string;
    externalDicts: ExternalDictionaryMeta[];
  },
  _retryCount = 0
): Promise<LookupResult> {
  const t0 = performance.now();
  const { fullText, activeDictId, externalDicts } = params;
  const lo = Math.max(0, Math.min(fullText.length, Math.min(params.startOffset, params.endOffset)));
  const hi = Math.max(lo, Math.min(fullText.length, Math.max(params.startOffset, params.endOffset)));

  const rawSlice = fullText.slice(lo, hi);
  const rangeTokens = tokenizeWithOffsets(rawSlice, lo);

  if (rangeTokens.length === 0) {
    return {
      query: '',
      isManual: false,
      entries: [],
      highlightRange: null,
      sentenceTokens: [],
      tappedToken: null,
      elapsedMs: performance.now() - t0,
      notFound: true,
    };
  }

  // Single-word selection: behave identically to a normal long-press word lookup
  if (rangeTokens.length === 1) {
    return lookupAtOffsetCore({
      fullText,
      charOffset: rangeTokens[0].start,
      activeDictId,
      externalDicts,
    });
  }

  const highlightRange = {
    start: rangeTokens[0].start,
    end: rangeTokens[rangeTokens.length - 1].end,
  };
  const displayQuery = rangeTokens.map((t) => t.text).join(' ');
  const normalizedPhrase = normalizeHeadwordKey(rangeTokens.map((t) => t.lower).join(' '));

  let snapshot: BundledDictSnapshot | null = null;
  if (activeDictId === 'bundled') {
    try {
      snapshot = await acquireBundledSnapshot();
    } catch (err) {
      return makeErrorResult(displayQuery, false, t0, err, rangeTokens, rangeTokens[0]);
    }
  }

  const pinnedVersion =
    activeDictId === 'bundled'
      ? snapshot!.version
      : String(externalDicts.find((d) => d.id === activeDictId)?.importedAt ?? '0');
  const pinnedMeta = snapshot?.meta;
  const genAtStart = snapshot?.generation ?? cacheGeneration;
  const inflections = snapshot?.inflections ?? ({} as InflectionMap);

  const entries: DictionaryEntry[] = [];
  const seenHeadwords = new Set<string>();

  try {
    // 1. Exact phrase match on the normalized selected range
    const exact = await lookupExactHeadwordCore(
      normalizedPhrase,
      activeDictId,
      externalDicts,
      '選択範囲一致',
      activeDictId === 'bundled' ? pinnedVersion : undefined,
      pinnedMeta
    );
    if (exact && !seenHeadwords.has(exact.normalizedHeadword)) {
      seenHeadwords.add(exact.normalizedHeadword);
      entries.push(exact);
    }

    // 2. Lexical-equivalent variants for the exact multi-word phrase (no reference-only targets)
    if (activeDictId === 'bundled' && snapshot?.variants?.v) {
      const phraseVariants = resolveVariantTargets(normalizedPhrase, snapshot.variants, {
        includeReferenceRelations: false,
      });
      for (const rv of phraseVariants) {
        if (seenHeadwords.has(rv.target)) continue;
        const srcName = pinnedMeta?.sourceOrder?.[rv.sourceIdx];
        const hopNote = rv.hop > 1 ? '・多段' : '';
        const srcNote = srcName ? ` [${srcName}]` : '';
        const found = await lookupExactHeadwordCore(
          rv.target,
          activeDictId,
          externalDicts,
          `${rv.relationLabel}${hopNote} (${displayQuery})${srcNote}`,
          pinnedVersion,
          pinnedMeta
        );
        if (found && !seenHeadwords.has(found.normalizedHeadword)) {
          seenHeadwords.add(found.normalizedHeadword);
          entries.push(found);
        }
      }
    }

    // 3. Range-scoped idiom detection (handles inflections, separable NP insertion, passive, line wraps)
    const idiomsIndex =
      activeDictId === 'bundled'
        ? snapshot!.idioms
        : await loadExternalIdiomIndex(activeDictId);

    if (idiomsIndex) {
      const rangeText = fullText.slice(highlightRange.start, highlightRange.end);
      const idiomMatches = detectIdiomsInRange(
        rangeText,
        rangeTokens,
        0,
        rangeTokens.length - 1,
        idiomsIndex,
        inflections,
        highlightRange.start
      );
      for (const im of idiomMatches) {
        if (seenHeadwords.has(im.normalizedHeadword)) continue;
        const found = await lookupExactHeadwordCore(
          im.normalizedHeadword,
          activeDictId,
          externalDicts,
          im.isPassive ? '熟語一致（受動態）' : '熟語一致',
          activeDictId === 'bundled' ? pinnedVersion : undefined,
          pinnedMeta
        );
        if (found && !seenHeadwords.has(found.normalizedHeadword)) {
          seenHeadwords.add(found.normalizedHeadword);
          entries.push(found);
        }
      }
    }
  } catch (err) {
    if (activeDictId === 'bundled' && genAtStart !== cacheGeneration && _retryCount < 1) {
      return lookupRangeCore(params, _retryCount + 1);
    }
    return makeErrorResult(displayQuery, false, t0, err, rangeTokens, rangeTokens[0]);
  }

  if (activeDictId === 'bundled' && genAtStart !== cacheGeneration && _retryCount < 1) {
    return lookupRangeCore(params, _retryCount + 1);
  }

  return {
    query: displayQuery,
    isManual: false,
    entries,
    highlightRange,
    sentenceTokens: rangeTokens,
    tappedToken: rangeTokens[0],
    elapsedMs: performance.now() - t0,
    notFound: entries.length === 0,
  };
}

export async function lookupRegisteredDocRangeCore(params: {
  docId: string;
  docVersion: number;
  startOffset: number;
  endOffset: number;
  activeDictId: string;
  externalDicts: ExternalDictionaryMeta[];
}): Promise<LookupResult> {
  const reg = registeredDocs.get(params.docId);
  if (!reg) {
    return makeErrorResult(
      '',
      false,
      performance.now(),
      new Error(`英文本文がワーカーに登録されていません (docId=${params.docId})。`)
    );
  }
  if (reg.version !== params.docVersion) {
    return makeErrorResult(
      '',
      false,
      performance.now(),
      new Error(`英文本文バージョンが不一致です (worker=${reg.version}, req=${params.docVersion})。`)
    );
  }
  return lookupRangeCore({
    fullText: reg.text,
    startOffset: params.startOffset,
    endOffset: params.endOffset,
    activeDictId: params.activeDictId,
    externalDicts: params.externalDicts,
  });
}
