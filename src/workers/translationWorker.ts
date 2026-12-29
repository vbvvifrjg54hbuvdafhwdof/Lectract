/// <reference lib="webworker" />

import {
  env,
  pipeline,
  type TranslationPipeline,
} from '@huggingface/transformers';
import {
  normalizeRangeQueryForTranslation,
  sanitizeSingleLineTranslation,
  splitEnglishLinesForTranslation,
  splitLineIntoTranslationChunks,
} from '../engine/translation';
import {
  getTranslationModelOption,
  resolveSafeTranslationModelId,
} from '../engine/translationModels';

const CACHE_NAME = 'transformers-cache';

// Configure safe offline-first browser WASM execution.
// GitHub Pages serves without COOP/COEP headers, so keep numThreads = 1.
env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = true;
env.cacheKey = CACHE_NAME;
if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.numThreads = 1;
}

type WorkerRequest =
  | { id: number; type: 'check-model-cached'; modelId: string }
  | { id: number; type: 'download-model'; modelId: string }
  | { id: number; type: 'delete-model-cache'; modelId: string }
  | { id: number; type: 'cancel-job'; jobId?: number }
  | {
      id: number;
      type: 'translate-document';
      jobId: number;
      modelId: string;
      enContent: string;
      allowDownload?: boolean;
    }
  | {
      id: number;
      type: 'translate-range';
      modelId: string;
      selectedText: string;
      allowDownload?: boolean;
    };

type WorkerMessage =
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

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

function post(msg: WorkerMessage): void {
  ctx.postMessage(msg);
}

let activePipeline: TranslationPipeline | null = null;
let activeModelId: string | null = null;
let loadingPromise: Promise<TranslationPipeline> | null = null;
let loadingModelId: string | null = null;
let cancelledJobId = 0;

/**
 * Checks browser Cache API directly with ZERO network requests.
 * Verifies config.json and at least two ONNX files (encoder + decoder) exist for `modelId`.
 */
async function isModelCachedInBrowser(modelId: string): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  try {
    const exists = await caches.has(CACHE_NAME);
    if (!exists) return false;
    const cache = await caches.open(CACHE_NAME);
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
    return hasConfig && onnxCount >= 2;
  } catch {
    return false;
  }
}

async function deleteModelFromBrowserCache(modelId: string): Promise<number> {
  if (activeModelId === modelId) {
    try {
      await activePipeline?.dispose();
    } catch {
      // ignore dispose errors
    }
    activePipeline = null;
    activeModelId = null;
  }
  if (typeof caches === 'undefined') return 0;
  const exists = await caches.has(CACHE_NAME);
  if (!exists) return 0;
  const cache = await caches.open(CACHE_NAME);
  const keys = await cache.keys();
  const needle = `/${modelId}/`;
  let deleted = 0;
  for (const req of keys) {
    if (req.url.includes(needle)) {
      const ok = await cache.delete(req);
      if (ok) deleted++;
    }
  }
  return deleted;
}

async function ensurePipeline(
  rawModelId: string,
  allowDownload: boolean
): Promise<TranslationPipeline> {
  const modelId = resolveSafeTranslationModelId(rawModelId);
  const opt = getTranslationModelOption(modelId);

  if (activePipeline && activeModelId === modelId) {
    return activePipeline;
  }

  if (!allowDownload) {
    const cached = await isModelCachedInBrowser(modelId);
    if (!cached) {
      const err = new Error('MODEL_NOT_CACHED');
      (err as Error & { code?: string }).code = 'model_not_cached';
      throw err;
    }
  }

  if (loadingPromise && loadingModelId === modelId) {
    return loadingPromise;
  }

  if (activePipeline && activeModelId !== modelId) {
    try {
      await activePipeline.dispose();
    } catch {
      // ignore
    }
    activePipeline = null;
    activeModelId = null;
  }

  loadingModelId = modelId;
  const fileProgressLastEmit = new Map<string, number>();

  const load = async (): Promise<TranslationPipeline> => {
    const translator = await pipeline('translation', modelId, {
      dtype: opt.dtype,
      device: 'wasm',
      progress_callback: (info: {
        status?: string;
        file?: string;
        progress?: number;
        loaded?: number;
        total?: number;
      }) => {
        const status = info.status;
        if (
          status !== 'initiate' &&
          status !== 'progress' &&
          status !== 'done' &&
          status !== 'ready'
        ) {
          return;
        }
        const file = info.file ?? '';
        const now = Date.now();
        if (status === 'progress') {
          const prev = fileProgressLastEmit.get(file) ?? 0;
          if (now - prev < 120 && (info.progress ?? 0) < 100) return;
          fileProgressLastEmit.set(file, now);
        }
        post({
          type: 'download-progress',
          modelId,
          file,
          progress: Math.max(0, Math.min(100, Math.round(info.progress ?? (status === 'done' || status === 'ready' ? 100 : 0)))),
          loaded: info.loaded ?? 0,
          total: info.total ?? 0,
          status,
        });
      },
    });
    activePipeline = translator;
    activeModelId = modelId;
    return translator;
  };

  loadingPromise = load().finally(() => {
    if (loadingModelId === modelId) {
      loadingPromise = null;
      loadingModelId = null;
    }
  });

  return loadingPromise;
}

function extractTranslationText(output: unknown): string {
  if (Array.isArray(output) && output.length > 0) {
    const first = output[0] as { translation_text?: unknown };
    if (typeof first?.translation_text === 'string') {
      return first.translation_text;
    }
  }
  const obj = output as { translation_text?: unknown } | null;
  if (typeof obj?.translation_text === 'string') {
    return obj.translation_text;
  }
  return '';
}

