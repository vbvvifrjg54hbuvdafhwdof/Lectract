import { useSyncExternalStore } from 'react';
import { updateDocumentTranslation } from '../db/indexedDb';
import type {
  DocumentItem,
  RangeTranslationResult,
  TranslationDownloadProgress,
  TranslationJobProgress,
} from '../types/models';
import {
  normalizeRangeQueryForTranslation,
  shouldSkipAutoTranslation,
} from './translation';
import {
  DEFAULT_TRANSLATION_MODEL_ID,
  resolveSafeTranslationModelId,
} from './translationModels';

export const TRANSLATION_CACHE_NAME = 'transformers-cache';

export interface TranslationServiceState {
  cachedModels: Record<string, boolean>;
  downloadingModelId: string | null;
  downloadProgress: TranslationDownloadProgress | null;
  activeJob: TranslationJobProgress | null;
  lastError: string | null;
}

let state: TranslationServiceState = {
  cachedModels: {},
  downloadingModelId: null,
  downloadProgress: null,
  activeJob: null,
  lastError: null,
};

const listeners = new Set<() => void>();
function emit(next: Partial<TranslationServiceState>): void {
  state = { ...state, ...next };
  for (const fn of listeners) fn();
}

export function getTranslationServiceState(): TranslationServiceState {
  return state;
}

export function subscribeTranslationState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTranslationState(): TranslationServiceState {
  return useSyncExternalStore(
    subscribeTranslationState,
    getTranslationServiceState,
    getTranslationServiceState
  );
}

/**
 * Pure Cache API inspection (main-thread safe, zero network calls, zero worker startup).
 */
export async function isTranslationModelCached(rawModelId?: string): Promise<boolean> {
  const modelId = resolveSafeTranslationModelId(rawModelId);
  if (typeof caches === 'undefined') return false;
  try {
    const hasCache = await caches.has(TRANSLATION_CACHE_NAME);
    if (!hasCache) {
      if (state.cachedModels[modelId] !== false) {
        emit({ cachedModels: { ...state.cachedModels, [modelId]: false } });
      }
      return false;
    }
    const cache = await caches.open(TRANSLATION_CACHE_NAME);
    const keys = await cache.keys();
    const needle = `/${modelId}/`;
    let hasConfig = false;
    let onnxCount = 0;
    for (const req of keys) {
      const url = req.url;
      if (!url.includes(needle)) continue;
      if (/\/config\.json(\?|$)/.test(url)) hasConfig = true;
      if (/\.onnx(\?|$)/i.test(url)) onnxCount++;
    }
    const cached = hasConfig && onnxCount >= 2;
    if (state.cachedModels[modelId] !== cached) {
      emit({ cachedModels: { ...state.cachedModels, [modelId]: cached } });
    }
    return cached;
  } catch {
    return false;
  }
}

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error & { code?: string }) => void;
}

let workerInstance: Worker | null = null;
let nextRpcId = 1;
let nextJobId = 1;
const pendingRpcs = new Map<number, PendingRpc>();
const fileDownloadProgress = new Map<string, { loaded: number; total: number }>();

function getTranslationWorker(): Worker {
  if (workerInstance) return workerInstance;
  const worker = new Worker(
    new URL('../workers/translationWorker.ts', import.meta.url),
    { type: 'module' }
  );
  worker.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as
      | {
          type: 'download-progress';
          modelId: string;
          file: string;
          progress: number;
          loaded: number;
          total: number;
          status: 'initiate' | 'progress' | 'done' | 'ready';
        }
      | {
          type: 'job-progress';
          jobId: number;
          doneLines: number;
          totalLines: number;
          percent: number;
          lineIndex: number;
          jaLine: string;
        }
      | {
          type: 'response';
          id: number;
          ok: boolean;
          errorCode?: 'model_not_cached' | 'cancelled' | 'error';
          error?: string;
          data?: unknown;
        };

    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'download-progress') {
      if (msg.total > 0 && msg.file) {
        fileDownloadProgress.set(msg.file, { loaded: msg.loaded, total: msg.total });
      }
      let sumLoaded = 0;
      let sumTotal = 0;
      for (const entry of fileDownloadProgress.values()) {
        sumLoaded += entry.loaded;
        sumTotal += entry.total;
      }
      const overallProgress =
        sumTotal > 0 ? Math.min(100, Math.round((sumLoaded / sumTotal) * 100)) : msg.progress;
      emit({
        downloadProgress: {
          modelId: msg.modelId,
          file: msg.file,
          progress: overallProgress,
          loaded: sumLoaded || msg.loaded,
          total: sumTotal || msg.total,
          status: msg.status,
        },
      });
      return;
    }

    if (msg.type === 'job-progress') {
      if (state.activeJob && state.activeJob.jobId === msg.jobId) {
        emit({
          activeJob: {
            ...state.activeJob,
            doneLines: msg.doneLines,
            totalLines: msg.totalLines,
            percent: msg.percent,
          },
        });
      }
      return;
    }

    if (msg.type === 'response') {
      const pending = pendingRpcs.get(msg.id);
      if (!pending) return;
      pendingRpcs.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.data);
      } else {
        const err = new Error(msg.error || '翻訳処理でエラーが発生しました。') as Error & {
          code?: string;
        };
        err.code = msg.errorCode;
        pending.reject(err);
      }
    }
  };

  worker.onerror = (ev) => {
    const err = new Error(ev.message || '翻訳ワーカーの起動に失敗しました。') as Error & {
      code?: string;
    };
    err.code = 'error';
    for (const p of pendingRpcs.values()) p.reject(err);
    pendingRpcs.clear();
    workerInstance = null;
    emit({
      downloadingModelId: null,
      downloadProgress: null,
      activeJob: null,
      lastError: err.message,
    });
  };

  workerInstance = worker;
  return worker;
}

