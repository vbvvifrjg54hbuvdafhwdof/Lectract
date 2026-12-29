import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookMarked,
  Download,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { DictionaryResultsView } from '../components/DictionaryResultsView';
import {
  lookupDocAtOffset,
  lookupManualQuery,
  registerDocumentInWorker,
  speakEnglishOffline,
  unregisterDocumentInWorker,
} from '../engine/dictionaryStore';
import { hexToRgba, resolveFontFamily } from '../engine/displaySettings';
import { splitIntoParagraphBlocks } from '../engine/tokenizer';
import type {
  AppPreferences,
  DictionaryEntry,
  DictionarySourceMeta,
  DisplaySettings,
  DocumentItem,
  ExternalDictionaryMeta,
  HighlightRange,
  ImportedFontMeta,
  LookupResult,
} from '../types/models';

interface ReaderScreenProps {
  document: DocumentItem;
  displaySettings: DisplaySettings;
  prefs: AppPreferences;
  importedFonts: ImportedFontMeta[];
  externalDicts: ExternalDictionaryMeta[];
  sourcesMeta?: DictionarySourceMeta[];
  registeredHeadwords: Set<string>;
  initialCharOffset: number;
  initialSplitRatio: number;
  onSavePosition: (charOffset: number, splitRatio: number) => void;
  onBack: () => void;
  onOpenDisplaySettings: () => void;
  onOpenVocabulary: () => void;
  onExportAnki: () => void;
  onRegisterEntry: (entry: DictionaryEntry, autoRegistered: boolean, targetDocId?: string) => Promise<void>;
  onRegisterEntriesBatch: (entries: DictionaryEntry[], targetDocId: string) => Promise<void>;
  onUnregisterEntry: (normalizedHeadword: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

/**
 * Resolves a viewport (clientX, clientY) point to a logical char offset inside `document.content`
 * using browser caret APIs + parent paragraph `data-start`. Works identically under any font,
 * size, lineHeight, letterSpacing, wordSpacing, or justify alignment.
 */
function resolveCharOffsetFromPoint(clientX: number, clientY: number): number | null {
  let node: Node | null = null;
  let localOffset = 0;

  const docAny = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };

  if (typeof docAny.caretRangeFromPoint === 'function') {
    const range = docAny.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      localOffset = range.startOffset;
    }
  } else if (typeof docAny.caretPositionFromPoint === 'function') {
    const pos = docAny.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      localOffset = pos.offset;
    }
  }

  if (!node) return null;

  // Walk up to find the span holding data-start
  let el: HTMLElement | null =
    node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
  while (el && el.dataset.segStart === undefined) {
    el = el.parentElement;
  }
  if (!el) return null;
  const segStart = Number(el.dataset.segStart);
  if (!Number.isFinite(segStart)) return null;

  if (node.nodeType !== Node.TEXT_NODE) return null;
  const textLen = node.textContent?.length ?? 0;
  if (textLen === 0) return null;

  // Verify the pointer coordinate actually lies inside the resolved character/word glyph box
  // (with a small touch tolerance) so long-pressing blank margins/whitespace never triggers lookup.
  const TOUCH_TOL_PX = 3;
  const hitTestChar = (idx: number): boolean => {
    if (idx < 0 || idx >= textLen) return false;
    try {
      const charRange = document.createRange();
      charRange.setStart(node!, idx);
      charRange.setEnd(node!, idx + 1);
      const rects = charRange.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width === 0 && r.height === 0) continue;
        if (
          clientX >= r.left - TOUCH_TOL_PX &&
          clientX <= r.right + TOUCH_TOL_PX &&
          clientY >= r.top - TOUCH_TOL_PX &&
          clientY <= r.bottom + TOUCH_TOL_PX
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  };

  if (hitTestChar(localOffset)) {
    return segStart + localOffset;
  }
  if (localOffset > 0 && hitTestChar(localOffset - 1)) {
    return segStart + localOffset - 1;
  }
  return null;
}

/**
 * Finds the exact DOM Range rect for a logical character offset within `scroller`,
 * returning the desired `scrollTop` that places that exact character line at the viewport top.
 */
