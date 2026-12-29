import {
  broadcastDictVersionChange,
  deleteCachedDictKeys,
  generateId,
  getAllCachedDictKeys,
  getCachedDictData,
  markDictIntegrityDeepVerified,
  promoteStagedDictVersion,
  setCachedDictDataVerified,
  withDictUpdateLock,
} from '../db/indexedDb';
import type {
  DictionaryEntry,
  DictionaryMetaJson,
  ExternalDictionaryMeta,
  LookupResult,
} from '../types/models';
import { getDictAssetUrl } from '../utils/paths';
import type { WorkerRequest, WorkerResponse } from '../workers/dictWorker';
import { sha256Hex } from './charsetDetector';
import type { IdiomsJson } from './idiomIndex';
import type { InflectionMap } from './lemmatizer';
import {
  inspectOfflineReadiness,
  type OfflineReadinessReport,
} from './offlineStorage';
import {
  resolveVariantTargets,
  type ResolvedVariantTarget,
  type VariantsJson,
} from './variants';

export { resolveVariantTargets, type ResolvedVariantTarget, type VariantsJson };

let metaCache: DictionaryMetaJson | null = null;
let activeVersionCache: string | null = null;

// Dedicated Web Worker hosting wink-nlp, lemmatizer, idiom detector, multi-word variant index, and LRU shard cache
let dictWorker: Worker | null = null;
let workerInitMs: number | null = null;
let workerSeq = 1;
const WORKER_DEFAULT_TIMEOUT_MS = 20_000;
interface PerfTraceEvent {
  phase: 'longPressFired' | 'workerSend' | 'workerExec' | 'workerReceive' | 'reactRenderDone';
  requestId: number;
  ts: number;
  durationMs?: number;
  workerStartMs?: number;
  workerEndMs?: number;
  query?: string;
  lookupType?: string;
}

function recordPerfEvent(ev: PerfTraceEvent): void {
  if (typeof window === 'undefined') return;
  const log = (window as unknown as { __lextractPerfLog?: PerfTraceEvent[] }).__lextractPerfLog;
  if (Array.isArray(log)) {
    log.push(ev);
    if (log.length > 1000) log.splice(0, log.length - 1000);
  }
}

const workerPending = new Map<
  number,
  {
    resolve: (val: unknown, timings?: { startMs: number; endMs: number }) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    type: WorkerRequest['type'];
    perfRequestId?: number;
  }
>();

function rejectAllPendingAndResetWorker(reason: string): void {
  const active = dictWorker;
  dictWorker = null;
  if (active) {
    try {
      active.terminate();
    } catch {
      // ignore terminate errors
    }
  }
  for (const [, pending] of workerPending) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
  workerPending.clear();
}

function resolveAbsoluteDictBaseUrl(): string {
  const rel = getDictAssetUrl('');
  if (typeof location !== 'undefined') {
    try {
      return new URL(rel, location.href).href;
    } catch {
      return rel;
    }
  }
  return rel;
}

function getDictWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!dictWorker) {
    try {
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      dictWorker = new Worker(new URL('../workers/dictWorker.ts', import.meta.url), {
        type: 'module',
      });
      dictWorker.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => {
        const msg = ev.data;
        const pending = workerPending.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        workerPending.delete(msg.id);
        if (pending.perfRequestId !== undefined) {
          const rxTs = performance.now();
          if (msg.workerTimings) {
            recordPerfEvent({
              phase: 'workerExec',
              requestId: pending.perfRequestId,
              ts: rxTs,
              durationMs: msg.workerTimings.endMs - msg.workerTimings.startMs,
              workerStartMs: msg.workerTimings.startMs,
              workerEndMs: msg.workerTimings.endMs,
              lookupType: pending.type,
            });
          }
          recordPerfEvent({
            phase: 'workerReceive',
            requestId: pending.perfRequestId,
            ts: rxTs,
            lookupType: pending.type,
          });
        }
        if (msg.ok) pending.resolve(msg.data, msg.workerTimings);
        else pending.reject(new Error(msg.error || '辞書ワーカー処理エラー'));
      });
      dictWorker.addEventListener('error', () => {
        rejectAllPendingAndResetWorker('辞書ワーカーが予期せず終了しました。再検索で自動復旧します。');
      });
      dictWorker.addEventListener('messageerror', () => {
        rejectAllPendingAndResetWorker('辞書ワーカーとの通信に失敗しました。');
      });
      // Send absolute dict base URL once immediately (subpath-safe on GitHub Pages)
      const initId = workerSeq++;
      dictWorker.postMessage({
        id: initId,
        type: 'init',
        dictBaseUrl: resolveAbsoluteDictBaseUrl(),
      } satisfies WorkerRequest);
      workerInitMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    } catch {
      dictWorker = null;
      return null;
    }
  }
  return dictWorker;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function callWorkerWithMeta<T>(
  req: DistributiveOmit<WorkerRequest, 'id'>,
  transfer?: Transferable[],
  timeoutMs = WORKER_DEFAULT_TIMEOUT_MS,
  perfRequestId?: number
): Promise<{ data: T; workerTimings?: { startMs: number; endMs: number } }> | null {
  const worker = getDictWorker();
  if (!worker) return null;
  const id = workerSeq++;
  const payload = { ...req, id } as WorkerRequest;
  return new Promise<{ data: T; workerTimings?: { startMs: number; endMs: number } }>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!workerPending.has(id)) return;
      rejectAllPendingAndResetWorker(`辞書ワーカーの応答がタイムアウトしました (${timeoutMs}ms)。`);
    }, timeoutMs);
    workerPending.set(id, {
      resolve: (val, timings) => resolve({ data: val as T, workerTimings: timings }),
      reject,
      timer,
      type: req.type,
      perfRequestId,
    });
    try {
      if (perfRequestId !== undefined) {
        recordPerfEvent({
          phase: 'workerSend',
          requestId: perfRequestId,
          ts: performance.now(),
          lookupType: req.type,
        });
      }
      if (transfer && transfer.length > 0) {
        worker.postMessage(payload, transfer);
      } else {
        worker.postMessage(payload);
      }
    } catch (err) {
      clearTimeout(timer);
      workerPending.delete(id);
      reject(err instanceof Error ? err : new Error('辞書ワーカーへの送信に失敗しました'));
    }
  });
}

function callWorker<T>(
  req: DistributiveOmit<WorkerRequest, 'id'>,
  transfer?: Transferable[],
  timeoutMs = WORKER_DEFAULT_TIMEOUT_MS
): Promise<T> | null {
  const p = callWorkerWithMeta<T>(req, transfer, timeoutMs);
  return p ? p.then((r) => r.data) : null;
}

export async function closeWorkerDbConnection(): Promise<void> {
  if (!dictWorker) return;
  const viaWorker = callWorker<boolean>({ type: 'close-db' }, undefined, 5_000);
  if (viaWorker) {
    try {
      await viaWorker;
    } catch {
      // terminate below ensures handle release
    }
  }
  rejectAllPendingAndResetWorker('データベース接続を閉じました');
}

export async function registerDocumentInWorker(
  docId: string,
  docVersion: number,
  text: string
): Promise<boolean> {
  const viaWorker = callWorker<boolean>({
    type: 'register-doc',
    docId,
    docVersion,
    text,
  });
  if (!viaWorker) return false;
  return viaWorker;
}

export function unregisterDocumentInWorker(docId: string): void {
  if (!dictWorker) return;
  const viaWorker = callWorker<boolean>({ type: 'unregister-doc', docId });
  if (viaWorker) {
    void viaWorker.catch(() => undefined);
  }
}

export async function verifyStoredDictDigestsInWorker(
  meta: DictionaryMetaJson,
  version: string
): Promise<{ valid: boolean; corruptedKeys: string[]; verifiedCount: number }> {
  const viaWorker = callWorker<{ valid: boolean; corruptedKeys: string[]; verifiedCount: number }>(
    { type: 'verify-stored-digests', meta, version },
    undefined,
    120_000
  );
  if (!viaWorker) throw new Error('Web Workerが利用できない環境です。');
  return viaWorker;
}