function callWorker<T>(payload: Record<string, unknown>): Promise<T> {
  const id = nextRpcId++;
  const worker = getTranslationWorker();
  return new Promise<T>((resolve, reject) => {
    pendingRpcs.set(id, {
      resolve: (data) => resolve(data as T),
      reject,
    });
    worker.postMessage({ ...payload, id });
  });
}

export async function downloadTranslationModel(rawModelId?: string): Promise<boolean> {
  const modelId = resolveSafeTranslationModelId(rawModelId);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const msg = 'オフラインのため翻訳モデルを取得できません。オンライン時に実行してください。';
    emit({ lastError: msg });
    throw new Error(msg);
  }
  if (state.downloadingModelId) {
    if (state.downloadingModelId === modelId) return false;
    throw new Error('別の翻訳モデルをダウンロード中です。完了をお待ちください。');
  }

  fileDownloadProgress.clear();
  emit({
    downloadingModelId: modelId,
    downloadProgress: {
      modelId,
      file: '',
      progress: 0,
      loaded: 0,
      total: 0,
      status: 'initiate',
    },
    lastError: null,
  });

  try {
    const res = await callWorker<{ modelId: string; cached: boolean }>({
      type: 'download-model',
      modelId,
    });
    const isCached = Boolean(res?.cached) || (await isTranslationModelCached(modelId));
    emit({
      cachedModels: { ...state.cachedModels, [modelId]: isCached },
      downloadingModelId: null,
      downloadProgress: null,
      lastError: null,
    });
    return isCached;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '翻訳モデルの取得に失敗しました。';
    emit({
      downloadingModelId: null,
      downloadProgress: null,
      lastError: msg,
    });
    throw err;
  }
}

export async function deleteTranslationModelCache(rawModelId?: string): Promise<void> {
  const modelId = resolveSafeTranslationModelId(rawModelId);
  if (workerInstance) {
    await callWorker<{ modelId: string; deleted: number }>({
      type: 'delete-model-cache',
      modelId,
    });
  } else if (typeof caches !== 'undefined' && (await caches.has(TRANSLATION_CACHE_NAME))) {
    const cache = await caches.open(TRANSLATION_CACHE_NAME);
    const keys = await cache.keys();
    const needle = `/${modelId}/`;
    for (const req of keys) {
      if (req.url.includes(needle)) {
        await cache.delete(req);
      }
    }
  }
  emit({
    cachedModels: { ...state.cachedModels, [modelId]: false },
    lastError: null,
  });
}

export function cancelActiveTranslationJob(): void {
  const job = state.activeJob;
  if (!job || !workerInstance) return;
  void callWorker({ type: 'cancel-job', jobId: job.jobId }).catch(() => undefined);
}

interface QueuedDocJob {
  doc: DocumentItem;
  modelId: string;
  force: boolean;
  onDocumentUpdated?: (updated: DocumentItem) => void;
  onFinished?: (ok: boolean, message?: string) => void;
}

const jobQueue: QueuedDocJob[] = [];
let processingQueue = false;