function findScrollTopForCharOffset(
  scroller: HTMLElement,
  targetOffset: number,
  topPaddingPx: number
): number | null {
  const blocks = scroller.querySelectorAll<HTMLElement>('[data-p-start]');
  let targetBlock: HTMLElement | null = null;
  for (const el of blocks) {
    const start = Number(el.dataset.pStart);
    const end = Number(el.dataset.pEnd);
    if (targetOffset >= start && targetOffset <= end + 1) {
      targetBlock = el;
      break;
    }
    if (start > targetOffset) {
      targetBlock = el;
      break;
    }
    targetBlock = el;
  }
  if (!targetBlock) return null;

  const scrollerRect = scroller.getBoundingClientRect();
  const spans = targetBlock.querySelectorAll<HTMLElement>('[data-seg-start]');
  for (const span of spans) {
    const segStart = Number(span.dataset.segStart);
    const textNode = span.firstChild;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue;
    const textLen = textNode.textContent?.length ?? 0;
    const segEnd = segStart + textLen;
    if (targetOffset >= segStart && targetOffset <= segEnd) {
      const localOff = Math.max(0, Math.min(textLen, targetOffset - segStart));
      try {
        const range = document.createRange();
        const endOff = Math.min(textLen, localOff + (localOff < textLen ? 1 : 0));
        range.setStart(textNode, localOff);
        range.setEnd(textNode, endOff);
        const rects = range.getClientRects();
        const rect = rects[0] ?? range.getBoundingClientRect();
        if (rect && (rect.height > 0 || rect.top !== 0)) {
          return Math.max(0, scroller.scrollTop + (rect.top - scrollerRect.top) - topPaddingPx);
        }
      } catch {
        // Fallback below
      }
    }
  }

  // Fallback for blank lines or empty paragraphs
  const blockRect = targetBlock.getBoundingClientRect();
  return Math.max(0, scroller.scrollTop + (blockRect.top - scrollerRect.top) - topPaddingPx);
}

/**
 * Reads the exact logical character offset currently sitting at the top edge of `scroller`
 * using browser caret APIs (fallback to Range.getClientRects() line scan).
 */
function measureTopCharOffset(scroller: HTMLElement, topPaddingPx: number): number {
  const rect = scroller.getBoundingClientRect();
  const sampleX = rect.left + Math.min(48, Math.max(12, rect.width * 0.15));
  const sampleY = rect.top + Math.max(4, topPaddingPx);

  const fromPoint = resolveCharOffsetFromPoint(sampleX, sampleY);
  if (fromPoint !== null) return Math.max(0, fromPoint);

  // Fallback: inspect paragraphs near viewport top with Range rects
  const blocks = scroller.querySelectorAll<HTMLElement>('[data-p-start]');
  for (const el of blocks) {
    const br = el.getBoundingClientRect();
    if (br.bottom < sampleY) continue;
    const pStart = Number(el.dataset.pStart);
    const spans = el.querySelectorAll<HTMLElement>('[data-seg-start]');
    for (const span of spans) {
      const segStart = Number(span.dataset.segStart);
      const textNode = span.firstChild;
      if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue;
      const len = textNode.textContent?.length ?? 0;
      if (len === 0) continue;
      try {
        const range = document.createRange();
        let lo = 0;
        let hi = len - 1;
        let best = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          range.setStart(textNode, mid);
          range.setEnd(textNode, mid + 1);
          const rr = range.getClientRects()[0] ?? range.getBoundingClientRect();
          if (rr.bottom < sampleY) {
            lo = mid + 1;
            best = Math.min(len - 1, mid + 1);
          } else {
            best = mid;
            hi = mid - 1;
          }
        }
        return Math.max(0, segStart + best);
      } catch {
        return Math.max(0, segStart);
      }
    }
    return Math.max(0, pStart);
  }
  return 0;
}