async function verifyAndParseJson<T>(buffer: ArrayBuffer, expectedSha256?: string): Promise<T> {
  const copy = buffer.slice(0);
  const viaWorker = callWorker<T>(
    { type: 'verify-and-parse-json', buffer: copy, expectedSha256 },
    [copy]
  );
  if (viaWorker) return viaWorker;

  // Fallback only when Web Worker is unavailable (e.g. Node unit tests)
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

export function clearExternalLookupCache(dictId?: string): void {
  const viaWorker = callWorker<boolean>({ type: 'clear-external-cache', dictId });
  if (viaWorker) {
    void viaWorker.catch(() => undefined);
  }
}

export function clearBundledMemoryCaches(): void {
  metaCache = null;
  activeVersionCache = null;
  const viaWorker = callWorker<boolean>({ type: 'clear-bundled-caches' });
  if (viaWorker) {
    void viaWorker.catch(() => undefined);
  }
}

export async function getSearchWorkerStats(): Promise<{
  mode: 'worker' | 'direct';
  workerInitMs: number | null;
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
}> {
  const viaWorker = callWorker<
    Omit<Awaited<ReturnType<typeof getSearchWorkerStats>>, 'mode' | 'workerInitMs'>
  >({
    type: 'get-stats',
  });
  if (viaWorker) {
    const stats = await viaWorker;
    return { mode: 'worker', workerInitMs, ...stats };
  }
  throw new Error('Web Workerが利用できない環境です。');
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
  return verifyAndParseJson<T>(buffer, expectedSha256);
}

export async function loadBundledMeta(options?: {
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
    const fetched = await fetchRawVerifiedJson<DictionaryMetaJson>(getDictAssetUrl('meta.json'));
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

/**
 * Checks true offline persistence from IndexedDB + single-cache Service Worker + StorageManager.
 * Delegates full payload digest verification to the dedicated Web Worker whenever requested
 * or when the persisted `deepVerified` marker is missing. Never blocks the main thread!
 */
export async function isFullDictionaryCached(options?: {
  deepVerify?: boolean;
}): Promise<OfflineReadinessReport> {
  const latestMeta = await loadBundledMeta({ preferNetwork: true }).catch(() => metaCache);
  return inspectOfflineReadiness(latestMeta, {
    deepVerifyDigests: options?.deepVerify ?? false,
    verifyViaWorker: typeof Worker !== 'undefined' ? verifyStoredDictDigestsInWorker : undefined,
    onDeepVerified: markDictIntegrityDeepVerified,
  });
}

/**
 * Atomically downloads, SHA-256 verifies, stages, read-back verifies, and activates
 * the full bundled dictionary into IndexedDB.
 * If ANY step fails, staging data is deleted and the previous active version stays intact.
 */
export async function preloadAllBundledShards(
  onProgress?: (done: number, total: number, label: string) => void,
  signal?: AbortSignal
): Promise<DictionaryMetaJson> {
  return withDictUpdateLock(async () => {
    const meta = await fetchRawVerifiedJson<DictionaryMetaJson>(getDictAssetUrl('meta.json'));
    const shardKeys = Object.keys(meta.shards).sort();
    const hasVariantsAsset = Boolean(meta.aux.variants);
    const total = shardKeys.length + (hasVariantsAsset ? 3 : 2);
    let done = 0;

    // Unique per-operation staging prefix prevents multi-tab collision even on the same version
    const opId = generateId().slice(0, 8);
    const stagingPrefix = `staging:${opId}:${meta.version}:`;
    const activePrefix = `v:${meta.version}:`;
    const stagedKeys: string[] = [];

    try {
      const checkAbort = () => {
        if (signal?.aborted) {
          throw new Error('辞書のダウンロードをキャンセルしました。');
        }
      };

      checkAbort();
      onProgress?.(done, total, '活用形データを取得・検証中...');
      const infData = await fetchRawVerifiedJson<InflectionMap>(
        getDictAssetUrl('inflections.json'),
        meta.aux.inflections.sha256
      );
      await setCachedDictDataVerified(`${stagingPrefix}inflections`, infData, {
        version: meta.version,
        sha256: meta.aux.inflections.sha256,
        entryCount: meta.totals.inflectionForms,
      });
      stagedKeys.push('inflections');
      done++;

      checkAbort();
      onProgress?.(done, total, '熟語インデックスを取得・検証中...');
      const idmData = await fetchRawVerifiedJson<IdiomsJson>(
        getDictAssetUrl('idioms.json'),
        meta.aux.idioms.sha256
      );
      await setCachedDictDataVerified(`${stagingPrefix}idioms`, idmData, {
        version: meta.version,
        sha256: meta.aux.idioms.sha256,
      });
      stagedKeys.push('idioms');
      done++;

      if (hasVariantsAsset) {
        checkAbort();
        onProgress?.(done, total, '異綴・参照インデックスを取得・検証中...');
        const varData = await fetchRawVerifiedJson<VariantsJson>(
          getDictAssetUrl('variants.json'),
          meta.aux.variants?.sha256
        );
        await setCachedDictDataVerified(`${stagingPrefix}variants`, varData, {
          version: meta.version,
          sha256: meta.aux.variants?.sha256,
        });
        stagedKeys.push('variants');
        done++;
      }

      for (const k of shardKeys) {
        checkAbort();
        onProgress?.(done, total, `辞書データ [${k.toUpperCase()}] を取得・検証中...`);
        const shardInfo = meta.shards[k];
        const shardData = await fetchRawVerifiedJson<Record<string, unknown>>(
          getDictAssetUrl(`${k}.json`),
          shardInfo?.sha256
        );
        const assetKey = `shard:${k}`;
        await setCachedDictDataVerified(`${stagingPrefix}${assetKey}`, shardData, {
          version: meta.version,
          sha256: shardInfo?.sha256,
          entryCount: shardInfo?.count,
        });
        stagedKeys.push(assetKey);
        done++;
      }

      checkAbort();
      onProgress?.(total, total, '全ファイルの整合性を確認し、バージョンを切り替え中...');
      await promoteStagedDictVersion({
        stagingPrefix,
        activePrefix,
        activeVersion: meta.version,
        meta,
        keys: stagedKeys,
      });

      clearBundledMemoryCaches();
      metaCache = meta;
      activeVersionCache = meta.version;
      const syncWorker = callWorker<boolean>({
        type: 'set-active-bundled-meta',
        meta,
        version: meta.version,
      });
      if (syncWorker) await syncWorker.catch(() => undefined);

      // Deep-verify ALL persisted shard & aux payload digests INSIDE the dedicated Web Worker
      onProgress?.(total, total, '保存済み全辞書データの完全性をワーカー内で検証中...');
      const digestCheck = await verifyStoredDictDigestsInWorker(meta, meta.version);
      if (!digestCheck.valid) {
        throw new Error(
          `保存後の辞書データ整合性検証に失敗しました (${digestCheck.corruptedKeys.join(', ')})。再度「一括保存」を実行してください。`
        );
      }
      await markDictIntegrityDeepVerified(meta.version, digestCheck.verifiedCount);

      broadcastDictVersionChange(meta.version);
      onProgress?.(total, total, `保存完了 (${meta.version})`);
      return meta;
    } catch (err) {
      // Rollback: clean up ONLY this operation's staged keys; previous active version stays intact!
      try {
        const allKeys = await getAllCachedDictKeys();
        const staleStaging = allKeys.filter((k) => k.startsWith(stagingPrefix));
        await deleteCachedDictKeys(staleStaging);
      } catch {
        // Ignore cleanup error
      }
      throw err;
    }
  });
}

export async function lookupExactHeadword(
  rawHeadword: string,
  activeDictId: string,
  externalDicts: ExternalDictionaryMeta[],
  matchedReason?: string
): Promise<DictionaryEntry | null> {
  const viaWorker = callWorker<DictionaryEntry | null>({
    type: 'lookup-exact',
    dictBaseUrl: resolveAbsoluteDictBaseUrl(),
    headword: rawHeadword,
    activeDictId,
    externalDicts,
    matchedReason,
  });
  if (viaWorker) return viaWorker;
  throw new Error('Web Workerが利用できない環境です。');
}

/**
 * Context-aware long-press lookup for a pre-registered document inside the dedicated Web Worker.
 * Transfers only { docId, docVersion, charOffset } instead of the entire document body.
 */
export async function lookupDocAtOffset(params: {
  docId: string;
  docVersion: number;
  fullTextFallback: string;
  charOffset: number;
  activeDictId: string;
  externalDicts: ExternalDictionaryMeta[];
  requestId?: number;
}): Promise<LookupResult> {
  const reqId = params.requestId;
  const viaWorker = callWorkerWithMeta<LookupResult>(
    {
      type: 'lookup-doc-offset',
      dictBaseUrl: resolveAbsoluteDictBaseUrl(),
      docId: params.docId,
      docVersion: params.docVersion,
      charOffset: params.charOffset,
      activeDictId: params.activeDictId,
      externalDicts: params.externalDicts,
    },
    undefined,
    WORKER_DEFAULT_TIMEOUT_MS,
    reqId
  );
  if (!viaWorker) {
    return {
      query: '',
      isManual: false,
      entries: [],
      highlightRange: null,
      sentenceTokens: [],
      tappedToken: null,
      elapsedMs: 0,
      notFound: false,
      requestId: reqId,
      errorMessage: 'Web Worker が利用できないため辞書検索を実行できませんでした。',
    };
  }
  const wrapped = await viaWorker;
  const res = wrapped.data;
  // Recover automatically once if Worker restarted and lost registered doc text
  if (
    res.errorMessage &&
    (res.errorMessage.includes('登録されていません') || res.errorMessage.includes('不一致'))
  ) {
    await registerDocumentInWorker(params.docId, params.docVersion, params.fullTextFallback);
    const retry = callWorkerWithMeta<LookupResult>(
      {
        type: 'lookup-doc-offset',
        dictBaseUrl: resolveAbsoluteDictBaseUrl(),
        docId: params.docId,
        docVersion: params.docVersion,
        charOffset: params.charOffset,
        activeDictId: params.activeDictId,
        externalDicts: params.externalDicts,
      },
      undefined,
      WORKER_DEFAULT_TIMEOUT_MS,
      reqId
    );
    if (retry) {
      const rw = await retry;
      return { ...rw.data, requestId: reqId, workerTimings: rw.workerTimings };
    }
  }
  return { ...res, requestId: reqId, workerTimings: wrapped.workerTimings };
}

/**
 * Range-selection idiom lookup executed inside the dedicated Web Worker
 * using the already-registered document text (transfers only offsets).
 */
export async function lookupDocRange(params: {
  docId: string;
  docVersion: number;
  startOffset: number;
  endOffset: number;
  fullTextFallback: string;
  activeDictId: string;
  externalDicts: ExternalDictionaryMeta[];
  requestId?: number;
}): Promise<LookupResult> {
  const reqId = params.requestId;
  const viaWorker = callWorkerWithMeta<LookupResult>(
    {
      type: 'lookup-doc-range',
      dictBaseUrl: resolveAbsoluteDictBaseUrl(),
      docId: params.docId,
      docVersion: params.docVersion,
      startOffset: params.startOffset,
      endOffset: params.endOffset,
      activeDictId: params.activeDictId,
      externalDicts: params.externalDicts,
    },
    undefined,
    WORKER_DEFAULT_TIMEOUT_MS,
    reqId
  );
  if (!viaWorker) {
    return {
      query: '',
      isManual: false,
      entries: [],
      highlightRange: null,
      sentenceTokens: [],
      tappedToken: null,
      elapsedMs: 0,
      notFound: false,
      requestId: reqId,
      errorMessage: 'Web Worker が利用できないため辞書検索を実行できませんでした。',
    };
  }
  const wrapped = await viaWorker;
  const res = wrapped.data;
  if (
    res.errorMessage &&
    (res.errorMessage.includes('登録されていません') || res.errorMessage.includes('不一致'))
  ) {
    await registerDocumentInWorker(params.docId, params.docVersion, params.fullTextFallback);
    const retry = callWorkerWithMeta<LookupResult>(
      {
        type: 'lookup-doc-range',
        dictBaseUrl: resolveAbsoluteDictBaseUrl(),
        docId: params.docId,
        docVersion: params.docVersion,
        startOffset: params.startOffset,
        endOffset: params.endOffset,
        activeDictId: params.activeDictId,
        externalDicts: params.externalDicts,
      },
      undefined,
      WORKER_DEFAULT_TIMEOUT_MS,
      reqId
    );
    if (retry) {
      const rw = await retry;
      return { ...rw.data, requestId: reqId, workerTimings: rw.workerTimings };
    }
  }
  return { ...res, requestId: reqId, workerTimings: wrapped.workerTimings };
}

/**
 * Context-aware long-press lookup executed inside the dedicated Web Worker
 * (keeps wink-nlp model and LRU shard cache completely off the main thread).
 */
export async function lookupAtOffset(params: {
  fullText: string;
  charOffset: number;
  activeDictId: string;
  externalDicts: ExternalDictionaryMeta[];
  requestId?: number;
}): Promise<LookupResult> {
  const reqId = params.requestId;
  const viaWorker = callWorkerWithMeta<LookupResult>(
    {
      type: 'lookup-at-offset',
      dictBaseUrl: resolveAbsoluteDictBaseUrl(),
      fullText: params.fullText,
      charOffset: params.charOffset,
      activeDictId: params.activeDictId,
      externalDicts: params.externalDicts,
    },
    undefined,
    WORKER_DEFAULT_TIMEOUT_MS,
    reqId
  );
  if (viaWorker) {
    const wrapped = await viaWorker;
    return { ...wrapped.data, requestId: reqId, workerTimings: wrapped.workerTimings };
  }
  return {
    query: '',
    isManual: false,
    entries: [],
    highlightRange: null,
    sentenceTokens: [],
    tappedToken: null,
    elapsedMs: 0,
    notFound: false,
    requestId: reqId,
    errorMessage: 'Web Worker が利用できないため辞書検索を実行できませんでした。',
  };
}

/**
 * Manual search bar lookup executed inside the dedicated Web Worker.
 */
export async function lookupManualQuery(params: {
  query: string;
  activeDictId: string;
  externalDicts: ExternalDictionaryMeta[];
  requestId?: number;
}): Promise<LookupResult> {
  const reqId = params.requestId;
  const viaWorker = callWorkerWithMeta<LookupResult>(
    {
      type: 'lookup-manual',
      dictBaseUrl: resolveAbsoluteDictBaseUrl(),
      query: params.query,
      activeDictId: params.activeDictId,
      externalDicts: params.externalDicts,
    },
    undefined,
    WORKER_DEFAULT_TIMEOUT_MS,
    reqId
  );
  if (viaWorker) {
    const wrapped = await viaWorker;
    return { ...wrapped.data, requestId: reqId, workerTimings: wrapped.workerTimings };
  }
  return {
    query: params.query,
    isManual: true,
    entries: [],
    highlightRange: null,
    sentenceTokens: [],
    tappedToken: null,
    elapsedMs: 0,
    notFound: false,
    requestId: reqId,
    errorMessage: 'Web Worker が利用できないため辞書検索を実行できませんでした。',
  };
}

function waitForSpeechVoices(synth: SpeechSynthesis, timeoutMs = 800): Promise<SpeechSynthesisVoice[]> {
  const immediate = synth.getVoices();
  if (immediate.length > 0) return Promise.resolve(immediate);

  return new Promise<SpeechSynthesisVoice[]>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      synth.removeEventListener('voiceschanged', onVoicesChanged);
      window.clearTimeout(timer);
      resolve(synth.getVoices());
    };
    const onVoicesChanged = () => finish();
    const timer = window.setTimeout(finish, timeoutMs);
    synth.addEventListener('voiceschanged', onVoicesChanged);
  });
}