async function drainJobQueue(): Promise<void> {
  if (processingQueue) return;
  processingQueue = true;
  try {
    while (jobQueue.length > 0) {
      const item = jobQueue.shift()!;
      const modelId = resolveSafeTranslationModelId(item.modelId);

      if (shouldSkipAutoTranslation(item.doc, modelId, item.force)) {
        item.onFinished?.(true);
        continue;
      }

      const cached = await isTranslationModelCached(modelId);
      if (!cached) {
        item.onFinished?.(false, '翻訳モデルがまだ端末に保存されていません。');
        continue;
      }

      const jobId = nextJobId++;
      const totalLines = item.doc.content
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n')
        .filter((l) => l.trim().length > 0).length;

      emit({
        activeJob: {
          jobId,
          docId: item.doc.id,
          docTitle: item.doc.title,
          modelId,
          doneLines: 0,
          totalLines,
          percent: 0,
        },
        lastError: null,
      });

      try {
        const res = await callWorker<{
          translationText: string;
          modelId: string;
          lineCount: number;
        }>({
          type: 'translate-document',
          jobId,
          modelId,
          enContent: item.doc.content,
          allowDownload: false,
        });

        const updated = await updateDocumentTranslation(item.doc.id, {
          translationText: res.translationText,
          translationSource: 'auto',
          translationContentHash: item.doc.contentHash,
          translationModelId: res.modelId,
          translationUpdatedAt: Date.now(),
        });
        if (updated) {
          item.onDocumentUpdated?.(updated);
        }
        emit({ activeJob: null });
        item.onFinished?.(true);
      } catch (err) {
        const code = (err as Error & { code?: string })?.code;
        emit({
          activeJob: null,
          lastError:
            code === 'cancelled'
              ? null
              : err instanceof Error
                ? err.message
                : '自動翻訳に失敗しました。',
        });
        if (code === 'cancelled') {
          item.onFinished?.(false, '翻訳を中止しました。');
        } else {
          item.onFinished?.(
            false,
            err instanceof Error ? err.message : '自動翻訳に失敗しました。'
          );
        }
      }
    }
  } finally {
    processingQueue = false;
  }
}

export function enqueueDocumentTranslation(params: {
  doc: DocumentItem;
  modelId?: string;
  force?: boolean;
  onDocumentUpdated?: (updated: DocumentItem) => void;
  onFinished?: (ok: boolean, message?: string) => void;
}): boolean {
  const modelId = resolveSafeTranslationModelId(
    params.modelId ?? DEFAULT_TRANSLATION_MODEL_ID
  );
  if (shouldSkipAutoTranslation(params.doc, modelId, Boolean(params.force))) {
    return false;
  }
  const alreadyQueued = jobQueue.some((j) => j.doc.id === params.doc.id);
  const alreadyActive = state.activeJob?.docId === params.doc.id;
  if (alreadyQueued || alreadyActive) {
    return false;
  }
  jobQueue.push({
    doc: params.doc,
    modelId,
    force: Boolean(params.force),
    onDocumentUpdated: params.onDocumentUpdated,
    onFinished: params.onFinished,
  });
  void drainJobQueue();
  return true;
}

/**
 * Stage-2 multi-word range selection auto-translation fallback.
 * NEVER triggers a surprise remote model download — strictly uses locally cached model.
 */
export async function translateRangeFallback(params: {
  selectedText: string;
  modelId?: string;
}): Promise<RangeTranslationResult> {
  const modelId = resolveSafeTranslationModelId(params.modelId);
  const query = normalizeRangeQueryForTranslation(params.selectedText);
  if (!query) {
    return {
      query: '',
      status: 'error',
      modelId,
      errorMessage: '翻訳対象の語句が空です。',
    };
  }

  const cached = await isTranslationModelCached(modelId);
  if (!cached) {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    return {
      query,
      status: offline ? 'offline' : 'model_not_cached',
      modelId,
      errorMessage: offline
        ? 'オフラインかつ自動翻訳モデルが未取得のため、和訳を表示できません。'
        : '自動翻訳モデルがまだ端末に保存されていません。',
    };
  }

  try {
    const res = await callWorker<{
      translatedText: string;
      modelId: string;
      elapsedMs: number;
    }>({
      type: 'translate-range',
      modelId,
      selectedText: query,
      allowDownload: false,
    });
    if (!res.translatedText) {
      return {
        query,
        status: 'error',
        modelId,
        errorMessage: 'この語句の自動翻訳結果が空でした。',
      };
    }
    return {
      query,
      status: 'ok',
      translatedText: res.translatedText,
      modelId: res.modelId,
      elapsedMs: res.elapsedMs,
    };
  } catch (err) {
    const code = (err as Error & { code?: string })?.code;
    if (code === 'model_not_cached') {
      return {
        query,
        status: 'model_not_cached',
        modelId,
        errorMessage: '自動翻訳モデルがまだ端末に保存されていません。',
      };
    }
    return {
      query,
      status: 'error',
      modelId,
      errorMessage:
        err instanceof Error ? err.message : '自動翻訳処理に失敗しました。',
    };
  }
}
