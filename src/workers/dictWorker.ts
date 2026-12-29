/**
 * Dedicated Web Worker hosting Lextract's entire search & NLP engine:
 * - wink-nlp model initialization, POS tagging, shallow NP/clause analysis
 * - Lemmatization & morphological candidate generation
 * - Idiom detection & inverted index
 * - Uncapped multi-word variant anchor index & relation-aware resolution
 * - Bounded LRU dictionary shard cache + cached active snapshot (never duplicated on main thread)
 * - Open-document registry so long-press sends only { docId, docVersion, charOffset }
 * - SHA-256 verification, stored-digest verification, JSON parsing, and clean DB shutdown
 */

import { closeDbConnection } from '../db/indexedDb';
import {
  clearBundledMemoryCachesCore,
  clearExternalLookupCacheCore,
  getSearchCoreMemoryStats,
  lookupAtOffsetCore,
  lookupExactHeadwordCore,
  lookupManualQueryCore,
  lookupRangeCore,
  lookupRegisteredDocAtOffsetCore,
  lookupRegisteredDocRangeCore,
  registerDocumentCore,
  setActiveBundledMetaCore,
  setSearchCoreDictBaseUrl,
  unregisterDocumentCore,
  verifyAndParseJsonDirect,
  verifyStoredDictDigestsCore,
} from '../engine/searchCore';
import type { DictionaryMetaJson, ExternalDictionaryMeta } from '../types/models';

export type WorkerRequest =
  | {
      id: number;
      type: 'init';
      dictBaseUrl: string;
    }
  | {
      id: number;
      type: 'register-doc';
      docId: string;
      docVersion: number;
      text: string;
    }
  | {
      id: number;
      type: 'unregister-doc';
      docId: string;
    }
  | {
      id: number;
      type: 'lookup-doc-offset';
      dictBaseUrl?: string;
      docId: string;
      docVersion: number;
      charOffset: number;
      activeDictId: string;
      externalDicts: ExternalDictionaryMeta[];
    }
  | {
      id: number;
      type: 'lookup-doc-range';
      dictBaseUrl?: string;
      docId: string;
      docVersion: number;
      startOffset: number;
      endOffset: number;
      activeDictId: string;
      externalDicts: ExternalDictionaryMeta[];
    }
  | {
      id: number;
      type: 'lookup-range';
      dictBaseUrl?: string;
      fullText: string;
      startOffset: number;
      endOffset: number;
      activeDictId: string;
      externalDicts: ExternalDictionaryMeta[];
    }
  | {
      id: number;
      type: 'verify-and-parse-json';
      buffer: ArrayBuffer;
      expectedSha256?: string;
    }
  | {
      id: number;
      type: 'verify-stored-digests';
      meta: DictionaryMetaJson;
      version: string;
    }
  | {
      id: number;
      type: 'lookup-at-offset';
      dictBaseUrl?: string;
      fullText: string;
      charOffset: number;
      activeDictId: string;
      externalDicts: ExternalDictionaryMeta[];
    }
  | {
      id: number;
      type: 'lookup-manual';
      dictBaseUrl?: string;
      query: string;
      activeDictId: string;
      externalDicts: ExternalDictionaryMeta[];
    }
  | {
      id: number;
      type: 'lookup-exact';
      dictBaseUrl?: string;
      headword: string;
      activeDictId: string;
      externalDicts: ExternalDictionaryMeta[];
      matchedReason?: string;
    }
  | {
      id: number;
      type: 'clear-bundled-caches';
    }
  | {
      id: number;
      type: 'clear-external-cache';
      dictId?: string;
    }
  | {
      id: number;
      type: 'set-active-bundled-meta';
      meta: DictionaryMetaJson;
      version?: string;
    }
  | {
      id: number;
      type: 'close-db';
    }
  | {
      id: number;
      type: 'get-stats';
    };

export interface WorkerResponse {
  id: number;
  ok: boolean;
  data?: unknown;
  error?: string;
  workerTimings?: {
    startMs: number;
    endMs: number;
  };
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;

  void (async () => {
    const startMs = performance.now();
    try {
      let data: unknown;
      switch (req.type) {
        case 'init':
          setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = true;
          break;
        case 'register-doc':
          registerDocumentCore(req.docId, req.docVersion, req.text);
          data = true;
          break;
        case 'unregister-doc':
          unregisterDocumentCore(req.docId);
          data = true;
          break;
        case 'lookup-doc-offset':
          if (req.dictBaseUrl) setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = await lookupRegisteredDocAtOffsetCore({
            docId: req.docId,
            docVersion: req.docVersion,
            charOffset: req.charOffset,
            activeDictId: req.activeDictId,
            externalDicts: req.externalDicts,
          });
          break;
        case 'lookup-doc-range':
          if (req.dictBaseUrl) setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = await lookupRegisteredDocRangeCore({
            docId: req.docId,
            docVersion: req.docVersion,
            startOffset: req.startOffset,
            endOffset: req.endOffset,
            activeDictId: req.activeDictId,
            externalDicts: req.externalDicts,
          });
          break;
        case 'lookup-range':
          if (req.dictBaseUrl) setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = await lookupRangeCore({
            fullText: req.fullText,
            startOffset: req.startOffset,
            endOffset: req.endOffset,
            activeDictId: req.activeDictId,
            externalDicts: req.externalDicts,
          });
          break;
        case 'verify-and-parse-json':
          data = await verifyAndParseJsonDirect(req.buffer, req.expectedSha256);
          break;
        case 'verify-stored-digests':
          data = await verifyStoredDictDigestsCore(req.meta, req.version);
          break;
        case 'lookup-at-offset':
          if (req.dictBaseUrl) setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = await lookupAtOffsetCore({
            fullText: req.fullText,
            charOffset: req.charOffset,
            activeDictId: req.activeDictId,
            externalDicts: req.externalDicts,
          });
          break;
        case 'lookup-manual':
          if (req.dictBaseUrl) setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = await lookupManualQueryCore({
            query: req.query,
            activeDictId: req.activeDictId,
            externalDicts: req.externalDicts,
          });
          break;
        case 'lookup-exact':
          if (req.dictBaseUrl) setSearchCoreDictBaseUrl(req.dictBaseUrl);
          data = await lookupExactHeadwordCore(
            req.headword,
            req.activeDictId,
            req.externalDicts,
            req.matchedReason
          );
          break;
        case 'clear-bundled-caches':
          clearBundledMemoryCachesCore();
          data = true;
          break;
        case 'clear-external-cache':
          clearExternalLookupCacheCore(req.dictId);
          data = true;
          break;
        case 'set-active-bundled-meta':
          setActiveBundledMetaCore(req.meta, req.version);
          data = true;
          break;
        case 'close-db':
          clearBundledMemoryCachesCore();
          await closeDbConnection();
          data = true;
          break;
        case 'get-stats':
          data = getSearchCoreMemoryStats();
          break;
        default:
          throw new Error('未知のワーカー要求です');
      }
      const endMs = performance.now();
      const res: WorkerResponse = {
        id: req.id,
        ok: true,
        data,
        workerTimings: { startMs, endMs },
      };
      self.postMessage(res);
    } catch (err) {
      const endMs = performance.now();
      const res: WorkerResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : '辞書ワーカー処理エラー',
        workerTimings: { startMs, endMs },
      };
      self.postMessage(res);
    }
  })();
});