export const ReaderScreen: React.FC<ReaderScreenProps> = ({
  document: doc,
  displaySettings: ds,
  prefs,
  importedFonts,
  externalDicts,
  sourcesMeta,
  registeredHeadwords,
  initialCharOffset,
  initialSplitRatio,
  onSavePosition,
  onBack,
  onOpenDisplaySettings,
  onOpenVocabulary,
  onExportAnki,
  onRegisterEntry,
  onRegisterEntriesBatch,
  onUnregisterEntry,
  onNotify,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const readerScrollRef = useRef<HTMLDivElement>(null);
  const dictScrollRef = useRef<HTMLDivElement>(null);

  const [splitRatio, setSplitRatio] = useState<number>(
    Math.max(0.2, Math.min(0.82, initialSplitRatio || prefs.defaultSplitRatio || 0.56))
  );
  const [menuVisible, setMenuVisible] = useState(false);
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [highlightRange, setHighlightRange] = useState<HighlightRange | null>(null);
  const [manualQuery, setManualQuery] = useState('');
  const [progressPct, setProgressPct] = useState(0);

  // Track exact logical character offset at top of viewport
  const currentCharOffsetRef = useRef<number>(initialCharOffset);
  const splitRatioRef = useRef<number>(splitRatio);
  const isRestoringScrollRef = useRef<boolean>(false);
  const lastProgrammaticTopRef = useRef<number | null>(null);
  const [positionRestored, setPositionRestored] = useState<boolean>(false);
  const hasMountedReanchorRef = useRef<boolean>(false);
  const positionSaveTimerRef = useRef<number | null>(null);
  const lookupSeqRef = useRef<number>(0);
  const activeDocIdRef = useRef<string>(doc.id);
  useEffect(() => {
    activeDocIdRef.current = doc.id;
  }, [doc.id]);

  // Long-press pointer tracking
  const pressStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    timerId: number | null;
    triggered: boolean;
    moved: boolean;
  } | null>(null);
  const draggingDividerRef = useRef(false);

  useEffect(() => {
    splitRatioRef.current = splitRatio;
  }, [splitRatio]);

  // Wake Lock API for keepScreenOn
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let active = true;
    const req = async () => {
      if (ds.keepScreenOn && 'wakeLock' in navigator) {
        try {
          lock = await navigator.wakeLock.request('screen');
          if (!active) await lock.release();
        } catch {
          // Silently ignore if denied by browser/battery mode
        }
      }
    };
    void req();
    return () => {
      active = false;
      if (lock) void lock.release().catch(() => undefined);
    };
  }, [ds.keepScreenOn]);

  // Fullscreen toggle synced with displaySettings.fullscreenReader
  useEffect(() => {
    if (ds.fullscreenReader && !document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else if (!ds.fullscreenReader && document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => undefined);
    }
  }, [ds.fullscreenReader]);

  const paragraphs = useMemo(() => splitIntoParagraphBlocks(doc.content), [doc.content]);

  const enFont = useMemo(
    () => resolveFontFamily(ds.enFontId, importedFonts),
    [ds.enFontId, importedFonts]
  );
  const dictFont = useMemo(
    () => resolveFontFamily(ds.dictFontId, importedFonts),
    [ds.dictFontId, importedFonts]
  );

  // Scroll restoration using DOM Range.getClientRects() for exact line accuracy
  const scrollToLogicalOffset = useCallback(
    (targetOffset: number, markRestored = false) => {
      const scroller = readerScrollRef.current;
      if (!scroller) return;
      isRestoringScrollRef.current = true;
      if (targetOffset <= 0 || doc.content.length === 0) {
        scroller.scrollTop = 0;
        lastProgrammaticTopRef.current = scroller.scrollTop;
        setProgressPct(0);
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            isRestoringScrollRef.current = false;
            lastProgrammaticTopRef.current = null;
            if (markRestored) setPositionRestored(true);
          });
        });
        return;
      }

      const desiredTop = findScrollTopForCharOffset(
        scroller,
        targetOffset,
        Math.min(12, ds.enMarginTopPx)
      );
      if (desiredTop !== null) {
        scroller.scrollTop = desiredTop;
        lastProgrammaticTopRef.current = scroller.scrollTop;
      }

      const pct =
        doc.content.length > 0
          ? Math.min(100, Math.round((targetOffset / doc.content.length) * 100))
          : 0;
      setProgressPct(pct);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          isRestoringScrollRef.current = false;
          lastProgrammaticTopRef.current = null;
          if (markRestored) setPositionRestored(true);
        });
      });
    },
    [doc.content.length, ds.enMarginTopPx]
  );

  // Restore reading position ONCE per opened document after fonts finish loading
  const lastInitializedDocIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastInitializedDocIdRef.current === doc.id) return;
    lastInitializedDocIdRef.current = doc.id;
    let cancelled = false;
    setPositionRestored(false);
    currentCharOffsetRef.current = initialCharOffset;
    const run = async () => {
      if (typeof document !== 'undefined' && document.fonts?.ready) {
        await document.fonts.ready.catch(() => undefined);
      }
      if (cancelled) return;
      requestAnimationFrame(() => {
        if (!cancelled) scrollToLogicalOffset(initialCharOffset, true);
      });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [doc.id, initialCharOffset, scrollToLogicalOffset]);

  // Re-anchor scroll position when typography, margins, split ratio, or viewport resize changes
  useEffect(() => {
    if (!hasMountedReanchorRef.current) {
      hasMountedReanchorRef.current = true;
      return;
    }
    const raf = requestAnimationFrame(() => {
      scrollToLogicalOffset(currentCharOffsetRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [
    ds.enFontId,
    ds.enFontSizePx,
    ds.enFontWeight,
    ds.enLineHeight,
    ds.enLetterSpacingEm,
    ds.enWordSpacingEm,
    ds.enParagraphSpacingPx,
    ds.enMarginLeftPx,
    ds.enMarginRightPx,
    ds.enTextAlign,
    splitRatio,
    scrollToLogicalOffset,
  ]);

  const positionRestoredRef = useRef<boolean>(false);
  useEffect(() => {
    positionRestoredRef.current = positionRestored;
  }, [positionRestored]);

  useEffect(() => {
    const scroller = readerScrollRef.current;
    if (!scroller) return;

    let rafId: number | null = null;
    let lastWidth = scroller.clientWidth;
    let lastHeight = scroller.clientHeight;

    const scheduleReanchor = () => {
      if (!positionRestoredRef.current) return;
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        scrollToLogicalOffset(currentCharOffsetRef.current);
      });
    };

    const handleResize = () => {
      lastWidth = scroller.clientWidth;
      lastHeight = scroller.clientHeight;
      scheduleReanchor();
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        const w = scroller.clientWidth;
        const h = scroller.clientHeight;
        if (Math.abs(w - lastWidth) <= 1 && Math.abs(h - lastHeight) <= 1) return;
        lastWidth = w;
        lastHeight = h;
        scheduleReanchor();
      });
      observer.observe(scroller);
    }

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
    };
  }, [scrollToLogicalOffset]);

  // Persist reading position on unmount
  useEffect(() => {
    return () => {
      if (positionSaveTimerRef.current) window.clearTimeout(positionSaveTimerRef.current);
      onSavePosition(currentCharOffsetRef.current, splitRatioRef.current);
    };
  }, [onSavePosition]);

  const schedulePositionSave = useCallback(
    (charOffset: number, ratio: number) => {
      if (positionSaveTimerRef.current) window.clearTimeout(positionSaveTimerRef.current);
      positionSaveTimerRef.current = window.setTimeout(() => {
        onSavePosition(charOffset, ratio);
      }, 250);
    },
    [onSavePosition]
  );

  const handleReaderScroll = () => {
    const scroller = readerScrollRef.current;
    if (!scroller) return;
    if (isRestoringScrollRef.current) {
      if (
        lastProgrammaticTopRef.current !== null &&
        Math.abs(scroller.scrollTop - lastProgrammaticTopRef.current) <= 2
      ) {
        return;
      }
      // User scrolled away from the programmatic restore position — keep and persist it
      isRestoringScrollRef.current = false;
      lastProgrammaticTopRef.current = null;
    }

    const topOffset = measureTopCharOffset(scroller, Math.min(12, ds.enMarginTopPx));
    currentCharOffsetRef.current = topOffset;
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    const pct =
      scroller.scrollHeight <= scroller.clientHeight
        ? 100
        : Math.min(100, Math.max(0, Math.round((scroller.scrollTop / maxScroll) * 100)));
    setProgressPct(pct);
    schedulePositionSave(topOffset, splitRatioRef.current);
  };

  // Register open document text with the dedicated Worker once (or when doc.content changes)
  // so long-press sends only { docId, docVersion, charOffset } without re-copying long texts.
  const docVersionRef = useRef<number>(1);
  useEffect(() => {
    const version = ++docVersionRef.current;
    const id = doc.id;
    void registerDocumentInWorker(id, version, doc.content).catch(() => undefined);
    return () => {
      unregisterDocumentInWorker(id);
    };
  }, [doc.id, doc.content]);

  // Trigger dictionary lookup at char offset (long press)
  // Auto-registers ALL returned lemma candidates AND ALL detected idioms in ONE transaction!
  const emitPerf = useCallback(
    (
      phase: 'longPressFired' | 'reactRenderDone',
      requestId: number,
      query?: string
    ) => {
      if (typeof window === 'undefined') return;
      const log = (
        window as unknown as {
          __lextractPerfLog?: Array<{
            phase: string;
            requestId: number;
            ts: number;
            query?: string;
          }>;
        }
      ).__lextractPerfLog;
      if (Array.isArray(log)) {
        log.push({ phase, requestId, ts: performance.now(), query });
        if (log.length > 1000) log.splice(0, log.length - 1000);
      }
    },
    []
  );

  // Record React DOM commit + paint completion whenever a new lookupResult renders
  useEffect(() => {
    const reqId = lookupResult?.requestId;
    if (!reqId) return;
    const query = lookupResult.query;
    const raf = requestAnimationFrame(() => {
      emitPerf('reactRenderDone', reqId, query);
    });
    return () => cancelAnimationFrame(raf);
  }, [lookupResult, emitPerf]);

  const executeLongPressLookup = useCallback(
    async (charOffset: number, preallocatedSeq?: number) => {
      const seq = preallocatedSeq ?? ++lookupSeqRef.current;
      const docIdAtStart = activeDocIdRef.current;
      const docVerAtStart = docVersionRef.current;
      setLookupLoading(true);
      try {
        const res = await lookupDocAtOffset({
          docId: docIdAtStart,
          docVersion: docVerAtStart,
          fullTextFallback: doc.content,
          charOffset,
          activeDictId: prefs.activeDictId,
          externalDicts,
          requestId: seq,
        });

        // Ignore stale lookup responses if a newer search started or document changed
        if (seq !== lookupSeqRef.current || docIdAtStart !== activeDocIdRef.current) {
          return;
        }

        if (dictScrollRef.current) dictScrollRef.current.scrollTop = 0;
        setHighlightRange(res.highlightRange);
        setLookupResult(res);

        if (!res.notFound && !res.errorMessage && res.entries.length > 0) {
          if (prefs.hapticFeedback && typeof navigator.vibrate === 'function') {
            navigator.vibrate(18);
          }
          // Register ALL lexical hit entries (lemmas + ALL detected idioms) atomically; never auto-register reference-only hits
          const autoEntries = res.entries.filter((e) => !e.isReferenceOnly);
          if (autoEntries.length > 0) {
            await onRegisterEntriesBatch(autoEntries, docIdAtStart);
          }
        }
      } catch (err) {
        if (seq === lookupSeqRef.current) {
          onNotify(err instanceof Error ? err.message : '辞書検索中にエラーが発生しました。');
        }
      } finally {
        if (seq === lookupSeqRef.current) {
          setLookupLoading(false);
        }
      }
    },
    [
      doc.content,
      prefs.activeDictId,
      prefs.hapticFeedback,
      externalDicts,
      onRegisterEntriesBatch,
      onNotify,
    ]
  );

  // Manual search (bypasses context idioms, clears highlight, auto-registers ALL hits)
  const executeManualSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const q = manualQuery.trim();
    if (!q) return;
    const seq = ++lookupSeqRef.current;
    const docIdAtStart = activeDocIdRef.current;
    setLookupLoading(true);
    setHighlightRange(null); // Manual search always clears English highlight
    try {
      const res = await lookupManualQuery({
        query: q,
        activeDictId: prefs.activeDictId,
        externalDicts,
        requestId: seq,
      });
      if (seq !== lookupSeqRef.current || docIdAtStart !== activeDocIdRef.current) {
        return;
      }
      if (dictScrollRef.current) dictScrollRef.current.scrollTop = 0;
      setLookupResult(res);

      // Auto-register ALL lexical manual search hits (exclude reference-only abbreviation/cross_ref entries)
      if (!res.notFound && !res.errorMessage && res.entries.length > 0) {
        const autoEntries = res.entries.filter((e) => !e.isReferenceOnly);
        if (autoEntries.length > 0) {
          await onRegisterEntriesBatch(autoEntries, docIdAtStart);
        }
      }
    } catch (err) {
      if (seq === lookupSeqRef.current) {
        onNotify(err instanceof Error ? err.message : '検索に失敗しました。');
      }
    } finally {
      if (seq === lookupSeqRef.current) {
        setLookupLoading(false);
      }
    }
  };

  // Pointer handlers distinguishing short tap (menu toggle), long-press (lookup), and scroll
  const clearPressTimer = () => {
    const ps = pressStateRef.current;
    if (ps?.timerId !== null && ps?.timerId !== undefined) {
      window.clearTimeout(ps.timerId);
      ps.timerId = null;
    }
  };

  const handleReaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    clearPressTimer();
    const startX = e.clientX;
    const startY = e.clientY;
    const delayMs = Math.max(50, prefs.longPressMs);

    const timerId = window.setTimeout(() => {
      const ps = pressStateRef.current;
      if (!ps || ps.moved || ps.triggered) return;
      ps.triggered = true;
      ps.timerId = null;

      const offset = resolveCharOffsetFromPoint(startX, startY);
      if (offset !== null) {
        const seq = ++lookupSeqRef.current;
        emitPerf('longPressFired', seq);
        void executeLongPressLookup(offset, seq);
      }
    }, delayMs);

    pressStateRef.current = {
      pointerId: e.pointerId,
      startX,
      startY,
      timerId,
      triggered: false,
      moved: false,
    };
  };

  const handleReaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pressStateRef.current;
    if (!ps || ps.pointerId !== e.pointerId) return;
    const dx = e.clientX - ps.startX;
    const dy = e.clientY - ps.startY;
    if (Math.hypot(dx, dy) > prefs.longPressMoveCancelPx) {
      ps.moved = true;
      clearPressTimer();
    }
  };

  const handleReaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pressStateRef.current;
    if (!ps || ps.pointerId !== e.pointerId) return;
    clearPressTimer();
    if (!ps.moved && !ps.triggered) {
      // Short tap toggles overlay control menu WITHOUT shifting text
      setMenuVisible((v) => !v);
    }
    pressStateRef.current = null;
  };

  const handleReaderPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pressStateRef.current;
    if (!ps || ps.pointerId !== e.pointerId) return;
    clearPressTimer();
    pressStateRef.current = null;
  };

  // Resizable divider drag handlers
  const handleDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingDividerRef.current = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handleDividerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingDividerRef.current || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const rawRatio = (e.clientY - rect.top) / Math.max(1, rect.height);
    const clamped = Math.max(0.2, Math.min(0.82, rawRatio));
    setSplitRatio(clamped);
    schedulePositionSave(currentCharOffsetRef.current, clamped);
  };

  const handleDividerPointerUp = () => {
    draggingDividerRef.current = false;
    onSavePosition(currentCharOffsetRef.current, splitRatioRef.current);
  };

  const highlightBg = useMemo(
    () => hexToRgba(ds.enHighlightColor, ds.enHighlightAlpha),
    [ds.enHighlightColor, ds.enHighlightAlpha]
  );

  const handleSpeak = (text: string) => {
    void speakEnglishOffline(text).then((res) => {
      if (!res.ok && res.reason) {
        onNotify(res.reason);
      }
    });
  };

  const handleToggleRegister = async (entry: DictionaryEntry) => {
    if (registeredHeadwords.has(entry.normalizedHeadword)) {
      await onUnregisterEntry(entry.normalizedHeadword);
    } else {
      await onRegisterEntry(entry, false, activeDocIdRef.current);
    }
  };

  return (
    <div
      ref={containerRef}
      className="relative flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: ds.dictBgColor }}
    >
      {/* Overlay Control Bar (does NOT push text down or change line breaks) */}
      {menuVisible && (
        <header
          data-testid="reader-menu"
          className="safe-top absolute inset-x-0 top-0 z-40 border-b border-[#D8D8D2]/90 bg-white/95 text-[#14171D] shadow-sm backdrop-blur-sm dark:border-[#2E3442]/90 dark:bg-[#14171E]/95 dark:text-[#E8EAF0]"
        >
          <div className="flex h-13 items-center justify-between gap-2 px-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onSavePosition(currentCharOffsetRef.current, splitRatioRef.current);
                  onBack();
                }}
                className="rounded p-2 hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="ライブラリへ戻る"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <span className="truncate text-sm font-medium">{doc.title}</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={onOpenDisplaySettings}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="表示設定"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                表示設定
              </button>
              <button
                type="button"
                onClick={onOpenVocabulary}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="単語帳"
              >
                <BookMarked className="h-3.5 w-3.5" />
                単語帳
                <span className="tabular-nums opacity-70">({registeredHeadwords.size})</span>
              </button>
              <button
                type="button"
                onClick={onExportAnki}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="Anki TXT出力"
              >
                <Download className="h-3.5 w-3.5" />
                TXT出力
              </button>
            </div>
          </div>
        </header>
      )}

      {/* TOP PANE: English Vertical-Scroll Reader */}
      <section
        className="relative flex w-full flex-col overflow-hidden"
        style={{
          height: `${(splitRatio * 100).toFixed(2)}%`,
          backgroundColor: ds.enBgColor,
          color: ds.enTextColor,
        }}
      >
        <div
          ref={readerScrollRef}
          data-testid="reader-scroll"
          data-position-restored={positionRestored ? 'true' : 'false'}
          onScroll={handleReaderScroll}
          onPointerDown={handleReaderPointerDown}
          onPointerMove={handleReaderPointerMove}
          onPointerUp={handleReaderPointerUp}
          onPointerCancel={handleReaderPointerCancel}
          onContextMenu={(e) => e.preventDefault()}
          className={`reader-touch-area h-full w-full overflow-y-auto overflow-x-hidden overscroll-contain ${
            ds.enShowScrollbar ? '' : 'no-scrollbar'
          }`}
          style={{
            paddingTop: `${ds.enMarginTopPx}px`,
            paddingBottom: `${ds.enMarginBottomPx}px`,
            paddingLeft: `${ds.enMarginLeftPx}px`,
            paddingRight: `${ds.enMarginRightPx}px`,
            fontFamily: enFont.cssFamily,
            fontSize: `${ds.enFontSizePx}px`,
            fontWeight: ds.enFontWeight,
            lineHeight: ds.enLineHeight,
            letterSpacing: `${ds.enLetterSpacingEm}em`,
            wordSpacing: `${ds.enWordSpacingEm}em`,
            textAlign: ds.enTextAlign,
          }}
        >
          {paragraphs.map((p) => {
            if (p.isBlank) {
              return (
                <div
                  key={p.index}
                  data-p-start={p.start}
                  data-p-end={p.end}
                  style={{
                    minHeight: `${Math.max(ds.enFontSizePx * ds.enLineHeight * 0.7, ds.enParagraphSpacingPx)}px`,
                  }}
                />
              );
            }

            // Single-occurrence highlight ONLY (zero width/height/layout change)
            const hasHighlight =
              highlightRange !== null &&
              highlightRange.end > p.start &&
              highlightRange.start < p.end;

            if (!hasHighlight) {
              return (
                <p
                  key={p.index}
                  data-p-start={p.start}
                  data-p-end={p.end}
                  className="whitespace-pre-wrap break-words"
                  style={{
                    marginTop: 0,
                    marginBottom: `${ds.enParagraphSpacingPx}px`,
                  }}
                >
                  <span data-seg-start={p.start}>{p.text}</span>
                </p>
              );
            }

            const relStart = Math.max(0, highlightRange.start - p.start);
            const relEnd = Math.min(p.text.length, highlightRange.end - p.start);
            const before = p.text.slice(0, relStart);
            const mid = p.text.slice(relStart, relEnd);
            const after = p.text.slice(relEnd);

            return (
              <p
                key={p.index}
                data-p-start={p.start}
                data-p-end={p.end}
                className="whitespace-pre-wrap break-words"
                style={{
                  marginTop: 0,
                  marginBottom: `${ds.enParagraphSpacingPx}px`,
                }}
              >
                {before && <span data-seg-start={p.start}>{before}</span>}
                <span
                  data-seg-start={p.start + relStart}
                  data-testid="reader-highlight"
                  style={{
                    backgroundColor: highlightBg,
                    borderRadius: '2px',
                  }}
                >
                  {mid}
                </span>
                {after && <span data-seg-start={p.start + relEnd}>{after}</span>}
              </p>
            );
          })}
        </div>

        {/* Quiet reading progress indicator inside bottom-right of reader pane */}
        {ds.showReadingProgress && (
          <div
            className="pointer-events-none absolute bottom-1.5 right-3 text-[11px] tabular-nums opacity-50"
            style={{ color: ds.enTextColor }}
          >
            {progressPct}%
          </div>
        )}
      </section>

      {/* DRAGGABLE SPLIT DIVIDER */}
      <div
        role="separator"
        data-testid="reader-divider"
        aria-orientation="horizontal"
        aria-label="英文と辞書の高さ比率を調整"
        onPointerDown={handleDividerPointerDown}
        onPointerMove={handleDividerPointerMove}
        onPointerUp={handleDividerPointerUp}
        onPointerCancel={handleDividerPointerUp}
        className="relative flex h-3 w-full shrink-0 cursor-row-resize touch-none items-center justify-center border-y border-[#D4D4CE] bg-[#ECECE6] dark:border-[#2A303D] dark:bg-[#191D26]"
      >
        <div className="h-[3px] w-10 rounded-full bg-[#A1A5AE] dark:bg-[#4F5666]" />
      </div>

      {/* BOTTOM PANE: Permanent Non-Modal Dictionary Panel */}
      <section
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        style={{
          backgroundColor: ds.dictBgColor,
          color: ds.dictTextColor,
        }}
      >
        {/* Minimal manual search bar at top of dictionary pane */}
        <form
          onSubmit={(e) => void executeManualSearch(e)}
          className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
          style={{ borderColor: `${ds.dictTextColor}1A` }}
        >
          <Search className="h-3.5 w-3.5 shrink-0 opacity-50" />
          <input
            type="search"
            data-testid="dict-manual-search-input"
            value={manualQuery}
            onChange={(e) => setManualQuery(e.target.value)}
            placeholder="辞書を手動検索"
            className="min-w-0 flex-1 bg-transparent py-0.5 text-xs focus:outline-none"
            style={{ color: ds.dictTextColor }}
          />
          {manualQuery && (
            <button
              type="button"
              onClick={() => setManualQuery('')}
              className="opacity-50 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="submit"
            className="whitespace-nowrap shrink-0 rounded border px-2 py-0.5 text-[11px] opacity-80 hover:opacity-100"
            style={{ borderColor: `${ds.dictTextColor}33` }}
          >
            検索
          </button>
        </form>

        {/* Scrollable dictionary result body (blank before first search) */}
        <div
          ref={dictScrollRef}
          data-testid="dict-scroll"
          data-lookup-id={lookupResult?.requestId ?? 0}
          data-lookup-loading={lookupLoading ? 'true' : 'false'}
          className={`safe-bottom flex-1 overflow-y-auto overflow-x-hidden overscroll-contain ${
            ds.dictShowScrollbar ? '' : 'no-scrollbar'
          }`}
          style={{
            paddingTop: `${ds.dictMarginTopPx}px`,
            paddingBottom: `${ds.dictMarginBottomPx}px`,
            paddingLeft: `${ds.dictMarginLeftPx}px`,
            paddingRight: `${ds.dictMarginRightPx}px`,
            fontFamily: dictFont.cssFamily,
            fontSize: `${ds.dictFontSizePx}px`,
            fontWeight: ds.dictFontWeight,
            lineHeight: ds.dictLineHeight,
            letterSpacing: `${ds.dictLetterSpacingEm}em`,
            wordSpacing: `${ds.dictWordSpacingEm}em`,
            textAlign: ds.dictTextAlign,
          }}
        >
          {lookupLoading ? (
            <div className="py-4 text-xs opacity-60">検索中...</div>
          ) : lookupResult === null ? (
            // Intentionally blank before first search per specification
            <div className="h-full" aria-label="辞書結果欄（未検索）" />
          ) : (
            <DictionaryResultsView
              entries={lookupResult.entries}
              registeredHeadwords={registeredHeadwords}
              sourcesMeta={sourcesMeta}
              onToggleRegister={(entry) => void handleToggleRegister(entry)}
              onSpeak={handleSpeak}
              notFound={lookupResult.notFound}
              errorMessage={lookupResult.errorMessage}
              query={lookupResult.query}
              paragraphSpacingPx={ds.dictParagraphSpacingPx}
              textColor={ds.dictTextColor}
            />
          )}
        </div>
      </section>
    </div>
  );
};