/**
 * Offline-only English Web Speech API helper.
 * Waits for `voiceschanged` when `getVoices()` is initially empty, and strictly
 * refuses to call `synth.speak()` unless an English voice with `localService === true`
 * is positively confirmed (never risks triggering network TTS while offline).
 */
export async function speakEnglishOffline(text: string): Promise<{
  ok: boolean;
  reason?: string;
}> {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return { ok: false, reason: 'このブラウザは音声読み上げ機能に対応していません。' };
  }
  const synth = window.speechSynthesis;
  const voices = await waitForSpeechVoices(synth);

  if (voices.length === 0) {
    return {
      ok: false,
      reason: '端末のオフライン音声一覧を取得できないため、安全のため再生を中止しました。',
    };
  }

  const englishLocalVoices = voices.filter(
    (v) => v.localService === true && /^en(-|_|$)/i.test(v.lang)
  );
  const englishAnyVoices = voices.filter((v) => /^en(-|_|$)/i.test(v.lang));

  if (englishLocalVoices.length === 0) {
    return {
      ok: false,
      reason:
        englishAnyVoices.length > 0
          ? 'オフライン対応（ローカル）の英語音声データが端末にインストールされていません。'
          : '英語の音声データが端末にインストールされていません。',
    };
  }

  try {
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = englishLocalVoices[0].lang;
    utter.voice = englishLocalVoices[0];
    utter.rate = 0.95;
    synth.speak(utter);
    return { ok: true };
  } catch {
    return { ok: false, reason: '音声の再生を開始できませんでした。' };
  }
}

export function getOfflineEnglishVoiceStatus(): {
  supported: boolean;
  available: boolean;
  voiceName?: string;
} {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return { supported: false, available: false };
  }
  const voices = window.speechSynthesis.getVoices();
  const localEn = voices.find((v) => v.localService === true && /^en(-|_|$)/i.test(v.lang));
  if (localEn) {
    return { supported: true, available: true, voiceName: localEn.name };
  }
  return { supported: true, available: false };
}