async function translateTextSingle(
  translator: TranslationPipeline,
  modelId: string,
  text: string
): Promise<string> {
  const opt = getTranslationModelOption(modelId);
  const callOpts: Record<string, unknown> = {
    max_new_tokens: 256,
  };
  if (opt.srcLang) callOpts.src_lang = opt.srcLang;
  if (opt.tgtLang) callOpts.tgt_lang = opt.tgtLang;
  const output = await translator(text, callOpts);
  return sanitizeSingleLineTranslation(extractTranslationText(output));
}

async function handleTranslateDocument(
  req: Extract<WorkerRequest, { type: 'translate-document' }>
): Promise<{ translationText: string; modelId: string; lineCount: number }> {
  const modelId = resolveSafeTranslationModelId(req.modelId);
  const translator = await ensurePipeline(modelId, Boolean(req.allowDownload));

  const lines = splitEnglishLinesForTranslation(req.enContent);
  const outLines: string[] = new Array(lines.length).fill('');
  const nonEmptyIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) {
      nonEmptyIndices.push(i);
    }
  }
  const totalLines = nonEmptyIndices.length;
  let doneLines = 0;

  for (const lineIdx of nonEmptyIndices) {
    if (cancelledJobId === req.jobId) {
      const err = new Error('JOB_CANCELLED');
      (err as Error & { code?: string }).code = 'cancelled';
      throw err;
    }

    const chunks = splitLineIntoTranslationChunks(lines[lineIdx], 280);
    const translatedChunks: string[] = [];
    for (const chunk of chunks) {
      if (cancelledJobId === req.jobId) {
        const err = new Error('JOB_CANCELLED');
        (err as Error & { code?: string }).code = 'cancelled';
        throw err;
      }
      const jaChunk = await translateTextSingle(translator, modelId, chunk);
      if (jaChunk) translatedChunks.push(jaChunk);
    }
    const jaLine = sanitizeSingleLineTranslation(translatedChunks.join(''));
    outLines[lineIdx] = jaLine;
    doneLines++;

    post({
      type: 'job-progress',
      jobId: req.jobId,
      doneLines,
      totalLines,
      percent: totalLines > 0 ? Math.round((doneLines / totalLines) * 100) : 100,
      lineIndex: lineIdx,
      jaLine,
    });
  }

  return {
    translationText: outLines.join('\n'),
    modelId,
    lineCount: lines.length,
  };
}

async function handleTranslateRange(
  req: Extract<WorkerRequest, { type: 'translate-range' }>
): Promise<{ translatedText: string; modelId: string; elapsedMs: number }> {
  const start = performance.now();
  const modelId = resolveSafeTranslationModelId(req.modelId);
  const normalized = normalizeRangeQueryForTranslation(req.selectedText);
  if (!normalized) {
    return { translatedText: '', modelId, elapsedMs: 0 };
  }

  const translator = await ensurePipeline(modelId, Boolean(req.allowDownload));
  const chunks = splitLineIntoTranslationChunks(normalized, 280);
  const parts: string[] = [];
  for (const chunk of chunks) {
    const ja = await translateTextSingle(translator, modelId, chunk);
    if (ja) parts.push(ja);
  }
  const translatedText = sanitizeSingleLineTranslation(parts.join(''));
  return {
    translatedText,
    modelId,
    elapsedMs: Math.round(performance.now() - start),
  };
}

ctx.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (!req || typeof req !== 'object') return;

  void (async () => {
    try {
      switch (req.type) {
        case 'check-model-cached': {
          const cached = await isModelCachedInBrowser(resolveSafeTranslationModelId(req.modelId));
          post({ type: 'response', id: req.id, ok: true, data: { cached } });
          return;
        }
        case 'download-model': {
          const modelId = resolveSafeTranslationModelId(req.modelId);
          await ensurePipeline(modelId, true);
          const cached = await isModelCachedInBrowser(modelId);
          post({ type: 'response', id: req.id, ok: true, data: { modelId, cached } });
          return;
        }
        case 'delete-model-cache': {
          const modelId = resolveSafeTranslationModelId(req.modelId);
          const deleted = await deleteModelFromBrowserCache(modelId);
          post({ type: 'response', id: req.id, ok: true, data: { modelId, deleted } });
          return;
        }
        case 'cancel-job': {
          if (req.jobId) cancelledJobId = req.jobId;
          post({ type: 'response', id: req.id, ok: true, data: { cancelled: true } });
          return;
        }
        case 'translate-document': {
          const data = await handleTranslateDocument(req);
          post({ type: 'response', id: req.id, ok: true, data });
          return;
        }
        case 'translate-range': {
          const data = await handleTranslateRange(req);
          post({ type: 'response', id: req.id, ok: true, data });
          return;
        }
      }
    } catch (err) {
      const code = (err as Error & { code?: string })?.code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'model_not_cached') {
        post({
          type: 'response',
          id: req.id,
          ok: false,
          errorCode: 'model_not_cached',
          error: '翻訳モデルがまだ端末に保存されていません。',
        });
      } else if (code === 'cancelled') {
        post({
          type: 'response',
          id: req.id,
          ok: false,
          errorCode: 'cancelled',
          error: '翻訳を中止しました。',
        });
      } else {
        post({
          type: 'response',
          id: req.id,
          ok: false,
          errorCode: 'error',
          error: message,
        });
      }
    }
  })();
};
